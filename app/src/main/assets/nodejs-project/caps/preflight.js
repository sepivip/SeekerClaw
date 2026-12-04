// SeekerClaw — caps/preflight.js
// READ-ONLY cap routing. Node never writes cap state — Android is the
// canonical writer (per BAT-582 contract). This module only answers
// "would a reservation of <amount> on <name> succeed RIGHT NOW?" so
// tools can decide whether to route through burner or fall back to MWA.
//
// All cap math is BigInt against atomic-unit strings. No JS Number for
// money anywhere. If /burner/status fails or burner is unconfigured,
// preflight returns wouldAllow=false with a clear reason.
//
// BAT-1735 (contract v2.2 §2): the `ledger` field of /burner/status is read
// BEFORE `configured`. Only ledger 'ok' (then `configured` decides) or
// 'retired' (= not configured) let the no-burner policy apply. Any other
// ledger value, a missing field, or a failed status call stops the burner
// spend with a repair reason — it is never turned into a main-wallet route.

'use strict';

const { androidBridgeCall } = require('../bridge');
const { classifyBurnerStatus, ledgerMessage, GENUINE_OVER_CAP_REASONS, isGenuineOverCap } = require('../wallet/ledger-state');

/**
 * Map a cap-name (like "burner.daily.sol") to the relevant fields in a
 * /burner/status response. Centralized so adding new caps later is one edit.
 */
const CAP_MAP = {
    'burner.pertx.sol':   { capField: 'capPerTxSol',   spentField: null },
    'burner.daily.sol':   { capField: 'capDailySol',   spentField: 'spentTodaySol' },
    'burner.pertx.usdc':  { capField: 'capPerTxUsdc',  spentField: null },
    'burner.daily.usdc':  { capField: 'capDailyUsdc',  spentField: 'spentTodayUsdc' },
};

/**
 * Would reserving `atomicAmount` on `name` succeed if attempted now?
 *
 * @param {string} name - cap name from CAP_MAP
 * @param {string|bigint} atomicAmount - amount in atomic units (lamports / USDC microunits)
 * @param {object} [statusOverride] - optional pre-fetched /burner/status payload
 *   (BAT-582 R3). When provided, skips the bridge round-trip and uses this
 *   object directly. Caller is responsible for passing a fresh status — do
 *   NOT cache across event-loop ticks. Falls back to a live bridge fetch
 *   when omitted, preserving existing call sites (agent_pay.js etc.).
 * @returns {Promise<{wouldAllow: boolean, reason?: string}>}
 *
 * NEVER writes cap state. NEVER reserves. Acceptable to be slightly stale —
 * Android is the final gate at /burner/reserve and /burner/sign-* time.
 *
 * BAT-582 Phase 5: an atomicAmount of 0 is allowed and short-circuits to
 * wouldAllow=true after burner-configured check. Cancels (jupiter_*_cancel)
 * are ownership-gated, do NOT consume principal, and route through the
 * burner without reserving. Negative amounts are still rejected.
 */
