#!/usr/bin/env node
// burner-cap-accounting.test.js — BAT-1735 Part 2 (behavioural).
//
// Pins, against the REAL production modules (only transport and the wallet signers are stubbed):
//   A. wallet/cap-accounting.js accountingFromBridge: counted:true|false only for a confirmed
//      answer; everything else is 'unconfirmed'.
//   B. wallet/dispatch.js routeAndSign: every burner exit after the reservation carries
//      capAccounting (sign error / no tx / sign throw / broadcast error / broadcast throw /
//      success), the sign-stage note says "nothing was sent", an unconfirmed commit keeps the
//      success (Codex decision 3) and every unconfirmed answer logs a WARN.
//   C. releaseReservation / commitReservation (shared with agent_pay): the caller's log prefix.
//   D. Cancels keep the Part 1 reservation (the cancel-after-reset exception is deferred).
//   E. summarizeAttempts (the swap retry): notes follow each attempt's TYPED execution outcome
//      (Codex 6437e5c8 #3); a successful swap is never "failed on-chain".
//   F. Dust (Codex decision 2): one conversion for routing and execution; an amount that can't be
//      read exactly is invalid_amount at routeFor, at the gate (burner or not) and in dispatch.
//
// Plain node script, no framework; exits non-zero on any failure.

'use strict';

const assert = require('assert');
const path = require('path');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');

// ── Stub config.js (log capture) ────────────────────────────────────────────
let logs = [];
const configPath = require.resolve(path.join(BUNDLE, 'config.js'));
require.cache[configPath] = {
    id: configPath, filename: configPath, loaded: true,
    exports: {
        BRIDGE_TOKEN: 't', config: {}, workDir: path.join(require('os').tmpdir(), 'seekerclaw-cap-acct'),
        log: (msg, level = 'INFO') => logs.push({ msg: String(msg), level }),
    },
};

// ── Stub bridge.js — programmable per endpoint, records every call ──────────
let bridgeCalls = [];
let bridgeImpl = {};
const bridgePath = require.resolve(path.join(BUNDLE, 'bridge.js'));
require.cache[bridgePath] = {
    id: bridgePath, filename: bridgePath, loaded: true,
    exports: {
        androidBridgeCall: async (endpoint, body) => {
            bridgeCalls.push({ endpoint, body });
            const r = bridgeImpl[endpoint];
            if (typeof r === 'function') return r(body);
            return r === undefined ? {} : r;
        },
    },
};

// ── Stub wallet/index.js — fake signers (the burner signer is programmable) ─
let burnerSign = async () => ({ signedTxBase64: 'SIGNED' });
const walletIndexPath = require.resolve(path.join(BUNDLE, 'wallet', 'index.js'));
require.cache[walletIndexPath] = {
    id: walletIndexPath, filename: walletIndexPath, loaded: true,
    exports: {
        getWallet: (kind) => ({ signer: () => ({ kind, signTransaction: (tx, opts) => burnerSign(tx, opts) }) }),
        getWalletState: async () => ({}),
        _resetForTests: () => {},
    },
};

const acct = require(path.join(BUNDLE, 'wallet', 'cap-accounting'));
const dispatch = require(path.join(BUNDLE, 'wallet', 'dispatch'));
const { routeFor, _principalForTool } = require(path.join(BUNDLE, 'caps', 'preflight'));
const { getConfirmationPolicy } = require(path.join(BUNDLE, 'confirmation', 'policy'));
const { amountToDecimalString, numberToDecimalString, INVALID_AMOUNT_MESSAGE } = require(path.join(BUNDLE, 'caps', 'amount'));

// ── Harness ─────────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
function reset() {
    logs = [];
    bridgeCalls = [];
    bridgeImpl = { '/burner/reserve': { reservationId: 'res-1' } };
    burnerSign = async () => ({ signedTxBase64: 'SIGNED' });
}
async function check(label, fn) {
    reset();
    try { await fn(); passes++; console.log(`  ✓ ${label}`); }
    catch (e) { failures++; console.error(`  ✗ ${label}\n    ${e.stack || e.message}`); }
}
const warns = () => logs.filter(l => l.level === 'WARN').map(l => l.msg);
const BURNER_ROUTE = { routingDecision: 'burner', underCap: true, principalAtomic: '7000', capName: 'burner.pertx.sol' };
const run = (broadcast, extra = {}) => dispatch.routeAndSign({
    toolName: 'solana_send', toolArgs: {}, unsignedTxBase64: 'UNSIGNED', flowName: 'test_flow',
    forceRouting: { ...BURNER_ROUTE, ...extra }, expectedDelta: { kind: 'solana_send' }, broadcast,
});
const okBroadcast = async () => ({ signature: 'SIG' });
const RESEND_INVITE = /\b(try again|retry|resend|send it again)\b/i;

