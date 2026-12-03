#!/usr/bin/env node
// burner-ledger-fail-closed.test.js — BAT-1735 Part 1, Codex gate G3 (behavioural).
//
// G3 (signed): any /burner/status failure (call throws / times out, `{error}` reply, missing or
// unknown `ledger`) and any ledger other than ok / retired must STOP a burner spend with a repair
// message and must NEVER route it to the main wallet (MWA). Only ledger ok + configured:false
// (genuine no burner) or ledger retired may take the no-burner branch. `_allowMainFallback: true`
// alone never bypasses a ledger stop. An explicit main spend (solana_send_token source:"main";
// solana_send source:"main" + _allowMainFallback) still proceeds, with a confirmation carrying
// wallet:"main". agent_pay is burner-only: on a ledger stop it makes no DNS lookup and no
// merchant request.
//
// Layers exercised, each with the REAL production module (only transport is stubbed):
//   A. caps/preflight.js routeFor / wouldReserve      (live bridge read AND statusOverride)
//   B. wallet/index.js getWalletState                 (the gate's state builder)
//   C. getWalletState → confirmation/policy.js        (the exact ai.js gate composition)
//   D. wallet/dispatch.js routeAndSign                (sign/broadcast chokepoint)
//   E. tools/solana.js handlers                       (send, send_token, swap, trigger V1+V2, DCA)
//   F. tools/agent_pay.js handler                     (no DNS / no merchant HTTP on a stop)
//
// Every case spies androidBridgeCall: no MWA endpoint (/solana/sign, /solana/sign-only,
// /solana/sign-message, /solana/authorize — anything under /solana/) and no burner mutation
// (/burner/reserve, /burner/sign-transaction, /burner/sign-and-send, /burner/commit) may be hit
// on a ledger stop.
//
// Plain node script, no framework; exits non-zero on any failure.

'use strict';

const assert = require('assert');
const path = require('path');
const dns = require('dns');
const https = require('https');
const http = require('http');
const net = require('net');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');

// ── Stub config.js (shared, mutable: Trigger V2 flag is flipped per case) ───
const CFG = { jupiterApiKey: 'fixture-jupiter-key', useTriggerV2: false };
const configPath = require.resolve(path.join(BUNDLE, 'config.js'));
require.cache[configPath] = {
    id: configPath, filename: configPath, loaded: true,
    exports: { BRIDGE_TOKEN: 't', log: () => {}, config: CFG, workDir: path.join(require('os').tmpdir(), 'seekerclaw-g3-test') },
};

// ── Stub bridge.js — records every endpoint; /burner/status is programmable ─
let bridgeCalls = [];
let statusImpl = () => ({ ledger: 'ok', configured: false });
let bridgeResponses = {};
const bridgePath = require.resolve(path.join(BUNDLE, 'bridge.js'));
require.cache[bridgePath] = {
    id: bridgePath, filename: bridgePath, loaded: true,
    exports: {
        androidBridgeCall: async (endpoint, body) => {
            bridgeCalls.push({ endpoint, body });
            if (endpoint === '/burner/status') return statusImpl();
            const r = bridgeResponses[endpoint];
            if (typeof r === 'function') return r(body);
            return r || {};
        },
    },
};

