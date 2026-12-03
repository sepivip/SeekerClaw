#!/usr/bin/env node
// confirmation-policy-burner.test.js — BAT-582 Phase 4.
//
// Tests the burner-aware branches of confirmation/policy.js's
// getConfirmationPolicy. Companion to confirmation-policy.test.js, which
// pins the no-burner regression case.

'use strict';

const assert = require('assert');
const path = require('path');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');

const {
    getConfirmationPolicy,
    normalizePolicy,
} = require(path.join(BUNDLE, 'confirmation', 'policy'));

let failures = 0;
function fail(msg) {
    console.error(`FAIL: ${msg}`);
    failures++;
}
function expect(toolName, args, walletState, expectedPolicy, label) {
    const r = normalizePolicy(getConfirmationPolicy(toolName, args, walletState));
    if (r.policy !== expectedPolicy) {
        fail(`[${label}] ${toolName} → "${r.policy}" (expected "${expectedPolicy}"). full: ${JSON.stringify(r)}`);
    }
    return r;
}

// ── wallet_status — always "none" ──────────────────────────────────────────
expect('wallet_status', {}, {}, 'none', 'wallet_status, no state');
expect('wallet_status', {}, { ledger: 'ok', burnerConfigured: true }, 'none', 'wallet_status, burner configured');
expect('wallet_status', {}, { ledger: 'ok', burnerConfigured: false }, 'none', 'wallet_status, burner unconfigured');

// ── wallet_set_caps — lower/keep confirms with a diff; a visible raise blocks ─
// BAT-1409 P1-I: raising caps is Settings-only. A raise the gate can see from the
// known caps is blocked up front with the Settings pointer (no confirm-then-fail).
{
    const r = expect(
        'wallet_set_caps',
        { per_tx_sol: '0.10' },
        { ledger: 'ok', burnerConfigured: true, burnerCaps: { capPerTxSol: '50000000' } },
        'block',
        'wallet_set_caps, raise per_tx_sol'
    );
    if (r.reason !== 'cap_raise_settings_only') fail(`raise reason: ${r.reason}`);
    if (!r.message || !r.message.includes('Settings → Burner Wallet') || !r.message.includes('per-tx SOL')) {
        fail(`raise message must point to Settings and name the field: ${r.message}`);
    }
}
{
    const r = expect(
        'wallet_set_caps',
        { per_tx_sol: '0.02' },
        { ledger: 'ok', burnerConfigured: true, burnerCaps: { capPerTxSol: '50000000' } },
        'confirm',
        'wallet_set_caps, lower per_tx_sol'
    );
    if (!r.message || !r.message.includes('per-tx SOL')) {
        fail(`wallet_set_caps confirm message missing 'per-tx SOL' label: ${r.message}`);
    }
    if (!r.message.includes('0.05') || !r.message.includes('0.02')) {
        fail(`wallet_set_caps confirm message missing 0.05 → 0.02 diff: ${r.message}`);
    }
}
// Lower also confirms; equal confirms.
expect(
    'wallet_set_caps',
    { daily_usdc: '5' },
    { ledger: 'ok', burnerConfigured: true, burnerCaps: { capDailyUsdc: '20000000' } },
    'confirm',
    'wallet_set_caps, lower daily_usdc'
);
expect(
    'wallet_set_caps',
    { daily_usdc: '20' },
    { ledger: 'ok', burnerConfigured: true, burnerCaps: { capDailyUsdc: '20000000' } },
    'confirm',
    'wallet_set_caps, equal daily_usdc'
);
// Any positive value over a 0/blank cap is a raise; integer (not text) comparison.
expect('wallet_set_caps', { daily_sol: '0.001' }, { ledger: 'ok', burnerConfigured: true, burnerCaps: { capDailySol: '0' } }, 'block', 'raise over a zero cap');
expect('wallet_set_caps', { per_tx_usdc: '10' }, { ledger: 'ok', burnerConfigured: true, burnerCaps: { capPerTxUsdc: '9000000' } }, 'block', 'raise 9 → 10 USDC');
// Unknown current caps raise nothing at the gate (the bridge still refuses a raise).
expect('wallet_set_caps', { per_tx_sol: '5' }, { ledger: 'ok', burnerConfigured: true }, 'confirm', 'no known caps → confirm, bridge decides');
// One raising field blocks the whole request.
expect('wallet_set_caps', { per_tx_sol: '0.01', daily_sol: '9' },
    { ledger: 'ok', burnerConfigured: true, burnerCaps: { capPerTxSol: '50000000', capDailySol: '1000000000' } }, 'block', 'mixed lower+raise');

