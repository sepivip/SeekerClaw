// wallet/ledger-state.js — BAT-1735 Part 1 (contract v2.2 §2): the burner spending record
// ("ledger") outranks `configured`.
//
// /burner/status keeps its shape and adds `ledger`:
//   ok | unreadable | lifecycle_incomplete | record_missing | recovery_hold | retired | unavailable
// plus `spendBlockedUntilMs` (epoch ms) when ledger === 'recovery_hold'.
//
// `configured` only means "the burner key decrypts". It is false in the middle of a Wipe or a first
// Import, so it must never be read before `ledger`. The rule, everywhere a spend is routed or gated:
//   - ledger 'ok'      → today's behaviour (configured → burner; not configured → no-burner policy),
//                        but only when `configured` is a boolean — otherwise it counts as unavailable;
//   - ledger 'retired' → the user retired the burner: exactly like configured:false;
//   - anything else, a MISSING ledger field, or a failed / errored status call → the burner spend
//     STOPS with a repair message. It is never routed to the main wallet, and no message here
//     mentions the main wallet.
//
// Pure module: no deps, no IO, nothing runs at load.

'use strict';

// Typed ledger value → the stable block code the agent and the tool results carry.
const LEDGER_BLOCK_CODES = Object.freeze({
    unreadable: 'ledger_unreadable',
    lifecycle_incomplete: 'lifecycle_incomplete',
    record_missing: 'record_missing',
    recovery_hold: 'recovery_hold',
    unavailable: 'ledger_unavailable',
});

// Status-call failure (no reply, timeout, error envelope) is pinned separately from a typed
// `ledger: "unavailable"` reply (Codex G3). Same outcome (stop, try again), different code.
const STATUS_CALL_FAILED = 'bridge_unreachable';

// Every reason a /burner/status read can stop a burner spend with.
const STATUS_BLOCK_REASONS = Object.freeze(new Set([
    ...Object.values(LEDGER_BLOCK_CODES),
    STATUS_CALL_FAILED,
]));

// Codes the bridge mutations can return (/burner/reserve, /burner/sign-transaction,
// /burner/commit, /burner/release). None of them may be turned into a main-wallet route.
const BRIDGE_LEDGER_ERRORS = Object.freeze(new Set([
    'ledger_unreadable',
    'lifecycle_incomplete',
    'record_missing',
    'recovery_hold',
    'ledger_unavailable',
    'ledger_busy',
    'storage_failure',
    'wallet_reset',
    'reservation_already_signed',
]));

// The only routeFor / wouldReserve reasons that mean "the amount is over a cap". Main-wallet
// retry guidance is offered for these and nothing else (a ledger stop is not an over-cap).
const GENUINE_OVER_CAP_REASONS = Object.freeze(new Set([
    'over_per_tx_or_window_cap',
    'window_cap_would_be_exceeded',
]));

function isGenuineOverCap(reason) {
    return typeof reason === 'string' && GENUINE_OVER_CAP_REASONS.has(reason);
}

function _utcTime(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
    try { return new Date(ms).toISOString(); } catch (_) { return null; }
}

/**
 * The repair message for a block / bridge code. Never mentions the main wallet.
 * @param {string} code
 * @param {number} [spendBlockedUntilMs] - recovery_hold only
 * @returns {string|null} null for a code this module does not own
 */
function ledgerMessage(code, spendBlockedUntilMs) {
    switch (code) {
        case 'ledger_unreadable':
            return 'The burner wallet\'s spending record can\'t be read, so burner spending is stopped and nothing was sent. To repair: Settings → Burner Wallet → Reset spending record (or Wipe).';
        case 'lifecycle_incomplete':
            return 'A burner wallet wipe or import did not finish, so burner spending is stopped and nothing was sent. To repair: finish the wipe or import in Settings → Burner Wallet.';
        case 'record_missing':
            return 'The burner wallet has no spending record, so burner spending is stopped and nothing was sent. To repair: Settings → Burner Wallet → Start new spending record (or Wipe).';
        case 'recovery_hold': {
            const at = _utcTime(spendBlockedUntilMs);
            // The reset (C3) also sets every cap to 0, so spending needs caps set again too.
            return `The burner wallet's spending record was reset, so nothing was sent: burner spending resumes at 00:00 UTC${at ? ` (${at})` : ''}, and the reset set the caps to 0, so they must be set again in Settings → Burner Wallet.`;
        }
        case 'ledger_unavailable':
            return 'Burner wallet status is unavailable right now, so nothing was sent. Try again in a moment; if it keeps happening, open Settings → Burner Wallet.';
        case STATUS_CALL_FAILED:
            return 'Burner wallet status could not be read (the app did not answer), so nothing was sent. Try again in a moment.';
        case 'ledger_busy':
            return 'The burner wallet\'s spending record is busy, so nothing was sent. Try again in a moment.';
        case 'storage_failure':
            return 'The burner wallet\'s spending record could not be saved, so nothing was sent. Try again in a moment; if it keeps happening, check the phone\'s free storage.';
        case 'wallet_reset':
            return 'The burner wallet was wiped or replaced while this transaction was being signed, so the signed transaction was discarded and nothing was sent.';
        case 'reservation_already_signed':
            return 'This burner spend was already signed once and cannot be signed again, so nothing new was sent. Start the action over.';
        default:
            return null;
    }
}

