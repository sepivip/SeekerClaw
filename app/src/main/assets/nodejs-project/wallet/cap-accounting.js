// SeekerClaw — wallet/cap-accounting.js
// BAT-1735 Part 2 (contract v2.1 §E, v2.2 §4): what a burner spend did to today's cap, as the
// agent sees it. Pure: no bridge, no config.
//
// Kotlin decides counting from its own ledger, never from Node's reason:
//   - a commit always counts;
//   - a release counts a hold the burner SIGNED (the bytes may have landed) and drops one it never
//     signed;
//   - the sweep counts a signed hold whose commit / release never arrived.
// The bridge answers `counted: true | false` only for a CONFIRMED result. Anything else (a refusal,
// a lock it could not take, an unconfirmed write, an id it has no record of, a transport error)
// comes back without `counted` and is "unconfirmed" here.
//
// The tool result carries ONE field, `capAccounting`: 'counted' | 'not_counted' | 'unconfirmed'.

'use strict';

const COUNTED = 'counted';
const NOT_COUNTED = 'not_counted';
const UNCONFIRMED = 'unconfirmed';

/** Classify a /burner/commit or /burner/release response body (or null after a throw). */
function accountingFromBridge(res) {
    if (!res || typeof res !== 'object' || res.error || res.ok !== true) return UNCONFIRMED;
    if (res.counted === true) return COUNTED;
    if (res.counted === false) return NOT_COUNTED;
    return UNCONFIRMED;
}

// What one attempt is known to have done ON-CHAIN, independent of how the cap recorded it
// (Codex review 6437e5c8 #3: the accounting status and the execution outcome are separate facts).
// Only typed signals set it, never free-text error matching:
//   - SUCCEEDED: the dispatch succeeded;
//   - NOT_SUBMITTED: the failure came back from the sign step, so Node never received signed bytes
//     and did not submit this attempt;
//   - SLIPPAGE_FAILED: the burner's broadcast callback positively identified a terminal on-chain
//     slippage failure (Jupiter Ultra `status: 'Failed'` with a slippage code), so only fees moved;
//   - UNKNOWN: anything else (an RPC or timeout error, an untyped failure): it may have landed.
const SUCCEEDED = 'succeeded';
const NOT_SUBMITTED = 'not_submitted';
const SLIPPAGE_FAILED = 'slippage_failed';
const UNKNOWN = 'unknown';

/** The execution outcome of one dispatch result (see above). */
function attemptOutcome(dispatchResult) {
    if (!dispatchResult) return UNKNOWN;
    if (dispatchResult.ok === true) return SUCCEEDED;
    if (dispatchResult.capStage === 'sign') return NOT_SUBMITTED;
    if (dispatchResult.executionOutcome === SLIPPAGE_FAILED) return SLIPPAGE_FAILED;
    return UNKNOWN;
}

// What the agent should say about ONE dispatch.
//   - `stage: 'sign'`: the failure came back from the SIGN step, so this attempt was not
//     submitted. If the app had already signed (its handoff then refused, e.g. `wallet_reset`),
//     the hold still counts: a safety rule, and the note says so plainly.
//   - otherwise a failure came after the bytes left: a counted one may have landed, and an
//     unconfirmed one is never a reason to send again.
function capAccountingNote(accounting, ok, { stage = null } = {}) {
    if (stage === 'sign') {
        if (accounting === COUNTED) {
            return 'This attempt was not submitted: the burner discarded the signed transaction. ' +
                'Because it had already signed it, its amount still counts against today\'s burner ' +
                'cap until the next UTC day (a safety rule).';
        }
        if (accounting === UNCONFIRMED) {
            return 'This attempt was not submitted. The burner did not confirm how it was recorded ' +
                'against today\'s cap, so the amount may still be held against the cap until it clears.';
        }
        return null;
    }
    if (accounting === UNCONFIRMED) {
        return 'The burner did not confirm how this spend was recorded against today\'s cap. ' +
            'The amount may still be held against the cap until it clears. Do not send it again: ' +
            'check the wallet balance or recent transactions first.';
    }
    if (accounting === COUNTED && ok === false) {
        return 'The burner signed this transaction before it failed, so its amount counts against ' +
            'today\'s burner cap (the transaction may or may not have landed).';
    }
    return null;
}

/**
 * The tool-result fields for a burner dispatch result. Main-wallet results (no `capAccounting`)
 * get none. `capAccountingNote` is added only when there is something to say. `capStage: 'sign'`
 * on the dispatch result marks a failure returned by the sign step (see [capAccountingNote]).
 */
function capAccountingFields(dispatchResult) {
    const accounting = dispatchResult && dispatchResult.capAccounting;
    if (accounting !== COUNTED && accounting !== NOT_COUNTED && accounting !== UNCONFIRMED) return {};
    const out = { capAccounting: accounting };
    const note = capAccountingNote(accounting, dispatchResult.ok === true, { stage: dispatchResult.capStage || null });
    if (note) out.capAccountingNote = note;
    return out;
}