// ── solana_send routing matrix ─────────────────────────────────────────────

// burner not configured → confirm (regression to v1.0)
expect(
    'solana_send',
    { to: 'X', amount: '0.001' },
    { ledger: 'ok', burnerConfigured: false },
    'confirm',
    'solana_send, burner unconfigured'
);

// burner + under cap → none
expect(
    'solana_send',
    { to: 'X', amount: '0.001' },
    { ledger: 'ok', burnerConfigured: true, routingDecision: 'burner', underCap: true },
    'none',
    'solana_send, burner under cap'
);

// burner + over cap, no fallback flag → block
{
    const r = expect(
        'solana_send',
        { to: 'X', amount: '10' },
        { ledger: 'ok', burnerConfigured: true, routingDecision: 'burner', underCap: false },
        'block',
        'solana_send, burner over cap, no fallback'
    );
    assert.ok(r.reason && r.reason.length > 0, 'block result must include reason');
    assert.ok(r.message && r.message.length > 0, 'block result must include message');
}

// burner + over cap + _allowMainFallback → confirm (main path)
expect(
    'solana_send',
    { to: 'X', amount: '10', _allowMainFallback: true },
    { ledger: 'ok', burnerConfigured: true, routingDecision: 'burner', underCap: false },
    'confirm',
    'solana_send, burner over cap + _allowMainFallback'
);

// routing=main → confirm
expect(
    'solana_send',
    { to: 'X', amount: '10' },
    { ledger: 'ok', burnerConfigured: true, routingDecision: 'main', underCap: true },
    'confirm',
    'solana_send, routing=main'
);

// ── solana_swap, jupiter_trigger_create, jupiter_dca_create — same matrix ──
for (const tool of ['solana_swap', 'jupiter_trigger_create', 'jupiter_dca_create']) {
    expect(tool, {}, { ledger: 'ok', burnerConfigured: true, routingDecision: 'burner', underCap: true }, 'none', `${tool}, burner under cap`);
    expect(tool, {}, { ledger: 'ok', burnerConfigured: true, routingDecision: 'burner', underCap: false }, 'block', `${tool}, burner over cap`);
    expect(tool, {}, { ledger: 'ok', burnerConfigured: true, routingDecision: 'main',   underCap: true }, 'confirm', `${tool}, main routing`);
    expect(tool, {}, { ledger: 'ok', burnerConfigured: false }, 'confirm', `${tool}, no burner`);
}

// ── agent_pay ──────────────────────────────────────────────────────────────

// max_usdc provided → none (Phase 4 just authorizes; demand check is Phase 6)
expect(
    'agent_pay',
    { url: 'https://pay.sh/x', max_usdc: '0.10' },
    { ledger: 'ok', burnerConfigured: true },
    'none',
    'agent_pay, max_usdc provided'
);
// max_usdc missing → block
{
    const r = expect(
        'agent_pay',
        { url: 'https://pay.sh/x' },
        { ledger: 'ok', burnerConfigured: true },
        'block',
        'agent_pay, max_usdc missing'
    );
    assert.ok(/max_usdc/.test(r.message), `agent_pay block message should mention max_usdc: ${r.message}`);
}

// ── Jupiter cancel — routes by creator role ────────────────────────────────
expect('jupiter_trigger_cancel', { orderId: 'X' }, { creatorRole: 'burner' }, 'none', 'jupiter_trigger_cancel, burner-created');
expect('jupiter_trigger_cancel', { orderId: 'X' }, { creatorRole: 'main' }, 'confirm', 'jupiter_trigger_cancel, main-created');
expect('jupiter_trigger_cancel', { orderId: 'X' }, { creatorRole: 'unknown' }, 'confirm', 'jupiter_trigger_cancel, unknown');
expect('jupiter_trigger_cancel', { orderId: 'X' }, {}, 'confirm', 'jupiter_trigger_cancel, missing creatorRole');

expect('jupiter_dca_cancel', { orderId: 'Y' }, { creatorRole: 'burner' }, 'none', 'jupiter_dca_cancel, burner-created');
expect('jupiter_dca_cancel', { orderId: 'Y' }, { creatorRole: 'main' }, 'confirm', 'jupiter_dca_cancel, main-created');

