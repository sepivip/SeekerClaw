// SeekerClaw — wallet/dispatch.js
// BAT-582 Phase 5 — autonomy gate.
//
// Routes a tool's unsigned transaction through the right wallet (burner or
// main) based on caps/preflight.routeFor(). Handles burner reservation,
// signing, broadcast (via caller-supplied callback), and commit/release.
//
// WHY THIS EXISTS
// ---------------
// Five tools (solana_send, solana_swap, jupiter_trigger_create,
// jupiter_dca_create, plus the two Jupiter cancels) share the exact same
// routing logic but differ in how the signed tx is broadcast (RPC vs Jupiter
// Ultra vs Jupiter Trigger vs Jupiter Recurring). This helper keeps the
// branchy reservation / commit / release dance in ONE place; the per-tool
// handlers stay focused on tx construction + post-broadcast bookkeeping.
//
// HARD RULES (per BAT-582 contract v1.4)
// --------------------------------------
//   - Per-tool principal extraction lives in caps/preflight.js's routeFor —
//     never inside the signer. Caller passes (toolName, args); routeFor
//     decides the routing.
//   - Burner key NEVER in Node. getWallet('burner').signer() is a thin
//     bridge wrapper; it doesn't see key bytes.
//   - Cancels don't consume principal but ARE ownership-gated. A cancel
//     reserves a zero-amount `burner.cancel.sol` reservation (BAT-1735: allowed
//     during a recovery hold and with caps at 0), signs, and releases it.
//   - BAT-1735 Part 2: Kotlin decides whether a spend counts against the cap
//     from its own ledger (a SIGNED hold always counts, even on release). Every
//     routeAndSign exit after the reservation carries `capAccounting`
//     (wallet/cap-accounting). The zero-amount cancel / sign-in helpers report
//     nothing: their reservations never count.
//   - Single canonical writer for cap state: only Android writes; Node calls
//     bridge endpoints. No Node module touches CrossProcessStore directly.
//
// /BURNER/SIGN-AND-SEND IS A 501 STUB IN PHASE 4
// ----------------------------------------------
// Phase 2 left BurnerBridgeEndpoints.handleSignAndSend returning HTTP 501
// `broadcast_not_implemented` because the atomic Android-side broadcast
// path was scoped to a later phase. Phase 5 implements the autonomy gate
// WITHOUT finishing the atomic sign-and-send: instead we use the explicit
//
//     /burner/reserve  →  /burner/sign-transaction  →  Node-side broadcast
//                                                       (RPC or Jupiter)
//                      →  /burner/commit            (success)
//                      →  /burner/release           (failure)
//
// This is functionally equivalent for V1 (the burner key never leaves
// Android either way) and unblocks Phase 5. A future phase MAY collapse
// the three-step dance into a single bridge call once Android wires up
// RPC broadcast — at that point this helper switches to signAndSend
// with a one-line change.

'use strict';

const { getWallet } = require('./index');
const { routeFor } = require('../caps/preflight');
const { androidBridgeCall } = require('../bridge');
const { CAP_RAISE_HINT } = require('./cap-hint');
const { isBridgeLedgerError, isStatusBlockReason, ledgerMessage } = require('./ledger-state');
const { accountingFromBridge, capAccountingFields, UNCONFIRMED, COUNTED } = require('./cap-accounting');
const { INVALID_AMOUNT_MESSAGE } = require('../caps/amount');
const { log } = require('../config');

// BAT-1735: the zero-amount reservation name a cancel uses (CapEnforcer.Names.CANCEL_SOL).
const CANCEL_CAP_NAME = 'burner.cancel.sol';

// BAT-1735: a bridge mutation refused for a ledger reason (ledger_busy, storage_failure,
// ledger_unreadable, lifecycle_incomplete, record_missing, recovery_hold, wallet_reset,
// reservation_already_signed) keeps its code and gets the repair / try-again message. None of these
// is ever turned into a main-wallet route, and none of the messages mentions the main wallet.
function _bridgeError(res, fallbackError, fallbackReason) {
    const error = res && res.error ? res.error : fallbackError;
    if (isBridgeLedgerError(error)) {
        return { error, reason: ledgerMessage(error, res && res.spendBlockedUntilMs) };
    }
    return { error, reason: res && res.reason ? res.reason : fallbackReason };
}

