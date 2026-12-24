#!/usr/bin/env node
// burner-policy-ultra-sol-fee-replay.test.js — BAT-1735 (fee amendment v2+v3,
// Codex 58cb3073): replays a REAL Jupiter Ultra USDC→SOL order for the burner
// through the REAL burner policy, offline.
//
// The fixture (tests/jupiter-ultra/fixtures/ultra-usdc-sol-burner-fee-2026-12-18.json)
// was captured read-only by tests/jupiter-ultra/live-capture-ultra-sol-fee.js:
// an unsigned order, plus the exact `getMultipleAccounts` + `simulateTransaction`
// answers the policy received, recorded per simulator call. Nothing was signed
// or sent.
//
// What the capture shows, and these tests pin:
//   - The burner is the fee payer, so its simulated SOL change is the swap's
//     output MINUS the network fee (gross = net + fee, read from the bytes).
//   - With this order's 117 108-lamport fee, that net change is below the
//     pre-fix floor (guaranteed minimum minus slippage tolerance): the old
//     policy refused this legitimate swap as `simulation_delta_mismatch`
//     ("tampered"), exactly as on the 2026-12-15 Saga dry run.
//   - The fixed policy allows exactly the fee decoded from the signed bytes,
//     accepts the order, and still refuses one lamport less as security class.
//
// Run: node tests/nodejs-project/burner-policy-ultra-sol-fee-replay.test.js
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');
const policy = require(path.join(BUNDLE, 'wallet', 'burner-policy'));
const { parseTransaction } = require(path.join(BUNDLE, 'wallet', 'tx-parser'));
const FIXTURE = path.resolve(__dirname, '..', 'jupiter-ultra', 'fixtures', 'ultra-usdc-sol-burner-fee-2026-12-18.json');
const fx = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

let passes = 0, failures = 0;
async function check(label, fn) {
    try { await fn(); passes++; console.log(`  ✓ ${label}`); }
    catch (e) { failures++; console.error(`  ✗ ${label}\n    ${e.stack || e.message}`); }
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const show = (o) => JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() + 'n' : v));

const TAKER = fx.taker;
const TX = fx.order.transaction;
const MIN = BigInt(fx.expectedDelta.burnerCreditMin.atomicAmount);
const TOL = BigInt(fx.expectedDelta.toleranceBps);
const FEE = BigInt(fx.decodedFee.feeLamports);
const OLD_FLOOR = MIN * (10000n - TOL) / 10000n;   // the pre-fix floor
const NEW_FLOOR = OLD_FLOOR - FEE;                  // with the fee allowance

// Replays the recorded simulator answers. A call is matched by the exact address
// list the policy asks for, so a change in what the policy requests fails loudly
// instead of being fed the wrong data. `mutate(call)` may edit a cloned answer.
function replaySimulator(calls, mutate = null) {
    return async (_tx, opts) => {
        const want = JSON.stringify((opts && opts.addresses) || []);
        const hit = calls.find(c => JSON.stringify(c.addresses) === want);
        if (!hit) throw new Error(`replay: no recorded simulator call for addresses ${want}`);
        const c = clone(hit);
        if (mutate) mutate(c);
        return { sim: c.sim, preSnapshot: c.preSnapshot, slot: c.slot, pinnedRpcUrl: c.pinnedRpcUrl };
    };
}
// Sets the burner's simulated net SOL change to `net` in BOTH sources the policy
// cross-checks: the requested account post-state (primary, against the
// pre-snapshot) and `postBalances` (auxiliary). The burner is the fee payer, so
// its index in the balance arrays is 0. Moving only one source would trip the
// policy's primary-vs-auxiliary disagreement check instead of the floor.
const burnerNet = (net) => (c) => {
    const i = c.addresses.indexOf(TAKER);
    if (i < 0) return;
    c.sim.value.accounts[i].lamports = c.preSnapshot[i].lamports + Number(net);
    c.sim.value.postBalances[0] = c.sim.value.preBalances[0] + Number(net);
};
// The burner's net SOL change in each recorded policy pass (primary source).
const passNets = fx.policyCalls
    .filter(c => c.addresses.includes(TAKER))
    .map(c => { const i = c.addresses.indexOf(TAKER); return BigInt(c.sim.value.accounts[i].lamports - c.preSnapshot[i].lamports); });
const run = (ed, sim) => policy.validateBurnerTx(TX, ed, { burnerPubkey: TAKER, simulator: sim });

