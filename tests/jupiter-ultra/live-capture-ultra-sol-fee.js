/**
 * BAT-1735 (fee amendment v2+v3, Codex 58cb3073) — read-only capture of a burner
 * USDC→SOL Jupiter Ultra order, for the offline replay test
 * `tests/nodejs-project/burner-policy-ultra-sol-fee-replay.test.js`.
 *
 * What it does:
 *   1. Fetches an UNSIGNED Ultra order (taker = the burner's PUBLIC key).
 *   2. Runs the app's REAL `validateBurnerTx` on those bytes, with the
 *      `expectedDelta` the swap tool builds for a burner swap that pays out SOL,
 *      and a simulator that makes the SAME two RPC calls production makes
 *      (`getMultipleAccounts`, then `simulateTransaction`, both at `processed`).
 *      Every simulator call is recorded, so the replay test can feed the policy
 *      exactly what it saw here.
 *   3. Takes one extra evidence simulation over EVERY writable account the
 *      transaction touches (static writable keys + loaded writable addresses),
 *      with a pre-snapshot, so the gross output and the fee are visible.
 *
 * Safety:
 *   - Never signs, never sends: `sigVerify:false` simulation only.
 *   - Uses no private key. JUPITER_API_KEY comes from the environment
 *     (`op run --env-file=.env.op -- node live-capture-ultra-sol-fee.js`) and is
 *     never printed or written. Jupiter's requestId is redacted.
 *   - Public RPC only (no keyed RPC URL is written).
 *
 * Usage (from tests/jupiter-ultra, Node >= 20):
 *   op run --env-file=.env.op -- node live-capture-ultra-sol-fee.js [takerPubkey] [usdcAtomic]
 * Output:
 *   fixtures/ultra-usdc-sol-burner-fee-<YYYY-MM-DD>.json
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { VersionedTransaction, PublicKey } = require('@solana/web3.js');

const BUNDLE = path.resolve(__dirname, '../../app/src/main/assets/nodejs-project');
const { validateBurnerTx, decodeComputeBudgetFee } = require(path.join(BUNDLE, 'wallet', 'burner-policy'));
const { parseTransaction } = require(path.join(BUNDLE, 'wallet', 'tx-parser'));
const ata = require(path.join(BUNDLE, 'wallet', 'ata'));

const RPC = 'https://api.mainnet-beta.solana.com';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
// The burner the 2026-12-15 Saga dry run used (public key only).
const TAKER = process.argv[2] || '221Y7STwi4XC8yzT39p8vuKMa8K5XemoXLeDQcsjP1dd';
const AMOUNT = process.argv[3] || '100000'; // 0.1 USDC

async function rpc(method, params) {
    const r = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
    return j.result;
}

// Same two calls, same params and commitment as the production simulator
// (wallet/burner-signer.js), recorded for replay.
function recordingSimulator(calls) {
    return async (txBase64, { addresses }) => {
        const gma = addresses.length > 0
            ? await rpc('getMultipleAccounts', [addresses, { commitment: 'processed', encoding: 'base64' }])
            : { value: [], context: {} };
        const sim = await rpc('simulateTransaction', [txBase64, {
            commitment: 'processed', sigVerify: false, replaceRecentBlockhash: true,
            encoding: 'base64', innerInstructions: true,
            accounts: addresses.length > 0 ? { addresses, encoding: 'base64' } : undefined,
        }]);
        // `pinnedRpcUrl` tells the policy's second pass (BAT-1027) which backing pass 1
        // used; the public RPC carries no key, so recording it is safe.
        const rec = { addresses, preSnapshot: gma.value, sim, slot: gma.context && gma.context.slot, pinnedRpcUrl: RPC };
        calls.push(rec);
        return rec;
    };
}

(async () => {
    if (!process.env.JUPITER_API_KEY) throw new Error('JUPITER_API_KEY missing (run via op run --env-file=.env.op)');
    const q = new URLSearchParams({ inputMint: USDC, outputMint: WSOL, amount: AMOUNT, taker: TAKER });
    const r = await fetch('https://api.jup.ag/ultra/v1/order?' + q, { headers: { 'x-api-key': process.env.JUPITER_API_KEY } });
    const order = await r.json();
    if (!order.transaction) throw new Error(`no transaction in order (HTTP ${r.status}): ${JSON.stringify(order).slice(0, 300)}`);

    const txBase64 = order.transaction;
    const decoded = decodeComputeBudgetFee(parseTransaction(txBase64));
    if (!decoded.ok) throw new Error(`fee not decodable: ${decoded.reason}`);

    // The expectedDelta solana_swap builds for a burner USDC→SOL swap (tools/solana.js).
    const usdcAta = ata.deriveAtaBase58(TAKER, USDC, TOKEN_PROGRAM);
    const minOut = order.otherAmountThreshold;
    if (typeof minOut !== 'string' || !/^[1-9]\d*$/.test(minOut)) throw new Error('order has no guaranteed minimum');
    const expectedDelta = {
        kind: 'jupiter_swap_immediate',
        signerMode: 'burner_only',
        burnerDebit: { account: usdcAta, mint: USDC, atomicAmount: AMOUNT },
        burnerCreditMin: { account: TAKER, mint: 'native_sol', atomicAmount: minOut },
        burnerOwnedAccounts: [usdcAta],
        toleranceBps: Math.min((order.slippageBps || 100) + 25, 200),
        wsolAtaExemption: { ata: ata.deriveAtaBase58(TAKER, WSOL), destination: TAKER },
        priorAttemptFeeLamports: '0',
    };

    const calls = [];
    const policyResult = await validateBurnerTx(txBase64, expectedDelta, {
        burnerPubkey: TAKER, simulator: recordingSimulator(calls),
    });

    // Evidence: every writable account, with a pre-snapshot.
    const vtx = VersionedTransaction.deserialize(Buffer.from(txBase64, 'base64'));
    const msg = vtx.message;
    const staticWritable = msg.staticAccountKeys
        .map((k, i) => (msg.isAccountWritable(i) ? k.toBase58() : null)).filter(Boolean);
    const loaded = calls.length > 0 && calls[calls.length - 1].sim.value.loadedAddresses
        ? calls[calls.length - 1].sim.value.loadedAddresses : { writable: [], readonly: [] };
    const allWritable = [...new Set([...staticWritable, ...(loaded.writable || [])])];
    const evidence = await recordingSimulator([])(txBase64, { addresses: allWritable });

    const bi = allWritable.indexOf(TAKER);
    const pre = evidence.preSnapshot[bi] ? evidence.preSnapshot[bi].lamports : null;
    const post = evidence.sim.value.accounts && evidence.sim.value.accounts[bi] ? evidence.sim.value.accounts[bi].lamports : null;
    const delta = pre !== null && post !== null ? post - pre : null;
    const fee = decoded.feeLamports;

    const today = new Date().toISOString().slice(0, 10);
    const fixture = {
        bat: 'BAT-1735',
        purpose: 'Burner USDC→SOL Ultra order: the network fee comes out of the same SOL balance the policy measures. Replayed by burner-policy-ultra-sol-fee-replay.test.js.',
        capturedAt: new Date().toISOString(),
        taker: TAKER,
        request: { inputMint: USDC, outputMint: WSOL, amount: AMOUNT },
        order: {
            transaction: txBase64,
            outAmount: order.outAmount,
            otherAmountThreshold: order.otherAmountThreshold,
            slippageBps: order.slippageBps,
            prioritizationFeeLamports: order.prioritizationFeeLamports ?? null,
            signatureFeeLamports: order.signatureFeeLamports ?? null,
            router: order.router ?? null,
            requestId: '[redacted]',
        },
        decodedFee: {
            feeLamports: fee.toString(),
            signatureFeeLamports: decoded.signatureFeeLamports.toString(),
            priorityFeeLamports: decoded.priorityFeeLamports.toString(),
            cuLimit: decoded.cuLimit === null ? null : decoded.cuLimit.toString(),
            cuPriceMicroLamports: decoded.cuPriceMicroLamports === null ? null : decoded.cuPriceMicroLamports.toString(),
        },
        expectedDelta,
        policyCalls: calls,
        policyResult: JSON.parse(JSON.stringify(policyResult, (k, v) => (typeof v === 'bigint' ? v.toString() : v))),
        evidence: {
            writableAccounts: allWritable,
            staticWritable,
            loadedAddresses: loaded,
            preSnapshot: evidence.preSnapshot,
            sim: evidence.sim,
            burner: {
                preLamports: pre,
                postLamports: post,
                netDeltaLamports: delta,
                // net delta = gross SOL out − fee  ⇒  gross = net + fee
                grossOutputLamports: delta === null ? null : (BigInt(delta) + fee).toString(),
            },
        },
    };
    const out = path.join(__dirname, 'fixtures', `ultra-usdc-sol-burner-fee-${today}.json`);
    fs.writeFileSync(out, JSON.stringify(fixture, null, 2) + '\n');
    console.log(JSON.stringify({
        wrote: path.relative(process.cwd(), out),
        outAmount: order.outAmount, minOut, fee: fee.toString(),
        burnerNetDelta: delta, gross: fixture.evidence.burner.grossOutputLamports,
        simErr: evidence.sim.value.err, policy: policyResult.ok ? 'ok' : policyResult.error,
        policyCalls: calls.length, writable: allWritable.length,
    }, null, 1));
})().catch((e) => { console.error('capture failed:', e.message); process.exit(1); });
