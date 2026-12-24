package com.seekerclaw.app.data.wallet

import android.content.Context
import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.caps.ReservationLedger
import com.seekerclaw.app.data.caps.ReservationLedger.Change
import com.seekerclaw.app.data.caps.ReservationLedger.Read
import com.seekerclaw.app.data.caps.ReservationLedger.Step
import com.seekerclaw.app.data.caps.ReservationLedger.TxResult
import com.seekerclaw.app.util.SidecarFileLock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import java.util.Arrays

/**
 * BAT-1735 v2.2 §1 — the burner wallet lifecycle: crash-safe Wipe, Import (first import or
 * replacement), Retire, and starting a new spending record. The ONLY code that changes the key
 * file or the ledger's `lifecycle` / `generation`.
 *
 * ## One fenced operation (Codex G2)
 * Every operation holds the VAULT lock (`burner_key.lock`) from its first lifecycle check
 * through its last key mutation and ledger step. All lifecycle writers take it, so no other
 * lifecycle step can change state between a check and the key write/delete it authorises, and
 * no step of an old sequence can touch a newer key. Each ledger step additionally re-checks
 * `(lifecycle, generation)` from step 1 (compare-and-set). Lock order: vault → ledger.
 * Signing never takes the vault lock; it is fenced by the ledger mark and the handoff check
 * ([CapEnforcer.markSigned], [CapEnforcer.handoff]).
 *
 * ## Sequences
 * - **Wipe** (also "Finish wipe"): 1. ledger → `wiping` (the one write allowed over an
 *   unreadable or missing ledger: a minimal `wiping` record); 2. confirmed key removal
 *   ([KeyVault.wipe] is checked); 3. if still `wiping` under the same generation, delete the
 *   ledger. A failure leaves `wiping`, in which nothing signs.
 * - **Import**: 1. ledger → `importing` with a NEW generation (a first import creates the record
 *   with caps 0; a replacement keeps today's spend and every hold, so swapping keys never grants
 *   a fresh budget; with no readable key to replace, the caps go to 0 in this same write,
 *   BAT-1790); 2. verified key store; 3. if still `importing` under that generation →
 *   `active`. Refused while `wiping`, and for the pubkey of a retired key.
 * - **Retire**: only from `wiping` (key removal could not be confirmed) → `retired`, a terminal
 *   fence that never signs; routing treats it as no burner by the user's choice.
 * - **New spending record** (C3(a)): only over an unreadable ledger, or a missing ledger with a
 *   key present. Caps 0, new generation, `active`, and burner spending blocked until the next UTC
 *   midnight, so corruption never hands out a second full day's budget.
 *
 * Recovery is Settings-only: nothing retries these in the background.
 */
