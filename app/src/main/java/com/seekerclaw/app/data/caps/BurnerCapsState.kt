package com.seekerclaw.app.data.caps

import kotlinx.serialization.Required
import kotlinx.serialization.Serializable
import java.math.BigInteger

/**
 * Persistent shape for burner cap configuration + spend ledger + active
 * reservations (BAT-582), plus the wallet lifecycle (BAT-1735).
 *
 * Lives at `filesDir/burner_caps.json` via [com.seekerclaw.app.util.CrossProcessStore]. Every
 * write goes through [ReservationLedger.transaction] (cross-process lock + validated read +
 * verified write); see that class for the rules.
 *
 * Money fields are atomic-unit decimal strings (BigInt-compatible) — never
 * Long or Double. Reasons:
 *   - lamports caps can exceed Long range trivially with enthusiastic
 *     decimal entry (still fine, but BigInteger keeps types consistent
 *     across SOL and USDC),
 *   - JSON numbers in some toolchains lose precision past 2^53,
 *   - matches the Node-side preflight ([CAP_MAP][caps/preflight.js])
 *     which uses BigInt.
 *
 * The four cap fields hold the user's configured limits. The `spentSol` /
 * `spentUsdc` fields are running totals for the current UTC day. The window only moves
 * FORWARD (BAT-1735 §D): a clock set back keeps today's totals.
 *
 * The eight fields every version has written are [Required] (BAT-1790): a file without one of them
 * does not decode, so it is an unreadable record. Without that, `{}` or an unrelated object would
 * fill up with the defaults below and pass as an empty v2.4.0 record, which is "no burner" on a
 * phone with no key. The defaults are only for records this code creates.
 *
 * @property capPerTxSol per-transaction SOL cap, atomic lamports as
 *           decimal string. "0" means burner disabled for SOL.
 * @property capPerTxUsdc per-tx USDC cap, microunits decimal string.
 * @property capDailySol 24h SOL cap, atomic lamports.
 * @property capDailyUsdc 24h USDC cap, microunits.
 * @property windowStartMs epoch-ms aligned to UTC midnight for the
 *           current spend window.
 * @property spentSol committed SOL spend (atomic) inside [windowStartMs].
 * @property spentUsdc committed USDC spend (atomic) inside [windowStartMs].
 * @property pending in-flight reservations (not yet committed). Each
 *           reservation is also counted toward cap math while it's
 *           pending, then promoted to spent on commit. On release or
 *           expiry (BAT-1735) a SIGNED one is promoted to spent too, and
 *           only an unsigned (or zero-amount) one is dropped.
 * @property generation BAT-1735: a random id, fresh for every key import or replacement and
 *           every spending-record reset. Null only in a v2.4.0 ledger, which the first write
 *           adopts when the burner's key is there (BAT-1790). A reservation can only be marked
 *           signed under the generation it was reserved in, and signed bytes only leave Kotlin if
 *           the generation still matches.
 * @property lifecycle BAT-1735: one of [Lifecycle]. Null only in a v2.4.0 ledger: treated as
 *           active and adopted on the first write when the burner's key is there, or as no burner
 *           when the key file is confirmed absent ([isOldFormat], BAT-1790).
 * @property spendBlockedUntilMs BAT-1735 (C3): after a spending-record reset, reserve refuses
 *           any non-zero amount before this instant (the next UTC midnight). 0 = no hold.
 * @property retiredPubkey BAT-1735: the pubkey of the key being removed. Recorded when a wipe
 *           starts (before the key is overwritten) and kept when the user retires a key whose
 *           removal could not be confirmed; an import of the same pubkey is refused. Gone with the
 *           record when a wipe completes; cleared when a different key's import completes.
 */