// ── Defensive: missing fields fall back conservatively ─────────────────────
expect(
    'solana_send',
    { to: 'X', amount: '0.001' },
    { ledger: 'ok', burnerConfigured: true /* no routingDecision */ },
    'confirm',
    'solana_send, burner configured but no routing decision (defensive)'
);

// ── BAT-1057: a held-token → USDC/SOL CONVERSION swap STILL requires
//    confirmation. The burner-conversion routing is discovered INSIDE the
//    solana_swap handler, AFTER getConfirmationPolicy runs; solana_swap is
//    unconditionally in V1_STATIC_CONFIRM, so a conversion can never get a
//    no-confirm fast path (Codex BAT-1057 v2 #1).
expect('solana_swap', { inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 }, { ledger: 'ok', burnerConfigured: true }, 'confirm', 'BAT-1057 PYUSD→USDC conversion still confirms (burner on)');
expect('solana_swap', { inputToken: 'PYUSD', outputToken: 'SOL', amount: 0.5 }, { ledger: 'ok', burnerConfigured: true }, 'confirm', 'BAT-1057 PYUSD→SOL conversion still confirms');

// ── Over-cap block: the retry hint must name a retry that reaches the main wallet ──
// SAB-AUDIT-v48: the block used to tell every tool to "retry with _allowMainFallback: true". That
// only reaches main for solana_send (with source="main", whose handler forces main). For
// solana_send_token the gate honours source="main" (wallet/index.js); swaps, DCA and V1 limit
// orders route by cap again in their handler, so a YES there was refused afterwards
// (wallet/dispatch.js). A hint that leads to "YES, then refused" must not come back.
{
    const overCap = { ledger: 'ok', burnerConfigured: true, routingDecision: 'burner', underCap: false };
    const msg = (tool, extra = {}) => normalizePolicy(getConfirmationPolicy(tool, {}, { ...overCap, ...extra })).message || '';
    assert.ok(/source: "main"/.test(msg('solana_send_token')) && !/_allowMainFallback/.test(msg('solana_send_token')),
        'solana_send_token over cap → retry with source: "main"');
    assert.ok(/source: "main" and _allowMainFallback: true/.test(msg('solana_send')),
        'solana_send over cap → source: "main" plus _allowMainFallback');
    for (const tool of ['solana_swap', 'jupiter_trigger_create', 'jupiter_dca_create']) {
        assert.ok(!/_allowMainFallback|source:/.test(msg(tool)), `${tool} over cap offers no main-wallet retry: ${msg(tool)}`);
        assert.ok(/lower the amount/i.test(msg(tool)), `${tool} over cap → lower the amount`);
    }
    // The V2 limit-order handler turns _allowMainFallback into a main route (tools/solana.js), so
    // only there does the trigger hint offer it; ai.js sets ws.triggerV2 from config.useTriggerV2.
    assert.ok(/_allowMainFallback: true/.test(msg('jupiter_trigger_create', { triggerV2: true })),
        'jupiter_trigger_create on the V2 path over cap → _allowMainFallback');
    assert.ok(!/_allowMainFallback/.test(msg('jupiter_trigger_create', { triggerV2: false })),
        'jupiter_trigger_create on the V1 path over cap → no main-wallet retry');
    for (const tool of ['solana_send', 'solana_send_token', 'solana_swap', 'jupiter_trigger_create', 'jupiter_dca_create']) {
        assert.ok(msg(tool).includes('Settings → Burner Wallet'), `${tool} over cap keeps the Settings pointer`);
    }
    // ai.js passes the active trigger path to the gate.
    const aiSrc = require('fs').readFileSync(path.join(BUNDLE, 'ai.js'), 'utf8');
    assert.ok(/if \(toolUse\.name === 'jupiter_trigger_create'\) walletState\.triggerV2 = _config\.useTriggerV2 === true;/.test(aiSrc),
        'ai.js sets walletState.triggerV2 for jupiter_trigger_create');
}