/**
 * Route + sign + broadcast a tool's unsigned transaction through the
 * appropriate wallet.
 *
 * @param {Object} args
 * @param {string} args.toolName            - tool name for routing decisions
 * @param {Object} args.toolArgs            - args passed to the tool (for principal extraction)
 * @param {string} args.unsignedTxBase64    - serialized tx (base64) — NOT signed
 * @param {string} [args.broadcastVia]      - 'rpc' | 'jupiter' (advisory hint, used for sign-and-send)
 * @param {Function} args.broadcast         - async function(txBase64, signer, ctx) → {signature, ...}
 *                                            Caller-owned: each tool has its own broadcast (Jupiter Ultra,
 *                                            Trigger, Recurring, or RPC). On failure, throw or return
 *                                            {error}. Helper handles release on error.
 *                                            ctx = { wallet: 'burner' | 'main', signed: bool }
 *                                            - wallet: which path was chosen
 *                                            - signed: true when txBase64 is the signed bytes (burner
 *                                              path); false when caller must sign first (main path)
 * @param {string} [args.flowName]          - log tag for diagnostics
 * @param {Object|null} [args.forceRouting] - { routingDecision, underCap, principalAtomic, capName }
 *                                            Pre-decided routing the caller observed a runtime
 *                                            constraint for (e.g., burner under-cap but pubkey
 *                                            unreachable → force main). Bypasses routeFor().
 * @param {Object|null} [args.expectedDelta] - BAT-1013 burner-policy expectedDelta envelope:
 *                                            { kind: 'jupiter_swap_immediate' | 'jupiter_trigger_create_deposit'
 *                                              | 'jupiter_dca_create_deposit' | 'solana_send'
 *                                              | 'agent_pay_x402' | 'zero_value_cancel'
 *                                              | 'zero_value_auth',
 *                                              ... per-kind required + optional fields }.
 *                                            Forwarded into BurnerSigner.signTransaction() (or
 *                                            signAndSend() on the atomic path) for the
 *                                            validateBurnerTx chokepoint. REQUIRED when
 *                                            routingDecision === 'burner'; ignored on main path.
 * @param {boolean} [args.allowPartiallySigned] - When true, the tx is allowed to already carry
 *                                            cosigner signatures (x402 v2 partially-signed flow)
 *                                            and burner-policy permits the cosigned signer mode
 *                                            with caller-declared feePayerAllowlist. Default false.
 *
 * @returns {Promise<{
 *     ok: boolean,
 *     wallet: 'burner' | 'main',
 *     signature?: string,
 *     broadcastResult?: any,
 *     error?: string,
 *     reason?: string,
 *     policyClass?: string,
 *     capAccounting?: 'counted' | 'not_counted' | 'unconfirmed', // BAT-1735: every burner exit after the reservation
 *     capAtomic?: string | null,   // the reserved amount, in capName's unit
 *     capName?: string | null,
 *     capStage?: 'sign',           // the failure came back from the sign step: nothing was sent
 * }>}
 *
 * NOTE: this helper assumes the confirmation gate in ai.js has already
 * cleared the tool dispatch. For routing=burner+overCap, the gate would
 * have returned "block" before the handler ran. Defensive check is kept
 * here as belt-and-suspenders — if routing says under-cap=false at this
 * point, something raced or the gate was bypassed; we return an error.
 */
