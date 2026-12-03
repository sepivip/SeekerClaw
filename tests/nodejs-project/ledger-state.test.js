#!/usr/bin/env node
// ledger-state.test.js — BAT-1735 Part 1 (contract v2.2 §2, Codex gate G3).
//
// Pins wallet/ledger-state.js, the pure classifier every burner spend path reads
// /burner/status through (caps/preflight.js, wallet/index.js getWalletState,
// tools/solana.js, tools/agent_pay.js, confirmation/policy.js).
//
// G3: a failed status call (null reply, {error} envelope, non-object), a missing or
// unknown `ledger`, and every ledger value other than ok / retired must yield a block
// reason. Only ledger ok (then `configured` decides) or retired (= no burner) may
// return blockReason null. A failed call is pinned separately (bridge_unreachable)
// from a typed `ledger: "unavailable"` reply (ledger_unavailable).
//
// Plain node script, no framework; exits non-zero on any failure.

'use strict';

const assert = require('assert');
const path = require('path');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');
const LS = require(path.join(BUNDLE, 'wallet', 'ledger-state'));
const {
    classifyBurnerStatus, ledgerMessage, isGenuineOverCap, BRIDGE_LEDGER_ERRORS,
    LEDGER_BLOCK_CODES, STATUS_CALL_FAILED, STATUS_BLOCK_REASONS, blockReasonFromWalletState,
    isStatusBlockReason, isBridgeLedgerError,
} = LS;

let failures = 0;
let passes = 0;
function check(label, fn) {
    try { fn(); passes++; console.log(`  ✓ ${label}`); }
    catch (e) { failures++; console.error(`  ✗ ${label}\n    ${e.stack || e.message}`); }
}

// The seven typed values Kotlin's /burner/status can return.
const ALL_LEDGERS = ['ok', 'unreadable', 'lifecycle_incomplete', 'record_missing', 'recovery_hold', 'retired', 'unavailable'];
// Expected block code per typed value (null = may route).
const EXPECTED_BLOCK = {
    ok: null,
    retired: null,
    unreadable: 'ledger_unreadable',
    lifecycle_incomplete: 'lifecycle_incomplete',
    record_missing: 'record_missing',
    recovery_hold: 'recovery_hold',
    unavailable: 'ledger_unavailable',
};
const HOLD_UNTIL_MS = Date.UTC(2026, 11, 4, 0, 0, 0); // 2026-12-04T00:00:00.000Z
const MAIN_RE = /main\s*wallet|\bmain\b|\bMWA\b|_allowMainFallback|source\s*=\s*"?main/i;

console.log('ledger-state.test.js — BAT-1735 G3 classifier');

// ── Status-call failures → bridge_unreachable (separate from typed "unavailable") ──
const CALL_FAILURES = [
    ['null reply (call threw / timed out)', null],
    ['undefined reply', undefined],
    ['non-object: string', 'ok'],
    ['non-object: number', 42],
    ['non-object: boolean true', true],
    ['{error} envelope (transport error)', { error: 'Android Bridge timeout' }],
    ['{error} envelope even with ledger ok + configured', { error: 'boom', ledger: 'ok', configured: true, pubkey: 'P' }],
];
for (const [label, status] of CALL_FAILURES) {
    check(`status-call failure: ${label} → blockReason bridge_unreachable, configured false`, () => {
        const r = classifyBurnerStatus(status);
        assert.strictEqual(r.blockReason, 'bridge_unreachable', JSON.stringify(r));
        assert.strictEqual(r.blockReason, STATUS_CALL_FAILED);
        assert.strictEqual(r.ledger, 'unavailable');
        assert.strictEqual(r.configured, false);
        assert.strictEqual(r.spendBlockedUntilMs, null);
    });
}

