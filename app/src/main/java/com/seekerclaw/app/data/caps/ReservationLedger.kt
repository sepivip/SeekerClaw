package com.seekerclaw.app.data.caps

import com.seekerclaw.app.util.CrossProcessStore
import com.seekerclaw.app.util.SafeFs
import com.seekerclaw.app.util.SidecarFileLock
import java.math.BigInteger
import java.util.UUID

/**
 * ReservationLedger — the burner spend ledger (`burner_caps.json`): caps, the UTC-day spend
 * window, in-flight reservations, and the wallet lifecycle (BAT-582, BAT-1735).
 *
 * ## One transaction boundary, both processes (BAT-1735 §A)
 * The ledger has writers in BOTH processes: the UI process (Settings caps save, wipe, import,
 * recovery) and `:node` (the bridge's reserve / mark / commit / release / caps write, and the 30 s
 * sweep). [CrossProcessStore.update] only serialises within one process, so before BAT-1735 a
 * Settings save racing a sweep or a debit was lost (last writer wins).
 *
 * Every write now goes through [transaction]:
 * 1. [lock] — a [SidecarFileLock] on `burner_caps.lock` beside the ledger, which excludes this
 *    process's other threads AND the other process. One instance per process (owned by the
 *    [CapEnforcer] singleton). The lock file is never deleted, wipe included.
 * 2. a validated read ([readValidated]): a file that decodes but fails
 *    [BurnerCapsState.invalidReason] is [Read.Unreadable], never a silent 0;
 * 3. the transition, computed from that read, with `now` sampled inside the lock;
 * 4. a verified write ([CrossProcessStore.writeVerifiedQuiet]: checked directory fsync and a
 *    byte-for-byte read-back) or a checked delete. A transition that changes nothing writes
 *    nothing (the sweep used to rewrite the file every 30 s);
 * 5. the cross-process broadcast, sent AFTER the lock is released.
 *
 * ## Lock order (BAT-1735 §5, Codex G2)
 * `burner_key.lock` (the vault lock, [com.seekerclaw.app.data.wallet.BurnerWalletLifecycle]) →
 * `burner_caps.lock` ([lock]) → the store's in-process `writeLock` (inside the verified write).
 * Nothing else is taken under any of them. `KeyVault.signTransaction` runs with no lock.
 *
 * ## Never on the main thread
 * A transaction does disk I/O and may wait for the other process, so it refuses to run on the
 * main looper ([TxResult.MainThread]).
 *
 * Money math is BigInteger-only. Atomic-unit strings on disk; never `Long` or `Double`.
 */
