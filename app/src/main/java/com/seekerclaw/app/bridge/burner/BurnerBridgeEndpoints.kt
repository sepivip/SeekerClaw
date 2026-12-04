package com.seekerclaw.app.bridge.burner

import android.content.Context
import android.util.Log
import com.seekerclaw.app.config.ConfigManager
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.wallet.EncryptedPrefsKeyVault
import com.seekerclaw.app.data.wallet.KeyVault
import com.seekerclaw.app.data.wallet.SigningException
import com.seekerclaw.app.data.wallet.SolanaBalanceFetcher
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import java.math.BigInteger

/**
 * BurnerBridgeEndpoints — HTTP endpoints exposed on the Android Bridge
 * (port 8765, X-Bridge-Token auth) for burner wallet operations (BAT-582).
 *
 * **Endpoints (all POST, all return JSON):**
 *   - /burner/status          → wallet pubkey + cap state + spend ledger +
 *                                live SOL/USDC balances (BAT-1001 PR-B).
 *                                balanceSol/balanceUsdc are emitted as
 *                                atomic-unit decimal strings (lamports /
 *                                microunits) when the SolanaBalanceFetcher
 *                                wired by the production constructor
 *                                succeeds. BOTH fields are OMITTED from
 *                                the response on fetcher==null or fetch
 *                                returning null (RPC timeout / parse
 *                                error). Never sent as "0" or null —
 *                                downstream tools/wallet.js handler
 *                                distinguishes field-absent from
 *                                field-present-as-zero, and "0" would
 *                                silently lie about unavailability.
 *   - /burner/reserve         → atomic check+reserve a slot, returns reservationId
 *   - /burner/sign-transaction → sign-only (caller broadcasts), needs reservationId
 *   - /burner/sign-and-send   → atomic reserve+sign+broadcast+commit (or release)
 *   - /burner/commit          → count the reserved slot into today's spend (idempotent; also
 *                                past its TTL). Answers `counted:true`, or `accounting:"unconfirmed"`
 *   - /burner/release         → end a slot that did not complete (idempotent): a SIGNED slot is
 *                                counted (`counted:true`), an unsigned one dropped (`counted:false`)
 *   - /config/burner-caps     → the agent's cap write: lower or keep only (BAT-1409 P1-I; raising
 *                                caps is Settings-only, which calls CapEnforcer.setCaps directly)
 *
 * **Hard rules:**
 *   - Response schemas are allowlist-only — fields named `key`, `seed`,
 *     `secret`, `private*` are stripped before send (defense in depth).
 *   - Error responses contain stable codes only, never key material or
 *     stack traces with key bytes.
 *   - Existing `X-Bridge-Token` auth (bridge is localhost-only) — V1
 *     keeps static token (per Codex resolution).
 *
 * Wired into [com.seekerclaw.app.bridge.AndroidBridge.serve] for the
 * burner endpoints, `/config/burner-caps`, and `/jupiter/order-owner/set`
 * routes.
 */
