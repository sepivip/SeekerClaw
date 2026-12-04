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

// What the agent should say. A counted failure is not a reason to stop the user; an unconfirmed
// one is never a reason to send again (the first attempt may have gone through).
function capAccountingNote(accounting, ok) {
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
 * get none. `capAccountingNote` is added only when there is something to say.
 */
function capAccountingFields(dispatchResult) {
    const accounting = dispatchResult && dispatchResult.capAccounting;
    if (accounting !== COUNTED && accounting !== NOT_COUNTED && accounting !== UNCONFIRMED) return {};
    const out = { capAccounting: accounting };
    const note = capAccountingNote(accounting, dispatchResult.ok === true);
    if (note) out.capAccountingNote = note;
    return out;
}

/**
 * Roll up a list of per-attempt `{ attempt, accounting, atomic }` (the swap retry loop) into the
 * tool result: `capAccountingAttempts` plus one summary `capAccounting` — 'unconfirmed' if ANY
 * attempt was unconfirmed, else 'counted' if any attempt counted, else 'not_counted'.
 */
function summarizeAttempts(attempts, ok) {
    if (!Array.isArray(attempts) || attempts.length === 0) return {};
    let summary = NOT_COUNTED;
    if (attempts.some(a => a.accounting === UNCONFIRMED)) summary = UNCONFIRMED;
    else if (attempts.some(a => a.accounting === COUNTED)) summary = COUNTED;
    const out = { capAccounting: summary, capAccountingAttempts: attempts.map(a => ({ ...a })) };
    // A successful swap whose earlier attempts counted: say so, so the cap drop isn't a surprise.
    const countedFailures = attempts.filter((a, i) => a.accounting === COUNTED && !(ok === true && i === attempts.length - 1));
    let note = capAccountingNote(summary, ok);
    if (!note && countedFailures.length > 0) {
        note = `${countedFailures.length} earlier attempt(s) were signed before they failed, so their ` +
            'amounts count against today\'s burner cap.';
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
