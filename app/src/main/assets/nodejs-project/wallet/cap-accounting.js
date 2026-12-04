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

// What the agent should say.
//   - `stage: 'sign'`: the failure came back from the SIGN step, so Node never received signed
//     bytes and nothing was sent. If the app had already signed (its handoff then refused, e.g.
//     `wallet_reset`), the hold still counts: a safety rule, and the note says so plainly.
//   - otherwise a failure came after the bytes left: a counted one may have landed, and an
//     unconfirmed one is never a reason to send again, unless the failure itself is definite
//     (`definiteFailure`: a swap attempt Jupiter reports failed on-chain), where only the cap
//     record is in doubt.
function capAccountingNote(accounting, ok, { stage = null, definiteFailure = false } = {}) {
    if (stage === 'sign') {
        if (accounting === COUNTED) {
            return 'Nothing was sent: the burner discarded the signed transaction. Because it had ' +
                'already signed it, its amount still counts against today\'s burner cap until the ' +
                'next UTC day (a safety rule).';
        }
        if (accounting === UNCONFIRMED) {
            return 'Nothing was sent. The burner did not confirm how this attempt was recorded ' +
                'against today\'s cap, so the amount may still be held against the cap until it clears.';
        }
        return null;
    }
    if (accounting === UNCONFIRMED) {
        if (definiteFailure) {
            return 'This attempt failed on-chain (nothing moved but network fees); only how it was ' +
                'recorded against today\'s burner cap is unconfirmed, and the amount may still be ' +
                'held against the cap until it clears.';
        }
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

/**
 * Roll up a list of per-attempt `{ attempt, accounting, atomic, capName }` (the swap retry loop)
 * into the tool result: `capAccountingAttempts` plus one summary `capAccounting` — 'unconfirmed'
 * if ANY attempt was unconfirmed, else 'counted' if any attempt counted, else 'not_counted'.
 * `atomic` is in the unit of `capName` (lamports for `.sol`, USDC micro-units for `.usdc`).
 * `definiteFailure`: the tool's final failure is a definite on-chain one (retryable slippage).
 */
function summarizeAttempts(attempts, ok, { definiteFailure = false } = {}) {
    if (!Array.isArray(attempts) || attempts.length === 0) return {};
    let summary = NOT_COUNTED;
    if (attempts.some(a => a.accounting === UNCONFIRMED)) summary = UNCONFIRMED;
    else if (attempts.some(a => a.accounting === COUNTED)) summary = COUNTED;
    const out = { capAccounting: summary, capAccountingAttempts: attempts.map(a => ({ ...a })) };
    const countedFailures = attempts.filter((a, i) => a.accounting === COUNTED && !(ok === true && i === attempts.length - 1));
    let note = null;
    const last = attempts[attempts.length - 1];
    if (summary === UNCONFIRMED && ok === true && last.accounting === UNCONFIRMED) {
        // The swap WENT THROUGH; only recording it against the cap is unconfirmed (its commit).
        note = 'The swap went through, but the burner did not confirm it recorded the amount against ' +
            'today\'s cap; the amount may still be held against the cap until it clears. Do not repeat the swap.';
        const earlierUnconfirmed = attempts.slice(0, -1).filter(a => a.accounting === UNCONFIRMED).length;
        if (earlierUnconfirmed > 0) {
            note += earlierUnconfirmed === 1
                ? ' An earlier attempt also failed on-chain (nothing moved but network fees), and how it was ' +
                  'recorded against the cap is unconfirmed too.'
                : ` ${earlierUnconfirmed} earlier attempts also failed on-chain (nothing moved but network fees), ` +
                  'and how they were recorded against the cap is unconfirmed too.';
        }
    } else if (summary === UNCONFIRMED && ok === true) {
        // The swap went through; an EARLIER attempt (a retried on-chain failure) is the one in doubt.
        note = 'The swap went through. An earlier attempt failed on-chain (nothing moved but network fees); ' +
            'only how it was recorded against today\'s burner cap is unconfirmed, and its amount may still be ' +
            'held against the cap until it clears.';
    } else if (summary === UNCONFIRMED) {
        // Retried attempts fail on-chain (slippage); a final failure may not (a timeout).
        note = capAccountingNote(UNCONFIRMED, ok, { definiteFailure });
    } else if (countedFailures.length > 0) {
        // A failed attempt that was signed counts: say so, so the cap drop isn't a surprise.
        note = countedFailures.length === 1
            ? 'One attempt was signed before it failed, so its amount counts against today\'s burner cap.'
            : `${countedFailures.length} attempts were signed before they failed, so their amounts count ` +
                'against today\'s burner cap.';
    }
    if (note) out.capAccountingNote = note;
    return out;
}

module.exports = {
    COUNTED,
    NOT_COUNTED,
    UNCONFIRMED,
    accountingFromBridge,
    capAccountingNote,
    capAccountingFields,
    summarizeAttempts,
};
