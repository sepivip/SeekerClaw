#!/usr/bin/env node
// agent-pay-cap-accounting.test.js — BAT-1735 Part 2 (Codex review 6437e5c8, Q3).
//
// Drives the REAL agent_pay handler (tools/agent_pay.js), the REAL wallet/dispatch release / commit
// helpers and the REAL cap preflight through a full x402 v1 payment with local mocks only:
//   - payment/index.js detectProtocol → a fake protocol whose build / settle the test controls;
//   - the burner signer (wallet/index.js getWallet) → a fake that returns signed bytes or an error;
//   - bridge.js → /burner/status, /burner/reserve, /burner/release, /burner/commit, recorded;
//   - DNS and the probe fetch → agent_pay's own test hooks (_setDnsLookup, _setFetchOverride).
// No network, no live merchant, nothing on-chain.
//
// It pins the CALLER decisions that the shared-helper tests can't:
//   1. a successful settle whose commit is unconfirmed keeps the success, never releases, never
//      settles again, and reports capAccounting:"unconfirmed" with a no-resend note;
//   2. an ambiguous settle failure (an error answer, or a throw) releases exactly once and surfaces
//      the release's accounting; it never commits and never settles again;
//   3. a sign-step failure releases once and says this attempt was not submitted.
//
// Plain node script, no framework; exits non-zero on any failure.

'use strict';