class BurnerWalletLifecycle internal constructor(
    private val ledger: ReservationLedger,
    private val keyVault: KeyVault,
    private val vaultLock: SidecarFileLock,
    private val keyFileState: () -> KeyFileState,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val isMainThread: () -> Boolean = { false },
) {

    sealed class Result {
        object Ok : Result()

        /** Refused by the current state; nothing changed. [reason] is one of [Reasons]. */
        data class Refused(val reason: String) : Result()

        /** A lock was not acquired in time; nothing changed. Try again. */
        object Busy : Result()

        /**
         * A step failed part-way. [stage] says where; the ledger is left in the lifecycle state
         * that step 1 wrote, which the Settings screen offers to finish.
         */
        data class Failed(val stage: String, val code: String) : Result()
    }

    object Reasons {
        const val LEDGER_UNREADABLE = "ledger_unreadable"
        const val RECORD_MISSING = "record_missing"
        const val KEY_STATE_UNKNOWN = "key_state_unknown"
        const val WIPE_INCOMPLETE = "wipe_incomplete"
        const val RETIRED_KEY = "retired_key"
        const val RETIRED_KEY_UNKNOWN = "retired_key_unknown"
        const val NOT_WIPING = "not_wiping"
        const val NOT_RECOVERABLE = "not_recoverable"
        const val CONFLICT = "conflict"
        const val STALE = "stale"
        const val KEY_UNREADABLE = "key_unreadable"
        const val MAIN_THREAD = "main_thread"
    }

    /** Import [expanded64] (zeroed before return, whatever happens) whose pubkey is [pubkey]. */
    fun import(expanded64: ByteArray, pubkey: String): Result = try {
        fenced { importLocked(expanded64, pubkey) }
    } finally {
        Arrays.fill(expanded64, 0.toByte())
    }

    private fun importLocked(expanded64: ByteArray, pubkey: String): Result {
        val gen = ReservationLedger.newGeneration()
        // BAT-1790: whether the burner has a key that decrypts now. The vault lock is held, so no
        // other lifecycle step can change it before the record step below uses it. A commit or a
        // sweep can still adopt a v2.4.0 record in between, so [keptOnImport] doesn't rely on that.
        val hasReadableKey = try {
            runBlocking { keyVault.getPubkey(BURNER_ID) } != null
        } catch (_: Exception) {
            false
        }
        val step1 = ledger.transaction(clock) { read, now ->
            when (read) {
                is Read.Unreadable -> Step(Change.None, Result.Refused(Reasons.LEDGER_UNREADABLE))
                Read.Absent -> when (keyFileState()) {
                    // First import: create the record (caps 0; the user sets them next).
                    KeyFileState.ABSENT -> Step(
                        Change.Write(
                            BurnerCapsState(
                                windowStartMs = ReservationLedger.floorUtcDay(now),
                                generation = gen,
                                lifecycle = Lifecycle.IMPORTING,
                            ),
                        ),
                        Result.Ok,
                    )
                    // A key with no record is not first-time setup: the user must choose a new
                    // record (spending blocked until midnight) or wipe.
                    KeyFileState.PRESENT -> Step(Change.None, Result.Refused(Reasons.RECORD_MISSING))
                    KeyFileState.UNKNOWN -> Step(Change.None, Result.Refused(Reasons.KEY_STATE_UNKNOWN))
                }
                is Read.Present -> {
                    val s = read.state
                    when {
                        s.lifecycle == Lifecycle.WIPING -> Step(Change.None, Result.Refused(Reasons.WIPE_INCOMPLETE))
                        // Checked at ANY lifecycle: an interrupted import of another key leaves
                        // the record `importing` with retiredPubkey kept, and the retired key must
                        // still be refused then.
                        s.retiredPubkey != null && s.retiredPubkey == pubkey ->
                            Step(Change.None, Result.Refused(Reasons.RETIRED_KEY))
                        // A retired key whose identity was never readable could be this very key:
                        // refuse every import until a wipe confirms the old key is gone.
                        s.lifecycle == Lifecycle.RETIRED && s.retiredPubkey == null ->
                            Step(Change.None, Result.Refused(Reasons.RETIRED_KEY_UNKNOWN))
                        // Replacement (or re-import after a crash): keep spent and every hold.
                        else -> when (val kept = keptOnImport(s, hasReadableKey)) {
                            null -> Step(Change.None, Result.Refused(Reasons.KEY_STATE_UNKNOWN))
                            else -> Step(Change.Write(kept.copy(generation = gen, lifecycle = Lifecycle.IMPORTING)), Result.Ok)
                        }
                    }
                }
            }
        }
        unlessOk(step1, "record")?.let { return it }

        beforeKeyMutationForTest?.invoke("import")
        try {
            runBlocking { keyVault.store(BURNER_ID, expanded64) }
        } catch (e: SigningException) {
            return Result.Failed("key", e.code)
        } catch (e: Exception) {
            return Result.Failed("key", "storage_failure")
        }

        // Activate. The `active` rename can land while its directory sync fails (Unconfirmed):
        // re-confirm it once with a verified rewrite, so Settings doesn't report a failed import
        // for a burner that is in fact active. (Spending was never at risk: every later reserve
        // makes its own verified write, so nothing signs on an activation that wasn't persisted.)
        val activate = {
            ledger.transaction(clock) { read, _ ->
                val s = (read as? Read.Present)?.state
                val ours = s != null && s.generation == gen &&
                    (s.lifecycle == Lifecycle.IMPORTING || s.lifecycle == Lifecycle.ACTIVE)
                if (ours) {
                    Step(Change.Write(s!!.copy(lifecycle = Lifecycle.ACTIVE, retiredPubkey = null), confirm = true), Result.Ok)
                } else {
                    Step(Change.None, Result.Refused(Reasons.CONFLICT))
                }
            }
        }
        var step3 = activate()
        if (step3 is TxResult.Unconfirmed) step3 = activate()
        return unlessOk(step3, "activate") ?: Result.Ok
    }

    /**
     * What an import keeps of the record [s] it replaces: today's spend, every hold, and the caps.
     *
     * BAT-1790: the caps are kept only when the key being replaced is there and decrypts. v2.4.0
     * and older took caps from chat with no burner, so without that key they are not known to be
     * limits the user set for a burner, and they must not become live. They go to 0 in the import's
     * first durable write, so an interrupted import can't bring them back either. An `active` record
     * follows the same rule, because it can be a v2.4.0 one that a commit or a sweep has just
     * adopted. In the other states an earlier step already decided. Null when the key file can't be
     * checked: the import is refused and nothing changes.
     */
    private fun keptOnImport(s: BurnerCapsState, hasReadableKey: Boolean): BurnerCapsState? {
        if (!s.isActiveOrLegacy) return s
        val key = keyFileState()
        return when {
            key == KeyFileState.UNKNOWN -> null
            key == KeyFileState.PRESENT && hasReadableKey -> s
            else -> s.copy(capPerTxSol = "0", capPerTxUsdc = "0", capDailySol = "0", capDailyUsdc = "0")
        }
    }

    /**
     * Wipe the burner, or finish an interrupted wipe. [seen] is the record the screen showed when
     * the user tapped (its generation, null when it showed no readable record): if the record
     * changed since — e.g. an import finished before the screen refreshed — the wipe is refused
     * under the vault lock instead of removing a key the user never saw. Null = no check.
     */
    fun wipe(seen: SeenRecord? = null): Result = fenced { wipeLocked(seen) }

    /**
     * The record a screen displayed when the user started an operation: its generation and
     * lifecycle stage (both null when no readable record was shown). Both are compared, because an
     * import keeps one generation while it moves from `importing` to `active` (the key changes in
     * between).
     */
    data class SeenRecord(
        val generation: String?,
        val lifecycle: String?,
        val pubkey: String? = null,
        /** Whether the screen saw a record file at all (an unreadable one counts); null = not checked. */
        val recordPresent: Boolean? = null,
    )

    private fun wipeLocked(seen: SeenRecord? = null): Result {
        // The key's identity is read while the key still decrypts and recorded in the `wiping`
        // record BEFORE the key is overwritten: an overwrite whose unlink then fails leaves a file
        // that no longer decrypts, and a later Retire must still know which pubkey to refuse.
        val identity = try {
            runBlocking { keyVault.getPubkey(BURNER_ID) }
        } catch (_: Exception) {
            null
        }
        var gen = ""
        val step1 = ledger.transaction(clock) { read, _ ->
            val s = (read as? Read.Present)?.state
            // The address the screen showed must be the key this wipe removes (when both are
            // known): an interrupted import can leave the same generation and stage while the key
            // file changed under a screen that read the old key.
            val keyChanged = seen?.pubkey != null && identity != null && seen.pubkey != identity
            if (seen != null && (s?.generation != seen.generation || s?.lifecycle != seen.lifecycle || keyChanged)) {
                return@transaction Step(Change.None, Result.Refused(Reasons.STALE))
            }
            if (s != null && s.lifecycle == Lifecycle.WIPING) {
                // Finish wipe: continue the same sequence. A recorded identity is never replaced
                // by an unknown one.
                gen = s.generation!!
                // Re-confirm the fence durably before touching the key: the first attempt's
                // `wiping` write may have renamed into place without a confirmed directory sync.
                Step(Change.Write(s.copy(retiredPubkey = s.retiredPubkey ?: identity), confirm = true), Result.Ok)
            } else {
                gen = ReservationLedger.newGeneration()
                val next = s?.copy(
                    lifecycle = Lifecycle.WIPING,
                    generation = gen,
                    retiredPubkey = identity ?: s.retiredPubkey,
                )
                    // The only write allowed over an unreadable or missing ledger: an explicit
                    // user reset replaces it with a minimal `wiping` record.
                    ?: BurnerCapsState(lifecycle = Lifecycle.WIPING, generation = gen, retiredPubkey = identity)
                Step(Change.Write(next), Result.Ok)
            }
        }
        unlessOk(step1, "record")?.let { return it }

        beforeKeyMutationForTest?.invoke("wipe")
        try {
            runBlocking { keyVault.wipe(BURNER_ID) }
        } catch (e: SigningException) {
            return Result.Failed("key", e.code)
        } catch (e: Exception) {
            return Result.Failed("key", "wipe_unconfirmed")
        }

        val step3 = ledger.transaction(clock) { read, _ ->
            val s = (read as? Read.Present)?.state
            if (s != null && s.lifecycle == Lifecycle.WIPING && s.generation == gen) {
                Step(Change.Delete, Result.Ok)
            } else {
                Step(Change.None, Result.Refused(Reasons.CONFLICT))
            }
        }
        return unlessOk(step3, "delete") ?: Result.Ok
    }

    /**
     * After a wipe could not confirm key removal: mark the burner `retired`. It never signs
     * again, never starts a ledger for that key, and an import of the same pubkey is refused.
     * Ends when a later wipe confirms removal or a different key is imported.
     */
    fun retire(seen: SeenRecord? = null): Result = fenced {
        val pubkey = try {
            runBlocking { keyVault.getPubkey(BURNER_ID) }
        } catch (_: Exception) {
            null
        }
        val tx = ledger.transaction(clock) { read, _ ->
            val s = (read as? Read.Present)?.state
            // Codex G2: retire only the wipe the user saw (same generation and stage, and the
            // same key when both are known), never a newer one that started since.
            val stale = seen != null && (
                s?.generation != seen.generation || s?.lifecycle != seen.lifecycle ||
                    (seen.pubkey != null && pubkey != null && seen.pubkey != pubkey)
                )
            if (stale) {
                Step(Change.None, Result.Refused(Reasons.STALE))
            } else if (s != null && s.lifecycle == Lifecycle.WIPING) {
                Step(
                    Change.Write(s.copy(lifecycle = Lifecycle.RETIRED, retiredPubkey = pubkey ?: s.retiredPubkey)),
                    Result.Ok,
                )
            } else {
                Step(Change.None, Result.Refused(Reasons.NOT_WIPING))
            }
        }
        unlessOk(tx, "record") ?: Result.Ok
    }

    /**
     * C3(a) — "Reset spending record" over an unreadable ledger, or "Start a new spending record"
     * when the ledger is missing but a key is present. Writes caps 0, a new generation, `active`,
     * and blocks burner spending until the next UTC midnight (a caps save keeps the hold).
     */
    fun startNewRecord(seen: SeenRecord? = null): Result = fenced {
        // Codex G2: the new record is tied to the key the user saw. Read the key's identity under
        // the vault lock; if the screen couldn't show it, or it changed, refuse rather than
        // silently starting a record for whatever key is there now.
        val identity = try {
            runBlocking { keyVault.getPubkey(BURNER_ID) }
        } catch (_: Exception) {
            null
        }
        val tx = ledger.transaction(clock) { read, now ->
            val allowed = when (read) {
                is Read.Unreadable -> true
                Read.Absent -> keyFileState() == KeyFileState.PRESENT
                is Read.Present -> false
            }
            val sawRecord = read !is Read.Absent
            if (!allowed) {
                Step(Change.None, Result.Refused(Reasons.NOT_RECOVERABLE))
            } else if (seen != null && seen.recordPresent != null && seen.recordPresent != sawRecord) {
                Step(Change.None, Result.Refused(Reasons.STALE))
            } else if (seen != null && (seen.pubkey == null || identity == null)) {
                Step(Change.None, Result.Refused(Reasons.KEY_UNREADABLE))
            } else if (seen != null && seen.pubkey != identity) {
                Step(Change.None, Result.Refused(Reasons.STALE))
            } else {
                Step(
                    Change.Write(
                        BurnerCapsState(
                            windowStartMs = ReservationLedger.floorUtcDay(now),
                            generation = ReservationLedger.newGeneration(),
                            lifecycle = Lifecycle.ACTIVE,
                            spendBlockedUntilMs = ReservationLedger.nextUtcMidnight(now),
                        ),
                    ),
                    Result.Ok,
                )
            }
        }
        unlessOk(tx, "record") ?: Result.Ok
    }

    // ------------------------------------------------------------------ helpers

    /** Runs [block] holding the vault lock; never on the main thread. */
    private fun fenced(block: () -> Result): Result {
        if (isMainThread()) return Result.Refused(Reasons.MAIN_THREAD)
        return try {
            when (val o = vaultLock.withLock(VAULT_LOCK_BUDGET_MS, block)) {
                is SidecarFileLock.Outcome.Ran -> o.value
                is SidecarFileLock.Outcome.NotAcquired -> Result.Busy
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            // Never throw into the Settings screen: an unexpected failure is a typed result. Any
            // step already confirmed stays recorded in the ledger, which the screen re-reads.
            Result.Failed("unexpected", e.javaClass.simpleName)
        }
    }

    /** Null when [tx] confirmed an [Result.Ok]; otherwise the Result to return. */
    private fun unlessOk(tx: TxResult<Result>, stage: String): Result? = when (tx) {
        is TxResult.Done -> if (tx.value == Result.Ok) null else tx.value
        is TxResult.NotAcquired -> Result.Busy
        TxResult.MainThread -> Result.Refused(Reasons.MAIN_THREAD)
        is TxResult.NotApplied, is TxResult.Unconfirmed -> Result.Failed(stage, "storage_failure")
    }

    companion object {
        const val BURNER_ID = "burner"
        const val VAULT_LOCK_NAME = "burner_key.lock"

        /** Lifecycle steps are user-initiated; a wipe in the other process can hold this briefly. */
        const val VAULT_LOCK_BUDGET_MS = 5_000L

        /** Test seam (Codex G2 pin): runs after the lifecycle check, right before the key change. */
        @Volatile
        internal var beforeKeyMutationForTest: ((String) -> Unit)? = null

        @Volatile
        private var instance: BurnerWalletLifecycle? = null

        /** The process's lifecycle coordinator (shares [CapEnforcer.get]'s ledger and lock). */
        fun get(context: Context): BurnerWalletLifecycle {
            instance?.let { return it }
            return synchronized(this) {
                instance ?: run {
                    val app = context.applicationContext
                    BurnerWalletLifecycle(
                        ledger = CapEnforcer.get(app).ledgerForLifecycle,
                        keyVault = EncryptedPrefsKeyVault(app),
                        vaultLock = SidecarFileLock({ app.filesDir }, VAULT_LOCK_NAME, VAULT_LOCK_BUDGET_MS),
                        keyFileState = { EncryptedPrefsKeyVault.keyFileStateAt(app.filesDir, BURNER_ID) },
                        isMainThread = {
                            val main = android.os.Looper.getMainLooper()
                            main != null && main.thread === Thread.currentThread()
                        },
                    ).also { instance = it }
                }
            }
        }

        // Application-scoped, so Back or a rotation cannot cancel a sequence half-way.
        private val runnerScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        /**
         * Runs a lifecycle operation off the main thread in an application-scoped,
         * non-cancellable job. The UI may stop waiting; the sequence still completes.
         */
        fun <T> runDetached(op: () -> T): Deferred<T> =
            runnerScope.async { withContext(NonCancellable) { op() } }
    }
}
