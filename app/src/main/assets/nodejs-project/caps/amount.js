// SeekerClaw — caps/amount.js
// The one conversion from a tool-argument amount to the exact decimal string every parser reads.
// Pure: no I/O, no config. Shared by the execution path (tools/solana.js, via tools/index.js) and
// the cap preflight (caps/preflight.js) so both see the SAME amount (BAT-1735, Codex decision 2 on
// PR #477): a capped amount the preflight could not read used to fall through as "uncapped".

'use strict';

// BAT-255: String(0.0000001) is "1e-7", which no decimal parser accepts. A finite number in
// exponent form is printed in plain decimal instead. Doubles carry ~17 significant digits, so 20
// fractional digits hold every value a SOL (9) or USDC (6) amount can have; a value with more
// fractional digits than the token allows is then refused by the parser, never rounded into a
// different amount. Non-exponent output is returned unchanged.
function numberToDecimalString(n) {
    const s = String(n);
    if (!s.includes('e') && !s.includes('E')) return s;
    const out = n.toFixed(20).replace(/\.?0+$/, '');
    // A non-zero value below 20 fractional digits would print as "0": keep its exponent form,
    // which every decimal parser refuses, so it is never read as a zero amount.
    if (n !== 0 && /^-?0?$/.test(out)) return s;
    return out;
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