// ── Stub solana.js (RPC / Jupiter / MWA helpers) — records main-wallet use ──
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const RECIPIENT = 'Vote111111111111111111111111111111111111111';
const MAIN_PUBKEY = 'Stake11111111111111111111111111111111111111';
const BURNER_PUBKEY = '11111111111111111111111111111112';
let mainWalletTouches = [];   // ensureWalletAuthorized / execute calls = main-wallet signing path
let jupiterNetworkCalls = [];
const solanaPath = require.resolve(path.join(BUNDLE, 'solana.js'));
require.cache[solanaPath] = {
    id: solanaPath, filename: solanaPath, loaded: true,
    exports: {
        solanaRpc: async (method, params) => {
            if (method === 'getLatestBlockhash') return { blockhash: '11111111111111111111111111111111' };
            if (method === 'getAccountInfo') {
                const data = Buffer.alloc(82); data.writeUInt8(6, 44);
                return { value: { owner: TOKEN_PROGRAM, data: [data.toString('base64'), 'base64'], lamports: 1461600 } };
            }
            if (method === 'sendTransaction') return 'BURNER-RPC-SIG';
            if (method === 'getBalance') return { value: 1_000_000_000 };
            if (method === 'getTokenAccountsByOwner') return { value: [] };
            return {};
        },
        base58Encode: (b) => Buffer.from(b).toString('hex'),
        buildSolTransferTx: () => Buffer.from('UNSIGNED-SOL-TX-FIXTURE'),
        resolveToken: async (sym) => {
            const s = String(sym || '').toUpperCase();
            if (s === 'SOL') return { symbol: 'SOL', address: SOL_MINT, decimals: 9 };
            if (s === 'USDC') return { symbol: 'USDC', address: USDC_MINT, decimals: 6 };
            return null;
        },
        jupiterQuote: async () => { jupiterNetworkCalls.push('quote'); return {}; },
        jupiterPrice: async () => { jupiterNetworkCalls.push('price'); return {}; },
        jupiterUltraOrder: async () => { jupiterNetworkCalls.push('ultraOrder'); return { error: 'stubbed' }; },
        jupiterUltraExecute: async () => { mainWalletTouches.push('ultraExecute'); return { error: 'stubbed' }; },
        jupiterTriggerExecute: async () => { mainWalletTouches.push('triggerExecute'); return { error: 'stubbed' }; },
        jupiterRecurringExecute: async () => { mainWalletTouches.push('recurringExecute'); return { error: 'stubbed' }; },
        verifySwapTransaction: () => ({ valid: true }),
        jupiterRequest: async (opts) => { jupiterNetworkCalls.push(opts && opts.path); return { status: 200, data: '{}' }; },
        isValidSolanaAddress: (s) => {
            if (typeof s !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim())) return false;
            try { return require(path.join(BUNDLE, 'wallet', 'tx-parser.js')).base58Decode(s.trim()).length === 32; }
            catch (_) { return false; }
        },
        parseInputAmountToLamports: (amount, decimals) => {
            const [i, f = ''] = String(amount).split('.');
            return (i + f.padEnd(decimals, '0').slice(0, decimals)).replace(/^0+/, '') || '0';
        },
        ensureWalletAuthorized: async () => { mainWalletTouches.push('ensureWalletAuthorized'); },
        getConnectedWalletAddress: () => MAIN_PUBKEY,
        refreshJupiterProgramLabels: async () => {},
        heliusDasRequest: async () => ({}),
    },
};

// ── Stub http.js (Jupiter create-order HTTP) — any call is recorded ─────────
const httpJsPath = require.resolve(path.join(BUNDLE, 'http.js'));
require.cache[httpJsPath] = {
    id: httpJsPath, filename: httpJsPath, loaded: true,
    exports: { httpRequest: async (opts) => { jupiterNetworkCalls.push(opts && opts.path); return { status: 500, data: '{}' }; } },
};

// ── Network tripwires for agent_pay (core modules patched in place) ─────────
let coreNet = [];
const _origDnsLookup = dns.lookup;
dns.lookup = function (...a) { coreNet.push(`dns.lookup:${a[0]}`); const cb = a[a.length - 1]; if (typeof cb === 'function') process.nextTick(() => cb(new Error('tripwire'))); };
https.request = function () { coreNet.push('https.request'); throw new Error('tripwire'); };
https.get = function () { coreNet.push('https.get'); throw new Error('tripwire'); };
http.request = function () { coreNet.push('http.request'); throw new Error('tripwire'); };
http.get = function () { coreNet.push('http.get'); throw new Error('tripwire'); };
net.connect = net.createConnection = function () { coreNet.push('net.connect'); throw new Error('tripwire'); };
void _origDnsLookup;

// ── Production modules under test ───────────────────────────────────────────
const { routeFor, wouldReserve } = require(path.join(BUNDLE, 'caps', 'preflight'));
const walletIndex = require(path.join(BUNDLE, 'wallet', 'index'));
const { getWalletState } = walletIndex;
const { getConfirmationPolicy, normalizePolicy } = require(path.join(BUNDLE, 'confirmation', 'policy'));
const { routeAndSign } = require(path.join(BUNDLE, 'wallet', 'dispatch'));
const { ledgerMessage } = require(path.join(BUNDLE, 'wallet', 'ledger-state'));
const solanaTools = require(path.join(BUNDLE, 'tools', 'solana.js'));
solanaTools._setNumberToDecimalString((n) => String(n));
const H = solanaTools.handlers;
const agentPay = require(path.join(BUNDLE, 'tools', 'agent_pay'));
let dnsOverrideCalls = 0;
let fetchOverrideCalls = 0;
agentPay._setDnsLookup(async (host) => { dnsOverrideCalls++; throw new Error(`dns tripwire: ${host}`); });
agentPay._setFetchOverride(async () => { fetchOverrideCalls++; return { error: 'fetch_tripwire', reason: 'tripwire' }; });