// CodeRabbit #414: `expectedDelta` has NO default — an omitted value must reach
// the policy gate as `undefined` and fail closed (missing_expected_delta), not be
// silently normalized to a no-gate `null`. Every current caller passes it explicitly
// (object to gate; explicit `null` only for DCA's no-gate deposit).
async function routeAndSign({ toolName, toolArgs, unsignedTxBase64, broadcastVia = 'rpc', broadcast, flowName = toolName, forceRouting = null, expectedDelta, allowPartiallySigned = false }) {
    // 1. Decide routing.
    let route;
    if (forceRouting && (forceRouting.routingDecision === 'burner' || forceRouting.routingDecision === 'main')) {
        // Caller already decided routing (e.g. handler observed a runtime
        // constraint routeFor can't see, like "burner is in cap-allowing
        // state per /burner/status, but the burner pubkey itself isn't
        // reachable so we MUST fall back to main"). routeFor would otherwise
        // re-compute routing from `toolArgs` alone and possibly return a
        // burner decision the caller knew it had to override, producing a
        // signer/fee-payer mismatch (PR #388 R2 finding).
        route = {
            routingDecision: forceRouting.routingDecision,
            underCap: forceRouting.underCap !== undefined ? forceRouting.underCap : true,
            principalAtomic: forceRouting.principalAtomic !== undefined ? forceRouting.principalAtomic : null,
            capName: forceRouting.capName !== undefined ? forceRouting.capName : null,
            // BAT-1735: keep the ledger stop (or input error) the caller observed.
            reason: forceRouting.reason,
            ledgerBlocked: forceRouting.ledgerBlocked === true,
            spendBlockedUntilMs: forceRouting.spendBlockedUntilMs,
            inputError: forceRouting.inputError === true,
            message: forceRouting.message,
        };
    } else {
        try {
            route = await routeFor(toolName, toolArgs || {});
        } catch (e) {
            log(`[${flowName}] routeFor failed: ${e.message}`, 'WARN');
            // BAT-1735: fail CLOSED. Pre-fix this degraded to the main wallet;
            // an unknown routing state must not become a main-wallet route for
            // what may be a burner spend.
            return {
                ok: false,
                wallet: 'burner',
                error: 'ledger_unavailable',
                reason: ledgerMessage('ledger_unavailable'),
            };
        }
    }

    // 2. Burner over-cap defensive — gate should have blocked, but if we
    // got here, refuse to spend.
    //
    // BAT-1735: a ledger stop (failed status read, or a ledger that is not
    // ok/retired) passes its own code and repair step through — it is not an
    // over-cap, and its message carries no main-wallet or cap-raise hint.
    if (route.routingDecision === 'burner' && route.underCap === false) {
        // BAT-1735 (Codex decision 2): an amount that can't be read exactly is an input error.
        if (route.inputError === true || route.reason === 'invalid_amount') {
            return { ok: false, wallet: 'burner', error: 'invalid_amount', reason: route.message || INVALID_AMOUNT_MESSAGE };
        }
        if (route.ledgerBlocked === true || isStatusBlockReason(route.reason)) {
            return {
                ok: false,
                wallet: 'burner',
                error: route.reason,
                reason: ledgerMessage(route.reason, route.spendBlockedUntilMs),
            };
        }
        return {
            ok: false,
            wallet: 'burner',
            error: 'burner_over_cap',
            reason:
                'Burner over cap, so nothing was signed. Lower the amount. ' +
                `${CAP_RAISE_HINT}`,
        };
    }

    // 3. Main path: existing MWA flow. broadcast callback decides whether
    // to use sign-only + Jupiter execute, or sign-and-send via /solana/sign.
    // We pass the UNSIGNED tx to the callback so it can choose the right
    // MWA endpoint (sign-only for Jupiter, sign-and-send for solana_send).
    if (route.routingDecision === 'main') {
        const main = getWallet('main');
        try {
            const result = await broadcast(unsignedTxBase64, main.signer(), { wallet: 'main', signed: false });
            if (result && result.error) {
                return { ok: false, wallet: 'main', error: result.error, reason: result.reason };
            }
            // Mirror burner-path shape: broadcastResult is the FULL callback
            // return so callers can pick out per-tool fields (e.g.,
            // dispatchResult.broadcastResult.recurring) without branching
            // on which wallet signed.
            return { ok: true, wallet: 'main', signature: result && result.signature, broadcastResult: result };
        } catch (e) {
            return { ok: false, wallet: 'main', error: 'broadcast_failed', reason: e.message };
        }
    }

    // 4. Burner under-cap path: reserve → sign-transaction → broadcast → commit / release.
    const burner = getWallet('burner');
    if (!burner) {
        return { ok: false, wallet: 'burner', error: 'no_burner_wallet', reason: 'getWallet("burner") returned null' };
    }

    // 4a. Reserve.
    const reserveBody = {
        name: route.capName,
        atomicAmount: route.principalAtomic,
        ttlMs: 60000,
    };
    const reserveRes = await androidBridgeCall('/burner/reserve', reserveBody, 5000);
    if (!reserveRes || reserveRes.error) {
        // BAT-1735: ledger_busy → "try again"; ledger_unreadable /
        // lifecycle_incomplete / record_missing / recovery_hold → repair step;
        // storage_failure → try again. No main hint on any of them.
        return {
            ok: false,
            wallet: 'burner',
            ..._bridgeError(reserveRes, 'reserve_failed', 'bridge_unreachable'),
        };
    }
    const reservationId = reserveRes.reservationId;
    if (!reservationId) {
        return { ok: false, wallet: 'burner', error: 'reserve_failed', reason: 'no reservationId returned' };
    }
    // The amount reserved (atomic units of capName), reported with the accounting (the swap retry loop).
    const capAtomic = route.principalAtomic == null ? null : String(route.principalAtomic);
    const capName = route.capName == null ? null : String(route.capName);

    // 4b. Sign-only via burner. The Phase 4 stub of /burner/sign-and-send
    // returns 501; we explicitly use sign-transaction + Node-side broadcast
    // until that endpoint is finished (see file header).
    //
    // BAT-1013 Phase 3 / BAT-1060: ALWAYS forward `expectedDelta` to BurnerSigner —
    // an object (gated: the policy gate rejects on delta mismatch / drainer opcode /
    // signer-mode violation BEFORE the bridge call) or explicit `null` (a no-gate
    // flow like DCA deposit / cancel / zero-cap, where there is no pre-sign delta to
    // validate). Forwarding null explicitly (instead of dropping it) lets the gate
    // distinguish that intentional no-gate signal from an omitted-field caller bug,
    // which now fails closed (missing_expected_delta). `allowPartiallySigned` is
    // passed through for x402 v2 cosigned-facilitator flows.
    let signedTxBase64;
    try {
        const signOpts = { reservationId, expectedDelta };
        if (allowPartiallySigned === true) signOpts.allowPartiallySigned = true;
        const signed = await burner.signer().signTransaction(unsignedTxBase64, signOpts);
        if (!signed || signed.error) {
            // BAT-1735 Part 2: Kotlin counts this only if it already signed (e.g. the
            // handoff refused after the KeyVault signed, or the sign call timed out).
            const capAccounting = await _release(reservationId, signed && signed.error ? signed.error : 'sign_failed');
            // BAT-1735: wallet_reset / reservation_already_signed / ledger_busy /
            // storage_failure / ledger_unreadable keep their code with a repair
            // or try-again message.
            return {
                ok: false,
                wallet: 'burner',
                ..._bridgeError(signed, 'sign_failed', 'signing failed'),
                policyClass: signed && signed.policyClass,
                capAccounting,
                capAtomic,
                capName,
                capStage: 'sign',
            };
        }
        signedTxBase64 = signed.signedTxBase64;
        if (!signedTxBase64) {
            const capAccounting = await _release(reservationId, 'no_signed_tx');
            return { ok: false, wallet: 'burner', error: 'sign_failed', reason: 'no signedTxBase64 in response', capAccounting, capAtomic, capName, capStage: 'sign' };
        }
    } catch (e) {
        const capAccounting = await _release(reservationId, 'sign_threw');
        return { ok: false, wallet: 'burner', error: 'sign_failed', reason: e.message, capAccounting, capAtomic, capName, capStage: 'sign' };
    }

    // 4c. Broadcast via caller-supplied callback. Caller knows which
    // execute API (RPC vs Jupiter) is appropriate. Burner path: callback
    // receives the SIGNED tx and just broadcasts.
    let broadcastResult;
    try {
        broadcastResult = await broadcast(signedTxBase64, burner.signer(), { wallet: 'burner', signed: true });
        if (!broadcastResult || broadcastResult.error) {
            // BAT-1735 Part 2: the bytes were signed, so Kotlin COUNTS this release:
            // a failed or timed-out broadcast (or Ultra `Failed`) may still have landed.
            const capAccounting = await _release(reservationId, broadcastResult && broadcastResult.error ? broadcastResult.error : 'broadcast_failed');
            return {
                ok: false,
                wallet: 'burner',
                error: broadcastResult && broadcastResult.error ? broadcastResult.error : 'broadcast_failed',
                reason: broadcastResult && broadcastResult.reason ? broadcastResult.reason : 'broadcast returned no result',
                capAccounting,
                capAtomic,
                capName,
            };
        }
    } catch (e) {
        const capAccounting = await _release(reservationId, 'broadcast_threw');
        return { ok: false, wallet: 'burner', error: 'broadcast_failed', reason: e.message, capAccounting, capAtomic, capName };
    }

    // 4d. Commit on success — anchor the spend in the daily ledger.
    // Coerce the signature to a non-empty string or null: a broadcast callback
    // that returns a non-string `signature` (object/number from a future code
    // path) must never reach /burner/commit as a malformed value. Trigger V2's
    // ambiguous-recovery path legitimately commits with signature:null.
    const commitSignature =
        (typeof broadcastResult.signature === 'string' && broadcastResult.signature.length > 0)
            ? broadcastResult.signature
            : null;
    const capAccounting = await commitReservation(reservationId, commitSignature, `[${flowName}] commit after successful broadcast`);
    return { ok: true, wallet: 'burner', signature: broadcastResult.signature, broadcastResult, capAccounting, capAtomic, capName };
}