// How one failed attempt is described, from its typed outcome only.
function _describeFailedAttempt(a) {
    if (a.outcome === SLIPPAGE_FAILED) return `attempt ${a.attempt} failed on-chain (nothing moved but network fees)`;
    if (a.outcome === NOT_SUBMITTED) return `attempt ${a.attempt} was not submitted`;
    return `attempt ${a.attempt} may or may not have gone through`;
}

function _capitalize(t) { return t.charAt(0).toUpperCase() + t.slice(1); }

/**
 * Roll up a list of per-attempt `{ attempt, accounting, outcome, atomic, capName }` (the swap retry
 * loop) into the tool result: `capAccountingAttempts` plus one summary `capAccounting` —
 * 'unconfirmed' if ANY attempt was unconfirmed, else 'counted' if any attempt counted, else
 * 'not_counted'. `atomic` is in the unit of `capName` (lamports for `.sol`, USDC micro-units for
 * `.usdc`); `outcome` is the attempt's typed execution outcome ([attemptOutcome]).
 *
 * The note never states more than the outcomes say: a failure is "on-chain, only fees moved" only
 * for a typed slippage outcome, and "not submitted" only for a sign-step failure. Anything else keeps
 * the check-before-resubmitting caution.
 */
function summarizeAttempts(attempts, ok) {
    if (!Array.isArray(attempts) || attempts.length === 0) return {};
    let summary = NOT_COUNTED;
    if (attempts.some(a => a.accounting === UNCONFIRMED)) summary = UNCONFIRMED;
    else if (attempts.some(a => a.accounting === COUNTED)) summary = COUNTED;
    const out = { capAccounting: summary, capAccountingAttempts: attempts.map(a => ({ ...a })) };
    const countedFailures = attempts.filter((a, i) => a.accounting === COUNTED && !(ok === true && i === attempts.length - 1));
    let note = null;
    const last = attempts[attempts.length - 1];
    const earlierUnconfirmed = attempts.slice(0, -1).filter(a => a.accounting === UNCONFIRMED);
    const earlierSentence = earlierUnconfirmed.length === 0 ? '' :
        ` ${_capitalize(earlierUnconfirmed.map(_describeFailedAttempt).join('; '))}; how ` +
        `${earlierUnconfirmed.length === 1 ? 'it was' : 'they were'} recorded against today\'s burner cap is ` +
        'unconfirmed, and the amount may still be held against the cap until it clears.';
    if (summary === UNCONFIRMED && ok === true && last.accounting === UNCONFIRMED) {
        // The swap WENT THROUGH; only recording it against the cap is unconfirmed (its commit).
        note = 'The swap went through, but the burner did not confirm it recorded the amount against ' +
            'today\'s cap; the amount may still be held against the cap until it clears. Do not repeat the swap.' +
            earlierSentence;
    } else if (summary === UNCONFIRMED && ok === true) {
        // The swap went through; an EARLIER failed attempt is the one in doubt.
        note = 'The swap went through.' + earlierSentence;
    } else if (summary === UNCONFIRMED) {
        // The swap failed. Only when EVERY attempt (whatever its accounting) is KNOWN not to have
        // moved principal (typed slippage failure, or not submitted) may the note drop the
        // no-resend caution: a counted attempt with an unknown outcome may have landed too.
        const unconfirmed = attempts.filter(a => a.accounting === UNCONFIRMED);
        const known = attempts.every(a => a.outcome === SLIPPAGE_FAILED || a.outcome === NOT_SUBMITTED);
        note = known
            ? `${_capitalize(unconfirmed.map(_describeFailedAttempt).join('; '))}; only how ` +
              `${unconfirmed.length === 1 ? 'it was' : 'they were'} recorded against today\'s burner cap is ` +
              'unconfirmed, and the amount may still be held against the cap until it clears.'
            : capAccountingNote(UNCONFIRMED, false);
    } else if (countedFailures.length > 0) {
        // A failed attempt that was signed counts: say so, so the cap drop isn't a surprise.
        note = countedFailures.length === 1
            ? 'One attempt was signed before it failed, so its amount counts against today\'s burner cap.'
            : `${countedFailures.length} attempts were signed before they failed, so their amounts count ` +
                'against today\'s burner cap.';
        // A failed attempt whose outcome is unknown may have landed: keep the caution.
        const uncertain = countedFailures.filter(a => a.outcome !== SLIPPAGE_FAILED && a.outcome !== NOT_SUBMITTED);
        if (uncertain.length > 0) {
            note += ` ${_capitalize(uncertain.map(_describeFailedAttempt).join('; '))}: check the wallet ` +
                'balance or recent transactions before sending it again.';
        }
    }
    if (note) out.capAccountingNote = note;
    return out;
}

module.exports = {
    COUNTED,
    NOT_COUNTED,
    UNCONFIRMED,
    SUCCEEDED,
    NOT_SUBMITTED,
    SLIPPAGE_FAILED,
    UNKNOWN,
    attemptOutcome,
    accountingFromBridge,
    capAccountingNote,
    capAccountingFields,
    summarizeAttempts,
};