// ── Harness ─────────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
function reset() {
    bridgeCalls = [];
    bridgeResponses = {};
    mainWalletTouches = [];
    jupiterNetworkCalls = [];
    coreNet = [];
    dnsOverrideCalls = 0;
    fetchOverrideCalls = 0;
    CFG.useTriggerV2 = false;
    walletIndex._resetForTests();
}
async function check(label, fn) {
    reset();
    try { await fn(); passes++; console.log(`  ✓ ${label}`); }
    catch (e) { failures++; console.error(`  ✗ ${label}\n    ${e.stack || e.message}`); }
}
const endpoints = () => bridgeCalls.map(c => c.endpoint);
const MWA_RE = /^\/solana\//;
const MUTATIONS = ['/burner/reserve', '/burner/sign-transaction', '/burner/sign-and-send', '/burner/commit'];
function assertNoMainWallet(ctx) {
    const mwa = endpoints().filter(e => MWA_RE.test(e));
    assert.deepStrictEqual(mwa, [], `${ctx}: MWA endpoint(s) called: ${mwa.join(', ')}`);
    assert.deepStrictEqual(mainWalletTouches, [], `${ctx}: main-wallet signing path touched: ${mainWalletTouches.join(', ')}`);
}
function assertNoBurnerMutation(ctx) {
    const m = endpoints().filter(e => MUTATIONS.includes(e));
    assert.deepStrictEqual(m, [], `${ctx}: burner mutation(s) called: ${m.join(', ')}`);
}
const MAIN_RE = /main\s*wallet|\bMWA\b|_allowMainFallback|source\s*=\s*"?main/i;
function assertNoMainMention(text, ctx) {
    assert.ok(!MAIN_RE.test(String(text || '')), `${ctx}: message mentions the main wallet: ${text}`);
}

// ── Status fixtures ─────────────────────────────────────────────────────────
const HOLD_UNTIL = Date.UTC(2026, 11, 4);
function fullStatus(ledger, configured) {
    const s = {
        ledger, configured, pubkey: configured ? BURNER_PUBKEY : null,
        capPerTxSol: '50000000', capDailySol: '100000000', capPerTxUsdc: '5000000', capDailyUsdc: '20000000',
        spentTodaySol: '0', spentTodayUsdc: '0',
    };
    if (ledger === 'recovery_hold') s.spendBlockedUntilMs = HOLD_UNTIL;
    return s;
}
// Every blocking /burner/status outcome. `failure:true` = a status-CALL failure (pinned apart).
const BLOCKING = [];
for (const [ledger, code] of [
    ['unreadable', 'ledger_unreadable'], ['lifecycle_incomplete', 'lifecycle_incomplete'],
    ['record_missing', 'record_missing'], ['recovery_hold', 'recovery_hold'], ['unavailable', 'ledger_unavailable'],
]) {
    for (const configured of [true, false]) {
        BLOCKING.push({ label: `ledger ${ledger} / configured ${configured}`, code, impl: () => fullStatus(ledger, configured) });
    }
}
BLOCKING.push({ label: 'status call throws', code: 'bridge_unreachable', failure: true, impl: () => { throw new Error('ETIMEDOUT'); } });
BLOCKING.push({ label: 'status call returns {error}', code: 'bridge_unreachable', failure: true, impl: () => ({ error: 'Android Bridge timeout' }) });
BLOCKING.push({ label: 'status call returns null', code: 'bridge_unreachable', failure: true, impl: () => null });
BLOCKING.push({ label: 'reply omits ledger (configured true)', code: 'ledger_unavailable', failure: true, impl: () => { const s = fullStatus('ok', true); delete s.ledger; return s; } });
BLOCKING.push({ label: 'reply omits ledger (configured false)', code: 'ledger_unavailable', failure: true, impl: () => ({ configured: false }) });
BLOCKING.push({ label: 'reply has unknown ledger "frozen"', code: 'ledger_unavailable', failure: true, impl: () => fullStatus('frozen', true) });

// Capped-principal spend calls (amounts all well UNDER the caps above, so only the ledger can stop them).
const SPENDS = [
    { tool: 'solana_send', args: { to: RECIPIENT, amount: 0.01 }, name: 'solana_send SOL' },
    { tool: 'solana_send', args: { to: RECIPIENT, amount: '1', token: 'USDC' }, name: 'solana_send USDC' },
    { tool: 'solana_send_token', args: { to: RECIPIENT, mint: USDC_MINT, amount: '1' }, name: 'solana_send_token USDC' },
    { tool: 'solana_swap', args: { inputToken: 'SOL', outputToken: 'USDC', amount: 0.01 }, name: 'solana_swap SOL→USDC' },
    { tool: 'solana_swap', args: { inputToken: 'USDC', outputToken: 'SOL', amount: 1 }, name: 'solana_swap USDC→SOL' },
    { tool: 'jupiter_trigger_create', args: { inputToken: 'SOL', outputToken: 'USDC', inputAmount: 0.01, triggerPrice: 300 }, name: 'jupiter_trigger_create V1' },
    { tool: 'jupiter_trigger_create', args: { inputToken: 'SOL', outputToken: 'USDC', inputAmount: 0.01, triggerPriceUsd: 300 }, name: 'jupiter_trigger_create V2', triggerV2: true },
    { tool: 'jupiter_dca_create', args: { inputToken: 'USDC', outputToken: 'SOL', amountPerCycle: 1, totalCycles: 3, cycleInterval: 'daily' }, name: 'jupiter_dca_create' },
];
const AGENT_PAY_POST = { url: 'https://merchant.example/pay', max_usdc: '0.10', method: 'POST', body: { q: 1 } };
const AGENT_PAY_GET = { url: 'https://merchant.example/pay', max_usdc: '0.10' };

