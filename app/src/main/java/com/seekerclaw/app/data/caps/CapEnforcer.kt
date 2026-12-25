package com.seekerclaw.app.data.caps

import android.content.Context
import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.ReservationLedger.Change
import com.seekerclaw.app.data.caps.ReservationLedger.Read
import com.seekerclaw.app.data.caps.ReservationLedger.Step
import com.seekerclaw.app.data.caps.ReservationLedger.TxResult
import com.seekerclaw.app.data.wallet.EncryptedPrefsKeyVault
import com.seekerclaw.app.data.wallet.KeyFileState
import com.seekerclaw.app.util.CrossProcessStore
import java.math.BigInteger
import java.util.UUID

/**
 * CapEnforcer — the burner cap state machine (BAT-582), over the cross-process ledger
 * transaction (BAT-1735).
 *
 * **Architecture:**
 *   - Every ledger write, in either process, is one [ReservationLedger.transaction]: the
 *     cross-process lock, a validated read, the transition, a verified write. There is no other
 *     writer. Node only reads (`/burner/status`).
 *   - All bridge endpoints `/burner/reserve`, `/burner/sign-*`, `/burner/commit`,
 *     `/burner/release` and the `:node` sweep go through this class; so do Settings saves.
 *
 * **State machine:**
 *   1. reserve(name, atomicAmount, ttlMs) → reservationId (cap check + append, one transaction)
 *   2. markSigned(id) durably records the reservation as signed BEFORE the KeyVault signs;
 *      handoff(id, generation) re-checks the wallet lifecycle before the bytes leave Kotlin
 *   3a. on success → commit(reservationId): always counts, even past the TTL
 *   3b. on error/timeout → release(reservationId): counts a SIGNED hold, drops an unsigned one
 *   4. the periodic sweep removes reservations past their TTL: signed (or v2.4.0) holds are
 *      counted, unsigned ones dropped
 *
 * **The invariant (BAT-1735 Part 2).** From the moment [markSigned] durably marks a reservation,
 * every state the ledger can be in still counts its amount: as a signed pending hold, or in the
 * day's spent total. Only Kotlin's own record that a reservation never yielded signed bytes
 * (`signed == false`) lets it leave without being counted. Node's reason never can.
 *
 * Every failure is typed (`ledger_busy`, `ledger_unreadable`, `storage_failure`, …): nothing is
 * reported as done unless the write is confirmed.
 *
 * Cap math is BigInteger (atomic units: lamports / USDC microunits).
 *
 * **Singleton scope.** One instance per process owns the ledger lock. Use [CapEnforcer.get].
 */