async function wouldReserve(name, atomicAmount, statusOverride) {
    const cap = CAP_MAP[name];
    if (!cap) return { wouldAllow: false, reason: `unknown_cap:${name}` };

    let amt;
    try {
        amt = typeof atomicAmount === 'bigint' ? atomicAmount : BigInt(String(atomicAmount));
    } catch (_) {
        return { wouldAllow: false, reason: 'invalid_atomic_amount' };
    }
    if (amt < 0n) return { wouldAllow: false, reason: 'negative_amount' };

    // BAT-582 R3: hot-path optimization. getWalletState() reads /burner/status
    // ONCE per dispatch and threads the result down through routeFor → here.
    // When `statusOverride` is provided we skip the bridge call; otherwise
    // we fetch live (preserves direct callers like agent_pay.js).
    async function fetchStatus() {
        if (statusOverride !== undefined) return statusOverride;
        try {
            return await androidBridgeCall('/burner/status', {}, 5000);
        } catch (_) {
            return null;
        }
    }

    // BAT-582 Phase 5: zero-amount path for cancels. Still verifies burner is
    // configured (so the cancel can route to a real burner), but skips per-tx
    // and daily window math. The Android side similarly skips reserve for
    // amount=0 (handled in the cancel dispatch path — see wallet/dispatch.js).
    //
    // BAT-1735: the ledger is checked BEFORE `configured` on both paths. A
    // failed status call is `bridge_unreachable`; a non-ok ledger is its own
    // block reason (ledger_unreadable, lifecycle_incomplete, record_missing,
    // recovery_hold, ledger_unavailable). Only ledger ok/retired reach the
    // `burner_not_configured` answer.
    if (amt === 0n) {
        const status = await fetchStatus();
        const ls = classifyBurnerStatus(status);
        if (ls.blockReason) {
            return { wouldAllow: false, reason: ls.blockReason, ledgerBlocked: true, spendBlockedUntilMs: ls.spendBlockedUntilMs };
        }
        if (!ls.configured) {
            return { wouldAllow: false, reason: 'burner_not_configured' };
        }
        return { wouldAllow: true };
    }

    const status = await fetchStatus();
    const ls = classifyBurnerStatus(status);
    if (ls.blockReason) {
        return { wouldAllow: false, reason: ls.blockReason, ledgerBlocked: true, spendBlockedUntilMs: ls.spendBlockedUntilMs };
    }
    if (!ls.configured) {
        return { wouldAllow: false, reason: 'burner_not_configured' };
    }

    let capLimit;
    try {
        capLimit = BigInt(String(status[cap.capField] || '0'));
    } catch (_) {
        return { wouldAllow: false, reason: 'invalid_cap_value' };
    }

    if (amt > capLimit) {
        return { wouldAllow: false, reason: 'over_per_tx_or_window_cap' };
    }

    if (cap.spentField) {
        let spent;
        try {
            spent = BigInt(String(status[cap.spentField] || '0'));
        } catch (_) {
            return { wouldAllow: false, reason: 'invalid_spent_value' };
        }
        if (spent + amt > capLimit) {
            return { wouldAllow: false, reason: 'window_cap_would_be_exceeded' };
        }
    }

    return { wouldAllow: true };
}

// ── routeFor — wallet routing decision for write tools ───────────────────────

// Currency hint: which atomic-unit decimals + cap-name pair to use given a
// token and a tool. SOL and USDC are the only V1 cap dimensions.
const SOL_DECIMALS = 9;
const USDC_DECIMALS = 6;
// The capped-asset matchers live in a pure module shared with confirmation/policy.js.
const { USDC_MINT, isSol: _isSol, isUsdc: _isUsdc } = require('./capped-assets');

// BAT-582 R10: maximum total length for a decimal-string monetary input.
// V8's BigInt construction is O(n²) in digit count. SOL has 9 decimals
// and USDC has 6; even 1 trillion SOL is 22 lamport digits, so 40 chars
// total (int + '.' + frac) covers any realistic monetary value while
// rejecting a 10MB DoS payload. The regex pre-check has no length anchor
// of its own, so we MUST bound here BEFORE it runs to avoid
// catastrophic-backtracking-class behavior on degenerate inputs.
const _MAX_DECIMAL_INPUT_LEN = 40;

// BAT-1735: the stop message for a SOL / USDC amount that can't be read exactly.
const INVALID_AMOUNT_MESSAGE =
    'That amount can\'t be used: give it as a plain decimal with at most 9 decimal places for SOL ' +
    'or 6 for USDC (for example 0.0005). Nothing was signed.';

// BAT-1735: the spend tools routeFor serves. A blocked ledger stops every one of them, whatever
// the asset. Same set the confirmation gate routes (policy.js has no bridge / config deps).
const { SOLANA_WRITE_TOOLS: SPEND_TOOLS } = require('../confirmation/policy');
const { amountToDecimalString } = require('./amount');