(async () => {
    console.log('BAT-1735 Ultra USDC→SOL fee replay (real order, real policy)');

    await check('fixture: the burner is the fee payer, and the fee decoded from the bytes matches the capture', async () => {
        const parsed = parseTransaction(TX);
        assert.strictEqual(parsed.staticAccountKeys[0], TAKER);
        const d = policy.decodeComputeBudgetFee(parsed);
        assert.ok(d.ok, show(d));
        assert.strictEqual(d.feeLamports.toString(), fx.decodedFee.feeLamports);
        assert.strictEqual(d.priorityFeeLamports.toString(), fx.decodedFee.priorityFeeLamports);
        assert.strictEqual(fx.expectedDelta.burnerCreditMin.atomicAmount, fx.order.otherAmountThreshold,
            'the guaranteed minimum, never the outAmount estimate');
    });

    await check('fixture: simulation charges the fee to the burner (gross = net + fee, and gross ≥ the guaranteed minimum)', async () => {
        const b = fx.evidence.burner;
        const gross = BigInt(b.netDeltaLamports) + FEE;
        assert.strictEqual(gross.toString(), b.grossOutputLamports);
        assert.ok(gross >= MIN, `gross ${gross} must reach the guaranteed minimum ${MIN}`);
        assert.ok(fx.evidence.writableAccounts.includes(TAKER));
        assert.strictEqual(fx.evidence.preSnapshot.length, fx.evidence.writableAccounts.length, 'pre-snapshot for every writable account');
        assert.strictEqual(fx.evidence.sim.value.accounts.length, fx.evidence.writableAccounts.length, 'post-state for every writable account');
    });

    await check('reproduction: in every simulation the policy evaluated, the net SOL change is below the pre-fix floor (the dry-run false alarm, on real data)', async () => {
        assert.ok(passNets.length >= 1);
        for (const net of [...passNets, BigInt(fx.evidence.burner.netDeltaLamports)]) {
            assert.ok(net < OLD_FLOOR, `net ${net} vs pre-fix floor ${OLD_FLOOR}: the old rule would have refused`);
            assert.ok(net >= NEW_FLOOR, `net ${net} vs floor with the fee allowance ${NEW_FLOOR}`);
        }
        // The burner's two sources agree in the recorded data (so the edits below are faithful).
        for (const c of fx.policyCalls.filter(x => x.addresses.includes(TAKER))) {
            const i = c.addresses.indexOf(TAKER);
            assert.strictEqual(c.sim.value.postBalances[0] - c.sim.value.preBalances[0], c.sim.value.accounts[i].lamports - c.preSnapshot[i].lamports);
        }
    });

    await check('the real policy accepts the recorded order and reports the fee it allowed', async () => {
        const r = await run(clone(fx.expectedDelta), replaySimulator(fx.policyCalls));
        assert.strictEqual(r.ok, true, show(r));
        assert.strictEqual(r.networkFeeLamports, fx.decodedFee.feeLamports);
    });

    await check('one lamport below the floor with the fee allowance → simulation_delta_mismatch (security)', async () => {
        const r = await run(clone(fx.expectedDelta), replaySimulator(fx.policyCalls, burnerNet(NEW_FLOOR - 1n)));
        assert.strictEqual(r.error, 'simulation_delta_mismatch', show(r));
        assert.strictEqual(policy.REJECT_CLASS[r.error], 'security');
        assert.match(r.reason, new RegExp(`feeAllowance=${FEE}`));
    });

    await check('exactly at the floor with the fee allowance → accepted', async () => {
        const r = await run(clone(fx.expectedDelta), replaySimulator(fx.policyCalls, burnerNet(NEW_FLOOR)));
        assert.strictEqual(r.ok, true, show(r));
    });

    // Whole-swap ceiling on real bytes: earlier attempts' fees tighten it.
    const priorAtCeiling = MIN / 10n - FEE;          // total = exactly 10% of the minimum
    await check('earlier attempts\' fees up to exactly 10% of the minimum in total → accepted', async () => {
        const ed = clone(fx.expectedDelta); ed.priorAttemptFeeLamports = priorAtCeiling.toString();
        const r = await run(ed, replaySimulator(fx.policyCalls));
        assert.strictEqual(r.ok, true, show(r));
    });

    await check('one lamport more → network_fee_too_high (availability), "this attempt wasn\'t sent"', async () => {
        const ed = clone(fx.expectedDelta); ed.priorAttemptFeeLamports = (priorAtCeiling + 1n).toString();
        const r = await run(ed, replaySimulator(fx.policyCalls));
        assert.strictEqual(r.error, 'network_fee_too_high', show(r));
        assert.strictEqual(policy.REJECT_CLASS[r.error], 'availability');
        assert.match(r.reason, /This attempt wasn't sent\./);
        assert.ok(!/tamper/i.test(r.reason));
    });

    await check('tampered AND over the fee ceiling → still security class (the ceiling runs last)', async () => {
        const ed = clone(fx.expectedDelta); ed.priorAttemptFeeLamports = (priorAtCeiling + 1n).toString();
        const r = await run(ed, replaySimulator(fx.policyCalls, burnerNet(NEW_FLOOR - 1n)));
        assert.strictEqual(r.error, 'simulation_delta_mismatch', show(r));
    });

    if (failures > 0) {
        console.error(`\n${failures} failure(s).`);
        process.exit(1);
    }
    console.log(`\nPASS: burner-policy-ultra-sol-fee-replay.test.js (${passes} checks).`);
})();