/**
 * BAT-1735 Part 2: commit a completed spend and report what it did to the cap ('counted' or
 * 'unconfirmed'; a commit never answers "not counted"). No retry: an unconfirmed commit leaves the
 * signed hold pending, where it keeps counting, and the sweep counts it after its TTL. The spend
 * already happened, so the caller's result stays a success either way. `logPrefix` keeps each
 * caller's WARN text (documented in DIAGNOSTICS): `<prefix> failed: …` / `<prefix> not confirmed: …`.
 */
async function commitReservation(reservationId, signature, logPrefix) {
    let res = null;
    try {
        res = await androidBridgeCall('/burner/commit', { reservationId, signature }, 5000);
    } catch (e) {
        log(`${logPrefix} failed: ${e.message}`, 'WARN');
        return UNCONFIRMED;
    }
    const accounting = accountingFromBridge(res);
    if (accounting !== COUNTED) {
        // ledger_busy / storage_failure / ledger_unreadable, or reservation_not_found for an id
        // whose earlier commit wrote without confirming (Codex decision 3): still held or counted.
        log(`${logPrefix} not confirmed: ${(res && res.error) || 'no counted flag'}; accounting unconfirmed`, 'WARN');
        return UNCONFIRMED;
    }
    return accounting;
}

/**
 * BAT-582 Phase 5 — sign a Jupiter-cancel tx. Cancels DON'T consume
 * principal: ownership-gated only.
 *
 * Per contract v1.4 "Cap principal per tool": cancel tools "reserve `0`
 * and are ownership-gated". Implementation:
 *   1. Reserve atomicAmount=0 under `burner.cancel.sol` — Android's
 *      CapEnforcer.reserve requires an active burner wallet but no cap
 *      and no recovery-hold check (BAT-1735: a user can still cancel an
 *      open order after a spending-record reset). Returns a reservationId.
 *   2. /burner/sign-transaction with the reservationId.
 *   3. Caller broadcasts (Jupiter Trigger / DCA cancel API).
 *   4. /burner/release — a zero-amount reservation is dropped, never
 *      counted, so it doesn't sit in pending.
 *
 * The agent-facing semantic: a burner-owned Jupiter cancel goes through
 * silently (confirmation policy = "none"). A main-owned cancel pops MWA.
 * An "unknown" creator (order created on another device) defaults to the
 * main path with a confirmation popup AND a diagnostic.
 */