// ── BAT-1735 (CodeRabbit + Codex, PR #477): a stopped ledger blocks EVERY spend-tool call ─
// A JSON number below 1e-6 stringifies as "5e-7" (no capped principal), and a genuinely uncapped
// input (BONK→JUP, a non-USDC mint) has none either. While burner spending is stopped all of them
// block — Codex: V2.2 parks wallet-less swap / Trigger / DCA on an unusable ledger, and the
// approved main exception is an explicit main selection only. The routeReason fixtures below
// (`main` / `no_capped_principal`) are the pre-fix shape that used to open the exception.
{
    const stopped = {
        ledger: 'lifecycle_incomplete', ledgerBlockReason: 'lifecycle_incomplete',
        burnerConfigured: false, routingDecision: 'main', routeReason: 'no_capped_principal',
    };
    const blocked = (tool, args, label) => {
        const r = expect(tool, args, stopped, 'block', label);
        if (r.reason !== 'lifecycle_incomplete') fail(`[${label}] block reason ${r.reason}`);
    };
    blocked('solana_send', { to: 'x', amount: 5e-7 }, 'dust SOL send (number → "5e-7")');
    blocked('solana_send', { to: 'x', amount: '0.0000000001' }, 'SOL send, >9 decimals');
    blocked('solana_send', { to: 'x', token: 'USDC', amount: 1e-9 }, 'dust USDC send');
    blocked('solana_send_token', { to: 'x', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: 1e-9 }, 'dust USDC send_token');
    blocked('solana_swap', { inputToken: 'SOL', outputToken: 'BONK', amount: 5e-7 }, 'dust SOL swap');
    blocked('jupiter_trigger_create', { inputToken: 'USDC', outputToken: 'SOL', inputAmount: 1e-9 }, 'dust USDC trigger');
    // Genuinely uncapped inputs block too (Codex, PR #477) — no implicit principal-null exception.
    const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
    blocked('solana_send_token', { to: 'x', mint: BONK, amount: '5' }, 'uncapped SPL send_token, no source');
    blocked('solana_send_token', { to: 'x', mint: BONK, amount: '5', source: 'auto', _allowMainFallback: true }, 'uncapped SPL send_token, auto + _allowMainFallback');
    blocked('solana_swap', { inputToken: 'BONK', outputToken: 'JUP', amount: 5 }, 'uncapped swap input');
    blocked('solana_swap', { inputToken: 'BONK', outputToken: 'JUP', amount: 5, _allowMainFallback: true }, 'uncapped swap input + _allowMainFallback');
    blocked('jupiter_trigger_create', { inputToken: 'BONK', outputToken: 'JUP', inputAmount: 5, triggerPrice: 1 }, 'uncapped V1 trigger');
    blocked('jupiter_dca_create', { inputToken: 'BONK', outputToken: 'JUP', amountPerCycle: 5, totalCycles: 3, cycleInterval: 'daily' }, 'uncapped DCA');
    {
        const ws = { ...stopped, triggerV2: true };
        const r = expect('jupiter_trigger_create', { inputToken: 'BONK', outputToken: 'JUP', inputAmount: 5, triggerPriceUsd: 1, _allowMainFallback: true }, ws, 'block', 'uncapped V2 trigger + _allowMainFallback');
        if (r.reason !== 'lifecycle_incomplete') fail(`uncapped V2 trigger block reason ${r.reason}`);
    }
    // The explicit main selection stays open for an uncapped send_token, naming the Main wallet.
    const r1 = expect('solana_send_token', { to: 'x', mint: BONK, amount: '5', source: 'main' },
        { ...stopped, routeReason: 'explicit_main' }, 'confirm', 'uncapped SPL send_token, source:"main"');
    if (r1.wallet !== 'main') fail(`explicit-main send_token should name the main wallet: ${JSON.stringify(r1)}`);
    // Healthy ledger: the uncapped main route is unchanged (confirm; swap unlabeled — BAT-1057).
    const healthy = { ledger: 'ok', ledgerBlockReason: null, burnerConfigured: true, routingDecision: 'main', routeReason: 'no_capped_principal', underCap: true };
    const h1 = expect('solana_send_token', { to: 'x', mint: BONK, amount: '5' }, healthy, 'confirm', 'healthy: uncapped send_token');
    if (h1.wallet !== 'main') fail(`healthy uncapped send_token should name the main wallet: ${JSON.stringify(h1)}`);
    const h2 = expect('solana_swap', { inputToken: 'BONK', outputToken: 'JUP', amount: 5 }, healthy, 'confirm', 'healthy: uncapped swap');
    if (h2.wallet !== undefined) fail(`healthy uncapped swap stays unlabeled: ${JSON.stringify(h2)}`);
}

if (failures > 0) {
    console.error(`\n${failures} failure(s).`);
    process.exit(1);
}
console.log('PASS: confirmation-policy-burner.test.js (all burner-aware branches verified).');