const assert = require('assert');
const path = require('path');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');
const stub = (rel, exports) => {
    const p = require.resolve(path.join(BUNDLE, rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

const BURNER = '11111111111111111111111111111112';
const RECIPIENT = 'Vote111111111111111111111111111111111111111';

// ── config.js (log capture) ─────────────────────────────────────────────────
let logs = [];
stub('config.js', {
    BRIDGE_TOKEN: 't', config: {}, workDir: path.join(require('os').tmpdir(), 'seekerclaw-agentpay-acct'),
    log: (msg, level = 'INFO') => logs.push({ msg: String(msg), level }),
});

// ── bridge.js ───────────────────────────────────────────────────────────────
let bridgeCalls = [];
let bridgeImpl = {};
stub('bridge.js', {
    androidBridgeCall: async (endpoint, body) => {
        bridgeCalls.push({ endpoint, body });
        const r = bridgeImpl[endpoint];
        return typeof r === 'function' ? r(body) : (r === undefined ? {} : r);
    },
});

// ── solana.js: the balance pre-check fails OPEN on an RPC error (as in production) ──
stub('solana.js', {
    solanaRpc: async () => { throw new Error('rpc stubbed'); },
    base58Encode: (b) => Buffer.from(b).toString('hex'),
    isValidSolanaAddress: () => true,
});

// ── the burner signer ───────────────────────────────────────────────────────
let signImpl = async () => ({ signedTxBase64: 'SIGNED-X402' });
let signCalls = 0;
stub('wallet/index.js', {
    getWallet: () => ({ signer: () => ({ signTransaction: async (tx, opts) => { signCalls++; return signImpl(tx, opts); } }) }),
    getWalletState: async () => ({}),
    _resetForTests: () => {},
});

// ── the payment protocol ────────────────────────────────────────────────────
let settleImpl = async () => ({ signature: 'X402-SIG', response: { status: 200, headers: {}, bodyJson: { ok: 'paid content' } } });
let settleCalls = 0;
const fakeProtocol = {
    name: 'x402-test',
    build: async () => ({
        txBase64: 'UNSIGNED-X402',
        paymentMeta: { amountAtomic: 20000n, recipient: RECIPIENT, x402Version: 1, asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
    }),
    settle: async (...args) => { settleCalls++; return settleImpl(...args); },
};
stub('payment/index.js', { detectProtocol: () => fakeProtocol, register: () => {}, listProtocols: () => [], _resetForTests: () => {} });

const agentPay = require(path.join(BUNDLE, 'tools', 'agent_pay'));
agentPay._setDnsLookup(async () => ({ address: '93.184.216.34', family: 4 }));
agentPay._setFetchOverride(async () => ({ status: 402, headers: {}, bodyJson: { x402Version: 1 }, bodyBuffer: Buffer.from('{}') }));
const pay = () => agentPay.handlers.agent_pay({ url: 'https://merchant.example/api', max_usdc: '0.05' });

// ── harness ─────────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
function reset() {
    logs = [];
    bridgeCalls = [];
    signCalls = 0;
    settleCalls = 0;
    signImpl = async () => ({ signedTxBase64: 'SIGNED-X402' });
    settleImpl = async () => ({ signature: 'X402-SIG', response: { status: 200, headers: {}, bodyJson: { ok: 'paid content' } } });
    bridgeImpl = {
        '/burner/status': {
            ledger: 'ok', configured: true, pubkey: BURNER,
            capPerTxUsdc: '1000000', capDailyUsdc: '1000000', spentTodayUsdc: '0',
            capPerTxSol: '0', capDailySol: '0', spentTodaySol: '0',
        },
        '/burner/reserve': { reservationId: 'res-x402' },
    };
}
async function check(label, fn) {
    reset();
    try { await fn(); passes++; console.log(`  ✓ ${label}`); }
    catch (e) { failures++; console.error(`  ✗ ${label}\n    ${e.stack || e.message}`); }
}
const count = (ep) => bridgeCalls.filter(c => c.endpoint === ep).length;
const warns = () => logs.filter(l => l.level === 'WARN').map(l => l.msg);

(async () => {
    await check('control: settle OK + confirmed commit → success, capAccounting counted, one commit, no release', async () => {
        bridgeImpl['/burner/commit'] = { ok: true, counted: true };
        const r = await pay();
        assert.strictEqual(r.status, 200, JSON.stringify(r));
        assert.deepStrictEqual(r.body, { ok: 'paid content' });
        assert.strictEqual(r.payment.signature, 'X402-SIG');
        assert.strictEqual(r.capAccounting, 'counted');
        assert.strictEqual(r.capAccountingNote, undefined);
        assert.deepStrictEqual([count('/burner/commit'), count('/burner/release'), settleCalls, signCalls], [1, 0, 1, 1]);
        assert.strictEqual(bridgeCalls.find(c => c.endpoint === '/burner/commit').body.reservationId, 'res-x402');
    });

    await check('1. settle OK + UNCONFIRMED commit → the success is kept, never released, never settled again', async () => {
        bridgeImpl['/burner/commit'] = { error: 'ledger_busy', reason: 'x', accounting: 'unconfirmed' };
        const r = await pay();
        assert.strictEqual(r.status, 200, JSON.stringify(r));
        assert.strictEqual(r.error, undefined);
        assert.strictEqual(r.payment.signature, 'X402-SIG');
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.match(r.capAccountingNote, /Do not send it again/);
        assert.deepStrictEqual([count('/burner/commit'), count('/burner/release'), settleCalls, signCalls], [1, 0, 1, 1]);
        assert.ok(warns().some(w => w.startsWith('[agent_pay] commit after settle not confirmed: ledger_busy')), warns().join('\n'));
    });

    await check('1b. settle OK + the commit call throws → same: success kept, unconfirmed, no release', async () => {
        bridgeImpl['/burner/commit'] = () => { throw new Error('bridge timeout'); };
        const r = await pay();
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.deepStrictEqual([count('/burner/release'), settleCalls], [0, 1]);
        assert.ok(warns().some(w => w.startsWith('[agent_pay] commit after settle failed: bridge timeout')));
    });

    await check('2. ambiguous settle failure (402 again after the send) → release ONCE, its accounting surfaced, no commit', async () => {
        settleImpl = async () => ({ error: 'payment_rejected', reason: 'server returned 402 again' });
        bridgeImpl['/burner/release'] = { ok: true, counted: true };
        const r = await pay();
        assert.strictEqual(r.error, 'payment_rejected');
        assert.strictEqual(r.capAccounting, 'counted');
        assert.match(r.capAccountingNote, /may or may not have landed/);
        assert.deepStrictEqual([count('/burner/release'), count('/burner/commit'), settleCalls], [1, 0, 1]);
        assert.strictEqual(bridgeCalls.find(c => c.endpoint === '/burner/release').body.reason, 'payment_rejected');
    });

    await check('2b. settle throws (after signing) → a failed settle: release ONCE, unconfirmed release surfaced', async () => {
        settleImpl = async () => { throw new Error('socket hang up'); };
        bridgeImpl['/burner/release'] = { ok: true };
        const r = await pay();
        assert.strictEqual(r.error, 'settle_failed');
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.match(r.capAccountingNote, /Do not send it again/);
        assert.deepStrictEqual([count('/burner/release'), count('/burner/commit'), settleCalls], [1, 0, 1]);
    });

    await check('3. sign-step failure (wallet_reset after the app signed) → release once, "this attempt was not submitted"', async () => {
        signImpl = async () => ({ error: 'wallet_reset', reason: 'x' });
        bridgeImpl['/burner/release'] = { ok: true, counted: true };
        const r = await pay();
        assert.strictEqual(r.error, 'wallet_reset');
        assert.strictEqual(r.capAccounting, 'counted');
        assert.match(r.capAccountingNote, /^This attempt was not submitted/);
        assert.deepStrictEqual([count('/burner/release'), count('/burner/commit'), settleCalls], [1, 0, 0]);
    });

    console.log(`\n${passes} passed, ${failures} failed`);
    if (failures > 0) process.exit(1);
    console.log('PASS: agent-pay-cap-accounting.test.js');
})();