async function signCancelViaBurner({ unsignedTxBase64, broadcast, flowName = 'cancel', expectedDelta = null }) {
    const burner = getWallet('burner');
    if (!burner) {
        return { ok: false, wallet: 'burner', error: 'no_burner_wallet', reason: 'getWallet("burner") returned null' };
    }

    // Reserve atomicAmount=0 under the cancel name. This verifies the burner
    // wallet is active (the only check a cancel needs) without touching cap
    // state. BAT-1735: allowed during a recovery hold and with every cap at 0, so
    // an open order can still be cancelled after a spending-record reset.
    const reserveRes = await _cancelReserve();
    if (!reserveRes.ok) {
        return { ok: false, wallet: 'burner', error: reserveRes.error, reason: reserveRes.reason };
    }
    const reservationId = reserveRes.reservationId;

    // Sign.
    //
    // BAT-1013 Phase 3: pass an `expectedDelta` of kind `zero_value_cancel`
    // by default. Cancels return SOL rent to the burner (net SOL delta
    // ≥ -ZERO_VALUE_SOL_HEADROOM_LAMPORTS) and have no expected token
    // movement on burner-owned accounts beyond what the drainer-opcode
    // walk allows. Callers can override with a more specific
    // `expectedDelta` (e.g. a Jupiter cancel that returns a known refund
    // amount); when omitted, the default zero-value contract applies.
    const effectiveExpectedDelta = expectedDelta || {
        kind: 'zero_value_cancel',
        signerMode: 'burner_only',
        allowedInstructionClasses: ['token_close', 'memo', 'compute_budget', 'system_create_account_for_ata'],
        burnerOwnedAccounts: [],
    };
    let signedTxBase64;
    try {
        const signed = await burner.signer().signTransaction(unsignedTxBase64, {
            reservationId,
            expectedDelta: effectiveExpectedDelta,
        });
        if (!signed || signed.error) {
            await _release(reservationId, signed && signed.error ? signed.error : 'sign_failed');
            return {
                ok: false,
                wallet: 'burner',
                ..._bridgeError(signed, 'sign_failed', 'signing failed'),
                policyClass: signed && signed.policyClass,
            };
        }
        signedTxBase64 = signed.signedTxBase64;
        if (!signedTxBase64) {
            await _release(reservationId, 'no_signed_tx');
            return { ok: false, wallet: 'burner', error: 'sign_failed', reason: 'no signedTxBase64 in response' };
        }
    } catch (e) {
        await _release(reservationId, 'sign_threw');
        return { ok: false, wallet: 'burner', error: 'sign_failed', reason: e.message };
    }

    // Broadcast.
    let broadcastResult;
    try {
        broadcastResult = await broadcast(signedTxBase64, burner.signer(), { wallet: 'burner', signed: true });
        if (!broadcastResult || broadcastResult.error) {
            await _release(reservationId, broadcastResult && broadcastResult.error ? broadcastResult.error : 'broadcast_failed');
            return {
                ok: false,
                wallet: 'burner',
                error: broadcastResult && broadcastResult.error ? broadcastResult.error : 'broadcast_failed',
                reason: broadcastResult && broadcastResult.reason ? broadcastResult.reason : 'broadcast returned no result',
            };
        }
    } catch (e) {
        await _release(reservationId, 'broadcast_threw');
        return { ok: false, wallet: 'burner', error: 'broadcast_failed', reason: e.message };
    }

    // Release the cancel reservation — cancels don't consume principal,
    // so we deliberately release (not commit). The zero-amount reservation
    // never affected cap state; release just clears the pending entry.
    await releaseReservation(reservationId, 'cancel_complete', `[${flowName}] release after successful cancel`);

    return { ok: true, wallet: 'burner', signature: broadcastResult.signature, broadcastResult };
}