// ── Typed reply with no / unknown ledger → ledger_unavailable (fail closed) ──
const UNTYPED = [
    ['missing ledger, configured true', { configured: true, pubkey: 'P' }],
    ['missing ledger, configured false', { configured: false }],
    ['ledger null', { ledger: null, configured: true }],
    ['ledger empty string', { ledger: '', configured: true }],
    ['ledger non-string (number)', { ledger: 1, configured: true }],
    ['ledger non-string (object)', { ledger: { state: 'ok' }, configured: true }],
    ['unknown ledger string "frozen"', { ledger: 'frozen', configured: true }],
    ['wrong-case "OK"', { ledger: 'OK', configured: true }],
    ['padded " ok"', { ledger: ' ok', configured: true }],
    ['prototype key "constructor"', { ledger: 'constructor', configured: true }],
    ['prototype key "__proto__"', JSON.parse('{"ledger":"__proto__","configured":true}')],
    ['prototype key "hasOwnProperty"', { ledger: 'hasOwnProperty', configured: true }],
];
for (const [label, status] of UNTYPED) {
    check(`untyped ledger: ${label} → ledger_unavailable, configured false`, () => {
        const r = classifyBurnerStatus(status);
        assert.strictEqual(r.blockReason, 'ledger_unavailable', JSON.stringify(r));
        assert.strictEqual(r.ledger, 'unavailable');
        assert.strictEqual(r.configured, false);
    });
}

// ── ledger "ok" with a missing / non-boolean `configured` → ledger_unavailable (Codex, PR #477) ──
// Pre-fix these were coerced to configured:false, i.e. the no-burner branch → main route. Only a
// real boolean is a confirmed answer; anything else stops like an unavailable ledger.
const MALFORMED_CONFIGURED = [
    ['configured missing', { ledger: 'ok' }],
    ['configured missing, pubkey present', { ledger: 'ok', pubkey: 'BurnerPubkey1111111111111111111111111111111' }],
    ['configured null', { ledger: 'ok', configured: null }],
    ['configured "true" (string)', { ledger: 'ok', configured: 'true', pubkey: 'BurnerPubkey1111111111111111111111111111111' }],
    ['configured "false" (string)', { ledger: 'ok', configured: 'false' }],
    ['configured 1 (number)', { ledger: 'ok', configured: 1 }],
    ['configured 0 (number)', { ledger: 'ok', configured: 0 }],
    ['configured {} (object)', { ledger: 'ok', configured: {} }],
];
for (const [label, status] of MALFORMED_CONFIGURED) {
    check(`ledger ok, ${label} → ledger_unavailable, configured false (not the no-burner branch)`, () => {
        const r = classifyBurnerStatus(status);
        assert.strictEqual(r.blockReason, 'ledger_unavailable', JSON.stringify(r));
        assert.strictEqual(r.ledger, 'unavailable');
        assert.strictEqual(r.configured, false);
        assert.strictEqual(r.spendBlockedUntilMs, null);
    });
}

// ── Each of the 7 typed values × configured true / false ──
for (const ledger of ALL_LEDGERS) {
    for (const configured of [true, false]) {
        check(`ledger "${ledger}" × configured ${configured}`, () => {
            const status = { ledger, configured, pubkey: configured ? 'BurnerPubkey1111111111111111111111111111111' : null };
            if (ledger === 'recovery_hold') status.spendBlockedUntilMs = HOLD_UNTIL_MS;
            const r = classifyBurnerStatus(status);
            assert.strictEqual(r.blockReason, EXPECTED_BLOCK[ledger], JSON.stringify(r));
            if (ledger === 'ok') {
                assert.strictEqual(r.ledger, 'ok');
                assert.strictEqual(r.configured, configured, 'ledger ok: configured passes through');
            } else {
                // retired = no burner; every blocking value forces configured false so no
                // caller can read it as a usable burner.
                assert.strictEqual(r.configured, false);
                assert.strictEqual(r.ledger, ledger);
            }
            assert.strictEqual(r.spendBlockedUntilMs, ledger === 'recovery_hold' ? HOLD_UNTIL_MS : null);
            if (r.blockReason) assert.ok(STATUS_BLOCK_REASONS.has(r.blockReason));
        });
    }
}

check('ledger ok: configured must be literally true (truthy "yes" → false)', () => {
    assert.strictEqual(classifyBurnerStatus({ ledger: 'ok', configured: 'yes' }).configured, false);
    assert.strictEqual(classifyBurnerStatus({ ledger: 'ok', configured: 1 }).configured, false);
    assert.strictEqual(classifyBurnerStatus({ ledger: 'ok' }).configured, false);
});