@Serializable
data class BurnerCapsState(
    @Required val capPerTxSol: String = "0",
    @Required val capPerTxUsdc: String = "0",
    @Required val capDailySol: String = "0",
    @Required val capDailyUsdc: String = "0",
    @Required val windowStartMs: Long = 0L,
    @Required val spentSol: String = "0",
    @Required val spentUsdc: String = "0",
    @Required val pending: List<PendingReservation> = emptyList(),
    val generation: String? = null,
    val lifecycle: String? = null,
    val spendBlockedUntilMs: Long = 0L,
    val retiredPubkey: String? = null,
) {
    /** BAT-1735: the wallet lifecycle values. */
    object Lifecycle {
        const val ACTIVE = "active"
        const val IMPORTING = "importing"
        const val WIPING = "wiping"
        const val RETIRED = "retired"
        val ALL = setOf(ACTIVE, IMPORTING, WIPING, RETIRED)
    }

    /** True for a v2.4.0 ledger that no BAT-1735 build has written yet. */
    val isLegacy: Boolean get() = lifecycle == null

    /**
     * BAT-1790: exactly the shape v2.4.0 and older could write: no lifecycle AND none of the fields
     * BAT-1735 added, in the record or in any hold. Only such a record can be the leftover of a
     * phone with no burner (those versions could write one without a key). A null lifecycle beside
     * any newer field is an inconsistent record and never gets that reading. The original eight
     * fields need no check here: a record without one of them does not decode.
     */
    val isOldFormat: Boolean
        get() = lifecycle == null && generation == null && spendBlockedUntilMs == 0L && retiredPubkey == null &&
            pending.all { it.signed == null && it.generation == null }

    /** Active, or legacy (adopted as active on the next write). */
    val isActiveOrLegacy: Boolean get() = lifecycle == null || lifecycle == Lifecycle.ACTIVE

    companion object {
        const val FILE_NAME = "burner_caps.json"
        const val WINDOW_MS = 86_400_000L

        /**
         * BAT-1735 §B: why [s] is not a valid ledger, or null when it is. A record that decodes
         * but fails this is treated as unreadable: no write and no signature until the user
         * repairs it in Settings. (Before, a garbled amount silently read as 0.)
         */
        fun invalidReason(s: BurnerCapsState): String? {
            val amounts = listOf(
                "capPerTxSol" to s.capPerTxSol,
                "capPerTxUsdc" to s.capPerTxUsdc,
                "capDailySol" to s.capDailySol,
                "capDailyUsdc" to s.capDailyUsdc,
                "spentSol" to s.spentSol,
                "spentUsdc" to s.spentUsdc,
            )
            for ((field, v) in amounts) if (!isNonNegativeInteger(v)) return "bad $field"
            if (s.windowStartMs < 0L) return "bad windowStartMs"
            if (s.spendBlockedUntilMs < 0L) return "bad spendBlockedUntilMs"
            val lc = s.lifecycle
            if (lc != null) {
                if (lc !in Lifecycle.ALL) return "bad lifecycle"
                if (s.generation.isNullOrBlank()) return "missing generation"
            } else if (s.generation != null) {
                return "generation without lifecycle"
            }
            val ids = HashSet<String>()
            for (p in s.pending) {
                if (p.id.isBlank()) return "blank reservation id"
                if (!ids.add(p.id)) return "duplicate reservation id"
                if (!p.name.endsWith(".sol") && !p.name.endsWith(".usdc")) return "bad reservation name"
                if (!isNonNegativeInteger(p.atomicAmount)) return "bad reservation amount"
                if (p.expiresAtMs < p.createdAtMs) return "bad reservation expiry"
                if (p.generation != null && p.generation.isBlank()) return "blank reservation generation"
            }
            return null
        }

        private fun isNonNegativeInteger(v: String): Boolean {
            if (v.isEmpty() || v.length > 78) return false
            if (!v.all { it in '0'..'9' }) return false
            return try { BigInteger(v).signum() >= 0 } catch (_: Exception) { false }
        }
    }
}

/**
 * One in-flight reservation. Persisted by [CapEnforcer] / [ReservationLedger].
 *
 * @property id unique reservation identifier (UUID).
 * @property name cap name from the Node-side CAP_MAP (e.g.
 *           "burner.daily.sol", "burner.pertx.usdc").
 * @property atomicAmount atomic-unit amount as a decimal string.
 * @property createdAtMs epoch-ms at reservation time.
 * @property expiresAtMs epoch-ms after which the sweep removes this (counting it when signed).
 * @property signed BAT-1735: false = Kotlin has produced no signed bytes for it; true = it was
 *           durably marked before the KeyVault signed. Null = written by v2.4.0, treated as
 *           signed (it can never be marked again).
 * @property generation BAT-1735: the ledger [BurnerCapsState.generation] it was reserved under.
 */
@Serializable
data class PendingReservation(
    val id: String,
    val name: String,
    val atomicAmount: String,
    val createdAtMs: Long,
    val expiresAtMs: Long,
    val signed: Boolean? = null,
    val generation: String? = null,
)