/**
 * Classify a /burner/status reply.
 * @param {*} status - the reply, or null when the call failed
 * @returns {{
 *   ledger: string,                 // the typed value, or 'unavailable'
 *   blockReason: string|null,       // a STATUS_BLOCK_REASONS code, or null when the spend may route
 *   configured: boolean,            // effective: ledger ok AND key decrypts (retired → false)
 *   spendBlockedUntilMs: number|null,
 * }}
 */
function classifyBurnerStatus(status) {
    if (!status || typeof status !== 'object' || status.error) {
        return { ledger: 'unavailable', blockReason: STATUS_CALL_FAILED, configured: false, spendBlockedUntilMs: null };
    }
    const ledger = typeof status.ledger === 'string' ? status.ledger : null;
    if (ledger === 'ok') {
        // `configured` must be a real boolean. A missing or malformed one is not a confirmed
        // "no burner" (Codex, PR #477): it stops like an unavailable ledger, never routes to main.
        if (typeof status.configured !== 'boolean') {
            return { ledger: 'unavailable', blockReason: LEDGER_BLOCK_CODES.unavailable, configured: false, spendBlockedUntilMs: null };
        }
        return { ledger, blockReason: null, configured: status.configured, spendBlockedUntilMs: null };
    }
    if (ledger === 'retired') {
        return { ledger, blockReason: null, configured: false, spendBlockedUntilMs: null };
    }
    const known = ledger !== null && Object.prototype.hasOwnProperty.call(LEDGER_BLOCK_CODES, ledger);
    const until = (ledger === 'recovery_hold'
        && typeof status.spendBlockedUntilMs === 'number' && Number.isFinite(status.spendBlockedUntilMs))
        ? status.spendBlockedUntilMs : null;
    return {
        // Missing or unknown value → 'unavailable' (fail closed).
        ledger: known ? ledger : 'unavailable',
        blockReason: known ? LEDGER_BLOCK_CODES[ledger] : LEDGER_BLOCK_CODES.unavailable,
        configured: false,
        spendBlockedUntilMs: until,
    };
}

/**
 * The block reason carried by a walletState built by wallet/index.js getWalletState. A state with
 * no ledger at all is treated as unavailable (fail closed) — the gate never assumes 'ok'.
 */
function blockReasonFromWalletState(ws) {
    if (!ws || typeof ws !== 'object') return LEDGER_BLOCK_CODES.unavailable;
    if (typeof ws.ledgerBlockReason === 'string' && STATUS_BLOCK_REASONS.has(ws.ledgerBlockReason)) {
        return ws.ledgerBlockReason;
    }
    if (ws.ledger === 'ok' || ws.ledger === 'retired') return null;
    if (typeof ws.ledger === 'string' && Object.prototype.hasOwnProperty.call(LEDGER_BLOCK_CODES, ws.ledger)) {
        return LEDGER_BLOCK_CODES[ws.ledger];
    }
    return LEDGER_BLOCK_CODES.unavailable;
}

function isStatusBlockReason(code) {
    return typeof code === 'string' && STATUS_BLOCK_REASONS.has(code);
}

function isBridgeLedgerError(code) {
    return typeof code === 'string' && BRIDGE_LEDGER_ERRORS.has(code);
}

module.exports = {
    LEDGER_BLOCK_CODES,
    STATUS_CALL_FAILED,
    STATUS_BLOCK_REASONS,
    BRIDGE_LEDGER_ERRORS,
    GENUINE_OVER_CAP_REASONS,
    isGenuineOverCap,
    classifyBurnerStatus,
    blockReasonFromWalletState,
    isStatusBlockReason,
    isBridgeLedgerError,
    ledgerMessage,
};