class ReservationLedger(
    private val store: CrossProcessStore<BurnerCapsState>,
    private val lock: SidecarFileLock = SidecarFileLock({ store.directory }, LOCK_NAME, LOCK_BUDGET_MS),
    private val isMainThread: () -> Boolean = ::onMainLooper,
) {

    data class Reservation(
        val id: String,
        val name: String,
        val atomicAmount: BigInteger,
        val createdAtMs: Long,
        val expiresAtMs: Long,
    )

    // ------------------------------------------------------------------------- reading

    /** The ledger as read from disk, validated. */
    sealed class Read {
        /** No ledger file (confirmed missing). */
        object Absent : Read()

        /** A file that does not decode, decodes to an invalid record, or could not be read. */
        data class Unreadable(val reason: String) : Read()

        data class Present(val state: BurnerCapsState) : Read()
    }

    /** One no-follow read of the file, validated. No lock: the file only changes by rename. */
    fun readValidated(): Read = when (val r = store.readState()) {
        CrossProcessStore.ReadState.Absent -> Read.Absent
        is CrossProcessStore.ReadState.Unreadable -> Read.Unreadable(r.reason)
        is CrossProcessStore.ReadState.Present -> {
            val why = BurnerCapsState.invalidReason(r.value)
            if (why != null) Read.Unreadable(why) else Read.Present(r.value)
        }
    }

    /**
     * Snapshot for display. A missing or invalid ledger reads as the zero-cap defaults; callers
     * that must tell those apart use [readValidated].
     */
    fun snapshot(): BurnerCapsState = (readValidated() as? Read.Present)?.state ?: BurnerCapsState()

    // ------------------------------------------------------------------------- transaction

    /** What a transition does to the file. */
    sealed class Change {
        object None : Change()
        /**
         * [confirm] = true re-runs the verified write even when [state] equals what is on disk:
         * an earlier write of the same value may have renamed into place without a durable
         * directory sync, and the caller is about to rely on it (a Settings save, a wipe fence).
         */
        data class Write(val state: BurnerCapsState, val confirm: Boolean = false) : Change()
        object Delete : Change()
    }

    /** A transition's file change plus the value it reports. */
    data class Step<out R>(val change: Change, val value: R)

    sealed class TxResult<out R> {
        /** The change (possibly none) is on disk and confirmed. */
        data class Done<R>(val value: R) : TxResult<R>()

        /** The lock was not acquired within the budget: nothing ran. */
        data class NotAcquired(val reason: String) : TxResult<Nothing>()

        /** The write or delete failed before it took effect: the file is unchanged. */
        data class NotApplied<R>(val value: R) : TxResult<R>()

        /** The write or delete may be visible but its durability is unknown. */
        data class Unconfirmed<R>(val value: R) : TxResult<R>()

        /** Called on the main looper: refused, nothing ran. */
        object MainThread : TxResult<Nothing>()
    }

    /**
     * Runs [block] under the ledger lock with the validated state and `now` read inside the lock,
     * then applies its [Change]. A [Change.Write] equal to the state read is skipped (no write,
     * no broadcast) unless it asks to [Change.Write.confirm] durability. [budgetMs] bounds the wait for the lock, not the work. An exception from
     * [block] propagates after the lock is released.
     */
    fun <R> transaction(
        nowMs: () -> Long,
        budgetMs: Long = LOCK_BUDGET_MS,
        // Runs under the lock once the change is CONFIRMED (never after NotApplied/Unconfirmed),
        // so in-process bookkeeping that depends on it is visible before the next transaction.
        onConfirmed: ((R) -> Unit)? = null,
        block: (read: Read, now: Long) -> Step<R>,
    ): TxResult<R> {
        if (isMainThread()) return TxResult.MainThread
        var notify = false
        val startedNs = System.nanoTime()
        var lockedNs = 0L
        var releasedNs = 0L
        var changeKind = "none"
        val outcome = lock.withLock(budgetMs) {
            lockedNs = System.nanoTime()
            try {
            val read = readValidated()
            val step = block(read, nowMs())
            val current = (read as? Read.Present)?.state
            changeKind = when (val c = step.change) {
                Change.None -> "none"
                is Change.Write -> if (c.confirm || c.state != current) "write" else "none"
                Change.Delete -> if (read !is Read.Absent) "delete" else "none"
            }
            try {
                when (val c = step.change) {
                    Change.None -> Unit
                    is Change.Write -> if (c.confirm || c.state != current) {
                        // Never persist a record the next read would call Unreadable (that would stop
                        // every spend until a reset): refuse it as a write that did not apply.
                        BurnerCapsState.invalidReason(c.state)?.let { throw InvalidWrite(it) }
                        beforeWriteForTest?.invoke(c.state)
                        try {
                            store.writeVerifiedQuiet(c.state)
                        } finally {
                            notify = true
                        }
                    }
                    Change.Delete -> if (read !is Read.Absent) {
                        beforeWriteForTest?.invoke(null)
                        try {
                            store.deleteVerifiedQuiet()
                        } finally {
                            notify = true
                        }
                    }
                }
                onConfirmed?.invoke(step.value)
                TxResult.Done(step.value)
            } catch (e: SafeFs.WriteNotApplied) {
                notify = false
                TxResult.NotApplied(step.value)
            } catch (e: SafeFs.WriteUnconfirmed) {
                TxResult.Unconfirmed(step.value)
            } catch (e: Exception) {
                // Both verified forms wrap every I/O failure in the two types above, so this is an
                // encode failure before any rename: nothing changed on disk.
                notify = false
                TxResult.NotApplied(step.value)
            }
            } finally {
                // The lock-held time ends here: the release and the broadcast below are not under it.
                releasedNs = System.nanoTime()
            }
        }
        if (notify) store.notifyChanged()
        val result = when (outcome) {
            is SidecarFileLock.Outcome.Ran -> outcome.value
            is SidecarFileLock.Outcome.NotAcquired -> TxResult.NotAcquired(outcome.reason)
        }
        logTiming(startedNs, lockedNs, releasedNs, changeKind, result)
        return result
    }

    /**
     * BAT-1735 §5 (Codex D5): lock diagnostics for the device lock-budget gate. Logcat only (`adb
     * logcat -s BurnerLedger`), never the app's Logs screen: `wait` is the time to take [lock], `hold`
     * the true lock-held time (the validated read, the transition, a verified write; not the change
     * broadcast after release). The bridge budgets themselves are proved by the CLIENT-observed
     * times Node logs (`[burner-timing]` in node_debug.log), not by these lines. A slow transaction
     * (≥ [SLOW_TX_LOG_MS]) or a lock not taken logs at INFO; every other one at DEBUG.
     */
    private fun logTiming(startedNs: Long, lockedNs: Long, releasedNs: Long, changeKind: String, result: TxResult<*>) {
        try {
            val endNs = System.nanoTime()
            val waitMs = ((if (lockedNs > 0) lockedNs else endNs) - startedNs) / 1_000_000
            // True lock-held time: from taking the lock to leaving the locked block.
            val holdMs = if (lockedNs > 0) ((if (releasedNs > 0) releasedNs else endNs) - lockedNs) / 1_000_000 else 0
            val line = "tx wait=${waitMs}ms hold=${holdMs}ms change=$changeKind result=${result.javaClass.simpleName}"
            if (lockedNs == 0L || waitMs + holdMs >= SLOW_TX_LOG_MS) android.util.Log.i(TIMING_TAG, line)
            else android.util.Log.d(TIMING_TAG, line)
        } catch (_: Throwable) {
            // Timing is diagnostic only; it never changes a transaction's outcome.
        }
    }

    /** A transition produced a state that fails [BurnerCapsState.invalidReason]; nothing written. */
    private class InvalidWrite(reason: String) : IllegalStateException(reason)

    // ------------------------------------------------------------------------- pure transitions

    /**
     * The state a write should persist: a v2.4.0 ledger is adopted (fresh [generation], `active`)
     * on its first write, keeping every total and hold. Legacy holds keep `signed == null`, so
     * they can never be marked and still count. Only for a record whose key file is present: the
     * caller checks that ([CapEnforcer], BAT-1790).
     */
    internal fun adopt(s: BurnerCapsState): BurnerCapsState =
        if (s.isLegacy) s.copy(generation = newGeneration(), lifecycle = BurnerCapsState.Lifecycle.ACTIVE) else s

    /**
     * BAT-1735 §D (C4): roll the UTC-day spend window FORWARD only.
     *
     * The window is `windowStartMs` (a UTC midnight). When [nowMs]'s UTC day is LATER than the
     * stored window, the spend totals reset to "0" and the window moves to that day. Otherwise —
     * the same day, OR an earlier day because the clock was set back or `now` was sampled
     * before a newer write landed — the stored window and its totals are KEPT. (v2.4.0 reset on
     * ANY mismatch, so setting the clock back one day zeroed today's spend.)
     *
     * Pending reservations are never touched here: a hold counts in every window it spans.
     * The first write of a fresh ledger (`windowStartMs == 0`) also lands in the "later" case.
     *
     * Pure: used both inside write transitions and by read-only paths (status, the reserve
     * check), so every reader agrees on today's total.
     */
    internal fun rolloverIfNeeded(current: BurnerCapsState, nowMs: Long): BurnerCapsState {
        val day = floorUtcDay(nowMs)
        return if (day > current.windowStartMs) {
            current.copy(windowStartMs = day, spentSol = "0", spentUsdc = "0")
        } else {
            current
        }
    }

    /** Pending + committed spend in today's window for the daily cap [name] (".sol" / ".usdc"). */
    internal fun spentInWindow(state: BurnerCapsState, name: String, nowMs: Long): BigInteger {
        val current = rolloverIfNeeded(state, nowMs)
        val isSol = name.endsWith(".sol")
        val isUsdc = name.endsWith(".usdc")
        if (!isSol && !isUsdc) return BigInteger.ZERO
        // Validated on read: every amount here parses.
        val committed = BigInteger(if (isSol) current.spentSol else current.spentUsdc)
        val pendingSum = current.pending
            .filter { (isSol && it.name.endsWith(".sol")) || (isUsdc && it.name.endsWith(".usdc")) }
            .fold(BigInteger.ZERO) { acc, r -> acc + BigInteger(r.atomicAmount) }
        return committed + pendingSum
    }

    /** Moves [reservation] from pending to the spent total of today's window. */
    internal fun applyCommit(state: BurnerCapsState, reservation: PendingReservation, nowMs: Long): BurnerCapsState {
        val current = rolloverIfNeeded(state, nowMs)
        val amount = BigInteger(reservation.atomicAmount)
        val isSol = reservation.name.endsWith(".sol")
        return current.copy(
            pending = current.pending.filterNot { it.id == reservation.id },
            spentSol = if (isSol) (BigInteger(current.spentSol) + amount).toString() else current.spentSol,
            spentUsdc = if (!isSol) (BigInteger(current.spentUsdc) + amount).toString() else current.spentUsdc,
        )
    }

    /** True when [requested] (null = unchanged) is above [current]; see `CapEnforcer.setCapsNoRaise`. */
    internal fun isRaise(requested: String?, current: String): Boolean {
        if (requested == null) return false
        val next = try { BigInteger(requested) } catch (_: Exception) { return true }
        val cur = try { BigInteger(current) } catch (_: Exception) { null }
        if (cur == null || cur.signum() <= 0) return next.signum() > 0
        return next > cur
    }

    companion object {
        const val LOCK_NAME = "burner_caps.lock"

        /** Logcat tag for the ledger lock timings (BAT-1735 device lock-budget gate). */
        const val TIMING_TAG = "BurnerLedger"

        /** A transaction this slow (lock wait + work) is logged at INFO. */
        const val SLOW_TX_LOG_MS = 250L

        /**
         * How long a ledger transaction waits for the lock. Below the 5 s Node bridge timeout
         * for reserve/commit (`wallet/dispatch.js`). The work inside the lock is one verified
         * write; the device measurement gate (contract §5) checks this budget under contention.
         */
        const val LOCK_BUDGET_MS = 2_000L

        /** Floor [ms] to UTC midnight (00:00:00.000) of the same day. */
        fun floorUtcDay(ms: Long): Long = Math.floorDiv(ms, BurnerCapsState.WINDOW_MS) * BurnerCapsState.WINDOW_MS

        /** The next UTC midnight strictly after [ms]. */
        fun nextUtcMidnight(ms: Long): Long = floorUtcDay(ms) + BurnerCapsState.WINDOW_MS

        fun newGeneration(): String = UUID.randomUUID().toString()

        /** Test seam: runs right before a write or delete inside the lock (null = delete). */
        @Volatile
        internal var beforeWriteForTest: ((BurnerCapsState?) -> Unit)? = null

        private fun onMainLooper(): Boolean = try {
            val main = android.os.Looper.getMainLooper()
            main != null && main.thread === Thread.currentThread()
        } catch (_: Throwable) {
            false
        }
    }
}