class BurnerBridgeEndpoints internal constructor(
    private val keyVault: KeyVault,
    private val capEnforcer: CapEnforcer,
    private val jupiterOwnership: JupiterOwnershipEndpoint,
    // BAT-1001 PR-B: optional balance fetcher for `/burner/status` live
    // SOL+USDC reads. Null = balances are omitted from the response
    // (the v1 BAT-582 R2 behaviour, preserved as a fallback for any
    // test seam that doesn't wire a fetcher). Tests pass a stub
    // subclass of SolanaBalanceFetcher whose `fetch` returns canned
    // values. Production secondary constructor below instantiates the
    // real fetcher with the Helius-aware URL provider from BAT-1000.
    private val balanceFetcher: SolanaBalanceFetcher? = null,
    // BAT-1013 foundation patch (BAT-1000 follow-up): lambda that returns
    // true when a Helius API key is configured. Defaults to { false } so
    // the internal constructor / test seams that don't wire it remain
    // backward-compatible. Production secondary constructor wires
    // ConfigManager.getSolanaRpcUrl() URL-contains-"helius" check.
    // Surfaced in /burner/status response so the Node-side agent system
    // prompt can conditionalize Helius recommendations.
    private val isHeliusConfigured: () -> Boolean = { false },
) {

    /**
     * Production constructor — wires up the default
     * EncryptedPrefsKeyVault + singleton CapEnforcer / JupiterOwnership
     * from the Application Context, plus a SolanaBalanceFetcher whose
     * `rpcUrlProvider` delegates to [ConfigManager.getSolanaRpcUrl] so
     * a Helius API Key edit in Settings is honored on the very next
     * `/burner/status` call (no fetcher recreation needed). BAT-1001
     * PR-B + BAT-1000 v1.1 #2.
     */
    constructor(context: Context) : this(
        keyVault = EncryptedPrefsKeyVault(context.applicationContext),
        capEnforcer = CapEnforcer.get(context),
        jupiterOwnership = JupiterOwnershipEndpoint.get(context),
        balanceFetcher = SolanaBalanceFetcher(
            rpcUrlProvider = { ConfigManager.getSolanaRpcUrl(context.applicationContext) },
        ),
        // BAT-1013 foundation patch: same Keystore-backed read as the
        // balance fetcher, but extracts "is helius URL" boolean for the
        // agent self-awareness surface.
        isHeliusConfigured = {
            ConfigManager.getSolanaRpcUrl(context.applicationContext)
                .contains("helius", ignoreCase = true)
        },
    )

    /**
     * Stable error codes returned in `{error, reason}` responses. Mirror
     * of DIAGNOSTICS.md vocabulary.
     */
    object ErrorCodes {
        const val INVALID_KEY_FORMAT = "invalid_key_format"
        const val INVALID_KEYPAIR_PUBKEY_MISMATCH = "invalid_keypair_pubkey_mismatch"
        const val BURNER_NOT_CONFIGURED = "burner_not_configured"
        const val UNSUPPORTED_TX_FORMAT = "unsupported_tx_format"
        const val BURNER_NOT_REQUIRED_SIGNER = "burner_not_required_signer"
        const val ADDITIONAL_SIGNERS_REQUIRED = "additional_signers_required"
        const val BOGUS_SHORTVEC = "bogus_shortvec"
        const val OVER_PER_TX_CAP = "over_per_tx_cap"
        const val OVER_DAILY_CAP = "over_daily_cap"
        const val RESERVATION_EXPIRED = "reservation_expired"
        const val RESERVATION_NOT_FOUND = "reservation_not_found"
        // BAT-582 R2: distinct from RESERVATION_NOT_FOUND. Surfaced when a
        // caller passes a reservationId that was already committed or
        // released — re-using a finalized id is a state-machine bug, not
        // a missing-id bug. Caller should NOT retry with the same id.
        const val RESERVATION_NOT_PENDING = "reservation_not_pending"
        const val INVALID_INPUT = "invalid_input"
        // BAT-1409 P1-I: a bridge cap write that would raise a cap (Settings-only).
        const val CAP_RAISE_SETTINGS_ONLY = "cap_raise_settings_only"
        const val SIGN_FAILED = "sign_failed"
        const val BROADCAST_NOT_IMPLEMENTED = "broadcast_not_implemented"
        // BAT-582 R1: distinct error class for Keystore/IO failures inside
        // EncryptedPrefsKeyVault.store. Different remediation than
        // invalid_key_format — caller should retry / check device storage,
        // not re-paste their key.
        const val STORAGE_FAILURE = "storage_failure"

        // BAT-1735: the ledger transaction and the wallet lifecycle.
        const val LEDGER_UNREADABLE = "ledger_unreadable"
        const val LEDGER_UNAVAILABLE = "ledger_unavailable"
        const val LEDGER_BUSY = "ledger_busy"
        const val LIFECYCLE_INCOMPLETE = "lifecycle_incomplete"
        const val RECORD_MISSING = "record_missing"
        const val RECOVERY_HOLD = "recovery_hold"
        const val RESERVATION_ALREADY_SIGNED = "reservation_already_signed"
        const val WALLET_RESET = "wallet_reset"
        const val CAP_WRITE_FAILED = "cap_write_failed"
    }

    /**
     * Whitelist of response field names. Any field NOT in this set is
     * stripped before the response body is serialized — defense in
     * depth against accidentally leaking key bytes through a developer
     * mistake. `private`-prefixed, `key`, `seed`, and `secret` are
     * additionally explicitly forbidden by [scrubResponse], but the
     * allowlist is the primary gate.
     */
    private val responseAllowlist: Set<String> = setOf(
        "ok",
        "error",
        "reason",
        "configured",
        "pubkey",
        "balanceSol",
        "balanceUsdc",
        "capPerTxSol",
        "capPerTxUsdc",
        "capDailySol",
        "capDailyUsdc",
        "spentTodaySol",
        "spentTodayUsdc",
        "network",
        "reservationId",
        "signedTxBase64",
        "signature",
        // BAT-582 Phase 5: /jupiter/order-owner/get response shape.
        "creatorWalletRole",
        // BAT-1013 foundation patch (BAT-1000 follow-up): Helius
        // self-awareness fields for the Node-side agent system prompt.
        // Without these in the allowlist they would be silently scrubbed
        // by filterResponse() even if handleStatus() populates them.
        "heliusConfigured",
        "activeRpc",
        // BAT-1409 P1-I: the cap fields a refused /config/burner-caps write would have raised.
        "fields",
        // BAT-1735: ledger state, checked by Node BEFORE `configured`; and the recovery hold's end.
        "ledger",
        "spendBlockedUntilMs",
        // BAT-1735 Part 2 (§E, v2.2 §4): a confirmed commit / release outcome. `counted` is sent
        // only when this process confirmed it; otherwise `accounting: "unconfirmed"`, no `counted`.
        "counted",
        "accounting",
    )

    /**
     * Endpoint URI dispatch. Returns null if [uri] isn't one of ours,
     * letting AndroidBridge.serve() fall through to its existing routes.
     *
     * Returned map is the JSON response body; success responses use
     * HTTP 200 (caller wraps via newFixedLengthResponse). For status
     * mapping into HTTP codes, see [statusFor].
     */
    fun dispatch(uri: String, params: JSONObject): EndpointResult? {
        return when (uri) {
            "/burner/status" -> handleStatus()
            "/burner/reserve" -> handleReserve(params)
            "/burner/sign-transaction" -> handleSignTransaction(params)
            "/burner/sign-and-send" -> handleSignAndSend(params)
            "/burner/commit" -> handleCommit(params)
            "/burner/release" -> handleRelease(params)
            "/config/burner-caps" -> handleConfigBurnerCaps(params)
            "/jupiter/order-owner/set" -> handleJupiterOwnershipSet(params)
            "/jupiter/order-owner/get" -> handleJupiterOwnershipGet(params)
            else -> null
        }
    }

    /**
     * Result of an endpoint dispatch — body + HTTP status. Allowlist
     * scrubbing is applied centrally by [scrubResponse] before the
     * caller serializes.
     */
    data class EndpointResult(val httpStatus: Int, val body: Map<String, Any?>)

    /**
     * Apply the response allowlist + the deny-suffix scrub to [body].
     * Public so AndroidBridge can call it on every burner response —
     * keeps the scrubbing in one place even if a future refactor
     * routes responses through a different code path.
     */
    fun scrubResponse(body: Map<String, Any?>): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>(body.size)
        for ((k, v) in body) {
            if (isForbiddenKey(k)) continue
            if (!responseAllowlist.contains(k)) {
                Log.w(TAG, "scrubResponse: field '$k' not in allowlist, dropping")
                continue
            }
            out[k] = v
        }
        return out
    }

    private fun isForbiddenKey(name: String): Boolean {
        val lower = name.lowercase()
        return lower == "key" ||
            lower == "seed" ||
            lower == "secret" ||
            lower.startsWith("private")
    }

    // --- handlers ---

    private fun handleStatus(): EndpointResult {
        return runBlocking {
            // Read the record before AND after probing the key: if a wipe / import / reset
            // happened in between, the two observations can't be combined into "no burner".
            val before = capEnforcer.status()
            val pubkey = try {
                keyVault.getPubkey(BURNER_ID)
            } catch (e: Exception) {
                Log.w(TAG, "/burner/status getPubkey failed: ${e.message}")
                null
            }
            // BAT-1735: status() never throws. A corrupt, missing-with-key, mid-lifecycle or
            // unclassifiable ledger is reported in `ledger`, which Node checks BEFORE
            // `configured` (`configured` is only "the key decrypts", and is false mid-wipe).
            // Only `ok` and `retired` may route; anything else stops a burner spend without
            // switching wallets (contract v2.2 §2, Codex G3).
            val keyState = capEnforcer.keyFileStateNow()
            val status = capEnforcer.status()
            val configured = pubkey != null
            val coherent = before.ledger == status.ledger &&
                before.lifecycle == status.lifecycle &&
                before.recordPresent == status.recordPresent &&
                before.generation == status.generation
            val ledger = when {
                // The record changed while we looked: report a stop, never a combination.
                !coherent -> CapEnforcer.LedgerStatus.UNAVAILABLE
                // A key file that is present (or can't be checked) but does not decrypt — e.g. a
                // transient Keystore failure — is not the genuine no-burner state: reporting
                // `ok` + `configured:false` would route the spend to the main wallet (G3).
                !configured &&
                    status.ledger == CapEnforcer.LedgerStatus.OK &&
                    keyState != com.seekerclaw.app.data.wallet.KeyFileState.ABSENT ->
                    CapEnforcer.LedgerStatus.UNAVAILABLE
                else -> status.ledger
            }
            val body = LinkedHashMap<String, Any?>()
            body["configured"] = configured
            body["ledger"] = ledger
            if (status.ledger == CapEnforcer.LedgerStatus.RECOVERY_HOLD) {
                body["spendBlockedUntilMs"] = status.spendBlockedUntilMs
            }
            if (configured) body["pubkey"] = pubkey
            // BAT-1001 PR-B: atomic-string-or-omit live balance contract.
            // Pre-fix (BAT-582 R2) intentionally omitted balanceSol /
            // balanceUsdc because no RPC fetch was wired — wallet_status
            // hard-coded "burner balance is temporarily unavailable" for
            // every chat turn. Now that the fetcher exists (SolanaBalanceFetcher,
            // already used by the Settings UI), wire it here:
            //
            //   - balanceFetcher == null → omit BOTH fields (legacy /
            //     test-seam path; downstream consumers already handle
            //     absence as "unavailable" via wallet_status).
            //   - fetcher.fetch(pubkey) returns null (RPC timeout, parse
            //     fail, network down) → omit BOTH fields. Atomic. Never
            //     send "0" or null — sending "0" would silently break the
            //     "balance unavailable" UI copy (tools/wallet.js:145-153
            //     distinguishes field-absent from field-present-as-zero).
            //   - fetcher returns Balances → emit BOTH as atomic-unit
            //     decimal strings (lamports for SOL, microunits for
            //     USDC). u64-safe: BigInteger.toString() preserves the
            //     full unsigned range, never lossy at the wire.
            //
            // No try/catch around fetch(): SolanaBalanceFetcher already
            // converts every failure path (HTTP error, JSON-RPC error,
            // parse failure, MalformedURLException) to null internally
            // (see SolanaBalanceFetcher.kt:71-93). A thrown exception
            // here would be a bug worth surfacing, not silently
            // swallowing.
            // `configured` is derived from `pubkey != null`, so checking
            // both is redundant — the explicit pubkey != null check
            // below is what gives the smart-cast for the fetch(pubkey)
            // call. Equivalent to "configured && fetcher wired".
            //
            // BAT-1001 PR-B sweep nit: SolanaBalanceFetcher.fetch is
            // documented as "Errors are not exceptions" (returns null
            // on any failure — line 71-93 of SolanaBalanceFetcher.kt),
            // but defensive try/catch makes that contract enforced at
            // this boundary rather than trusted: a future subclass
            // override OR a regression in the catch-all could
            // otherwise turn into a 500 here.
            if (balanceFetcher != null && pubkey != null) {
                val balances = try {
                    balanceFetcher.fetch(pubkey)
                } catch (e: Exception) {
                    Log.w(TAG, "/burner/status balanceFetcher.fetch failed: ${e.message}")
                    null
                }
                if (balances != null) {
                    body["balanceSol"] = balances.solLamports.toString()
                    body["balanceUsdc"] = balances.usdcMicrounits.toString()
                }
                // null → omit both (no else clause).
            }
            // An unreadable, missing or unavailable record reports "0" caps and spend; a record in
            // a lifecycle state (lifecycle_incomplete, retired) reports its real values. Either way
            // `ledger` says why spending is stopped, and Node checks it first.
            body["capPerTxSol"] = status.capPerTxSol
            body["capPerTxUsdc"] = status.capPerTxUsdc
            body["capDailySol"] = status.capDailySol
            body["capDailyUsdc"] = status.capDailyUsdc
            body["spentTodaySol"] = status.spentTodaySol
            body["spentTodayUsdc"] = status.spentTodayUsdc
            body["network"] = "mainnet"
            // BAT-1013 foundation patch (BAT-1000 follow-up): surface whether
            // Helius is the active RPC so the Node-side system prompt can tell
            // the agent "Helius is configured" vs "public RPC — recommend
            // adding a Helius key". isHeliusConfigured() delegates to
            // ConfigManager.getSolanaRpcUrl() which reads from Keystore, so
            // this reflects live settings without a full loadConfig() round-trip.
            val heliusOn = isHeliusConfigured()
            body["heliusConfigured"] = heliusOn
            body["activeRpc"] = if (heliusOn) "helius" else "public"
            EndpointResult(200, body)
        }
    }

    private fun handleReserve(params: JSONObject): EndpointResult {
        val name = params.optString("name", "").trim()
        val atomicAmountStr = params.optString("atomicAmount", "").trim()
        val requestedTtlMs = params.optLong("ttlMs", 60_000L)
        if (name.isEmpty() || atomicAmountStr.isEmpty()) {
            return invalidInput("name and atomicAmount required")
        }
        val atomicAmount = try {
            BigInteger(atomicAmountStr)
        } catch (_: Exception) {
            return invalidInput("atomicAmount must be a decimal integer string")
        }
        // BAT-582 Phase 5: zero-amount reservations are valid for cancel
        // flows (Jupiter trigger/DCA cancel are ownership-gated, not
        // principal-gated, so they don't consume cap state). CapEnforcer
        // skips the cap math when atomicAmount==0 but still requires a
        // per-tx cap, except for a `burner.cancel.*` reservation (BAT-1735),
        // which needs only an active wallet. Negative amounts remain invalid.
        if (atomicAmount < BigInteger.ZERO) {
            return invalidInput("atomicAmount must be >= 0")
        }
        // BAT-1409 P1-K: clamped to MAX_RESERVATION_TTL_MS.
        val ttlMs = reservationTtlMs(requestedTtlMs) ?: return invalidInput("ttlMs out of range")

        return runBlocking {
            when (val r = capEnforcer.reserve(name, atomicAmount, ttlMs)) {
                is CapEnforcer.ReserveResult.Ok ->
                    EndpointResult(200, mapOf("reservationId" to r.reservationId))
                is CapEnforcer.ReserveResult.Rejected ->
                    errorResp(httpForReason(r.reason), codeForRejection(r.reason), r.reason)
            }
        }
    }

    private fun handleSignTransaction(params: JSONObject): EndpointResult {
        val txB64 = params.optString("txBase64", "").trim()
        val reservationId = params.optString("reservationId", "").trim()
        // BAT-582 v1.6 Phase 5d: optional `allowPartiallySigned` flag.
        // x402 v2 callers (agent_pay paying a v2 endpoint) set this to
        // true — the facilitator co-signs server-side after we send
        // PAYMENT-SIGNATURE, so the wire tx is partially signed by
        // design. Default false preserves v1 behavior for every
        // existing caller (Jupiter Ultra swap, v1 x402, etc.).
        val allowPartiallySigned = params.optBoolean("allowPartiallySigned", false)
        return handleSignTransactionInternal(txB64, reservationId, allowPartiallySigned)
    }

    /**
     * Sign-transaction core, exposed for unit tests (the production caller
     * is [handleSignTransaction] which trims params off a JSONObject;
     * pure-JVM tests can't easily build that, so they call this directly).
     *
     * BAT-582 R2 (CRITICAL): no signature without a live reservation. BAT-1735 replaces the
     * plain lookup (which a concurrent sweep could invalidate before signing) with the durable
     * mark + handoff fences in [signTransactionInner].
     *
     * This method does NOT commit the reservation. The Node caller commits or releases after
     * broadcasting.
     */
    @androidx.annotation.VisibleForTesting
    internal fun handleSignTransactionInternal(txB64: String, reservationId: String, allowPartiallySigned: Boolean = false): EndpointResult {
        if (txB64.isEmpty() || reservationId.isEmpty()) {
            return invalidInput("txBase64 and reservationId required")
        }
        // Decode before marking, so a malformed request never marks a reservation signed.
        val txBytes: ByteArray = try {
            android.util.Base64.decode(txB64, android.util.Base64.NO_WRAP)
        } catch (_: Exception) {
            null
        } ?: return invalidInput("txBase64 is not valid base64")

        return signTransactionInner(reservationId, txBytes, allowPartiallySigned)
    }

    /**
     * BAT-1735 — the signing step, behind two fences (contract v2/v2.1 §B, v2.2 §1, Codex G2):
     *
     * 1. **Mark** ([CapEnforcer.markSigned]): one verified ledger write that requires a live,
     *    unsigned reservation of the current generation in an `active` wallet, and records it
     *    as signed BEFORE any key is loaded. Anything but `Marked` returns no bytes.
     * 2. **Sign** ([KeyVault.signTransaction], no lock held). If it throws, the mark is taken
     *    back ([CapEnforcer.unmark]): Kotlin knows it produced no bytes.
     * 3. **Handoff** ([CapEnforcer.handoff]): under the ledger lock, the wallet must still be
     *    `active` under the SAME generation and the reservation still pending, signed and
     *    unexpired. Otherwise the signed bytes are zeroed and not returned; the signed hold is
     *    kept. A pass is the authorization point: a later Wipe cannot retract these bytes, and a
     *    sign paused before the check returns nothing once the generation changed.
     *
     * Exposed for unit tests (pure-JVM tests can't run android.util.Base64).
     */
    @androidx.annotation.VisibleForTesting
    internal fun signTransactionInner(reservationId: String, txBytes: ByteArray, allowPartiallySigned: Boolean = false): EndpointResult {
        return runBlocking {
            val marked = capEnforcer.markSigned(reservationId)
            val generation = when (val m = marked) {
                is CapEnforcer.MarkResult.Marked -> m.generation
                CapEnforcer.MarkResult.NotFound ->
                    return@runBlocking errorResp(400, ErrorCodes.RESERVATION_NOT_FOUND, "reservation not found")
                CapEnforcer.MarkResult.NotPending ->
                    return@runBlocking errorResp(400, ErrorCodes.RESERVATION_NOT_PENDING, "reservation already committed or released")
                CapEnforcer.MarkResult.Expired ->
                    return@runBlocking errorResp(400, ErrorCodes.RESERVATION_EXPIRED, "reservation expired")
                CapEnforcer.MarkResult.AlreadySigned ->
                    return@runBlocking errorResp(400, ErrorCodes.RESERVATION_ALREADY_SIGNED, "reservation already signed one transaction")
                CapEnforcer.MarkResult.WalletReset ->
                    return@runBlocking errorResp(500, ErrorCodes.WALLET_RESET, "burner wallet was wiped or replaced")
                is CapEnforcer.MarkResult.Failed ->
                    return@runBlocking errorResp(500, codeForRejection(m.code), "ledger not available for signing")
            }

            // BAT-1735: a cancel reservation (no cap, allowed during a recovery hold) signs only a
            // burner-only transaction, never a cosigned (partially-signed) one.
            if (allowPartiallySigned && marked is CapEnforcer.MarkResult.Marked &&
                CapEnforcer.Names.isCancel(marked.name)
            ) {
                unmarkAfterFailedSign(reservationId)
                return@runBlocking invalidInput("a cancel reservation can't sign a partially-signed transaction")
            }
            beforeSignForTest?.invoke(reservationId)
            val signed = try {
                keyVault.signTransaction(BURNER_ID, txBytes, allowPartiallySigned)
            } catch (e: SigningException) {
                unmarkAfterFailedSign(reservationId)
                return@runBlocking errorResp(400, e.code, e.message ?: e.code)
            } catch (e: Exception) {
                Log.w(TAG, "/burner/sign-transaction failed: ${e.javaClass.simpleName}")
                unmarkAfterFailedSign(reservationId)
                return@runBlocking errorResp(500, ErrorCodes.SIGN_FAILED, "sign failed")
            }
            beforeHandoffForTest?.invoke(reservationId)

            when (val h = capEnforcer.handoff(reservationId, generation)) {
                CapEnforcer.HandoffResult.Ok -> {
                    val signedB64 = android.util.Base64.encodeToString(signed, android.util.Base64.NO_WRAP)
                    EndpointResult(200, mapOf("signedTxBase64" to signedB64))
                }
                CapEnforcer.HandoffResult.WalletReset -> {
                    java.util.Arrays.fill(signed, 0.toByte())
                    errorResp(500, ErrorCodes.WALLET_RESET, "burner wallet was wiped or replaced")
                }
                CapEnforcer.HandoffResult.Expired -> {
                    java.util.Arrays.fill(signed, 0.toByte())
                    errorResp(400, ErrorCodes.RESERVATION_EXPIRED, "reservation expired")
                }
                is CapEnforcer.HandoffResult.Failed -> {
                    java.util.Arrays.fill(signed, 0.toByte())
                    errorResp(500, codeForRejection(h.code), "ledger not available for handoff")
                }
            }
        }
    }

    private suspend fun unmarkAfterFailedSign(reservationId: String) {
        if (!capEnforcer.unmark(reservationId)) {
            // The hold stays marked signed: a safe over-count, never an under-count.
            Log.w(TAG, "/burner/sign-transaction: unmark after a failed sign not confirmed")
        }
    }

    /**
     * BAT-582 R2: end-to-end test entry point for the happy path, skipping the Base64 decode
     * that's stubbed in pure-JVM unit tests. Production callers go through
     * [handleSignTransactionInternal].
     */
    @androidx.annotation.VisibleForTesting
    internal fun handleSignTransactionDecoded(reservationId: String, txBytes: ByteArray): EndpointResult {
        if (reservationId.isEmpty()) return invalidInput("reservationId required")
        return signTransactionInner(reservationId, txBytes)
    }

    /** Test seams (Codex G2 pins): run after the mark, and after the KeyVault returned. */
    @Volatile
    internal var beforeSignForTest: ((String) -> Unit)? = null

    @Volatile
    internal var beforeHandoffForTest: ((String) -> Unit)? = null

    /**
     * Atomic reserve+sign+broadcast+commit (or release) for paths that
     * own the broadcast (currently RPC; future: Jupiter). Stubbed in V1.
     *
     * **TODO when wiring this in (BAT-582 follow-up / Phase 6):** before
     * producing a signature for the optional caller-supplied
     * `reservationId`, sign through [signTransactionInner] (the BAT-1735
     * mark + handoff fences) — a caller-supplied id MUST be live, unsigned
     * and of the current wallet generation or the cap state machine is
     * bypassed. If the caller does NOT supply a reservationId, this
     * endpoint reserves itself ([CapEnforcer.reserve], one ledger
     * transaction) first. Either way: never sign without a marked
     * reservation in hand.
     */
    private fun handleSignAndSend(params: JSONObject): EndpointResult {
        // Atomic: reserve (if no reservationId), sign, broadcast, commit
        // on success / release on error. For V1 the broadcast path is
        // RPC; jupiter broadcast is stubbed for Phase 4+ wiring.
        val txB64 = params.optString("txBase64", "").trim()
        val providedRes = params.optString("reservationId", "").trim()
        val broadcastVia = params.optString("broadcastVia", "rpc").trim()
        if (txB64.isEmpty()) {
            return invalidInput("txBase64 required")
        }
        if (broadcastVia != "rpc" && broadcastVia != "jupiter") {
            return invalidInput("broadcastVia must be 'rpc' or 'jupiter'")
        }
        // Phase 2 leaves the actual broadcast to Phase 4/5 wiring. We
        // implement reserve + sign here so Phase 4 only needs to drop in
        // the RPC call. Until then, returning broadcast_not_implemented
        // is the honest signal.
        return errorResp(
            501,
            ErrorCodes.BROADCAST_NOT_IMPLEMENTED,
            "sign-and-send: broadcast wiring deferred to Phase 4+. " +
                "Use /burner/reserve + /burner/sign-transaction for Phase 2 testing.",
        ).also {
            // Mark intentionally-unused params so the static analyzer
            // doesn't complain — they document the future shape.
            @Suppress("UNUSED_VARIABLE") val _ignored = providedRes
        }
    }

    private fun handleCommit(params: JSONObject): EndpointResult {
        val reservationId = params.optString("reservationId", "").trim()
        val signature = params.optString("signature", "").trim().ifEmpty { null }
        if (reservationId.isEmpty()) {
            return invalidInput("reservationId required")
        }
        return handleCommitInternal(reservationId, signature)
    }

    /**
     * `/burner/commit` core (exposed for tests). One ledger transaction decides and applies:
     *   - pending (also past its TTL) → counted, 200 `{ok:true, counted:true}`
     *   - already counted in this process → idempotent 200 `{ok:true, counted:true}`, nothing written
     *   - not in the ledger and not counted here (after a restart, or dropped unsigned) → 400
     *     reservation_not_found / reservation_expired with `accounting:"unconfirmed"`
     *   - lock not acquired / unreadable ledger / write not confirmed → 500 with the typed code and
     *     `accounting:"unconfirmed"`; the hold stays pending and still counts.
     */
    @androidx.annotation.VisibleForTesting
    internal fun handleCommitInternal(reservationId: String, signature: String? = null): EndpointResult = runBlocking {
        when (val r = capEnforcer.commit(reservationId, signature)) {
            CapEnforcer.CommitResult.Committed, CapEnforcer.CommitResult.AlreadyDisposed ->
                EndpointResult(200, mapOf("ok" to true, "counted" to true))
            CapEnforcer.CommitResult.NotFound ->
                unconfirmedResp(400, ErrorCodes.RESERVATION_NOT_FOUND, "reservation not found")
            CapEnforcer.CommitResult.Expired ->
                unconfirmedResp(400, ErrorCodes.RESERVATION_EXPIRED, "reservation expired")
            is CapEnforcer.CommitResult.Failed ->
                unconfirmedResp(500, codeForRejection(r.code), "commit not confirmed")
        }
    }

    private fun handleRelease(params: JSONObject): EndpointResult {
        val reservationId = params.optString("reservationId", "").trim()
        val reason = params.optString("reason", "released").trim()
        if (reservationId.isEmpty()) {
            return invalidInput("reservationId required")
        }
        return handleReleaseInternal(reservationId, reason)
    }

    /**
     * `/burner/release` core (exposed for tests). Kotlin decides from its own record, whatever the
     * reason (BAT-1735 §C): a signed hold is COUNTED (`counted:true`); an unsigned or zero-amount
     * one is dropped (`counted:false`). Idempotent: an id with nothing pending answers from this
     * process's record, or with `accounting:"unconfirmed"` when it has none, never a guessed
     * `counted:false`. A failure to confirm the write is a typed 500 with
     * `accounting:"unconfirmed"`; the hold stays pending (and counts).
     */
    @androidx.annotation.VisibleForTesting
    internal fun handleReleaseInternal(reservationId: String, reason: String = "released"): EndpointResult = runBlocking {
        when (val r = capEnforcer.release(reservationId, reason)) {
            is CapEnforcer.ReleaseResult.Released ->
                EndpointResult(200, mapOf("ok" to true, "counted" to r.counted))
            is CapEnforcer.ReleaseResult.Gone -> {
                val counted = r.counted
                if (counted != null) {
                    EndpointResult(200, mapOf("ok" to true, "counted" to counted))
                } else {
                    EndpointResult(200, mapOf("ok" to true, "accounting" to ACCOUNTING_UNCONFIRMED))
                }
            }
            is CapEnforcer.ReleaseResult.Failed ->
                unconfirmedResp(500, codeForRejection(r.code), "release not confirmed")
        }
    }

    private fun handleConfigBurnerCaps(params: JSONObject): EndpointResult {
        // Each cap is optional — null means "leave unchanged". The body
        // shape matches the contract: atomic-unit decimal strings. We
        // validate format here, then delegate to CapEnforcer.setCapsNoRaise
        // (BAT-1409 P1-I: the agent can lower or keep caps; raising is
        // Settings-only, and any raising field rejects the whole request).
        val capPerTxSol = params.optStringOrNull("capPerTxSol")
        val capPerTxUsdc = params.optStringOrNull("capPerTxUsdc")
        val capDailySol = params.optStringOrNull("capDailySol")
        val capDailyUsdc = params.optStringOrNull("capDailyUsdc")
        return handleConfigBurnerCapsInternal(capPerTxSol, capPerTxUsdc, capDailySol, capDailyUsdc)
    }

    /**
     * `/config/burner-caps` core, exposed for unit tests (the production caller is
     * [handleConfigBurnerCaps], which reads the fields off a JSONObject — trimmed, blank as null;
     * pure-JVM tests can't build that, so they call this directly). Null = leave unchanged.
     */
    @androidx.annotation.VisibleForTesting
    internal fun handleConfigBurnerCapsInternal(
        capPerTxSol: String?,
        capPerTxUsdc: String?,
        capDailySol: String?,
        capDailyUsdc: String?,
    ): EndpointResult {
        val anyProvided = listOfNotNull(capPerTxSol, capPerTxUsdc, capDailySol, capDailyUsdc).isNotEmpty()
        if (!anyProvided) {
            return invalidInput("at least one cap field required")
        }
        return runBlocking {
            when (val r = capEnforcer.setCapsNoRaise(capPerTxSol, capPerTxUsdc, capDailySol, capDailyUsdc)) {
                CapEnforcer.CapsResult.Invalid -> errorResp(400, ErrorCodes.INVALID_INPUT, "cap value invalid")
                CapEnforcer.CapsResult.Saved -> EndpointResult(200, mapOf("ok" to true))
                is CapEnforcer.CapsResult.Refused ->
                    errorResp(httpForReason(r.reason), codeForRejection(r.reason), r.reason)
                is CapEnforcer.CapsResult.Raised -> EndpointResult(
                    409,
                    mapOf(
                        "error" to ErrorCodes.CAP_RAISE_SETTINGS_ONLY,
                        "reason" to "Raising caps is only possible in the SeekerClaw app: Settings → Burner Wallet.",
                        "fields" to r.fields,
                    ),
                )
                is CapEnforcer.CapsResult.Failed -> errorResp(
                    500,
                    if (r.code == CapEnforcer.Reasons.STORAGE_FAILURE) ErrorCodes.CAP_WRITE_FAILED else ErrorCodes.LEDGER_BUSY,
                    "Failed to persist caps",
                )
            }
        }
    }

    private fun handleJupiterOwnershipSet(params: JSONObject): EndpointResult {
        val orderId = params.optString("orderId", "").trim()
        val role = params.optString("creatorWalletRole", "").trim()
        if (orderId.isEmpty() || role.isEmpty()) {
            return invalidInput("orderId and creatorWalletRole required")
        }
        if (role != "burner" && role != "main") {
            return invalidInput("creatorWalletRole must be 'burner' or 'main'")
        }
        return runBlocking {
            val ok = jupiterOwnership.set(orderId, role)
            if (ok) EndpointResult(200, mapOf("ok" to true))
            else errorResp(500, "ownership_write_failed", "Failed to persist ownership")
        }
    }

    /**
     * BAT-582 Phase 5: read ownership for a Jupiter order.
     *
     * Body: `{orderId: string}`.
     * Response: `{creatorWalletRole: "burner" | "main" | null}` — null when
     * unknown (order never recorded, or was created on another device).
     * The Node-side caller treats null as "fall back to main + confirm +
     * diagnostic" per contract v1.4.
     *
     * Defense in depth: the response field name `creatorWalletRole` is in
     * the allowlist; null serializes through JSON normally; this endpoint
     * never returns key-shaped fields.
     */
    private fun handleJupiterOwnershipGet(params: JSONObject): EndpointResult {
        val orderId = params.optString("orderId", "").trim()
        if (orderId.isEmpty()) {
            return invalidInput("orderId required")
        }
        val role = jupiterOwnership.get(orderId) // null when unknown
        // Wrap with JSONObject.NULL so JSONObject(map).toString() preserves
        // the explicit "creatorWalletRole":null shape — a plain Kotlin null
        // would be stripped by JSONObject's serializer, breaking the
        // contract's documented response shape.
        val body = LinkedHashMap<String, Any?>()
        body["creatorWalletRole"] = role ?: JSONObject.NULL
        return EndpointResult(200, body)
    }

    // --- helpers ---

    private fun JSONObject.optStringOrNull(key: String): String? {
        if (!has(key) || isNull(key)) return null
        val s = optString(key, "").trim()
        return s.ifEmpty { null }
    }

    private fun invalidInput(msg: String): EndpointResult =
        errorResp(400, ErrorCodes.INVALID_INPUT, msg)

    private fun errorResp(http: Int, code: String, reason: String): EndpointResult =
        EndpointResult(http, mapOf("error" to code, "reason" to reason))

    // A commit / release whose effect on the cap this process can't confirm (BAT-1735 §E).
    private fun unconfirmedResp(http: Int, code: String, reason: String): EndpointResult =
        EndpointResult(http, mapOf("error" to code, "reason" to reason, "accounting" to ACCOUNTING_UNCONFIRMED))

    private fun codeForRejection(reason: String): String = when (reason) {
        CapEnforcer.Reasons.BURNER_NOT_CONFIGURED -> ErrorCodes.BURNER_NOT_CONFIGURED
        CapEnforcer.Reasons.OVER_PER_TX_CAP -> ErrorCodes.OVER_PER_TX_CAP
        CapEnforcer.Reasons.OVER_DAILY_CAP -> ErrorCodes.OVER_DAILY_CAP
        CapEnforcer.Reasons.LEDGER_UNREADABLE -> ErrorCodes.LEDGER_UNREADABLE
        CapEnforcer.Reasons.LEDGER_UNAVAILABLE -> ErrorCodes.LEDGER_UNAVAILABLE
        CapEnforcer.Reasons.LIFECYCLE_INCOMPLETE -> ErrorCodes.LIFECYCLE_INCOMPLETE
        CapEnforcer.Reasons.RECORD_MISSING -> ErrorCodes.RECORD_MISSING
        CapEnforcer.Reasons.RECOVERY_HOLD -> ErrorCodes.RECOVERY_HOLD
        // A process-local fault (main thread) is reported as busy: the caller retries.
        CapEnforcer.Reasons.LEDGER_BUSY, CapEnforcer.Reasons.MAIN_THREAD -> ErrorCodes.LEDGER_BUSY
        CapEnforcer.Reasons.STORAGE_FAILURE -> ErrorCodes.STORAGE_FAILURE
        else -> ErrorCodes.INVALID_INPUT
    }

    /** BAT-1735: transient or storage faults are 500; a refusal by state or by caps is 400. */
    private fun httpForReason(reason: String): Int = when (reason) {
        CapEnforcer.Reasons.LEDGER_BUSY,
        CapEnforcer.Reasons.MAIN_THREAD,
        CapEnforcer.Reasons.STORAGE_FAILURE -> 500
        else -> 400
    }

    /**
     * HTTP status mapping convention. Used by AndroidBridge to wrap
     * an EndpointResult in a NanoHTTPD Response.
     */
    fun statusFor(result: EndpointResult): Int = result.httpStatus

    companion object {
        private const val TAG = "BurnerBridge"
        const val BURNER_ID = "burner"

        /** BAT-1735 §E: the `accounting` value for a commit / release this process can't confirm. */
        const val ACCOUNTING_UNCONFIRMED = "unconfirmed"

        /** BAT-1409 P1-K: the longest a bridge reservation may live. The default stays 60 s. */
        const val MAX_RESERVATION_TTL_MS = 120_000L

        /**
         * BAT-1409 P1-K: the reservation lifetime for a caller-supplied [ttlMs]. Null for an
         * invalid value (≤ 0 or over 10 minutes, as before); otherwise clamped to
         * [MAX_RESERVATION_TTL_MS]. This shortens how long one reservation lives; it does not bound
         * signing (S6′).
         */
        fun reservationTtlMs(ttlMs: Long): Long? {
            if (ttlMs <= 0 || ttlMs > 10 * 60_000L) return null
            return minOf(ttlMs, MAX_RESERVATION_TTL_MS)
        }
    }
}