// BAT-1735 (Codex decision 2, PR #477): a number goes through the SAME conversion the execution
// path uses (caps/amount.js), so `5e-7` SOL reads as 500 lamports here exactly as it does when the
// handler builds the transaction. Pre-fix String(5e-7) = "5e-7" failed the regex and a capped
// amount routed as "uncapped".
function _decimalToAtomic(decimal, decimals) {
    if (decimal == null) return null;
    const s = amountToDecimalString(decimal);
    if (s == null) return null;
    // BAT-582 R10: cap input length BEFORE the regex + BigInt() pipeline.
    // Tool args are model-controlled — without this gate a pathological
    // string (e.g. "1" repeated 10^7 times) would burn CPU and heap.
    if (s.length === 0 || s.length > _MAX_DECIMAL_INPUT_LEN) return null;
    if (!/^[0-9]+(\.[0-9]+)?$/.test(s)) return null;
    const [intPart, fracPart = ''] = s.split('.');
    if (fracPart.length > decimals) return null;
    const padded = fracPart.padEnd(decimals, '0');
    const full = (intPart + padded).replace(/^0+/, '') || '0';
    try { return BigInt(full); } catch (_) { return null; }
}

/**
 * Map (toolName, args) → { capName, principalAtomic, dailyCapName }.
 *
 * Per BAT-582 v1.4 "Cap principal per tool" table:
 *   - solana_send (SOL):  lamports of args.amount
 *   - solana_send (SPL/USDC): microunits of args.amount (only USDC counts as a USDC cap)
 *   - solana_swap: input asset's atomic amount (SOL or USDC only)
 *   - jupiter_trigger_create: making/input amount locked at create time
 *   - jupiter_dca_create: total committed (conservative) — per cycle × total cycles
 *
 * Returns null when the tool is non-spending (e.g. cancel) or the principal
 * isn't denominated in SOL or USDC (e.g. swapping BONK→JUP doesn't hit any cap;
 * the V1 design is intentionally narrow).
 *
 * BAT-1735 (Codex decision 2, PR #477): a SOL or USDC amount that can't be read
 * exactly (too many decimals for the token, not a number, too long) is an INPUT
 * error, never "uncapped": it returns `{ invalidAmount: true, capName, ... }`
 * with `principalAtomic: null`. routeFor turns that into a stop.
 */