check('recovery_hold with no / bad spendBlockedUntilMs still blocks (until null)', () => {
    for (const bad of [undefined, null, 'tomorrow', NaN, Infinity]) {
        const r = classifyBurnerStatus({ ledger: 'recovery_hold', configured: true, spendBlockedUntilMs: bad });
        assert.strictEqual(r.blockReason, 'recovery_hold');
        assert.strictEqual(r.spendBlockedUntilMs, null);
    }
});

check('spendBlockedUntilMs is ignored on a non-hold ledger', () => {
    const r = classifyBurnerStatus({ ledger: 'unreadable', configured: true, spendBlockedUntilMs: HOLD_UNTIL_MS });
    assert.strictEqual(r.spendBlockedUntilMs, null);
});

check('typed "unavailable" (ledger_unavailable) is pinned distinct from a failed call (bridge_unreachable)', () => {
    const typed = classifyBurnerStatus({ ledger: 'unavailable', configured: true });
    const failed = classifyBurnerStatus(null);
    assert.strictEqual(typed.blockReason, 'ledger_unavailable');
    assert.strictEqual(failed.blockReason, 'bridge_unreachable');
    assert.notStrictEqual(typed.blockReason, failed.blockReason);
});

// ── ledgerMessage: actionable, never mentions the main wallet ──
const BLOCK_AND_BRIDGE_CODES = [...new Set([...STATUS_BLOCK_REASONS, ...BRIDGE_LEDGER_ERRORS])];
check('every status-block and bridge-ledger code is covered by this test', () => {
    for (const c of ['ledger_unreadable', 'lifecycle_incomplete', 'record_missing', 'recovery_hold',
        'ledger_unavailable', 'bridge_unreachable', 'ledger_busy', 'storage_failure', 'wallet_reset',
        'reservation_already_signed']) {
        assert.ok(BLOCK_AND_BRIDGE_CODES.includes(c), `missing ${c}`);
    }
});
for (const code of BLOCK_AND_BRIDGE_CODES) {
    check(`ledgerMessage("${code}") is a non-empty actionable string with no main-wallet mention`, () => {
        const m = ledgerMessage(code, HOLD_UNTIL_MS);
        assert.strictEqual(typeof m, 'string', `null message for ${code}`);
        assert.ok(m.length > 20, `too short: ${m}`);
        assert.ok(/nothing (was|new was) sent|discarded/i.test(m), `must say nothing was sent: ${m}`);
        // Status-block codes (the ones that STOP a spend before signing) must carry a repair /
        // retry / wait step. wallet_reset is a post-sign bridge outcome (the user wiped mid-sign):
        // it explains the discard, which is the whole story.
        if (STATUS_BLOCK_REASONS.has(code) || code !== 'wallet_reset') {
            assert.ok(/Settings → Burner Wallet|try again|resumes at|Start the action over|free storage/i.test(m),
                `must carry a repair / retry step: ${m}`);
        }
        assert.ok(!MAIN_RE.test(m), `must not mention the main wallet: ${m}`);
    });
}
check('repair codes point at Settings → Burner Wallet', () => {
    for (const c of ['ledger_unreadable', 'lifecycle_incomplete', 'record_missing']) {
        assert.ok(ledgerMessage(c).includes('Settings → Burner Wallet'), c);
    }
});
check('transient codes say try again', () => {
    for (const c of ['ledger_unavailable', 'bridge_unreachable', 'ledger_busy', 'storage_failure']) {
        assert.ok(/try again/i.test(ledgerMessage(c)), c);
    }
});
check('recovery_hold message includes the UTC instant (ISO) and 00:00 UTC', () => {
    const m = ledgerMessage('recovery_hold', HOLD_UNTIL_MS);
    assert.ok(m.includes('2026-12-04T00:00:00.000Z'), m);
    assert.ok(m.includes('00:00 UTC'), m);
});
check('recovery_hold message without a valid time still says 00:00 UTC (no "Invalid Date")', () => {
    for (const bad of [undefined, null, 0, -1, NaN, 'x']) {
        const m = ledgerMessage('recovery_hold', bad);
        assert.ok(m.includes('00:00 UTC'), m);
        assert.ok(!/Invalid|NaN|undefined|null/.test(m), m);
    }
});
check('ledgerMessage returns null for codes it does not own (incl. over-cap)', () => {
    for (const c of ['burner_not_configured', 'over_per_tx_or_window_cap', 'burner_cap_exceeded', '', undefined, null, 'ok']) {
        assert.strictEqual(ledgerMessage(c), null, String(c));
    }
});