/**
 * BAT-1735 Part 2: end a reservation and report what it did to the cap. Kotlin decides from its
 * own ledger, never from `reason`: a SIGNED hold is counted, an unsigned (or zero-amount) one
 * dropped. Returns 'counted' | 'not_counted' | 'unconfirmed'. An unconfirmed release (refused, or
 * the call failed) leaves the hold pending, where it keeps counting; the TTL sweep then counts a
 * signed hold and drops an unsigned one. No retry. `logPrefix` keeps each caller's WARN text
 * (documented in DIAGNOSTICS): `<prefix> failed: …` / `<prefix> not confirmed: …`.
 */
async function releaseReservation(reservationId, reason, logPrefix = null) {
    if (!reservationId) return UNCONFIRMED;
    const prefix = logPrefix || `[wallet/dispatch] release(${reservationId})`;
    let res = null;
    try {
        res = await androidBridgeCall('/burner/release', { reservationId, reason: String(reason || 'released') }, 5000);
    } catch (e) {
        log(`${prefix} failed: ${e.message}`, 'WARN');
        return UNCONFIRMED;
    }
    const accounting = accountingFromBridge(res);
    if (accounting === UNCONFIRMED) {
        log(`${prefix} not confirmed: ${(res && res.error) || 'no counted flag'}; accounting unconfirmed`, 'WARN');
    }
    return accounting;
}

// A failed spend's release (wallet/dispatch's own log prefix).
function _release(reservationId, reason) {
    return releaseReservation(reservationId, reason);
}