function _principalForTool(toolName, args) {
    const a = args || {};
    const invalid = (capName, dailyCapName) => ({ invalidAmount: true, capName, dailyCapName, principalAtomic: null });

    if (toolName === 'solana_send') {
        const amount = a.amount;
        // SOL is implicit when no token field (matches existing solana_send semantics)
        if (a.token == null || _isSol(a.token)) {
            const atomic = _decimalToAtomic(amount, SOL_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.sol', 'burner.daily.sol');
            return { capName: 'burner.pertx.sol', dailyCapName: 'burner.daily.sol', principalAtomic: atomic };
        }
        if (_isUsdc(a.token)) {
            const atomic = _decimalToAtomic(amount, USDC_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.usdc', 'burner.daily.usdc');
            return { capName: 'burner.pertx.usdc', dailyCapName: 'burner.daily.usdc', principalAtomic: atomic };
        }
        return null; // other SPL → uncapped (V1 boundary)
    }

    if (toolName === 'solana_send_token') {
        // BAT-1036: USDC is the only burner-cap-gated SPL; every other classic
        // SPL is uncapped → routeFor sends it to main (MWA). The `mint` field is
        // always a base58 mint (never a symbol), so match on it directly.
        if (_isUsdc(a.mint)) {
            const atomic = _decimalToAtomic(a.amount, USDC_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.usdc', 'burner.daily.usdc');
            return { capName: 'burner.pertx.usdc', dailyCapName: 'burner.daily.usdc', principalAtomic: atomic };
        }
        return null; // other SPL → uncapped (forces main / MWA)
    }

    if (toolName === 'solana_swap') {
        const input = a.inputToken;
        const amount = a.amount;
        if (_isSol(input)) {
            const atomic = _decimalToAtomic(amount, SOL_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.sol', 'burner.daily.sol');
            return { capName: 'burner.pertx.sol', dailyCapName: 'burner.daily.sol', principalAtomic: atomic };
        }
        if (_isUsdc(input)) {
            const atomic = _decimalToAtomic(amount, USDC_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.usdc', 'burner.daily.usdc');
            return { capName: 'burner.pertx.usdc', dailyCapName: 'burner.daily.usdc', principalAtomic: atomic };
        }
        return null;
    }

    if (toolName === 'jupiter_trigger_create') {
        const input = a.inputToken;
        const amount = a.inputAmount;
        if (_isSol(input)) {
            const atomic = _decimalToAtomic(amount, SOL_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.sol', 'burner.daily.sol');
            return { capName: 'burner.pertx.sol', dailyCapName: 'burner.daily.sol', principalAtomic: atomic };
        }
        if (_isUsdc(input)) {
            const atomic = _decimalToAtomic(amount, USDC_DECIMALS);
            if (atomic == null) return invalid('burner.pertx.usdc', 'burner.daily.usdc');
            return { capName: 'burner.pertx.usdc', dailyCapName: 'burner.daily.usdc', principalAtomic: atomic };
        }
        return null;
    }

    if (toolName === 'jupiter_dca_create') {
        // Conservative: total commitment = amountPerCycle × totalCycles (default 30 per existing tool default)
        const input = a.inputToken;
        const perCycle = a.amountPerCycle;
        // BAT-582 R3: accept numeric strings ("10") in addition to numbers.
        // The agent — especially via prompt-injected JSON — frequently emits
        // numeric fields as strings. Without this normalization the cap math
        // silently used the 30-cycle default, under-reporting the actual
        // committed principal (e.g. agent says totalCycles="10", we'd compute
        // for 30 cycles and reject borderline-fitting orders, OR worse, the
        // confirmation message would show "Cycles: 10, Total deposit: <30×>"
        // and the user approves a number that doesn't match what they see).
        // BAT-582 R7: store cycles as BigInt to preserve precision for very
        // large digit strings. `parseInt(s, 10)` truncates to a Number first,
        // losing precision past 2^53-1 — a corrupted `cycles` here gives wrong
        // cap-math (perCycle × cycles) and either over- or under-charges the
        // burner's daily/per-tx caps. Number path is config/internal-only and
        // assumed within Number.MAX_SAFE_INTEGER; string path is agent-controlled
        // and must round-trip arbitrarily large digit strings safely.
        let cyclesBig = 30n;
        if (typeof a.totalCycles === 'number' && a.totalCycles > 0 && Number.isFinite(a.totalCycles) && Number.isInteger(a.totalCycles)) {
            cyclesBig = BigInt(a.totalCycles);
        } else if (typeof a.totalCycles === 'string' && /^[0-9]{1,20}$/.test(a.totalCycles)) {
            // BAT-582 R10: bound the digit string to ≤20 chars BEFORE BigInt()
            // runs. Tool args are model-controlled; a 10MB digit payload would
            // burn O(n²) CPU + heap in the BigInt parser before any cap-math
            // executes. 20 digits comfortably covers the R7 BigInt-precision
            // regression case (16 digits past Number.MAX_SAFE_INTEGER) and
            // exceeds any realistic DCA cycle count by ~11 orders of magnitude.
            // The try/catch is defense in depth — the regex already guarantees
            // BigInt() succeeds, but a future refactor that weakens the regex
            // must not crash routing math.
            try {
                const n = BigInt(a.totalCycles);
                if (n > 0n) cyclesBig = n;
            } catch (_) { /* fall through to 30-cycle default */ }
        }
        const decimals = _isSol(input) ? SOL_DECIMALS : (_isUsdc(input) ? USDC_DECIMALS : null);
        if (decimals == null) return null;
        const perCycleAtomic = _decimalToAtomic(perCycle, decimals);
        if (perCycleAtomic == null) {
            return _isSol(input) ? invalid('burner.pertx.sol', 'burner.daily.sol') : invalid('burner.pertx.usdc', 'burner.daily.usdc');
        }
        const total = perCycleAtomic * cyclesBig;
        return _isSol(input)
            ? { capName: 'burner.pertx.sol',  dailyCapName: 'burner.daily.sol',  principalAtomic: total }
            : { capName: 'burner.pertx.usdc', dailyCapName: 'burner.daily.usdc', principalAtomic: total };
    }

    return null;
}

/**
 * Decide which wallet should service `toolName` with `args`.
 *
 * Algorithm:
 *   1. Compute principal via _principalForTool. If null and the tool is not
 *      one of the five spend tools (SOLANA_WRITE_TOOLS), route MAIN.
 *   2. Read /burner/status ONCE (or use statusOverride).
 *      BAT-1735: the ledger is checked FIRST. A failed status call or a
 *      ledger other than ok/retired → routing="burner", underCap=false,
 *      ledgerBlocked=true, reason=<block code>, message=<repair step>.
 *      This is a STOP: no caller may turn it into a main route. It applies to
 *      spend tools with NO capped principal too (uncapped input such as
 *      BONK→JUP, or an unparseable amount): principalAtomic/capName are null.
 *      With ledger ok/retired those keep the main route (no_capped_principal).
 *   3. Ledger ok/retired and burner NOT configured → routing="main",
 *      underCap=true (caller goes through MWA + confirmation).
 *   4. Run wouldReserve against per-tx + daily caps. If both pass →
 *      routing="burner", underCap=true.
 *   5. Otherwise routing="burner", underCap=false (genuine over-cap). The
 *      confirmation hook blocks; only an explicit main selection reaches main.
 *
 * @param {string} toolName
 * @param {object} args
 * @param {object} [statusOverride] - optional pre-fetched /burner/status
 *   payload (BAT-582 R3). Threaded through to wouldReserve so getWalletState
 *   can fetch /burner/status ONCE and avoid 2 redundant bridge round-trips
 *   on every Solana write tool dispatch (per-tx + daily). Omitting it
 *   preserves existing call sites (solana.js routing hints, dispatch.js).
 * @returns {Promise<{
 *     routingDecision: "burner" | "main",
 *     underCap: boolean,
 *     principalAtomic: string | null,  // BigInt-as-string; null when non-spending
 *     capName: string | null,
 *     reason?: string,
 *     ledgerBlocked?: true,            // BAT-1735: a stop, never a main route
 *     ledger?: string,
 *     spendBlockedUntilMs?: number | null,
 *     message?: string,                // repair step (ledgerBlocked only)
 * }>}
 */
async function routeFor(toolName, args, statusOverride) {
    const principal = _principalForTool(toolName, args);

    // Non-spending tools → main path; let MWA handle. BAT-1735 (Codex, PR #477):
    // a SPEND tool with no capped principal (uncapped asset, or a capped amount
    // that doesn't parse) still reads the ledger first — while burner spending is
    // stopped it STOPS too. The main route for it is only taken on a ledger that
    // is ok / retired; an explicit main selection is handled by the callers.
    if (!principal && !SPEND_TOOLS.has(toolName)) {
        return {
            routingDecision: 'main',
            underCap: true,
            principalAtomic: null,
            capName: null,
            reason: 'no_capped_principal',
        };
    }

    // BAT-1735: one status snapshot for the ledger check AND both cap checks
    // (pre-fix, a direct call fetched /burner/status once per wouldReserve).
    let status = statusOverride;
    if (status === undefined) {
        try {
            status = await androidBridgeCall('/burner/status', {}, 5000);
        } catch (_) {
            status = null;
        }
    }

    // BAT-1735: ledger BEFORE configured. Mid-Wipe / mid-Import `configured`
    // is false; pre-fix that fell into burner_not_configured → main.
    const ls = classifyBurnerStatus(status);
    if (ls.blockReason) {
        return {
            routingDecision: 'burner',
            underCap: false,
            principalAtomic: principal && principal.principalAtomic != null ? principal.principalAtomic.toString() : null,
            capName: principal ? principal.capName : null,
            reason: ls.blockReason,
            ledgerBlocked: true,
            ledger: ls.ledger,
            spendBlockedUntilMs: ls.spendBlockedUntilMs,
            message: ledgerMessage(ls.blockReason, ls.spendBlockedUntilMs),
        };
    }

    // BAT-1735 (Codex decision 2): a SOL / USDC amount that can't be read exactly is an input
    // error. It STOPS (`inputError`) — it is neither "uncapped" (main) nor an over-cap.
    if (principal && principal.invalidAmount) {
        return {
            routingDecision: 'burner',
            underCap: false,
            principalAtomic: null,
            capName: principal.capName,
            reason: 'invalid_amount',
            inputError: true,
            message: INVALID_AMOUNT_MESSAGE,
        };
    }

    // Ledger ok / retired and no capped principal → the uncapped main route (unchanged).
    if (!principal) {
        return {
            routingDecision: 'main',
            underCap: true,
            principalAtomic: null,
            capName: null,
            reason: 'no_capped_principal',
        };
    }

    // Per-tx check.
    const perTx = await wouldReserve(principal.capName, principal.principalAtomic, status);
    if (!perTx.wouldAllow) {
        // burner_not_configured → main path (no popup needed for main user; MWA handles confirmation).
        // Reached only with ledger ok (key absent) or retired — see the ledger check above.
        if (perTx.reason === 'burner_not_configured') {
            return {
                routingDecision: 'main',
                underCap: true,
                principalAtomic: principal.principalAtomic.toString(),
                capName: principal.capName,
                reason: 'burner_not_configured',
            };
        }
        // Other failures (over cap, invalid cap values) → routing=burner, underCap=false.
        // The confirmation hook turns this into a block. (Ledger / status failures
        // returned above, before any cap math.)
        return {
            routingDecision: 'burner',
            underCap: false,
            principalAtomic: principal.principalAtomic.toString(),
            capName: principal.capName,
            reason: perTx.reason,
        };
    }

    // Daily-cap check (already encodes spent + amt > limit logic).
    if (principal.dailyCapName) {
        const daily = await wouldReserve(principal.dailyCapName, principal.principalAtomic, status);
        if (!daily.wouldAllow) {
            if (daily.reason === 'burner_not_configured') {
                return {
                    routingDecision: 'main',
                    underCap: true,
                    principalAtomic: principal.principalAtomic.toString(),
                    capName: principal.dailyCapName,
                    reason: 'burner_not_configured',
                };
            }
            return {
                routingDecision: 'burner',
                underCap: false,
                principalAtomic: principal.principalAtomic.toString(),
                capName: principal.dailyCapName,
                reason: daily.reason,
            };
        }
    }

    return {
        routingDecision: 'burner',
        underCap: true,
        principalAtomic: principal.principalAtomic.toString(),
        capName: principal.capName,
    };
}

module.exports = {
    wouldReserve,
    routeFor,
    CAP_MAP,
    GENUINE_OVER_CAP_REASONS,
    isGenuineOverCap,
    INVALID_AMOUNT_MESSAGE,
    // exposed for tests
    _principalForTool,
    _decimalToAtomic,
};