// ── isGenuineOverCap ──
check('isGenuineOverCap: true only for the two genuine over-cap reasons', () => {
    assert.strictEqual(isGenuineOverCap('over_per_tx_or_window_cap'), true);
    assert.strictEqual(isGenuineOverCap('window_cap_would_be_exceeded'), true);
});
check('isGenuineOverCap: false for every ledger / status / other reason', () => {
    for (const r of [...BLOCK_AND_BRIDGE_CODES, 'burner_not_configured', 'invalid_cap_value', 'invalid_spent_value',
        'no_capped_principal', 'routing_failed', 'unknown_cap:x', '', null, undefined, 42, {}]) {
        assert.strictEqual(isGenuineOverCap(r), false, String(r));
    }
});

// ── BRIDGE_LEDGER_ERRORS ──
check('BRIDGE_LEDGER_ERRORS contains ledger_unavailable', () => {
    assert.ok(BRIDGE_LEDGER_ERRORS.has('ledger_unavailable'));
    assert.strictEqual(isBridgeLedgerError('ledger_unavailable'), true);
});
check('BRIDGE_LEDGER_ERRORS contains every typed ledger block code', () => {
    for (const code of Object.values(LEDGER_BLOCK_CODES)) assert.ok(BRIDGE_LEDGER_ERRORS.has(code), code);
});
check('isStatusBlockReason: all typed block codes + bridge_unreachable; not over-cap / not-configured', () => {
    for (const code of [...Object.values(LEDGER_BLOCK_CODES), 'bridge_unreachable']) assert.strictEqual(isStatusBlockReason(code), true, code);
    for (const code of ['burner_not_configured', 'over_per_tx_or_window_cap', 'ledger_busy', null]) assert.strictEqual(isStatusBlockReason(code), false, String(code));
});

// ── blockReasonFromWalletState (what confirmation/policy.js reads) ──
check('blockReasonFromWalletState: no ws / no ledger → ledger_unavailable (gate never assumes ok)', () => {
    assert.strictEqual(blockReasonFromWalletState(null), 'ledger_unavailable');
    assert.strictEqual(blockReasonFromWalletState(undefined), 'ledger_unavailable');
    assert.strictEqual(blockReasonFromWalletState({}), 'ledger_unavailable');
    assert.strictEqual(blockReasonFromWalletState({ burnerConfigured: false }), 'ledger_unavailable');
    assert.strictEqual(blockReasonFromWalletState({ burnerConfigured: true }), 'ledger_unavailable');
    assert.strictEqual(blockReasonFromWalletState({ ledger: 'frozen' }), 'ledger_unavailable');
});
check('blockReasonFromWalletState: ok / retired → null; typed values → their code', () => {
    assert.strictEqual(blockReasonFromWalletState({ ledger: 'ok' }), null);
    assert.strictEqual(blockReasonFromWalletState({ ledger: 'retired' }), null);
    for (const [ledger, code] of Object.entries(LEDGER_BLOCK_CODES)) {
        assert.strictEqual(blockReasonFromWalletState({ ledger }), code, ledger);
    }
});
check('blockReasonFromWalletState: an explicit ledgerBlockReason outranks ledger ok', () => {
    assert.strictEqual(blockReasonFromWalletState({ ledger: 'ok', ledgerBlockReason: 'bridge_unreachable' }), 'bridge_unreachable');
    assert.strictEqual(blockReasonFromWalletState({ ledger: 'unavailable', ledgerBlockReason: 'bridge_unreachable' }), 'bridge_unreachable');
});

if (failures === 0) {
    console.log(`\n✓ All ${passes} ledger-state.test.js cases passed`);
    process.exit(0);
} else {
    console.error(`\n✗ ${failures} case(s) failed (${passes} passed)`);
    process.exit(1);
}