/**
 * BAT-582 Phase 5 — fire-and-forget Jupiter ownership write.
 *
 * Called by Jupiter create tools after a successful broadcast. Failure
 * here does NOT unwind the create — per contract v1.4 "tool returns the
 * order successfully but logs a diagnostic; subsequent cancel falls back
 * to the 'unknown order → main + confirm + diagnostic' path."
 */
async function recordJupiterOwnership(orderId, creatorWalletRole, flowName = 'jupiter') {
    if (!orderId || (creatorWalletRole !== 'burner' && creatorWalletRole !== 'main')) {
        log(`[${flowName}] recordJupiterOwnership skipped: orderId=${orderId} role=${creatorWalletRole}`, 'WARN');
        return { ok: false, error: 'invalid_input' };
    }
    try {
        const res = await androidBridgeCall('/jupiter/order-owner/set', {
            orderId,
            creatorWalletRole,
        }, 5000);
        if (!res || res.error) {
            log(`[${flowName}] /jupiter/order-owner/set failed: ${res && res.error ? res.error : 'no response'} — cancel will fall back to 'unknown' path`, 'WARN');
            return { ok: false, error: res && res.error ? res.error : 'bridge_unreachable' };
        }
        return { ok: true };
    } catch (e) {
        log(`[${flowName}] /jupiter/order-owner/set threw: ${e.message}`, 'WARN');
        return { ok: false, error: 'bridge_threw' };
    }
}

/**
 * BAT-697 PR B — sign a Jupiter Trigger V2 auth-challenge / deposit /
 * confirm-cancel transaction via the burner WITHOUT consuming cap
 * principal. Used for transaction-challenge V2 auth flows where the
 * tx is a Memo-only auth payload (no value movement) and for the
 * "sign a single tx, no broadcast" subpath shared by V2 cancel
 * step-2 and ambiguous-create recovery.
 *
 * Differs from signCancelViaBurner in three ways:
 *   - Caller controls broadcast (or skips it entirely — useful for auth
 *     challenges where the "broadcast" is just POSTing to /auth/verify).
 *   - No ownership tracking (no order ID exists yet for auth or for
 *     create-deposit).
 *   - 0-amount reservation: never touches cap state; always released,
 *     never committed. It needs a configured per-tx cap, except with
 *     `purpose: 'cancel'` (the cancel reservation needs only an active
 *     burner wallet, BAT-1735).
 *
 * Returns { ok: true, signedTxBase64 } or { ok: false, error, reason }.
 *
 * Callers MUST call the broadcast/HTTP step themselves and not bake
 * cap-state semantics around it — this helper is signing-only.
 */
// PR #388 R2: zero-cap reserve must work for any user whose burner has at
// least one cap configured, not just users with a SOL cap. A user with
// USDC-only caps (capPerTxSol: '0', capPerTxUsdc: set) routes USDC spends
// through the burner; pre-fix this helper always reserved against the SOL
// cap and would fail `burner_not_configured` for those users — blocking
// V2 USDC orders before any deposit signing. We try SOL first (the common
// case), then fall back to USDC on the specific `burner_not_configured`
// error (and ONLY that error — other failures bubble up unchanged so we
// don't mask transient issues).
const _ZERO_CAP_CANDIDATES = ['burner.pertx.sol', 'burner.pertx.usdc'];
async function _zeroCapReserveAny() {
    let lastErr = null;
    for (const name of _ZERO_CAP_CANDIDATES) {
        const res = await androidBridgeCall('/burner/reserve', {
            name,
            atomicAmount: '0',
            ttlMs: 60000,
        }, 5000);
        if (res && !res.error && res.reservationId) {
            return { ok: true, reservationId: res.reservationId, capName: name };
        }
        lastErr = res;
        // Only fall through to the next candidate when the burner reports
        // "not configured" against THIS cap (which means the asset cap
        // for this name is unset, not that the burner itself is missing).
        // Bridge unreachable / TTL / other errors short-circuit so we
        // don't paper over a real failure with a second redundant call.
        if (!res || res.error !== 'burner_not_configured') break;
    }
    return {
        ok: false,
        ..._bridgeError(lastErr, 'reserve_failed',
            `zero-cap reservation failed against all candidate caps (${_ZERO_CAP_CANDIDATES.join(', ')})`),
    };
}