(async () => {
    console.log('A. accountingFromBridge');
    await check('{ok:true, counted:true} → counted; {ok:true, counted:false} → not_counted', async () => {
        assert.strictEqual(acct.accountingFromBridge({ ok: true, counted: true }), 'counted');
        assert.strictEqual(acct.accountingFromBridge({ ok: true, counted: false }), 'not_counted');
    });
    await check('no counted flag, an error body, a non-ok body, null → unconfirmed', async () => {
        for (const r of [{ ok: true }, { ok: true, accounting: 'unconfirmed' },
            { error: 'ledger_busy', accounting: 'unconfirmed' }, { error: 'x', counted: true },
            { ok: false, counted: true }, { counted: true }, null, undefined, 'ok']) {
            assert.strictEqual(acct.accountingFromBridge(r), 'unconfirmed', JSON.stringify(r));
        }
    });

    console.log('B. routeAndSign — every burner exit after the reservation');
    await check('sign error after Kotlin signed (wallet_reset) → counted, stage sign, note: this attempt was not submitted', async () => {
        burnerSign = async () => ({ error: 'wallet_reset', reason: 'x' });
        bridgeImpl['/burner/release'] = { ok: true, counted: true };
        const r = await run(okBroadcast);
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.capAccounting, 'counted');
        assert.strictEqual(r.capStage, 'sign');
        assert.strictEqual(r.capAtomic, '7000');
        assert.strictEqual(r.capName, 'burner.pertx.sol');
        const f = dispatch.forwardDispatchError(r);
        assert.strictEqual(f.capAccounting, 'counted');
        assert.match(f.capAccountingNote, /This attempt was not submitted/);
        assert.doesNotMatch(f.capAccountingNote, /may or may not have landed/);
        assert.strictEqual(r.capAtomic !== undefined && f.capAtomic, undefined, 'capAtomic stays internal');
    });
    await check('sign error before Kotlin signed → not_counted, no note', async () => {
        burnerSign = async () => ({ error: 'drainer_opcode', policyClass: 'security' });
        bridgeImpl['/burner/release'] = { ok: true, counted: false };
        const f = dispatch.forwardDispatchError(await run(okBroadcast));
        assert.strictEqual(f.capAccounting, 'not_counted');
        assert.strictEqual(f.capAccountingNote, undefined);
        assert.strictEqual(f.policyClass, 'security');
    });
    await check('no signed tx in the response → released, accounting reported', async () => {
        burnerSign = async () => ({});
        bridgeImpl['/burner/release'] = { ok: true, counted: false };
        const r = await run(okBroadcast);
        assert.strictEqual(r.error, 'sign_failed');
        assert.strictEqual(r.capAccounting, 'not_counted');
    });
    await check('sign throws and the release call throws → unconfirmed + WARN', async () => {
        burnerSign = async () => { throw new Error('bridge timeout'); };
        bridgeImpl['/burner/release'] = () => { throw new Error('bridge down'); };
        const r = await run(okBroadcast);
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.ok(warns().some(w => w.startsWith('[wallet/dispatch] release(res-1) failed: bridge down')), warns().join('\n'));
        assert.match(dispatch.forwardDispatchError(r).capAccountingNote, /This attempt was not submitted/);
    });
    await check('broadcast error after signing → counted (it may have landed)', async () => {
        bridgeImpl['/burner/release'] = { ok: true, counted: true };
        const r = await run(async () => ({ error: 'rpc_send_failed', reason: 'timeout' }));
        assert.strictEqual(r.capAccounting, 'counted');
        assert.strictEqual(r.capStage, undefined);
        assert.match(dispatch.forwardDispatchError(r).capAccountingNote, /may or may not have landed/);
        const rel = bridgeCalls.find(c => c.endpoint === '/burner/release');
        assert.strictEqual(rel.body.reason, 'rpc_send_failed', 'Node passes its reason; Kotlin decides');
    });
    await check('broadcast throws, release answers without counted → unconfirmed, WARN, "Do not send it again"', async () => {
        bridgeImpl['/burner/release'] = { ok: true };
        const r = await run(async () => { throw new Error('socket hang up'); });
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.ok(warns().some(w => /release\(res-1\) not confirmed: no counted flag; accounting unconfirmed/.test(w)), warns().join('\n'));
        assert.match(dispatch.forwardDispatchError(r).capAccountingNote, /Do not send it again/);
    });
    await check('success + confirmed commit → counted, no WARN', async () => {
        bridgeImpl['/burner/commit'] = { ok: true, counted: true };
        const r = await run(okBroadcast);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.capAccounting, 'counted');
        assert.deepStrictEqual(warns(), []);
        assert.strictEqual(acct.capAccountingFields(r).capAccountingNote, undefined);
    });
    await check('success + commit reservation_not_found (unconfirmed replay, Codex decision 3) → still a success, unconfirmed', async () => {
        bridgeImpl['/burner/commit'] = { error: 'reservation_not_found', reason: 'x', accounting: 'unconfirmed' };
        const r = await run(okBroadcast);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.signature, 'SIG');
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.ok(warns().some(w => w.startsWith('[test_flow] commit after successful broadcast not confirmed: reservation_not_found')), warns().join('\n'));
        const note = acct.capAccountingFields(r).capAccountingNote;
        assert.match(note, /Do not send it again/);
        assert.doesNotMatch(note.replace(/Do not send it again/, ''), RESEND_INVITE, 'never invites a resend');
    });
    await check('success + commit call throws → unconfirmed + WARN', async () => {
        bridgeImpl['/burner/commit'] = () => { throw new Error('timeout'); };
        const r = await run(okBroadcast);
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.ok(warns().some(w => w.startsWith('[test_flow] commit after successful broadcast failed: timeout')));
    });
    await check('reserve refused → no reservation, no capAccounting', async () => {
        bridgeImpl['/burner/reserve'] = { error: 'over_daily_cap', reason: 'over_daily_cap' };
        const r = await run(okBroadcast);
        assert.strictEqual(r.error, 'over_daily_cap');
        assert.strictEqual(r.capAccounting, undefined);
    });
    await check('main-wallet route → no cap fields', async () => {
        const r = await run(okBroadcast, { routingDecision: 'main' });
        assert.strictEqual(r.ok, true);
        assert.deepStrictEqual(acct.capAccountingFields(r), {});
        assert.ok(!bridgeCalls.some(c => c.endpoint.startsWith('/burner/')));
    });

    console.log('C. shared release / commit (agent_pay uses them)');
    await check('releaseReservation keeps the caller\'s prefix; commitReservation never answers not_counted', async () => {
        bridgeImpl['/burner/release'] = { error: 'ledger_busy', accounting: 'unconfirmed' };
        assert.strictEqual(await dispatch.releaseReservation('id-9', 'settle_failed', '[agent_pay] release(id-9)'), 'unconfirmed');
        assert.ok(warns().some(w => w === '[agent_pay] release(id-9) not confirmed: ledger_busy; accounting unconfirmed'), warns().join('\n'));
        bridgeImpl['/burner/commit'] = { ok: true, counted: false };
        assert.strictEqual(await dispatch.commitReservation('id-9', null, '[agent_pay] commit after settle'), 'unconfirmed');
        assert.strictEqual(await dispatch.releaseReservation(null, 'x'), 'unconfirmed');
    });

    console.log('D. cancels (the cancel-after-reset exception is deferred: Part 1 behaviour)');
    await check('signCancelViaBurner reserves a zero amount under the SOL per-tx cap name, and releases it', async () => {
        bridgeImpl['/burner/release'] = { ok: true, counted: false };
        const r = await dispatch.signCancelViaBurner({ unsignedTxBase64: 'CANCEL', broadcast: okBroadcast, flowName: 'v1_cancel' });
        assert.strictEqual(r.ok, true);
        const res = bridgeCalls.find(c => c.endpoint === '/burner/reserve');
        assert.deepStrictEqual([res.body.name, res.body.atomicAmount], ['burner.pertx.sol', '0']);
        assert.ok(bridgeCalls.some(c => c.endpoint === '/burner/release'));
        assert.strictEqual(dispatch.CANCEL_CAP_NAME, undefined, 'no cancel reservation name is exported');
    });
    await check('a successful cancel whose release is not confirmed logs the success-path label, not a failure', async () => {
        bridgeImpl['/burner/release'] = { ok: true };
        const r = await dispatch.signCancelViaBurner({ unsignedTxBase64: 'CANCEL', broadcast: okBroadcast, flowName: 'v1_cancel' });
        assert.strictEqual(r.ok, true);
        assert.ok(warns().some(w => w.startsWith('[v1_cancel] release after successful cancel not confirmed')), warns().join('\n'));
        assert.ok(!warns().some(w => w.startsWith('[wallet/dispatch] release(')));
    });
    await check('signZeroCapTxViaBurner reserves under a per-tx cap name, and ignores an unknown purpose argument', async () => {
        await dispatch.signZeroCapTxViaBurner({ unsignedTxBase64: 'T', flowName: 'v2_cancel', purpose: 'cancel' });
        assert.strictEqual(bridgeCalls.find(c => c.endpoint === '/burner/reserve').body.name, 'burner.pertx.sol');
    });

    console.log('E. summarizeAttempts (the swap retry): notes follow each attempt\'s TYPED outcome');
    const A = (attempt, accounting, outcome) => ({ attempt, accounting, outcome, atomic: '1000', capName: 'burner.pertx.sol' });
    await check('attemptOutcome: only typed signals (ok, sign stage, the callback\'s slippage outcome); free text is unknown', async () => {
        assert.strictEqual(acct.attemptOutcome({ ok: true }), 'succeeded');
        assert.strictEqual(acct.attemptOutcome({ ok: false, capStage: 'sign' }), 'not_submitted');
        assert.strictEqual(acct.attemptOutcome({ ok: false, executionOutcome: 'slippage_failed' }), 'slippage_failed');
        assert.strictEqual(acct.attemptOutcome({ ok: false, reason: '0x1771 SlippageToleranceExceeded' }), 'unknown');
        assert.strictEqual(acct.attemptOutcome(null), 'unknown');
    });
    await check('counted failed attempts then a success → counted, singular / plural note', async () => {
        const one = acct.summarizeAttempts([A(1, 'counted', 'slippage_failed'), A(2, 'counted', 'succeeded')], true);
        assert.strictEqual(one.capAccounting, 'counted');
        assert.match(one.capAccountingNote, /^One attempt was signed before it failed/);
        const two = acct.summarizeAttempts([A(1, 'counted', 'slippage_failed'), A(2, 'counted', 'slippage_failed'), A(3, 'counted', 'succeeded')], true);
        assert.match(two.capAccountingNote, /^2 attempts were signed before they failed/);
    });
    await check('a successful swap whose own commit is unconfirmed is NEVER called a failed transaction', async () => {
        const s1 = acct.summarizeAttempts([A(1, 'unconfirmed', 'succeeded')], true);
        assert.match(s1.capAccountingNote, /^The swap went through, but the burner did not confirm/);
        assert.match(s1.capAccountingNote, /Do not repeat the swap\.$/);
        assert.doesNotMatch(s1.capAccountingNote, /failed on-chain|not submitted/);
    });
    await check('a successful swap with earlier unconfirmed attempts names each by its outcome', async () => {
        const s2 = acct.summarizeAttempts([A(1, 'unconfirmed', 'slippage_failed'), A(2, 'unconfirmed', 'succeeded')], true);
        assert.match(s2.capAccountingNote, /Do not repeat the swap\. Attempt 1 failed on-chain .*; how it was recorded/);
        const s3 = acct.summarizeAttempts([A(1, 'unconfirmed', 'unknown'), A(2, 'counted', 'succeeded')], true);
        assert.match(s3.capAccountingNote, /^The swap went through\. Attempt 1 may or may not have gone through/);
        const s4 = acct.summarizeAttempts([A(1, 'unconfirmed', 'not_submitted'), A(2, 'unconfirmed', 'slippage_failed'), A(3, 'counted', 'succeeded')], true);
        assert.match(s4.capAccountingNote, /Attempt 1 was not submitted; attempt 2 failed on-chain .*how they were recorded/);
    });
    await check('a failed swap drops the no-resend caution ONLY when every unconfirmed attempt is known not to have moved principal', async () => {
        const known = acct.summarizeAttempts([A(1, 'counted', 'slippage_failed'), A(2, 'unconfirmed', 'slippage_failed')], false);
        assert.match(known.capAccountingNote, /^Attempt 2 failed on-chain .*only how it was recorded/);
        assert.doesNotMatch(known.capAccountingNote, /Do not send it again/);
        const unknown = acct.summarizeAttempts([A(1, 'unconfirmed', 'slippage_failed'), A(2, 'unconfirmed', 'unknown')], false);
        assert.match(unknown.capAccountingNote, /Do not send it again/);
    });
    await check('CodeRabbit #479: a COUNTED attempt with an unknown outcome keeps the caution (unconfirmed summary)', async () => {
        const r = acct.summarizeAttempts([A(1, 'unconfirmed', 'slippage_failed'), A(2, 'counted', 'unknown')], false);
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.match(r.capAccountingNote, /Do not send it again/);
    });
    await check('a counted failed attempt with an unknown outcome adds a check-before-resending caution (counted summary)', async () => {
        const r = acct.summarizeAttempts([A(1, 'counted', 'slippage_failed'), A(2, 'counted', 'unknown')], false);
        assert.strictEqual(r.capAccounting, 'counted');
        assert.match(r.capAccountingNote, /^2 attempts were signed before they failed.* Attempt 2 may or may not have gone through: check the wallet/);
        const clean = acct.summarizeAttempts([A(1, 'counted', 'slippage_failed'), A(2, 'counted', 'slippage_failed')], false);
        assert.doesNotMatch(clean.capAccountingNote, /may or may not|check the wallet/, 'typed failures need no caution');
    });

    console.log('F. dust (Codex decision 2)');
    await check('one conversion that never rounds: 5e-7 → "0.0000005"; its inexact neighbours keep every digit', async () => {
        assert.strictEqual(amountToDecimalString(5e-7), '0.0000005');
        assert.strictEqual(amountToDecimalString(5.000000000000001e-7), '0.0000005000000000000001');
        assert.strictEqual(amountToDecimalString(4.999999999999999e-7), '0.0000004999999999999999');
        assert.strictEqual(numberToDecimalString(1e-30), '0.' + '0'.repeat(29) + '1', 'a tiny value is never read as 0');
        assert.strictEqual(numberToDecimalString(1e-61), '1e-61', 'beyond the bound: left unparseable');
        assert.strictEqual(numberToDecimalString(1e21), '1000000000000000000000');
        assert.strictEqual(amountToDecimalString(0), '0');
        assert.strictEqual(amountToDecimalString(' 1.5 '), '1.5');
        assert.strictEqual(amountToDecimalString(NaN), null);
    });
    await check('Codex 6437e5c8 #2: the neighbours of 5e-7 are invalid_amount on every SOL tool, 5e-7 itself is 500 lamports', async () => {
        const { _decimalToAtomic } = require(path.join(BUNDLE, 'caps', 'preflight'));
        assert.strictEqual(_decimalToAtomic(5e-7, 9), 500n);
        for (const n of [5.000000000000001e-7, 4.999999999999999e-7, 1e-30]) {
            assert.strictEqual(_decimalToAtomic(n, 9), null, String(n));
            for (const [tool, args] of [['solana_send', { amount: n }], ['solana_swap', { inputToken: 'SOL', amount: n }],
                ['jupiter_trigger_create', { inputToken: 'SOL', inputAmount: n }], ['jupiter_dca_create', { inputToken: 'SOL', amountPerCycle: n }]]) {
                assert.strictEqual(_principalForTool(tool, args).invalidAmount, true, `${tool} ${n}`);
            }
        }
    });
    await check('preflight and execution read amounts through the SAME function (tools/solana.js imports caps/amount)', async () => {
        const src = require('fs').readFileSync(path.join(BUNDLE, 'tools', 'solana.js'), 'utf8');
        assert.match(src, /const \{ amountToDecimalString \} = require\('\.\.\/caps\/amount'\);/);
        assert.doesNotMatch(src, /toFixed\(20\)|_setNumberToDecimalString/);
        assert.strictEqual((src.match(/parseInputAmountToLamports\(amountToDecimalString\(/g) || []).length, 7, 'every execution parse goes through it');
    });
    await check('5e-7 SOL is 500 lamports for routing, on every SOL spend tool', async () => {
        const cases = [
            ['solana_send', { amount: 5e-7 }],
            ['solana_swap', { inputToken: 'SOL', amount: 5e-7 }],
            ['jupiter_trigger_create', { inputToken: 'SOL', inputAmount: 5e-7 }],
            ['jupiter_dca_create', { inputToken: 'SOL', amountPerCycle: 5e-7, totalCycles: 2 }],
        ];
        for (const [tool, args] of cases) {
            const p = _principalForTool(tool, args);
            assert.strictEqual(p.principalAtomic, tool === 'jupiter_dca_create' ? 1000n : 500n, tool);
        }
    });
    await check('a SOL / USDC amount that can\'t be read exactly is invalid_amount on all five tools (number and string)', async () => {
        const cases = [
            ['solana_send', { amount: '0.0000000001' }],
            ['solana_send', { token: 'USDC', amount: 5e-7 }],
            ['solana_send_token', { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '0.0000001' }],
            ['solana_swap', { inputToken: 'USDC', amount: 5e-7 }],
            ['solana_swap', { inputToken: 'SOL', amount: '1e-7' }],
            ['jupiter_trigger_create', { inputToken: 'SOL', inputAmount: 'abc' }],
            ['jupiter_dca_create', { inputToken: 'USDC', amountPerCycle: '-1' }],
            ['solana_send', { amount: '1'.repeat(41) }],
            ['solana_send', {}],
        ];
        for (const [tool, args] of cases) {
            const p = _principalForTool(tool, args);
            assert.ok(p && p.invalidAmount === true, `${tool} ${JSON.stringify(args)} → ${JSON.stringify(p, (k, v) => typeof v === 'bigint' ? `${v}n` : v)}`);
        }
        assert.strictEqual(_principalForTool('solana_swap', { inputToken: 'BONK', amount: 5e-7 }), null, 'an uncapped input stays uncapped');
    });
    const STATUS = { ledger: 'ok', configured: true, capPerTxSol: '1000000000', capDailySol: '1000000000', capPerTxUsdc: '1000000', capDailyUsdc: '1000000', spentTodaySol: '0', spentTodayUsdc: '0' };
    await check('routeFor: invalid → a stop with inputError (burner or not); uncapped odd amounts still route main', async () => {
        for (const st of [STATUS, { ledger: 'ok', configured: false }]) {
            const r = await routeFor('solana_swap', { inputToken: 'USDC', amount: 5e-7 }, st);
            assert.deepStrictEqual([r.routingDecision, r.underCap, r.reason, r.inputError, r.message],
                ['burner', false, 'invalid_amount', true, INVALID_AMOUNT_MESSAGE]);
        }
        const u = await routeFor('solana_swap', { inputToken: 'BONK', amount: 5e-7 }, STATUS);
        assert.strictEqual(u.routingDecision, 'main');
    });
    await check('the gate blocks invalid_amount with or without a burner; an explicit main selection confirms naming the main wallet', async () => {
        const args = { token: 'USDC', amount: 5e-7 };
        const ws = (configured) => ({ ledger: 'ok', burnerConfigured: configured, routingDecision: 'burner', underCap: false, routeReason: 'invalid_amount' });
        for (const configured of [true, false]) {
            const p = getConfirmationPolicy('solana_send', args, ws(configured));
            assert.strictEqual(p.policy, 'block', `configured=${configured}`);
            assert.strictEqual(p.reason, 'invalid_amount');
            assert.strictEqual(p.message, INVALID_AMOUNT_MESSAGE);
            assert.doesNotMatch(p.message, /main wallet|_allowMainFallback|Settings/i);
        }
        const main = getConfirmationPolicy('solana_send', { ...args, source: 'main', _allowMainFallback: true }, ws(true));
        assert.deepStrictEqual(main, { policy: 'confirm', wallet: 'main' });
    });
    await check('dispatch backstop: a forced input-error route stops with its message, nothing reserved', async () => {
        const r = await run(okBroadcast, { underCap: false, reason: 'invalid_amount', inputError: true, message: INVALID_AMOUNT_MESSAGE });
        assert.deepStrictEqual([r.ok, r.error, r.reason], [false, 'invalid_amount', INVALID_AMOUNT_MESSAGE]);
        assert.ok(!bridgeCalls.some(c => c.endpoint === '/burner/reserve'));
    });

    console.log(`\n${passes} passed, ${failures} failed`);
    if (failures > 0) process.exit(1);
    console.log('PASS: burner-cap-accounting.test.js');
})();