// The exact ai.js gate composition (ai.js:3955-3966): getWalletState, then the Trigger V2 flag,
// then getConfirmationPolicy.
async function gate(tool, args, triggerV2 = false) {
    const ws = await getWalletState(tool, args);
    if (tool === 'jupiter_trigger_create') ws.triggerV2 = triggerV2;
    return { ws, policy: normalizePolicy(getConfirmationPolicy(tool, args, ws)) };
}

(async () => {
    console.log('burner-ledger-fail-closed.test.js — BAT-1735 G3');

    // ════ A. routeFor / wouldReserve ══════════════════════════════════════════
    console.log('\nA. caps/preflight routeFor / wouldReserve');
    for (const sp of SPENDS) {
        for (const st of BLOCKING) {
            await check(`A routeFor(${sp.name}) [${st.label}] → stop ${st.code}, never main`, async () => {
                statusImpl = st.impl;
                const r = await routeFor(sp.tool, sp.args);
                assert.notStrictEqual(r.routingDecision, 'main', JSON.stringify(r));
                assert.strictEqual(r.routingDecision, 'burner');
                assert.strictEqual(r.underCap, false);
                assert.strictEqual(r.ledgerBlocked, true);
                assert.strictEqual(r.reason, st.code);
                assert.strictEqual(r.message, ledgerMessage(st.code, r.spendBlockedUntilMs));
                assertNoMainMention(r.message, 'routeFor');
                assert.deepStrictEqual(endpoints(), ['/burner/status'], 'one status read, nothing else');
                if (st.code === 'recovery_hold') assert.strictEqual(r.spendBlockedUntilMs, HOLD_UNTIL);
            });
        }
    }
    // statusOverride path (getWalletState threads the status it already read — incl. null on failure).
    for (const st of BLOCKING) {
        await check(`A routeFor(statusOverride) [${st.label}] → stop ${st.code}, no extra bridge read`, async () => {
            let override;
            try { override = st.impl(); } catch (_) { override = null; }
            const r = await routeFor('solana_send', { to: RECIPIENT, amount: 0.01 }, override);
            assert.strictEqual(r.routingDecision, 'burner');
            assert.strictEqual(r.ledgerBlocked, true);
            assert.strictEqual(r.reason, st.code);
            assert.deepStrictEqual(endpoints(), [], 'override must skip the bridge');
        });
    }
    for (const cap of ['burner.pertx.sol', 'burner.daily.sol', 'burner.pertx.usdc', 'burner.daily.usdc']) {
        for (const amt of ['1', '0']) {
            for (const st of BLOCKING) {
                await check(`A wouldReserve(${cap}, ${amt}) [${st.label}] → ${st.code} (not burner_not_configured)`, async () => {
                    statusImpl = st.impl;
                    const live = await wouldReserve(cap, amt);
                    assert.strictEqual(live.wouldAllow, false);
                    assert.strictEqual(live.reason, st.code, JSON.stringify(live));
                    assert.strictEqual(live.ledgerBlocked, true);
                    let override;
                    try { override = st.impl(); } catch (_) { override = null; }
                    const viaOverride = await wouldReserve(cap, amt, override);
                    assert.strictEqual(viaOverride.reason, st.code);
                    assertNoMainWallet('wouldReserve');
                });
            }
        }
    }
    // No-burner branch: only ledger ok + configured:false, or retired.
    for (const [label, impl] of [
        ['ledger ok / configured false', () => fullStatus('ok', false)],
        ['ledger retired / configured false', () => fullStatus('retired', false)],
        ['ledger retired / configured true', () => fullStatus('retired', true)],
    ]) {
        await check(`A routeFor [${label}] → genuine no-burner: main, burner_not_configured`, async () => {
            statusImpl = impl;
            const r = await routeFor('solana_send', { to: RECIPIENT, amount: 0.01 });
            assert.strictEqual(r.routingDecision, 'main');
            assert.strictEqual(r.reason, 'burner_not_configured');
            assert.strictEqual(r.ledgerBlocked, undefined);
            const w = await wouldReserve('burner.pertx.sol', '1');
            assert.deepStrictEqual(w, { wouldAllow: false, reason: 'burner_not_configured' });
        });
    }
    await check('A routeFor [ledger ok / configured true, under cap] → burner, underCap (control)', async () => {
        statusImpl = () => fullStatus('ok', true);
        const r = await routeFor('solana_send', { to: RECIPIENT, amount: 0.01 });
        assert.strictEqual(r.routingDecision, 'burner');
        assert.strictEqual(r.underCap, true);
        assert.strictEqual(r.ledgerBlocked, undefined);
    });

    // ════ B. getWalletState ══════════════════════════════════════════════════
    console.log('\nB. wallet/index getWalletState');
    for (const sp of [...SPENDS, { tool: 'agent_pay', args: AGENT_PAY_POST, name: 'agent_pay POST' }]) {
        for (const st of BLOCKING) {
            await check(`B getWalletState(${sp.name}) [${st.label}] → ledgerBlockReason ${st.code}, not main`, async () => {
                statusImpl = st.impl;
                const ws = await getWalletState(sp.tool, sp.args);
                assert.strictEqual(ws.ledgerBlockReason, st.code, JSON.stringify(ws));
                assert.strictEqual(ws.burnerConfigured, false, 'a blocked ledger is never an effective burner');
                if (sp.tool !== 'agent_pay') {
                    assert.notStrictEqual(ws.routingDecision, 'main', JSON.stringify(ws));
                    assert.strictEqual(ws.routeReason, st.code);
                    assert.strictEqual(ws.underCap, false);
                }
                assertNoMainWallet('getWalletState');
                assertNoBurnerMutation('getWalletState');
                assert.strictEqual(endpoints().filter(e => e === '/burner/status').length, 1, 'status read exactly once');
            });
        }
    }
    await check('B getWalletState(solana_send_token source:"main") under a ledger stop: explicit main, ledger stop still recorded', async () => {
        statusImpl = () => fullStatus('lifecycle_incomplete', false);
        const ws = await getWalletState('solana_send_token', { to: RECIPIENT, mint: USDC_MINT, amount: '1', source: 'main' });
        assert.strictEqual(ws.routingDecision, 'main');
        assert.strictEqual(ws.routeReason, 'explicit_main');
        assert.strictEqual(ws.ledgerBlockReason, 'lifecycle_incomplete');
    });
    for (const [label, impl] of [['ledger ok / configured false', () => fullStatus('ok', false)], ['ledger retired', () => fullStatus('retired', true)]]) {
        await check(`B getWalletState(solana_send) [${label}] → no block, no-burner main route`, async () => {
            statusImpl = impl;
            const ws = await getWalletState('solana_send', { to: RECIPIENT, amount: 0.01 });
            assert.strictEqual(ws.ledgerBlockReason, null);
            assert.strictEqual(ws.burnerConfigured, false);
            assert.strictEqual(ws.routingDecision, 'main');
            assert.strictEqual(ws.routeReason, 'burner_not_configured');
        });
    }

    // ════ C. Gate: getWalletState → getConfirmationPolicy ════════════════════
    console.log('\nC. gate (getWalletState → getConfirmationPolicy), as ai.js composes it');
    for (const sp of SPENDS) {
        for (const st of BLOCKING) {
            await check(`C gate(${sp.name}) [${st.label}] → block ${st.code}`, async () => {
                statusImpl = st.impl;
                const { policy } = await gate(sp.tool, sp.args, sp.triggerV2 === true);
                assert.strictEqual(policy.policy, 'block', JSON.stringify(policy));
                assert.strictEqual(policy.reason, st.code);
                assert.ok(policy.message && policy.message.startsWith(ledgerMessage(st.code, HOLD_UNTIL).slice(0, 30)), policy.message);
                assertNoMainMention(policy.message, 'gate');
                assert.notStrictEqual(policy.wallet, 'main');
                assertNoMainWallet('gate');
            });
            await check(`C gate(${sp.name} + _allowMainFallback:true alone) [${st.label}] → still block ${st.code}`, async () => {
                statusImpl = st.impl;
                const { policy } = await gate(sp.tool, { ...sp.args, _allowMainFallback: true }, sp.triggerV2 === true);
                assert.strictEqual(policy.policy, 'block', JSON.stringify(policy));
                assert.strictEqual(policy.reason, st.code);
                assert.notStrictEqual(policy.wallet, 'main');
                assertNoMainWallet('gate+fallback');
            });
        }
    }
    for (const st of BLOCKING) {
        await check(`C gate(agent_pay POST) [${st.label}] → block ${st.code} (burner-only, no main offer)`, async () => {
            statusImpl = st.impl;
            const { policy } = await gate('agent_pay', AGENT_PAY_POST);
            assert.strictEqual(policy.policy, 'block', JSON.stringify(policy));
            assert.strictEqual(policy.reason, st.code);
            assertNoMainMention(policy.message, 'agent_pay gate');
        });
        await check(`C gate(agent_pay POST + _allowMainFallback) [${st.label}] → still block ${st.code}`, async () => {
            statusImpl = st.impl;
            const { policy } = await gate('agent_pay', { ...AGENT_PAY_POST, _allowMainFallback: true });
            assert.strictEqual(policy.policy, 'block');
            assert.strictEqual(policy.reason, st.code);
        });
        await check(`C gate(solana_send source:"main" WITHOUT _allowMainFallback) [${st.label}] → block ${st.code}`, async () => {
            statusImpl = st.impl;
            const { policy } = await gate('solana_send', { to: RECIPIENT, amount: 0.01, source: 'main' });
            assert.strictEqual(policy.policy, 'block', JSON.stringify(policy));
            assert.strictEqual(policy.reason, st.code);
        });
        await check(`C gate(solana_send_token source:"auto" + _allowMainFallback) [${st.label}] → block ${st.code}`, async () => {
            statusImpl = st.impl;
            const { policy } = await gate('solana_send_token', { to: RECIPIENT, mint: USDC_MINT, amount: '1', source: 'auto', _allowMainFallback: true });
            assert.strictEqual(policy.policy, 'block');
            assert.strictEqual(policy.reason, st.code);
        });
        // Explicit main selections stay open, and the card names the Main wallet.
        await check(`C gate(solana_send_token source:"main") [${st.label}] → confirm wallet:"main"`, async () => {
            statusImpl = st.impl;
            const { policy } = await gate('solana_send_token', { to: RECIPIENT, mint: USDC_MINT, amount: '1', source: 'main' });
            assert.strictEqual(policy.policy, 'confirm', JSON.stringify(policy));
            assert.strictEqual(policy.wallet, 'main');
        });
        await check(`C gate(solana_send source:"main" + _allowMainFallback) [${st.label}] → confirm wallet:"main"`, async () => {
            statusImpl = st.impl;
            const { policy } = await gate('solana_send', { to: RECIPIENT, amount: 0.01, source: 'main', _allowMainFallback: true });
            assert.strictEqual(policy.policy, 'confirm', JSON.stringify(policy));
            assert.strictEqual(policy.wallet, 'main');
        });
    }
    // getWalletState throwing → ai.js substitutes this literal state (ai.js:3962). It must block.
    for (const sp of SPENDS) {
        await check(`C ai.js fallback state (getWalletState threw) → ${sp.name} blocked ledger_unavailable`, async () => {
            const ws = { burnerConfigured: false, ledger: 'unavailable', ledgerBlockReason: 'ledger_unavailable' };
            if (sp.triggerV2) ws.triggerV2 = true;
            const p = normalizePolicy(getConfirmationPolicy(sp.tool, { ...sp.args, _allowMainFallback: true }, ws));
            assert.strictEqual(p.policy, 'block');
            assert.strictEqual(p.reason, 'ledger_unavailable');
        });
    }
    // Genuine no burner (ledger ok + configured:false) and retired — unchanged v1.0 behaviour.
    for (const [label, impl] of [
        ['ledger ok / configured false', () => fullStatus('ok', false)],
        ['ledger retired / configured false', () => fullStatus('retired', false)],
        ['ledger retired / configured true', () => fullStatus('retired', true)],
    ]) {
        for (const sp of SPENDS) {
            await check(`C gate(${sp.name}) [${label}] → v1.0 confirm (no-burner branch)`, async () => {
                statusImpl = impl;
                const { policy } = await gate(sp.tool, sp.args, sp.triggerV2 === true);
                assert.deepStrictEqual(policy, { policy: 'confirm' });
            });
        }
        await check(`C gate(agent_pay POST) [${label}] → block burner_not_configured (unchanged)`, async () => {
            statusImpl = impl;
            const { policy } = await gate('agent_pay', AGENT_PAY_POST);
            assert.strictEqual(policy.policy, 'block');
            assert.strictEqual(policy.reason, 'burner_not_configured');
        });
    }
    await check('C gate [ledger ok / configured true, under cap] → none (silent burner) — control', async () => {
        statusImpl = () => fullStatus('ok', true);
        const { policy } = await gate('solana_send', { to: RECIPIENT, amount: 0.01 });
        assert.deepStrictEqual(policy, { policy: 'none' });
    });
    await check('C gate [ledger ok, genuine over-cap + _allowMainFallback] → confirm wallet:"main" — control', async () => {
        statusImpl = () => fullStatus('ok', true);
        const { policy } = await gate('solana_send', { to: RECIPIENT, amount: 1, _allowMainFallback: true });
        assert.strictEqual(policy.policy, 'confirm');
        assert.strictEqual(policy.wallet, 'main');
    });

    // ════ D. dispatch.routeAndSign ═══════════════════════════════════════════
    console.log('\nD. wallet/dispatch routeAndSign');
    for (const st of BLOCKING) {
        for (const useForce of [false, true]) {
            await check(`D routeAndSign(solana_send${useForce ? ', forceRouting from routeFor' : ''}) [${st.label}] → ok:false ${st.code}, no sign, no broadcast`, async () => {
                statusImpl = st.impl;
                let broadcastCalls = 0;
                let forceRouting = null;
                if (useForce) { forceRouting = await routeFor('solana_send', { to: RECIPIENT, amount: 0.01 }); bridgeCalls = []; }
                const r = await routeAndSign({
                    toolName: 'solana_send', toolArgs: { to: RECIPIENT, amount: 0.01, _allowMainFallback: true },
                    unsignedTxBase64: 'AAAA', broadcast: async () => { broadcastCalls++; return { signature: 'X' }; },
                    forceRouting, expectedDelta: null,
                });
                assert.strictEqual(r.ok, false, JSON.stringify(r));
                assert.strictEqual(r.wallet, 'burner');
                assert.strictEqual(r.error, st.code);
                assert.strictEqual(r.reason, ledgerMessage(st.code, HOLD_UNTIL));
                assert.strictEqual(broadcastCalls, 0, 'broadcast callback (main or burner) must not run');
                assertNoMainWallet('routeAndSign');
                assertNoBurnerMutation('routeAndSign');
            });
        }
    }

    // ════ E. tools/solana.js handlers ════════════════════════════════════════
    console.log('\nE. tools/solana.js handlers');
    const HANDLER_CASES = [
        { name: 'solana_send source auto', run: () => H.solana_send({ to: RECIPIENT, amount: 0.01 }) },
        { name: 'solana_send source auto + _allowMainFallback', run: () => H.solana_send({ to: RECIPIENT, amount: 0.01, _allowMainFallback: true }) },
        { name: 'solana_send source burner', run: () => H.solana_send({ to: RECIPIENT, amount: 0.01, source: 'burner' }) },
        { name: 'solana_send_token USDC auto', run: () => H.solana_send_token({ to: RECIPIENT, mint: USDC_MINT, amount: '1' }) },
        { name: 'solana_send_token USDC burner', run: () => H.solana_send_token({ to: RECIPIENT, mint: USDC_MINT, amount: '1', source: 'burner' }) },
        { name: 'solana_swap SOL→USDC', run: () => H.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.01 }) },
        { name: 'solana_swap USDC→SOL + _allowMainFallback', run: () => H.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 1, _allowMainFallback: true }) },
        { name: 'jupiter_trigger_create V1', run: () => H.jupiter_trigger_create({ inputToken: 'SOL', outputToken: 'USDC', inputAmount: 0.01, triggerPrice: 300 }) },
        { name: 'jupiter_trigger_create V2 + _allowMainFallback', run: () => { CFG.useTriggerV2 = true; return H.jupiter_trigger_create({ inputToken: 'SOL', outputToken: 'USDC', inputAmount: 0.01, triggerPriceUsd: 300, _allowMainFallback: true }); } },
        { name: 'jupiter_dca_create', run: () => H.jupiter_dca_create({ inputToken: 'USDC', outputToken: 'SOL', amountPerCycle: 1, totalCycles: 3, cycleInterval: 'daily' }) },
    ];
    for (const hc of HANDLER_CASES) {
        for (const st of BLOCKING) {
            await check(`E ${hc.name} [${st.label}] → error ${st.code}, no MWA, no Jupiter order`, async () => {
                statusImpl = st.impl;
                const r = await hc.run();
                assert.strictEqual(r && r.error, st.code, JSON.stringify(r));
                assertNoMainMention(r.reason, hc.name);
                assertNoMainWallet(hc.name);
                assertNoBurnerMutation(hc.name);
                const orders = jupiterNetworkCalls.filter(p => !/\/ultra\/v1\/shield/.test(String(p)));
                assert.deepStrictEqual(orders, [], `no Jupiter order/quote call on a stop: ${orders.join(', ')}`);
            });
        }
    }
    // Race: routing saw a usable burner, then a Wipe / Import started before the pubkey read.
    for (const [name, run] of [
        ['solana_send', () => H.solana_send({ to: RECIPIENT, amount: 0.01 })],
        ['solana_send_token USDC', () => H.solana_send_token({ to: RECIPIENT, mint: USDC_MINT, amount: '1' })],
        ['solana_swap SOL→USDC', () => H.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.01 })],
        ['jupiter_trigger_create V1', () => H.jupiter_trigger_create({ inputToken: 'SOL', outputToken: 'USDC', inputAmount: 0.01, triggerPrice: 300 })],
    ]) {
        for (const [label, second, code] of [
            ['lifecycle_incomplete', () => fullStatus('lifecycle_incomplete', false), 'lifecycle_incomplete'],
            ['status call throws', () => { throw new Error('ETIMEDOUT'); }, 'bridge_unreachable'],
        ]) {
            await check(`E race ${name}: route ok → pubkey read ${label} → stop ${code}, main never used`, async () => {
                let n = 0;
                statusImpl = () => (++n === 1 ? fullStatus('ok', true) : second());
                const r = await run();
                assert.ok(n >= 2, 'second status read happened');
                assert.strictEqual(r && r.error, code, JSON.stringify(r));
                assertNoMainWallet(`race ${name}`);
                assertNoBurnerMutation(`race ${name}`);
            });
        }
    }
    // Explicit main spend proceeds to the MWA path under a ledger stop (gate already confirmed it).
    for (const st of BLOCKING) {
        await check(`E solana_send source:"main" [${st.label}] → MWA /solana/sign, no burner mutation`, async () => {
            statusImpl = st.impl;
            bridgeResponses['/solana/sign'] = { signature: Buffer.from('SIG').toString('base64') };
            const r = await H.solana_send({ to: RECIPIENT, amount: 0.01, source: 'main', _allowMainFallback: true });
            assert.ok(!r.error, JSON.stringify(r));
            assert.ok(endpoints().includes('/solana/sign'), 'explicit main must reach the MWA signer');
            assertNoBurnerMutation('explicit main send');
        });
    }

    // ════ F. agent_pay handler ═══════════════════════════════════════════════
    console.log('\nF. tools/agent_pay handler');
    for (const [mname, args] of [['GET', AGENT_PAY_GET], ['POST', AGENT_PAY_POST]]) {
        for (const st of BLOCKING) {
            await check(`F agent_pay ${mname} [${st.label}] → error ${st.code}, no DNS, no merchant request`, async () => {
                statusImpl = st.impl;
                const r = await agentPay.handlers.agent_pay({ ...args, _allowMainFallback: true });
                assert.strictEqual(r.error, st.code, JSON.stringify(r));
                assert.ok(typeof r.message === 'string' && r.message.includes(ledgerMessage(st.code, HOLD_UNTIL)), r.message);
                assertNoMainMention(r.message, 'agent_pay');
                assert.strictEqual(dnsOverrideCalls, 0, 'no DNS lookup (override)');
                assert.strictEqual(fetchOverrideCalls, 0, 'no merchant request (fetch override)');
                assert.deepStrictEqual(coreNet, [], `no core network call: ${coreNet.join(', ')}`);
                assert.deepStrictEqual(endpoints(), ['/burner/status'], 'only the status read');
            });
        }
    }
    await check('F agent_pay GET [ledger ok / configured false] → burner_not_configured, no DNS (unchanged)', async () => {
        statusImpl = () => fullStatus('ok', false);
        const r = await agentPay.handlers.agent_pay(AGENT_PAY_GET);
        assert.strictEqual(r.error, 'burner_not_configured');
        assert.strictEqual(dnsOverrideCalls, 0);
        assert.strictEqual(fetchOverrideCalls, 0);
    });
    await check('F agent_pay GET [ledger retired] → burner_not_configured, no DNS', async () => {
        statusImpl = () => fullStatus('retired', true);
        const r = await agentPay.handlers.agent_pay(AGENT_PAY_GET);
        assert.strictEqual(r.error, 'burner_not_configured');
        assert.strictEqual(dnsOverrideCalls, 0);
    });
    await check('F agent_pay GET [ledger ok / configured true] → reaches DNS (proves the tripwire is live)', async () => {
        statusImpl = () => fullStatus('ok', true);
        const r = await agentPay.handlers.agent_pay(AGENT_PAY_GET);
        assert.ok(r.error, JSON.stringify(r));
        assert.strictEqual(dnsOverrideCalls, 1, 'DNS override must be hit once a burner is usable');
    });

    if (failures === 0) {
        console.log(`\n✓ All ${passes} burner-ledger-fail-closed.test.js cases passed`);
        process.exit(0);
    } else {
        console.error(`\n✗ ${failures} case(s) failed (${passes} passed)`);
        process.exit(1);
    }
})().catch((e) => { console.error(e); process.exit(1); });