// BAT-1735: a cancel reservation (zero amount, the cancel name). Allowed during a recovery hold and
// with every cap at 0; still refused for a wallet that is not active.
async function _cancelReserve() {
    const res = await androidBridgeCall('/burner/reserve', { name: CANCEL_CAP_NAME, atomicAmount: '0', ttlMs: 60000 }, 5000);
    if (res && !res.error && res.reservationId) {
        return { ok: true, reservationId: res.reservationId, capName: CANCEL_CAP_NAME };
    }
    return { ok: false, ..._bridgeError(res, 'reserve_failed', 'cancel reservation failed') };
}

// `purpose: 'cancel'` (a V2 cancel of a burner-owned order, and the auth that cancel needs) reserves
// under the cancel name. Every other zero-cap sign still needs a configured cap.
async function signZeroCapTxViaBurner({ unsignedTxBase64, flowName = 'zero-cap-sign', expectedDelta = null, purpose = null }) {
    const burner = getWallet('burner');
    if (!burner) {
        return { ok: false, error: 'no_burner_wallet', reason: 'getWallet("burner") returned null' };
    }
    const reserveRes = purpose === 'cancel' ? await _cancelReserve() : await _zeroCapReserveAny();
    if (!reserveRes.ok) {
        return { ok: false, error: reserveRes.error, reason: reserveRes.reason };
    }
    const reservationId = reserveRes.reservationId;

    // BAT-1013 Phase 3: zero-cap signs (V2 auth challenges, V2 cancel
    // step-2, ambiguous-recovery deposit signs) declare `zero_value_auth`
    // by default. Callers can override with a tighter `expectedDelta`.
    const effectiveExpectedDelta = expectedDelta || {
        kind: 'zero_value_auth',
        signerMode: 'burner_only',
        allowedInstructionClasses: ['memo', 'compute_budget'],
        burnerOwnedAccounts: [],
    };
    let signedTxBase64;
    try {
        const signed = await burner.signer().signTransaction(unsignedTxBase64, {
            reservationId,
            expectedDelta: effectiveExpectedDelta,
        });
        if (!signed || signed.error) {
            await _release(reservationId, signed && signed.error ? signed.error : 'sign_failed');
            return {
                ok: false,
                ..._bridgeError(signed, 'sign_failed', 'signing failed'),
                policyClass: signed && signed.policyClass,
            };
        }
        signedTxBase64 = signed.signedTxBase64;
        if (!signedTxBase64) {
            await _release(reservationId, 'no_signed_tx');
            return { ok: false, error: 'sign_failed', reason: 'no signedTxBase64 in response' };
        }
    } catch (e) {
        await _release(reservationId, 'sign_threw');
        return { ok: false, error: 'sign_failed', reason: e.message };
    }

    // Always release — zero-cap reservation never accumulates spend.
    await releaseReservation(reservationId, `${flowName}_complete`, `[${flowName}] release after zero-cap sign`);

    return { ok: true, signedTxBase64 };
}

// BAT-1039: forward a dispatch/sign rejection to a tool handler's return WITHOUT
// dropping policyClass. routeAndSign / signCancelViaBurner /
// signZeroCapTxViaBurner all return { ok:false, error, reason, policyClass } on
// a burner-policy reject, but tool handlers historically unwrapped to a bare
// { error, reason }, dropping the security classification before it reached the
// AI tool loop (executeTool). This returns a STRICT SUPERSET of { error, reason }
// so callers reading only those are unaffected. policyClass is forwarded
// UNCHANGED — it is NEVER inferred from the error name (a security code such as
// simulation_delta_mismatch has no drainer_* prefix yet is still security-class).
//
// BAT-1735 Part 2: a burner failure after the reservation also carries `capAccounting` (and a
// `capAccountingNote` when there is something to tell the user); see wallet/cap-accounting.
function forwardDispatchError(result) {
    return {
        error: result && result.error,
        reason: result && result.reason,
        policyClass: result && result.policyClass,
        ...capAccountingFields(result),
    };
}

module.exports = {
    routeAndSign,
    signCancelViaBurner,
    signZeroCapTxViaBurner,
    recordJupiterOwnership,
    forwardDispatchError,
    releaseReservation,
    commitReservation,
    CANCEL_CAP_NAME,
};
