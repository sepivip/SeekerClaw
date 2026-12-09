// SeekerClaw — caps/amount.js
// The one conversion from a tool-argument amount to the exact decimal string every parser reads.
// Pure: no I/O, no config. Shared by the execution path (tools/solana.js, via tools/index.js) and
// the cap preflight (caps/preflight.js) so both see the SAME amount (BAT-1735, Codex decision 2 on
// PR #477): a capped amount the preflight could not read used to fall through as "uncapped".

'use strict';

// The largest exponent this module expands. Beyond it the exponent form is returned unchanged and
// every decimal parser refuses it (it is far outside any token amount, and it bounds the output).
const MAX_EXPONENT = 60;

// BAT-255: String(0.0000001) is "1e-7", which no decimal parser accepts. A finite number in
// exponent form is printed in plain decimal instead.
//
// BAT-1735 (Codex review 6437e5c8 #2): the expansion NEVER rounds. It starts from String(n), the
// shortest decimal that round-trips to the same double, and only moves its decimal point. So
// 5e-7 → "0.0000005" (500 lamports), while its neighbours 5.000000000000001e-7 and
// 4.999999999999999e-7 keep all their digits and are refused by a parser that allows 9 decimals:
// an inexact amount is never turned into a different, valid one. Non-exponent output is
// returned unchanged.
function numberToDecimalString(n) {
    const s = String(n);
    const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
    if (!m) return s;
    const [, sign, intPart, fracPart = '', expStr] = m;
    const exp = Number(expStr);
    if (!Number.isInteger(exp) || Math.abs(exp) > MAX_EXPONENT) return s;
    const digits = intPart + fracPart;
    const point = intPart.length + exp; // the decimal point's new position within `digits`
    let whole;
    let frac;
    if (point <= 0) {
        whole = '0';
        frac = '0'.repeat(-point) + digits;
    } else if (point >= digits.length) {
        whole = digits + '0'.repeat(point - digits.length);
        frac = '';
    } else {
        whole = digits.slice(0, point);
        frac = digits.slice(point);
    }
    whole = whole.replace(/^0+(?=\d)/, '');
    frac = frac.replace(/0+$/, '');
    return sign + (frac ? `${whole}.${frac}` : whole);
}

/**
 * The decimal string for a tool-argument amount: a finite number goes through
 * [numberToDecimalString]; anything else is `String(v)` trimmed. A non-finite number (NaN,
 * Infinity) returns null. Never parses, never rounds: the caller's parser decides validity.
 */
function amountToDecimalString(v) {
    if (v == null) return null;
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) return null;
        return numberToDecimalString(v);
    }
    return String(v).trim();
}

// BAT-1735: the one message for a SOL / USDC amount that can't be read exactly (routing,
// the confirmation gate, and the dispatch backstop all use it).
const INVALID_AMOUNT_MESSAGE =
    'That amount can\'t be used: give it as a plain decimal with at most 9 decimal places for SOL ' +
    'or 6 for USDC (for example 0.0005). Nothing was signed.';

module.exports = { numberToDecimalString, amountToDecimalString, INVALID_AMOUNT_MESSAGE };