class CapEnforcer internal constructor(
    private val ledger: ReservationLedger,
    private val clock: () -> Long = { System.currentTimeMillis() },
    /** Whether the burner key file exists (lstat only, no decrypt). Default: no key. */
    private val keyFileState: () -> KeyFileState = { KeyFileState.ABSENT },
) {

    /** Stable reason codes (mirrored in DIAGNOSTICS.md and the bridge error vocabulary). */
    object Reasons {
        const val BURNER_NOT_CONFIGURED = "burner_not_configured"
        const val OVER_PER_TX_CAP = "over_per_tx_cap"
        const val OVER_DAILY_CAP = "over_daily_cap"
        const val INVALID_AMOUNT = "invalid_amount"
        const val LEDGER_UNREADABLE = "ledger_unreadable"
        const val LEDGER_UNAVAILABLE = "ledger_unavailable"
        const val LIFECYCLE_INCOMPLETE = "lifecycle_incomplete"
        const val RECORD_MISSING = "record_missing"
        const val RECOVERY_HOLD = "recovery_hold"
        const val RETIRED = "retired"
        const val LEDGER_BUSY = "ledger_busy"
        const val STORAGE_FAILURE = "storage_failure"
        const val MAIN_THREAD = "ledger_main_thread"
    }

    /** `/burner/status` `ledger` values (BAT-1735 §2). Only [OK] and [RETIRED] allow routing. */
    object LedgerStatus {
        const val OK = "ok"
        const val UNREADABLE = "unreadable"
        const val LIFECYCLE_INCOMPLETE = "lifecycle_incomplete"
        const val RECORD_MISSING = "record_missing"
        const val RECOVERY_HOLD = "recovery_hold"
        const val RETIRED = "retired"
        const val UNAVAILABLE = "unavailable"
    }

    sealed class ReserveResult {
        data class Ok(val reservationId: String) : ReserveResult()
        data class Rejected(val reason: String) : ReserveResult()
    }

    /**
     * Read-only classification of a reservation (no lock). The signing and commit paths decide
     * inside a transaction instead; this stays for diagnostics and tests.
     */
    sealed class LookupResult {
        object NotFound : LookupResult()
        object Expired : LookupResult()
        object NotPending : LookupResult()
        data class Pending(val name: String, val atomicAmount: BigInteger) : LookupResult()
    }

    sealed class MarkResult {
        /** Durably marked signed under [generation]; the caller may sign. */
        data class Marked(val generation: String) : MarkResult()
        object NotFound : MarkResult()
        object NotPending : MarkResult()
        object Expired : MarkResult()

        /** Already signed once (or a v2.4.0 hold): one reservation signs one transaction. */
        object AlreadySigned : MarkResult()

        /** The wallet was wiped, replaced, or is mid-lifecycle: this reservation can't sign. */
        object WalletReset : MarkResult()

        /** [code] is `ledger_busy`, `ledger_unreadable` or `storage_failure`. No bytes. */
        data class Failed(val code: String) : MarkResult()
    }

    sealed class HandoffResult {
        object Ok : HandoffResult()
        object WalletReset : HandoffResult()
        object Expired : HandoffResult()
        data class Failed(val code: String) : HandoffResult()
    }

    sealed class CommitResult {
        /** Counted into today's spent total (also when the hold was past its TTL). */
        object Committed : CommitResult()

        /** This process already counted it (commit, counted release or sweep): idempotent ok. */
        object AlreadyDisposed : CommitResult()

        /** Not in the ledger and not counted by this process. Accounting unknown. */
        object NotFound : CommitResult()

        /** This process's sweep dropped it as an unsigned hold. */
        object Expired : CommitResult()
        data class Failed(val code: String) : CommitResult()
    }

    sealed class ReleaseResult {
        /** Removed. [counted] = true when the hold was signed and its amount went into spent. */
        data class Released(val counted: Boolean) : ReleaseResult()

        /**
         * Nothing pending under that id. [counted] is what this process recorded when it disposed
         * of it, or null when it has no record (after a restart, or an id it never saw): the
         * accounting is then unconfirmed, never reported as "not counted".
         */
        data class Gone(val counted: Boolean?) : ReleaseResult()
        data class Failed(val code: String) : ReleaseResult()
    }

    sealed class SweepResult {
        /** [counted] are the expired signed (or v2.4.0) holds this sweep moved into spent. */
        data class Swept(val removed: Int, val counted: List<PendingReservation> = emptyList()) : SweepResult()

        /** Nothing to do: no ledger, or a lifecycle state in which the sweep stays out. */
        data class Skipped(val why: String) : SweepResult()
        data class Failed(val code: String) : SweepResult()
    }

    sealed class CapsResult {
        object Saved : CapsResult()

        /** A value did not parse as a non-negative integer. Nothing written. */
        object Invalid : CapsResult()

        /** Refused by the ledger state; [reason] is a [Reasons] code. Nothing written. */
        data class Refused(val reason: String) : CapsResult()

        /** BAT-1409 P1-I: a bridge write that would raise these caps. Nothing written. */
        data class Raised(val fields: List<String>) : CapsResult()

        /** [code] is `ledger_busy` or `storage_failure`. */
        data class Failed(val code: String) : CapsResult()
    }

    // ------------------------------------------------------------------ disposed-id ring

    /**
     * How a reservation left the ledger.
     * [COUNTED]: its amount went into spent (commit, a signed release, or the sweep).
     * [RELEASED]: dropped by a release (never signed, or zero amount).
     * [SWEPT]: dropped by the sweep (never signed, or zero amount).
     */
    private enum class Disposal { COUNTED, RELEASED, SWEPT }

    /**
     * In-memory ring of reservation ids this process disposed of (counted or dropped) with a
     * CONFIRMED write, never for an id it did not find. Lets a replay answer truthfully instead
     * of "not found" (a late commit of a dropped id must not read as the idempotent success).
     * Bounded FIFO, [DISPOSED_RING_MAX]. Not persisted: after a restart an old id is unknown, and
     * its accounting is reported as unconfirmed (BAT-1735 §E).
     */
    private val disposedIds: java.util.LinkedHashMap<String, Disposal> = java.util.LinkedHashMap()

    private fun rememberDisposed(reservationId: String, how: Disposal) {
        synchronized(disposedIds) {
            disposedIds.remove(reservationId)
            disposedIds[reservationId] = how
            while (disposedIds.size > DISPOSED_RING_MAX) {
                val oldest = disposedIds.keys.iterator()
                if (oldest.hasNext()) {
                    oldest.next()
                    oldest.remove()
                } else break
            }
        }
    }

    private fun wasDisposed(reservationId: String): Boolean =
        synchronized(disposedIds) { disposedIds.containsKey(reservationId) }

    private fun disposalOf(reservationId: String): Disposal? =
        synchronized(disposedIds) { disposedIds[reservationId] }

    private fun <R> failCode(r: TxResult<R>): String = when (r) {
        is TxResult.NotAcquired -> Reasons.LEDGER_BUSY
        TxResult.MainThread -> Reasons.MAIN_THREAD
        else -> Reasons.STORAGE_FAILURE
    }

    /**
     * Why this ledger refuses a spend or a caps save, or null when it is a usable burner record.
     * Runs under the ledger lock: every import and wipe changes the record there before it touches
     * the key, so the key file can't come or go through the app while a v2.4.0 record is read.
     */
    private fun refusalFor(read: Read): String? = when (read) {
        is Read.Unreadable -> Reasons.LEDGER_UNREADABLE
        Read.Absent -> when (keyFileState()) {
            KeyFileState.ABSENT -> Reasons.BURNER_NOT_CONFIGURED
            KeyFileState.PRESENT -> Reasons.RECORD_MISSING
            KeyFileState.UNKNOWN -> Reasons.LEDGER_UNAVAILABLE
        }
        is Read.Present -> when (read.state.lifecycle) {
            // BAT-1790: v2.4.0 and older could leave a record on a phone with no burner. A write
            // would adopt it as `active` with no key, which stops every spend for good.
            null -> when (keyFileState()) {
                KeyFileState.PRESENT -> null
                KeyFileState.ABSENT ->
                    if (read.state.isOldFormat) Reasons.BURNER_NOT_CONFIGURED else Reasons.LEDGER_UNAVAILABLE
                KeyFileState.UNKNOWN -> Reasons.LEDGER_UNAVAILABLE
            }
            Lifecycle.ACTIVE -> null
            Lifecycle.RETIRED -> Reasons.BURNER_NOT_CONFIGURED
            else -> Reasons.LIFECYCLE_INCOMPLETE
        }
    }

    /** BAT-1790: a v2.4.0 record whose burner key file is not confirmed present. */
    private fun isKeylessLegacy(s: BurnerCapsState): Boolean =
        s.isLegacy && keyFileState() != KeyFileState.PRESENT

    /**
     * BAT-1790: the state a commit or release writes. A v2.4.0 record without its key keeps its old
     * shape: the hold is still accounted for exactly once, and no `active` record without a key is
     * ever created.
     */
    private fun adoptIfKeyPresent(s: BurnerCapsState): BurnerCapsState =
        if (isKeylessLegacy(s)) s else ledger.adopt(s)

    // ------------------------------------------------------------------ reserve

    /**
     * Atomic check+reserve in one ledger transaction, so two reservations (in either process)
     * cannot both pass the under-cap check. Default TTL is 60 s.
     *
     * Stable rejection reasons (mirrored in DIAGNOSTICS.md): the [Reasons] codes.
     */
    suspend fun reserve(
        name: String,
        atomicAmount: BigInteger,
        ttlMs: Long = 60_000L,
    ): ReserveResult {
        // Zero-amount reservations are valid for cancel flows (Jupiter trigger/DCA cancel): they
        // are ownership-gated, not principal-gated, so they skip the cap math but still need a
        // configured burner. Negative amounts are rejected.
        if (atomicAmount < BigInteger.ZERO) return ReserveResult.Rejected(Reasons.INVALID_AMOUNT)
        val tx = ledger.transaction(clock) { read, now ->
            refusalFor(read)?.let { return@transaction Step(Change.None, ReserveResult.Rejected(it)) }
            val state = ledger.adopt((read as Read.Present).state)
            reserveStep(state, name, atomicAmount, ttlMs, now)
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            else -> ReserveResult.Rejected(failCode(tx))
        }
    }

    private fun reserveStep(
        state: BurnerCapsState,
        name: String,
        atomicAmount: BigInteger,
        ttlMs: Long,
        now: Long,
    ): Step<ReserveResult> {
        fun reject(reason: String) = Step<ReserveResult>(Change.None, ReserveResult.Rejected(reason))
        // "0" (unset) means the burner can't spend this asset.
        val perTxCap = perTxCapFor(state, name)
        if (perTxCap == null || perTxCap.signum() == 0) return reject(Reasons.BURNER_NOT_CONFIGURED)
        if (atomicAmount.signum() > 0) {
            if (state.spendBlockedUntilMs > now) return reject(Reasons.RECOVERY_HOLD)
            if (atomicAmount > perTxCap) return reject(Reasons.OVER_PER_TX_CAP)
            // A per-tx cap alone is not a meaningful bound: no daily cap = not configured.
            val dailyCap = dailyCapFor(state, name)
            if (dailyCap == null || dailyCap.signum() == 0) return reject(Reasons.BURNER_NOT_CONFIGURED)
            val dailyName = toDailyCapName(name)
            if (dailyName != null && ledger.spentInWindow(state, dailyName, now) + atomicAmount > dailyCap) {
                return reject(Reasons.OVER_DAILY_CAP)
            }
        }
        return appendReservation(state, name, atomicAmount, ttlMs, now)
    }

    private fun appendReservation(
        state: BurnerCapsState,
        name: String,
        atomicAmount: BigInteger,
        ttlMs: Long,
        now: Long,
    ): Step<ReserveResult> {
        val reservationId = UUID.randomUUID().toString()
        val rolled = ledger.rolloverIfNeeded(state, now)
        val next = rolled.copy(
            pending = rolled.pending + PendingReservation(
                id = reservationId,
                name = name,
                atomicAmount = atomicAmount.toString(),
                createdAtMs = now,
                expiresAtMs = now + ttlMs,
                signed = false,
                generation = rolled.generation,
            ),
        )
        return Step(Change.Write(next), ReserveResult.Ok(reservationId))
    }

    // ------------------------------------------------------------------ sign fences

    /**
     * BAT-1735 §2.1 / v2.2 §1: durably mark a live, unsigned reservation signed, BEFORE any key
     * is loaded. Only [MarkResult.Marked] lets the caller sign. On an unconfirmed write the mark
     * may be on disk; one verified unmark is attempted (Kotlin produced no bytes), and if that
     * also fails the hold stays signed — a safe over-count.
     */
    suspend fun markSigned(reservationId: String): MarkResult {
        val tx = ledger.transaction(clock) { read, now ->
            val result: MarkResult = when (read) {
                is Read.Unreadable -> MarkResult.Failed(Reasons.LEDGER_UNREADABLE)
                Read.Absent -> if (wasDisposed(reservationId)) MarkResult.NotPending else MarkResult.NotFound
                is Read.Present -> {
                    val s = read.state
                    val entry = s.pending.firstOrNull { it.id == reservationId }
                    when {
                        entry == null -> if (wasDisposed(reservationId)) MarkResult.NotPending else MarkResult.NotFound
                        entry.signed != false -> MarkResult.AlreadySigned
                        s.lifecycle != Lifecycle.ACTIVE || entry.generation != s.generation -> MarkResult.WalletReset
                        entry.expiresAtMs <= now -> MarkResult.Expired
                        else -> MarkResult.Marked(s.generation!!)
                    }
                }
            }
            if (result is MarkResult.Marked) {
                val s = (read as Read.Present).state
                Step(
                    Change.Write(s.copy(pending = s.pending.map { if (it.id == reservationId) it.copy(signed = true) else it })),
                    result,
                )
            } else {
                Step(Change.None, result)
            }
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            is TxResult.Unconfirmed -> {
                // The mark may be durable. Kotlin signed nothing, so try once to take it back.
                unmark(reservationId)
                MarkResult.Failed(Reasons.STORAGE_FAILURE)
            }
            else -> MarkResult.Failed(failCode(tx))
        }
    }

    /**
     * BAT-1735 §B: after the KeyVault failed to sign, flip a mark back to unsigned — only if the
     * entry is still pending and signed (our exclusive mark). A swept or committed entry is left
     * alone, so this never reverses a count or recreates an entry. Returns true when the ledger
     * is confirmed to hold no signed mark for [reservationId].
     */
    suspend fun unmark(reservationId: String): Boolean {
        val tx = ledger.transaction(clock) { read, _ ->
            val s = (read as? Read.Present)?.state
            val entry = s?.pending?.firstOrNull { it.id == reservationId }
            if (s != null && entry != null && entry.signed == true) {
                Step(Change.Write(s.copy(pending = s.pending.map { if (it.id == reservationId) it.copy(signed = false) else it })), true)
            } else {
                Step(Change.None, entry == null || entry.signed == false)
            }
        }
        return tx is TxResult.Done && tx.value
    }

    /**
     * BAT-1735 v2.2 §1 (Codex G2): the handoff fence, a read-only check under the ledger lock
     * AFTER the KeyVault returned and BEFORE the signed bytes leave Kotlin. Passes only if the
     * wallet is still active under the same generation and the reservation is still pending,
     * signed and unexpired. A pass is the authorization point: a later Wipe cannot retract bytes
     * already handed off. Anything else → the caller zeroes the bytes; the signed hold is kept.
     */
    suspend fun handoff(reservationId: String, generation: String): HandoffResult {
        val tx = ledger.transaction(clock) { read, now ->
            val r: HandoffResult = when (read) {
                is Read.Unreadable -> HandoffResult.Failed(Reasons.LEDGER_UNREADABLE)
                Read.Absent -> HandoffResult.WalletReset
                is Read.Present -> {
                    val s = read.state
                    val entry = s.pending.firstOrNull { it.id == reservationId }
                    when {
                        s.lifecycle != Lifecycle.ACTIVE || s.generation != generation -> HandoffResult.WalletReset
                        entry == null || entry.signed != true || entry.expiresAtMs <= now -> HandoffResult.Expired
                        else -> HandoffResult.Ok
                    }
                }
            }
            Step(Change.None, r)
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            else -> HandoffResult.Failed(failCode(tx))
        }
    }

    // ------------------------------------------------------------------ commit / release / sweep

    /**
     * Move a pending reservation into today's spent total. Idempotent per process.
     *
     * BAT-1735 §2.3: a hold past its TTL that is still pending is COUNTED, not refused. The
     * transaction went out (a Trigger V2 create can take its full 65 s), so its amount counts.
     */
    suspend fun commit(reservationId: String, @Suppress("unused") signature: String? = null): CommitResult {
        // The disposal is recorded under the lock, so a concurrent replay sees AlreadyDisposed.
        val tx = ledger.transaction(clock, onConfirmed = { r: CommitResult ->
            if (r == CommitResult.Committed) rememberDisposed(reservationId, Disposal.COUNTED)
        }) { read, now ->
            when (read) {
                is Read.Unreadable -> Step(Change.None, CommitResult.Failed(Reasons.LEDGER_UNREADABLE))
                Read.Absent -> Step(Change.None, notPendingOr(reservationId, CommitResult.NotFound))
                is Read.Present -> {
                    val entry = read.state.pending.firstOrNull { it.id == reservationId }
                    when {
                        entry == null -> Step(Change.None, notPendingOr(reservationId, CommitResult.NotFound))
                        else -> Step(
                            Change.Write(ledger.applyCommit(adoptIfKeyPresent(read.state), entry, now)),
                            CommitResult.Committed,
                        )
                    }
                }
            }
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            else -> CommitResult.Failed(failCode(tx))
        }
    }

    // An id this process no longer holds: answer from the ring. A replay after a count is the
    // idempotent success; a dropped hold has nothing to commit.
    private fun notPendingOr(reservationId: String, otherwise: CommitResult): CommitResult =
        when (disposalOf(reservationId)) {
            // Already counted here (commit, a signed release, or the sweep): no double count.
            Disposal.COUNTED -> CommitResult.AlreadyDisposed
            // The sweep dropped it as an unsigned hold.
            Disposal.SWEPT -> CommitResult.Expired
            // A release dropped it as an unsigned hold: there is nothing to commit any more.
            Disposal.RELEASED -> CommitResult.NotFound
            null -> otherwise
        }

    /** Whether a hold leaving the ledger must be counted: signed (or v2.4.0) and non-zero. */
    private fun mustCount(entry: PendingReservation): Boolean =
        entry.signed != false && BigInteger(entry.atomicAmount).signum() > 0

    /**
     * BAT-1735 §C (C2): end a pending reservation that did not complete. Kotlin decides from its
     * own record, whatever [reason] Node gives:
     *   - never signed (`signed == false`: Kotlin produced no bytes, or its sign failed and it
     *     unmarked), or a zero amount → dropped, not counted;
     *   - signed, or a v2.4.0 hold (`signed == null`) → COUNTED, exactly as a commit. The bytes
     *     may have landed (a timed-out broadcast, a settle error after the send, Ultra `Failed`).
     * Idempotent: an id with nothing pending answers from the ring ([ReleaseResult.Gone]). For a
     * dropped id the ring answer is "not counted"; [commit] of the same id is refused instead
     * (NotFound / Expired): a commit of a hold that never signed is an anomaly, not a replay.
     */
    suspend fun release(reservationId: String, @Suppress("unused") reason: String): ReleaseResult {
        val tx = ledger.transaction(clock, onConfirmed = { r: ReleaseResult ->
            if (r is ReleaseResult.Released) {
                rememberDisposed(reservationId, if (r.counted) Disposal.COUNTED else Disposal.RELEASED)
            }
        }) { read, now ->
            when (read) {
                is Read.Unreadable -> Step(Change.None, ReleaseResult.Failed(Reasons.LEDGER_UNREADABLE))
                Read.Absent -> Step(Change.None, goneFor(reservationId))
                is Read.Present -> {
                    val s = read.state
                    val entry = s.pending.firstOrNull { it.id == reservationId }
                    when {
                        entry == null -> Step(Change.None, goneFor(reservationId))
                        mustCount(entry) -> Step(
                            Change.Write(ledger.applyCommit(adoptIfKeyPresent(s), entry, now)),
                            ReleaseResult.Released(counted = true),
                        )
                        else -> Step(
                            Change.Write(adoptIfKeyPresent(s).copy(pending = s.pending.filterNot { it.id == reservationId })),
                            ReleaseResult.Released(counted = false),
                        )
                    }
                }
            }
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            else -> ReleaseResult.Failed(failCode(tx))
        }
    }

    // What this process recorded for an id it no longer holds; null = unknown (unconfirmed).
    private fun goneFor(reservationId: String): ReleaseResult.Gone = when (disposalOf(reservationId)) {
        Disposal.COUNTED -> ReleaseResult.Gone(counted = true)
        Disposal.RELEASED, Disposal.SWEPT -> ReleaseResult.Gone(counted = false)
        null -> ReleaseResult.Gone(counted = null)
    }

    /**
     * Remove reservations past their TTL (the service runs this every 30 s). BAT-1735 §2.2: an
     * expired SIGNED (or v2.4.0) hold is counted into the current window, exactly as a commit. Its
     * commit or release never arrived (Node died, or the call failed), and the bytes may have
     * landed. An unsigned or zero-amount hold is dropped: it never yielded a signature. A sweep
     * with nothing to remove writes nothing. It stays out of a ledger in a lifecycle state (wipe
     * or import in progress, retired): recovery is Settings-only, and those holds keep counting.
     * It also stays out of a v2.4.0 record whose key is not confirmed present (BAT-1790): the
     * record and its holds are kept as they are, for a later import to carry over.
     */
    suspend fun sweepStale(): SweepResult {
        var countedIds: List<String> = emptyList()
        var droppedIds: List<String> = emptyList()
        val tx = ledger.transaction(clock, onConfirmed = { r: SweepResult ->
            if (r is SweepResult.Swept) {
                countedIds.forEach { rememberDisposed(it, Disposal.COUNTED) }
                droppedIds.forEach { rememberDisposed(it, Disposal.SWEPT) }
            }
        }) { read, now ->
            when (read) {
                // Recovery is Settings-only (status reports `unreadable`); a WARN every 30 s
                // would only flood the log.
                is Read.Unreadable -> Step(Change.None, SweepResult.Skipped("ledger unreadable"))
                Read.Absent -> Step(Change.None, SweepResult.Skipped("no ledger"))
                is Read.Present -> {
                    val s = read.state
                    if (!s.isActiveOrLegacy) {
                        Step(Change.None, SweepResult.Skipped("lifecycle ${s.lifecycle}"))
                    } else if (isKeylessLegacy(s)) {
                        Step(Change.None, SweepResult.Skipped("old record without a key"))
                    } else {
                        val stale = s.pending.filter { it.expiresAtMs <= now }
                        val (toCount, toDrop) = stale.partition { mustCount(it) }
                        countedIds = toCount.map { it.id }
                        droppedIds = toDrop.map { it.id }
                        if (stale.isEmpty()) {
                            Step(Change.None, SweepResult.Swept(0))
                        } else {
                            val dropIds = droppedIds.toHashSet()
                            var next = ledger.adopt(s).copy(pending = s.pending.filterNot { it.id in dropIds })
                            for (entry in toCount) next = ledger.applyCommit(next, entry, now)
                            Step(Change.Write(next), SweepResult.Swept(stale.size, toCount))
                        }
                    }
                }
            }
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            else -> SweepResult.Failed(failCode(tx))
        }
    }

    // ------------------------------------------------------------------ caps

    /**
     * Settings caps save. Takes effect for the next reserve. Null leaves a field unchanged.
     * Refused unless the ledger is a valid active record: a first import creates the record,
     * so a missing ledger here means it was lost (record_missing) or there is no burner. A v2.4.0
     * record with no key is no burner either (BAT-1790).
     * A recovery hold ([BurnerCapsState.spendBlockedUntilMs]) survives a caps save.
     */
    suspend fun setCaps(
        capPerTxSol: String? = null,
        capPerTxUsdc: String? = null,
        capDailySol: String? = null,
        capDailyUsdc: String? = null,
    ): CapsResult = writeCaps(capPerTxSol, capPerTxUsdc, capDailySol, capDailyUsdc, noRaise = false)

    /**
     * BAT-1409 P1-I — the bridge-only cap write: lowering or keeping caps applies; any raising
     * field rejects the whole request ([CapsResult.Raised]), compared inside the transaction on
     * the current value. Settings keeps [setCaps].
     */
    suspend fun setCapsNoRaise(
        capPerTxSol: String? = null,
        capPerTxUsdc: String? = null,
        capDailySol: String? = null,
        capDailyUsdc: String? = null,
    ): CapsResult = writeCaps(capPerTxSol, capPerTxUsdc, capDailySol, capDailyUsdc, noRaise = true)

    private fun writeCaps(
        capPerTxSol: String?,
        capPerTxUsdc: String?,
        capDailySol: String?,
        capDailyUsdc: String?,
        noRaise: Boolean,
    ): CapsResult {
        val supplied = listOfNotNull(capPerTxSol, capPerTxUsdc, capDailySol, capDailyUsdc)
        for (v in supplied) {
            val ok = v.isNotEmpty() && v.all { it in '0'..'9' } && v.length <= 78
            if (!ok) return CapsResult.Invalid
        }
        // Canonical form ("007" → "7") so the stored value always validates.
        fun canon(v: String?) = v?.let { BigInteger(it).toString() }
        val pts = canon(capPerTxSol)
        val ptu = canon(capPerTxUsdc)
        val ds = canon(capDailySol)
        val du = canon(capDailyUsdc)
        val tx = ledger.transaction(clock) { read, _ ->
            refusalFor(read)?.let { return@transaction Step(Change.None, CapsResult.Refused(it)) }
            val s = (read as Read.Present).state
            if (noRaise) {
                val raised = mutableListOf<String>()
                if (ledger.isRaise(pts, s.capPerTxSol)) raised += "capPerTxSol"
                if (ledger.isRaise(ptu, s.capPerTxUsdc)) raised += "capPerTxUsdc"
                if (ledger.isRaise(ds, s.capDailySol)) raised += "capDailySol"
                if (ledger.isRaise(du, s.capDailyUsdc)) raised += "capDailyUsdc"
                if (raised.isNotEmpty()) return@transaction Step(Change.None, CapsResult.Raised(raised))
            }
            val next = s.copy(
                capPerTxSol = pts ?: s.capPerTxSol,
                capPerTxUsdc = ptu ?: s.capPerTxUsdc,
                capDailySol = ds ?: s.capDailySol,
                capDailyUsdc = du ?: s.capDailyUsdc,
            )
            // An unchanged save keeps the record as is (a legacy ledger is not adopted for nothing),
            // but it is still re-written and verified (confirm = true): an identical retry after an
            // unconfirmed save must confirm durability before it reports Saved.
            Step(Change.Write(if (next == s) s else ledger.adopt(next), confirm = true), CapsResult.Saved)
        }
        return when (tx) {
            is TxResult.Done -> tx.value
            else -> CapsResult.Failed(failCode(tx))
        }
    }

    // ------------------------------------------------------------------ reads

    /**
     * Read-only lookup (no lock, one file read). Kept for diagnostics and tests; the sign and
     * commit paths decide inside a transaction.
     */
    fun lookupReservation(reservationId: String): LookupResult {
        val s = (ledger.readValidated() as? Read.Present)?.state
        val pending = s?.pending?.firstOrNull { it.id == reservationId }
        if (pending != null) {
            return if (pending.expiresAtMs <= clock()) LookupResult.Expired
            else LookupResult.Pending(pending.name, BigInteger(pending.atomicAmount))
        }
        return if (wasDisposed(reservationId)) LookupResult.NotPending else LookupResult.NotFound
    }

    data class CapStatus(
        val capPerTxSol: String,
        val capPerTxUsdc: String,
        val capDailySol: String,
        val capDailyUsdc: String,
        val spentTodaySol: String,
        val spentTodayUsdc: String,
        /** One of [LedgerStatus]. */
        val ledger: String = LedgerStatus.OK,
        /** Set when [ledger] is [LedgerStatus.RECOVERY_HOLD]: when burner spending resumes. */
        val spendBlockedUntilMs: Long = 0L,
        /** The raw lifecycle (null = v2.4.0 ledger or none), for the Settings screen mode. */
        val lifecycle: String? = null,
        val retiredPubkey: String? = null,
        /** True when a ledger file exists (valid or not). */
        val recordPresent: Boolean = false,
        /** The record's generation (null when none), to detect a status read that spans a change. */
        val generation: String? = null,
        /**
         * BAT-1790: set when this is "no burner" although a record exists: a v2.4.0 record with no
         * key. It holds the exact record, which has no generation to tell two of them apart.
         */
        val leftoverRecord: BurnerCapsState? = null,
    ) {
        /**
         * Whether [other] saw the same record in the same state, so a key read made between the two
         * belongs to it. Anything else must stop, never be combined into "no burner" (Codex G3).
         */
        fun sameRecordAs(other: CapStatus): Boolean =
            ledger == other.ledger &&
                lifecycle == other.lifecycle &&
                recordPresent == other.recordPresent &&
                generation == other.generation &&
                leftoverRecord == other.leftoverRecord
    }

    /** The burner key file's presence right now (an lstat; never decrypts). */
    internal fun keyFileStateNow(): KeyFileState = keyFileState()

    /**
     * Status for `/burner/status` and the Settings screen. Validated reads, no lock, never
     * throws. `ledger` is checked by Node BEFORE `configured` (BAT-1735 §2): only `ok` and
     * `retired` may route; every other value stops a burner spend without switching wallets.
     *
     * BAT-1790: a v2.4.0 record ([BurnerCapsState.isOldFormat]) whose key file is confirmed absent
     * is "no burner", like no record at all: v2.4.0 and older could write caps without a key. The
     * record is read again after the key, and only the same record gives this answer. It reports
     * zero caps, which is what an import over it starts with.
     */
    fun status(): CapStatus {
        val now = clock()
        return try {
            val read = ledger.readValidated()
            when (read) {
                is Read.Unreadable -> zeroStatus(LedgerStatus.UNREADABLE, recordPresent = true)
                Read.Absent -> when (keyFileState()) {
                    KeyFileState.ABSENT -> zeroStatus(LedgerStatus.OK, recordPresent = false)
                    KeyFileState.PRESENT -> zeroStatus(LedgerStatus.RECORD_MISSING, recordPresent = false)
                    KeyFileState.UNKNOWN -> zeroStatus(LedgerStatus.UNAVAILABLE, recordPresent = false)
                }
                is Read.Present -> {
                    val s = read.state
                    val key = keyFileState()
                    if (key == KeyFileState.ABSENT && s.isOldFormat) {
                        return if (ledger.readValidated() == read) {
                            zeroStatus(LedgerStatus.OK, recordPresent = true).copy(leftoverRecord = s)
                        } else {
                            zeroStatus(LedgerStatus.UNAVAILABLE, recordPresent = true)
                        }
                    }
                    val rolled = ledger.rolloverIfNeeded(s, now)
                    val ledgerStatus = when (s.lifecycle) {
                        Lifecycle.IMPORTING, Lifecycle.WIPING -> LedgerStatus.LIFECYCLE_INCOMPLETE
                        Lifecycle.RETIRED -> LedgerStatus.RETIRED
                        // Codex G3: an active record whose key is absent or can't be checked is an
                        // inconsistent wallet, not a confirmed "no burner" (import and wipe both
                        // change the lifecycle before touching the key, so this is never a
                        // legitimate transient). So is a v2.4.0 record whose key can't be checked.
                        // Report it as unavailable; Settings offers Wipe.
                        else -> when {
                            key != KeyFileState.PRESENT -> LedgerStatus.UNAVAILABLE
                            s.spendBlockedUntilMs > now -> LedgerStatus.RECOVERY_HOLD
                            else -> LedgerStatus.OK
                        }
                    }
                    CapStatus(
                        capPerTxSol = rolled.capPerTxSol,
                        capPerTxUsdc = rolled.capPerTxUsdc,
                        capDailySol = rolled.capDailySol,
                        capDailyUsdc = rolled.capDailyUsdc,
                        spentTodaySol = ledger.spentInWindow(s, "burner.daily.sol", now).toString(),
                        spentTodayUsdc = ledger.spentInWindow(s, "burner.daily.usdc", now).toString(),
                        ledger = ledgerStatus,
                        spendBlockedUntilMs = if (ledgerStatus == LedgerStatus.RECOVERY_HOLD) s.spendBlockedUntilMs else 0L,
                        lifecycle = s.lifecycle,
                        retiredPubkey = s.retiredPubkey,
                        recordPresent = true,
                        generation = s.generation,
                    )
                }
            }
        } catch (e: Exception) {
            // Never "no burner": an unclassifiable read stops spends (Codex G3).
            zeroStatus(LedgerStatus.UNAVAILABLE, recordPresent = false)
        }
    }

    private fun zeroStatus(ledgerStatus: String, recordPresent: Boolean) = CapStatus(
        capPerTxSol = "0",
        capPerTxUsdc = "0",
        capDailySol = "0",
        capDailyUsdc = "0",
        spentTodaySol = "0",
        spentTodayUsdc = "0",
        ledger = ledgerStatus,
        recordPresent = recordPresent,
    )

    // ------------------------------------------------------------------ helpers

    private fun perTxCapFor(state: BurnerCapsState, name: String): BigInteger? = when {
        name.contains("pertx") || name.contains("daily") -> when {
            name.endsWith(".sol") -> BigInteger(state.capPerTxSol)
            name.endsWith(".usdc") -> BigInteger(state.capPerTxUsdc)
            else -> null
        }
        else -> null
    }

    private fun dailyCapFor(state: BurnerCapsState, name: String): BigInteger? = when {
        name.endsWith(".sol") -> BigInteger(state.capDailySol)
        name.endsWith(".usdc") -> BigInteger(state.capDailyUsdc)
        else -> null
    }

    private fun toDailyCapName(name: String): String? = when {
        // burner.pertx.sol → burner.daily.sol (the daily window is always checked)
        name.endsWith(".sol") -> "burner.daily.sol"
        name.endsWith(".usdc") -> "burner.daily.usdc"
        else -> null
    }

    /** The ledger this enforcer writes through (the wallet lifecycle shares it and its lock). */
    internal val ledgerForLifecycle: ReservationLedger get() = ledger

    companion object {
        /** Cap on the in-memory disposed-id ring (FIFO). */
        private const val DISPOSED_RING_MAX = 1024

        @Volatile
        private var instance: CapEnforcer? = null

        /** The canonical CapEnforcer for this process: it owns the process's ledger lock. */
        fun get(context: Context): CapEnforcer {
            val existing = instance
            if (existing != null) return existing
            return synchronized(this) {
                val again = instance
                if (again != null) return@synchronized again
                val app = context.applicationContext
                val store = CrossProcessStore(
                    context = app,
                    fileName = BurnerCapsState.FILE_NAME,
                    serializer = BurnerCapsState.serializer(),
                    initial = BurnerCapsState(),
                )
                val enforcer = CapEnforcer(
                    ledger = ReservationLedger(store),
                    keyFileState = { EncryptedPrefsKeyVault.keyFileStateAt(app.filesDir, BURNER_KEY_ID) },
                )
                instance = enforcer
                enforcer
            }
        }

        private const val BURNER_KEY_ID = "burner"

        /** Test seam: drop the singleton so the next test case can rebuild. */
        @androidx.annotation.VisibleForTesting
        internal fun resetForTest() {
            instance = null
        }
    }
}
