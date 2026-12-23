#!/usr/bin/env node
// tools-solana-routing.test.js — BAT-582 Phase 5 autonomy gate.
//
// PURPOSE
// -------
// Verify that the 6 wallet-aware Solana tools (solana_send, solana_swap,
// jupiter_trigger_create, jupiter_dca_create, jupiter_trigger_cancel,
// jupiter_dca_cancel) route through the right signer based on
// caps/preflight.routeFor() decisions, and that Jupiter create tools
// record ownership via /jupiter/order-owner/set after a successful
// broadcast.
//
// TEST DOUBLE
// -----------
// We mock the bridge transport (bridge.js) and capture every outbound
// request. We do NOT call the real solana.js / Jupiter API helpers —
// instead we mock the subset the tools dispatch uses. This is a unit
// test of routing, not an end-to-end integration test.

'use strict';

const assert = require('assert');
const path = require('path');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');

// ── Mock config.js ──────────────────────────────────────────────────────────
const configPath = require.resolve(path.join(BUNDLE, 'config.js'));
require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: {
        BRIDGE_TOKEN: 't',
        log: () => {},
        config: { jupiterApiKey: 'fixture-jupiter-key' },
        workDir: '/tmp/fixture',
    },
};

// ── Mock bridge.js — captures every outbound call ──────────────────────────
const bridgePath = require.resolve(path.join(BUNDLE, 'bridge.js'));
let bridgeCalls = [];
let bridgeResponses = {}; // endpoint → response
require.cache[bridgePath] = {
    id: bridgePath,
    filename: bridgePath,
    loaded: true,
    exports: {
        androidBridgeCall: async (endpoint, body, _timeoutMs) => {
            bridgeCalls.push({ endpoint, body });
            const resp = bridgeResponses[endpoint];
            if (typeof resp === 'function') return resp(body);
            return resp || {};
        },
    },
};

// ── Mock solana.js — only the helpers the tools actually call ──────────────
const solanaPath = require.resolve(path.join(BUNDLE, 'solana.js'));
let jupiterTriggerExecuteCalls = [];
let jupiterRecurringExecuteCalls = [];
let jupiterUltraExecuteCalls = [];
let jupiterUltraOrderResponse = null;
// BAT-1061: count Ultra /order fetches (a slippage retry re-quotes → 2nd fetch) +
// drive per-call execute responses (fail-then-succeed). Default null → success.
let jupiterUltraOrderCalls = 0;
let mockUltraExecuteFn = null;
// BAT-1062: drive per-call ORDER responses (e.g. unreadable price-impact on
// attempt 1, readable on attempt 2). Default null → jupiterUltraOrderResponse.
let mockUltraOrderFn = null;
let triggerCreateApiResponse = null;
let recurringCreateApiResponse = null;
// BAT-1036: getAccountInfo mock for solana_send_token (mint triple-pin + ATA
// existence). Default: account missing (value:null). Tests override per-pubkey.
const _TKN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const _TKN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
function _mintAccountInfo(owner, decimals) {
    const data = Buffer.alloc(82);
    data.writeUInt8(decimals & 0xff, 44);
    return { value: { owner, data: [data.toString('base64'), 'base64'], lamports: 1461600 } };
}
function _tokenAccountInfo() {
    return { value: { owner: _TKN_PROGRAM, data: ['', 'base64'], lamports: 2039280 } };
}
let mockAccountInfoFn = () => ({ value: null });
// BAT-1055/1057: getTokenAccountsByOwner mock — solana_balance (BAT-1055) reads
// it per token program; the BAT-1057 conversion balance pre-check reads it too.
// Default empty. Tests override per (owner, filter).
let mockTokenAccountsFn = () => ({ value: [] });
// BAT-1056: jupiter_wallet_holdings — control the /ultra/v1/holdings response +
// batch prices. Default null → harness defaults.
let mockJupiterRequestFn = null;
let mockJupiterPriceFn = null;
// BAT-1057: a Token-2022 mint account-info with a transfer fee (extended mint:
// 165 pad + type byte + TransferFeeConfig type-1 TLV, newer bps at data+106).
function _t2022MintInfoWithFee(feeBps) {
    const head = Buffer.alloc(166); head[165] = 1; // Mint account type
    const ext = Buffer.alloc(4 + 108); ext.writeUInt16LE(1, 0); ext.writeUInt16LE(108, 2); // TransferFeeConfig, len 108
    ext.writeUInt16LE(feeBps, 4 + 106); // newer.transfer_fee_basis_points
    const data = Buffer.concat([head, ext]).toString('base64');
    return { value: { owner: _TKN_2022_PROGRAM, data: [data, 'base64'], lamports: 1461600 } };
}
// Held SPL token balance for the conversion input.
function _heldTokenAccts(uiAmount, decimals) {
    return { value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmountString: String(uiAmount), decimals } } } } } }] };
}
// BAT-1038 (CodeRabbit #409): the swap handler now FAILS CLOSED on a burner
// route when fee-payer introspection throws. The default Ultra order must be a
// VALID tx whose fee payer (account[0]) IS the burner, else every burner swap
// test trips the guard. Build a real legacy tx with the burner as account[0],
// lazily + cached. The mismatch / introspection-failure tests below override
// jupiterUltraOrderResponse with their own (non-burner / invalid) tx.
let _defaultUltraOrderTxCache = null;
function _defaultUltraOrderTx() {
    if (_defaultUltraOrderTxCache) return _defaultUltraOrderTxCache;
    const x402b = require(path.join(BUNDLE, 'payment', 'x402'));
    const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    _defaultUltraOrderTxCache = x402b.buildClassicSplTransferTx({
        payerAuthority: '11111111111111111111111111111112', // burner = account[0]
        recipientOwner: USDC, mint: USDC, decimals: 6, amountAtomic: 1n,
        recentBlockhash: '11111111111111111111111111111111', createRecipientAta: false,
    }).txBuffer.toString('base64');
    return _defaultUltraOrderTxCache;
}
// BAT-1735 (Codex efe9eccc): every burner execute response is bound to the submitted
// transaction's canonical ID (its first signature). So burner-signed fixtures are real,
// strictly-parseable transactions whose first signature is derived from a label, and
// SUBMITTED in an execute fixture resolves to the ID of the bytes actually executed.
const _txParser = require(path.join(BUNDLE, 'wallet', 'tx-parser'));
const _crypto = require('crypto');
function burnerSignedTx(label, { firstSigZero = false } = {}) {
    const h = (x) => _crypto.createHash('sha256').update(label + x).digest();
    const sig = firstSigZero ? Buffer.alloc(64) : _crypto.createHash('sha512').update(label).digest();
    // legacy tx: 1 signature, header (1 required, 0 ro-signed, 1 ro-unsigned), 2 keys, blockhash, 0 instructions
    return Buffer.concat([Buffer.from([1]), sig, Buffer.from([1, 0, 1, 2]), h('k1'), h('k2'), h('bh'), Buffer.from([0])]).toString('base64');
}
const SUBMITTED = '@submitted-tx-id';
function _resolveSubmitted(ex, submittedTx) {
    if (!ex || ex.signature !== SUBMITTED) return ex;
    return { ...ex, signature: _txParser.transactionId(submittedTx) || 'ULTRA-SIG-FIXTURE' };
}
require.cache[solanaPath] = {
    id: solanaPath,
    filename: solanaPath,
    loaded: true,
    exports: {
        solanaRpc: async (method, params) => {
            if (method === 'getLatestBlockhash') {
                // Valid base58 32-byte fixture so the REAL classic-SPL builder
                // (solana_send_token) can decode it. solana_send stubs its own
                // tx builder, so this value is inert for those tests.
                return { blockhash: '11111111111111111111111111111111' };
            }
            if (method === 'sendTransaction') {
                return 'BURNER-RPC-SIG-' + Date.now();
            }
            if (method === 'getAccountInfo') {
                return mockAccountInfoFn(params && params[0]);
            }
            if (method === 'getBalance') return { value: 1_000_000_000 }; // 1 SOL
            if (method === 'getTokenAccountsByOwner') return mockTokenAccountsFn(params && params[0], params && params[1]);
            return {};
        },
        // BAT-1038 (CodeRabbit #409): REAL base58 so the swap handler's
        // _extractFeePayerBase58 (which calls solana.js base58Encode) round-trips
        // a pubkey's bytes back to its canonical base58 — the fee-payer-match
        // check needs base58Encode(burnerBytes) === burnerPubkey to hold.
        base58Encode: (buf) => {
            const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
            const b = Buffer.from(buf);
            let zeros = 0; while (zeros < b.length && b[zeros] === 0) zeros++;
            let value = 0n; for (let i = 0; i < b.length; i++) value = value * 256n + BigInt(b[i]);
            let out = ''; while (value > 0n) { out = ALPHA[Number(value % 58n)] + out; value /= 58n; }
            return '1'.repeat(zeros) + out;
        },
        buildSolTransferTx: (_from, _to, _lam, _bh) => Buffer.from('UNSIGNED-SOL-TX-FIXTURE'),
        resolveToken: async (sym) => {
            if (!sym) return null;
            const s = String(sym).toUpperCase();
            if (s === 'SOL') return { symbol: 'SOL', address: 'So11111111111111111111111111111111111111112', decimals: 9 };
            if (s === 'USDC') return { symbol: 'USDC', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 };
            if (s === 'PYUSD') return { symbol: 'PYUSD', address: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', decimals: 6 }; // BAT-1038: Token-2022
            if (s === 'BONK') return { symbol: 'BONK', address: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 }; // BAT-1057: classic non-cap
            return null;
        },
        jupiterQuote: async () => ({ outAmount: '1000000', otherAmountThreshold: '990000', priceImpactPct: '0.1', routePlan: [] }),
        jupiterPrice: async (mints) => mockJupiterPriceFn ? mockJupiterPriceFn(mints) : ({}),
        jupiterUltraOrder: async () => {
            jupiterUltraOrderCalls += 1;
            if (mockUltraOrderFn) return mockUltraOrderFn(jupiterUltraOrderCalls);
            return jupiterUltraOrderResponse || { transaction: _defaultUltraOrderTx(), requestId: 'ultra-req-' + jupiterUltraOrderCalls };
        },
        jupiterUltraExecute: async (signedTx, requestId) => {
            jupiterUltraExecuteCalls.push({ signedTx, requestId });
            const ex = mockUltraExecuteFn ? await mockUltraExecuteFn(jupiterUltraExecuteCalls.length) : { signature: SUBMITTED, status: 'Success' };
            return _resolveSubmitted(ex, signedTx);
        },
        jupiterTriggerExecute: async (signedTx, requestId) => {
            jupiterTriggerExecuteCalls.push({ signedTx, requestId });
            return { signature: 'TRIGGER-SIG-FIXTURE', order: 'order-trigger-123', status: 'Success' };
        },
        jupiterRecurringExecute: async (signedTx, requestId) => {
            jupiterRecurringExecuteCalls.push({ signedTx, requestId });
            return { signature: 'DCA-SIG-FIXTURE', order: 'order-dca-456', status: 'Success' };
        },
        verifySwapTransaction: () => ({ valid: true }),
        jupiterRequest: async (opts) => mockJupiterRequestFn ? mockJupiterRequestFn(opts) : ({ status: 200, data: '{}' }),
        // R-next-10: match production's isValidSolanaAddress more closely.
        // Production checks charset+length AND base58-decodes + asserts the
        // decoded payload is exactly 32 bytes. The previous lightweight stub
        // (charset + 32..44 length only) gave false confidence: e.g.
        // '1'.repeat(33) is 33 base58 chars (passes 32..44 length check),
        // decodes to 33 zero bytes (FAILS production's length === 32 check),
        // but the old stub would accept it. The new stub rejects via the
        // tx-parser base58Decode. Reusing wallet/tx-parser.js's base58Decode
        // keeps the tests hermetic (no network, no production solana.js
        // loaded) while matching the real validation contract.
        isValidSolanaAddress: (s) => {
            if (typeof s !== 'string') return false;
            const trimmed = s.trim();
            if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) return false;
            try {
                const txParserPath = path.resolve(BUNDLE, 'wallet', 'tx-parser.js');
                const { base58Decode } = require(txParserPath);
                return base58Decode(trimmed).length === 32;
            } catch (_) {
                return false;
            }
        },
        parseInputAmountToLamports: (amount, decimals) => {
            const [intPart, fracPart = ''] = String(amount).split('.');
            const padded = fracPart.padEnd(decimals, '0').slice(0, decimals);
            return (intPart + padded).replace(/^0+/, '') || '0';
        },
        ensureWalletAuthorized: async () => {},
        getConnectedWalletAddress: () => 'MAIN-PUBKEY-FIXTURE',
        refreshJupiterProgramLabels: async () => {},
        heliusDasRequest: async () => ({}),
    },
};

// ── Mock wallet/burner-policy.js (BAT-1013) ────────────────────────────────
// The routing tests exercise routing DECISIONS, not the burner policy gate
// itself. The policy gate has its own dedicated test file
// (`burner-policy.test.js`). For the routing tests, we stub `validateBurnerTx`
// to always accept — otherwise the placeholder tx fixtures (e.g.
// 'UNSIGNED-TRIGGER-CANCEL-TX') would fail the structural parser and
// every burner-routed test would reject with `tx_unparseable`.
//
// BAT-1013-followup: the stub also captures the expectedDelta passed to
// validateBurnerTx so the B1 wsolAtaExemption test can assert on its shape
// without needing a real policy gate.
let lastValidateBurnerTxArgs = null;
// BAT-1735: a test may plug policy behaviour in (e.g. the REAL whole-swap fee
// ceiling) to see how the swap loop reacts to a refusal before signing.
let mockValidateBurnerTxFn = null;
// BAT-1735: reservation lifecycle violations seen by the per-ID ledger mock (solOutSetup).
let _ledgerViolations = [];
const burnerPolicyPath = require.resolve(path.join(BUNDLE, 'wallet', 'burner-policy.js'));
// BAT-1735: tools/solana.js prices each submitted burner attempt with the REAL
// strict fee decoder (whole-swap fee ceiling). Load the real module first and
// expose its pure decoder through the stub; a missing decoder would silently
// turn every SOL-output slippage retry into "fee unknown, no retry".
const _realBurnerPolicy = require(burnerPolicyPath);
delete require.cache[burnerPolicyPath];
require.cache[burnerPolicyPath] = {
    id: burnerPolicyPath,
    filename: burnerPolicyPath,
    loaded: true,
    exports: {
        REJECT_CODES: [], // routing tests don't assert on reject codes
        REJECT_CLASS: {},
        DELTA_KINDS: [],
        SIGNER_MODES: [],
        validateBurnerTx: async (txBase64, expectedDelta, opts) => {
            lastValidateBurnerTxArgs = { txBase64, expectedDelta, opts };
            if (mockValidateBurnerTxFn) return mockValidateBurnerTxFn(txBase64, expectedDelta, opts);
            return { ok: true, simulated: false };
        },
        decodeComputeBudgetFee: _realBurnerPolicy.decodeComputeBudgetFee,
        SWAP_FEE_MAX_LAMPORTS: _realBurnerPolicy.SWAP_FEE_MAX_LAMPORTS,
        _validateSignerMode: () => ({ ok: true }),
        _validateDrainerOpcodes: () => ({ ok: true }),
        _validateExpectedDeltaShape: () => ({ ok: true }),
        _validateSimDelta: () => ({ ok: true }),
        _buildAccountChecks: () => [],
        _applyTolerance: () => null,
        _indexOfPubkey: () => -1,
    },
};

// ── Mock http.js (used by jupiter_trigger_create / jupiter_dca_create create-order calls) ─
const httpPath = require.resolve(path.join(BUNDLE, 'http.js'));
require.cache[httpPath] = {
    id: httpPath,
    filename: httpPath,
    loaded: true,
    exports: {
        httpRequest: async (opts, body) => {
            if (opts.path === '/trigger/v1/createOrder') {
                // BAT-1013-followup C2: data.order MUST be a real base58 pubkey
                // for the burner path; tools/solana.js validates via
                // isValidSolanaAddress before tunneling into expectedDelta.
                // Use a stable test pubkey (System Program) so the validation
                // passes; assertions on orderId compare against this string.
                return triggerCreateApiResponse || { status: 200, data: JSON.stringify({ transaction: 'UNSIGNED-TRIGGER-TX', requestId: 'trig-req-1', order: '11111111111111111111111111111111' }) };
            }
            if (opts.path === '/recurring/v1/createOrder') {
                // DCA always forces main routing (v8.3), so base58 validity of
                // `order` doesn't gate the burner path; keep the legacy fixture.
                return recurringCreateApiResponse || { status: 200, data: JSON.stringify({ transaction: 'UNSIGNED-DCA-TX', requestId: 'dca-req-1', order: 'order-dca-456' }) };
            }
            if (opts.path === '/trigger/v1/cancelOrder') {
                return { status: 200, data: JSON.stringify({ transaction: 'UNSIGNED-TRIGGER-CANCEL-TX', requestId: 'trig-cancel-1' }) };
            }
            if (opts.path === '/recurring/v1/cancelOrder') {
                return { status: 200, data: JSON.stringify({ transaction: 'UNSIGNED-DCA-CANCEL-TX', requestId: 'dca-cancel-1' }) };
            }
            return { status: 404 };
        },
    },
};

// ── Reset wallet registry singletons before requiring tools/solana.js ──────
const walletIndexPath = require.resolve(path.join(BUNDLE, 'wallet', 'index.js'));
delete require.cache[walletIndexPath];
const { _resetForTests } = require(walletIndexPath);
_resetForTests();

const tools = require(path.join(BUNDLE, 'tools', 'solana.js'));

// ── Test harness ────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
async function check(label, fn) {
    bridgeCalls = [];
    // BAT-1036/1038: reset per test. Default = a CLASSIC SPL mint for any pubkey,
    // so the swap handler's BAT-1038 mint-program lookup resolves to classic (the
    // pre-existing swap routing). solana_send_token tests override this per case.
    mockAccountInfoFn = () => _mintAccountInfo(_TKN_PROGRAM, 6);
    mockTokenAccountsFn = () => ({ value: [] });
    mockJupiterRequestFn = null;
    mockJupiterPriceFn = null;
    lastValidateBurnerTxArgs = null;
    mockValidateBurnerTxFn = null;
    _ledgerViolations = [];
    jupiterTriggerExecuteCalls = [];
    jupiterRecurringExecuteCalls = [];
    jupiterUltraExecuteCalls = [];
    jupiterUltraOrderCalls = 0;
    mockUltraExecuteFn = null;
    mockUltraOrderFn = null;
    bridgeResponses = {};
    try {
        await fn();
        assert.deepStrictEqual(_ledgerViolations, [], 'reservation lifecycle violations');
        passes++; console.log(`  ✓ ${label}`);
    }
    catch (e) { failures++; console.error(`  ✗ ${label}\n    ${e.stack || e.message}`); }
}

// Convenience: pre-populate /burner/status responses for routing decisions.
// BAT-1013 Phase 3: pubkey must be a valid base58 (>= 32 chars) so the
// BurnerSigner policy gate (which validates burnerPubkey shape) accepts it.
// Reset the BurnerSigner per-process pubkey cache so each test starts clean.
function _burnerOn(opts = {}) {
    try {
        const { _resetBurnerPubkeyCache } = require('../../app/src/main/assets/nodejs-project/wallet/burner-signer.js');
        if (typeof _resetBurnerPubkeyCache === 'function') _resetBurnerPubkeyCache();
    } catch (_) { /* may not be loaded yet in early test setup */ }
    bridgeResponses['/burner/status'] = {
        ledger: 'ok',
        configured: true,
        pubkey: opts.pubkey || '11111111111111111111111111111112',
        balanceSol: '1000000000',
        balanceUsdc: '1000000',
        capPerTxSol: opts.capPerTxSol || '50000000',     // 0.05 SOL default
        capDailySol: opts.capDailySol || '100000000',    // 0.10 SOL default
        capPerTxUsdc: opts.capPerTxUsdc || '5000000',    // 5 USDC default
        capDailyUsdc: opts.capDailyUsdc || '20000000',   // 20 USDC default
        spentTodaySol: '0',
        spentTodayUsdc: '0',
        network: 'mainnet',
    };
}
function _burnerOff() {
    bridgeResponses['/burner/status'] = { ledger: 'ok', configured: false };
}

(async () => {
    // ── solana_send routing ─────────────────────────────────────────────────
    await check('solana_send: burner OFF → routes through MWA /solana/sign', async () => {
        _burnerOff();
        // /solana/sign returns base64-encoded signature bytes (existing v1.0 contract).
        bridgeResponses['/solana/sign'] = { signature: Buffer.from('FAKESIG').toString('base64') };
        const result = await tools.handlers.solana_send({ to: 'TO-ADDR', amount: 0.001 });
        assert.ok(result.success, `expected success, got ${JSON.stringify(result)}`);
        const signCall = bridgeCalls.find(c => c.endpoint === '/solana/sign');
        assert.ok(signCall, 'expected /solana/sign call');
        assert.strictEqual(result.wallet, 'main');
    });

    await check('solana_send: burner ON, under cap → reserves + signs via burner + RPC broadcasts', async () => {
        _burnerOn(); // 0.05 SOL per-tx cap
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-1' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BURNER-TX') };
        bridgeResponses['/burner/commit'] = { ok: true };
        const result = await tools.handlers.solana_send({ to: 'TO-ADDR', amount: 0.001 });
        assert.ok(result.success, `expected success, got ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        // Verify the routing dance:
        const reserveCall = bridgeCalls.find(c => c.endpoint === '/burner/reserve');
        assert.ok(reserveCall, 'expected /burner/reserve call');
        assert.strictEqual(reserveCall.body.name, 'burner.pertx.sol');
        assert.strictEqual(reserveCall.body.atomicAmount, '1000000'); // 0.001 SOL = 1_000_000 lamports
        const signCall = bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction');
        assert.ok(signCall, 'expected /burner/sign-transaction call');
        assert.strictEqual(signCall.body.reservationId, 'res-1');
        const commitCall = bridgeCalls.find(c => c.endpoint === '/burner/commit');
        assert.ok(commitCall, 'expected /burner/commit call after success');
        assert.strictEqual(commitCall.body.reservationId, 'res-1');
        // Should NOT have called /solana/sign (MWA path)
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign'), 'MWA /solana/sign must not be called on burner path');
    });

    await check('solana_send: burner ON, over cap → routeAndSign returns error (gate would have blocked)', async () => {
        _burnerOn({ capPerTxSol: '50000000' }); // 0.05 SOL
        // 1.0 SOL > 0.05 cap; routeFor returns underCap=false. routeAndSign refuses.
        const result = await tools.handlers.solana_send({ to: 'TO-ADDR', amount: 1.0 });
        assert.ok(result.error, `expected error, got ${JSON.stringify(result)}`);
        // No reservation, no sign attempts.
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'must NOT reserve over-cap');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'must NOT sign over-cap');
    });

    await check('solana_send: burner OFF, USDC SPL → routes through MWA (no burner reserve)', async () => {
        _burnerOff();
        const result = await tools.handlers.solana_send({ to: 'TO-ADDR', amount: 0.001, token: 'USDC' });
        // Non-SOL send still goes through MWA when burner is off (and routing principal is null for non-USDC SPL).
        // We just verify NO burner reserve was attempted.
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'));
    });

    // ── solana_swap routing ─────────────────────────────────────────────────
    await check('solana_swap: burner ON, under cap → burner signs, Jupiter Ultra executes', async () => {
        _burnerOn(); // 0.05 SOL per-tx
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-swap-1' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BURNER-SWAP') };
        bridgeResponses['/burner/commit'] = { ok: true };
        const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        // Confirm Ultra execute was called with the burner-signed tx
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1);
        assert.strictEqual(jupiterUltraExecuteCalls[0].signedTx, burnerSignedTx('SIGNED-BURNER-SWAP'));
        // Confirm /solana/sign-only (MWA) was NOT called
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign-only'));
    });

    // ── BAT-1061: burner swap slippage re-quote + retry ─────────────────────
    await check('BAT-1061: slippage execute failure → re-quote a FRESH order + retry to success', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-retry' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-RETRY') };
        bridgeResponses['/burner/release'] = { ok: true };
        bridgeResponses['/burner/commit'] = { ok: true };
        mockUltraExecuteFn = (n) => n === 1
            ? { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' }
            : { status: 'Success', signature: SUBMITTED };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner');
        assert.strictEqual(jupiterUltraOrderCalls, 2, 'must re-quote a FRESH order on slippage');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 2, 'executed twice');
        // Codex ordering: reserve → sign → execute-fail → release → reserve → sign → execute-ok → commit
        const seq = bridgeCalls.filter(c => ['/burner/reserve', '/burner/sign-transaction', '/burner/release', '/burner/commit'].includes(c.endpoint)).map(c => c.endpoint);
        assert.deepStrictEqual(seq, ['/burner/reserve', '/burner/sign-transaction', '/burner/release', '/burner/reserve', '/burner/sign-transaction', '/burner/commit'], `ordering: ${JSON.stringify(seq)}`);
    });

    await check('BAT-1061: NON-slippage execute failure → NO retry (terminal, not retryable)', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-noretry' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-NORETRY') };
        bridgeResponses['/burner/release'] = { ok: true };
        mockUltraExecuteFn = () => ({ status: 'Failed', error: 'InsufficientFunds (code 1)' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.error, 'execute_failed');
        assert.ok(!r.retryable, 'a non-slippage failure must NOT be retryable');
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'must NOT re-quote on a non-slippage failure');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1);
    });

    await check('BAT-1061: persistent slippage → bounded (3 attempts) then retryable:true, NEVER defers to main wallet', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-exhaust' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-EXHAUST') };
        bridgeResponses['/burner/release'] = { ok: true };
        mockUltraExecuteFn = () => ({ status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.error, 'execute_failed');
        assert.strictEqual(r.retryable, true, 'exhausted slippage → retryable:true');
        assert.strictEqual(r.attempts, 3, '1 + MAX_SWAP_RETRIES(2) = 3 attempts');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 3, 'bounded at 3 execute attempts');
        assert.strictEqual(jupiterUltraOrderCalls, 3, 'fresh order each attempt');
        assert.ok(/retry/i.test(r.next_step || ''), `next_step should advise RETRY (transient): ${r.next_step}`);
        assert.ok(!/(use|from|via|swap.{0,12}from)\b[^.]{0,24}main wallet/i.test(r.next_step || ''), `next_step must NOT defer to the main wallet: ${r.next_step}`);
    });

    await check('BAT-1061: ambiguous execute (throws) → NO retry (double-execute risk)', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-ambig' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-AMBIG') };
        bridgeResponses['/burner/release'] = { ok: true };
        mockUltraExecuteFn = () => { throw new Error('network timeout — connection reset'); };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(r.error, 'ambiguous failure surfaces an error');
        assert.ok(!r.retryable, 'ambiguous/transport failure must NOT be retryable');
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'must NOT re-quote on an ambiguous/transport failure');
    });

    // ── BAT-1735 Part 2 (Codex 6437e5c8 #3): retries + accounting notes key on a TYPED outcome ──
    const _attemptOutcomes = (r) => (r.capAccountingAttempts || []).map(a => `${a.attempt}:${a.outcome}:${a.accounting}`);
    await check('BAT-1735: slippage then success → each attempt carries its typed outcome and accounting', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        bridgeResponses['/burner/commit'] = { ok: true, counted: true };
        mockUltraExecuteFn = (n) => n === 1 ? { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' } : { status: 'Success', signature: SUBMITTED };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.success, true, JSON.stringify(r));
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted', '2:succeeded:counted']);
        assert.strictEqual(r.capAccounting, 'counted');
        assert.strictEqual(r.capAccountingAttempts[0].capName, 'burner.pertx.sol');
        assert.match(r.capAccountingNote, /^One attempt was signed before it failed/);
    });
    await check('BAT-1735: success whose earlier slippage attempt is unconfirmed → "went through", attempt 1 named as failed on-chain', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct2' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT2') };
        bridgeResponses['/burner/release'] = { ok: true };   // no counted flag → unconfirmed
        bridgeResponses['/burner/commit'] = { ok: true, counted: true };
        mockUltraExecuteFn = (n) => n === 1 ? { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' } : { status: 'Success', signature: SUBMITTED };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.capAccounting, 'unconfirmed');
        assert.match(r.capAccountingNote, /^The swap went through\. Attempt 1 failed on-chain/);
    });
    await check('BAT-1735: a successful swap whose commit is unconfirmed is never described as failed', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct3' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT3') };
        bridgeResponses['/burner/commit'] = { error: 'ledger_busy', accounting: 'unconfirmed' };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.success, true);
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:succeeded:unconfirmed']);
        assert.match(r.capAccountingNote, /^The swap went through, but the burner did not confirm/);
        assert.doesNotMatch(r.capAccountingNote, /failed on-chain|not submitted/);
    });
    await check('BAT-1735: exhausted slippage with unconfirmed releases → retry advice stands, no "do not send" contradiction', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct4' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT4') };
        bridgeResponses['/burner/release'] = { ok: true };
        mockUltraExecuteFn = () => ({ status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.retryable, true);
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:unconfirmed', '2:slippage_failed:unconfirmed', '3:slippage_failed:unconfirmed']);
        assert.match(r.capAccountingNote, /^Attempt 1 failed on-chain .*; attempt 3 failed on-chain .*; only how they were recorded/);
        assert.doesNotMatch(r.capAccountingNote, /Do not send it again/);
    });
    await check('BAT-1735: an ambiguous execution error (throw) → no retry, outcome unknown, the no-resend caution stays', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct5' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT5') };
        bridgeResponses['/burner/release'] = { ok: true };
        mockUltraExecuteFn = () => { throw new Error('network timeout — 0x1771 in the log'); };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(!r.retryable);
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no new transaction after an ambiguous execution');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:unconfirmed']);
        assert.match(r.capAccountingNote, /Do not send it again/);
    });
    await check('BAT-1735: Jupiter status Failed WITHOUT a slippage code (e.g. a timeout code) → unknown, no retry', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct6' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT6') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        // Jupiter's documented timeout result: code -1006, slot "0", with a diagnostic that mentions slippage.
        mockUltraExecuteFn = () => ({ status: 'Failed', signature: 'TIMEOUT-SIG', slot: '0', code: -1006, error: 'Slippage tolerance exceeded: the submitted transaction has been attempted but has timed out' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(!r.retryable);
        assert.strictEqual(jupiterUltraOrderCalls, 1);
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:counted']);
        assert.match(r.capAccountingNote, /may or may not have landed|signed before it failed/);
    });
    await check('BAT-1735 (Codex 8d294b14): slippage TEXT without the structured code never drives a retry', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-txt' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-TXT') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        mockUltraExecuteFn = () => ({ status: 'Failed', error: 'SlippageToleranceExceeded (0x1771) custom program error: 6001' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(!r.retryable);
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no new transaction on text alone');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:counted']);
    });
    await check('BAT-1735 (Codex 8d294b14): code 6001 without landing evidence (slot "0" / no signature) stays unknown', async () => {
        for (const ex of [
            { status: 'Failed', signature: SUBMITTED, slot: '0', code: 6001, error: 'Slippage tolerance exceeded' },
            { status: 'Failed', slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' },
            { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6002, error: 'Slippage tolerance exceeded' },
        ]) {
            _burnerOn();
            jupiterUltraOrderCalls = 0;
            bridgeResponses['/burner/reserve'] = { reservationId: 'res-ev' };
            bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-EV') };
            bridgeResponses['/burner/release'] = { ok: true, counted: true };
            mockUltraExecuteFn = () => ex;
            const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
            assert.ok(!r.retryable, JSON.stringify(ex));
            assert.strictEqual(jupiterUltraOrderCalls, 1, JSON.stringify(ex));
            assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:counted'], JSON.stringify(ex));
        }
    });
    await check('BAT-1735 (Codex 8d294b14): a signature WITHOUT status "Success" is not a success — unknown, caution, no retry', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-nosucc' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-NOSUCC') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        mockUltraExecuteFn = () => ({ signature: SUBMITTED, code: -1001, error: 'Unknown error' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.error, 'execute_unconfirmed', JSON.stringify(r));
        assert.notStrictEqual(r.success, true);
        assert.ok(!r.retryable);
        assert.strictEqual(jupiterUltraOrderCalls, 1);
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:counted']);
        assert.match(r.reason, /may or may not have gone through/);
        assert.ok(!bridgeCalls.some(c => c.endpoint === '/burner/commit'), 'never committed as a success');
    });
    await check('BAT-1735: _isConfirmedSlippageFailure reads only structured fields', async () => {
        const f = tools._isConfirmedSlippageFailure;
        assert.strictEqual(f({ status: 'Failed', signature: 'S', slot: '368661931', code: 6001 }, 'S'), true);
        assert.strictEqual(f({ status: 'Failed', signature: 'S', slot: 368661931, code: '6017' }, 'S'), true);
        assert.strictEqual(f({ status: 'Failed', signature: 'S', slot: '368661931', code: -1006, error: 'Slippage tolerance exceeded' }, 'S'), false);
        assert.strictEqual(f({ status: 'Success', signature: 'S', slot: '1', code: 6001 }, 'S'), false);
        assert.strictEqual(f(null, 'S'), false);
        // Codex efe9eccc: evidence for a different transaction, or no trustworthy expected ID, never counts.
        assert.strictEqual(f({ status: 'Failed', signature: 'OTHER', slot: '368661931', code: 6001 }, 'S'), false);
        assert.strictEqual(f({ status: 'Failed', signature: 'S', slot: '368661931', code: 6001 }, null), false);
        assert.strictEqual(f({ status: 'Failed', signature: 'S', slot: '368661931', code: 6001 }), false);
    });
    await check('BAT-1735 (Codex efe9eccc): transactionId = first signature of the submitted bytes; null when untrustworthy', () => {
        const tx = burnerSignedTx('TXID-UNIT');
        const firstSig = Buffer.from(tx, 'base64').subarray(1, 65);
        assert.strictEqual(_txParser.transactionId(tx), _txParser.base58Encode(firstSig));
        assert.strictEqual(_txParser.isWellFormedSignature(_txParser.transactionId(tx)), true);
        assert.strictEqual(_txParser.transactionId(burnerSignedTx('TXID-ZERO', { firstSigZero: true })), null, 'unsigned first slot');
        assert.strictEqual(_txParser.transactionId('SIGNED-NOT-A-TX'), null, 'unparseable bytes');
        assert.strictEqual(_txParser.transactionId(null), null);
        assert.strictEqual(_txParser.isWellFormedSignature('ULTRA-SIG-FIXTURE'), false);
        assert.strictEqual(_txParser.isWellFormedSignature(_txParser.base58Encode(Buffer.alloc(32, 7))), false, '32 bytes is not a signature');
    });
    await check('BAT-1735 (Codex efe9eccc): a valid-looking program failure for a DIFFERENT transaction → one execute, no new order, caution kept', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-other' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BIND') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        const otherId = _txParser.transactionId(burnerSignedTx('SOME-OTHER-ATTEMPT'));
        mockUltraExecuteFn = () => ({ status: 'Failed', signature: otherId, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.error, 'execute_failed', JSON.stringify(r));
        assert.ok(!r.retryable);
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1, 'one execute');
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no new order');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:counted']);
        assert.match(r.capAccountingNote, /may or may not have landed|signed before it failed/);
        assert.doesNotMatch(JSON.stringify(r), /only (a few lamports of )?fees/i, 'never says only fees moved');
    });
    await check('BAT-1735 (Codex efe9eccc): the SAME failure bound to the submitted transaction → re-quote (positive control)', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-bound' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BIND') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        bridgeResponses['/burner/commit'] = { ok: true, counted: true };
        mockUltraExecuteFn = (n) => n === 1
            ? { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' }
            : { status: 'Success', signature: SUBMITTED };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        assert.strictEqual(jupiterUltraOrderCalls, 2, 'bound evidence → fresh order');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 2);
    });
    await check('BAT-1735 (Codex efe9eccc): a Success response for a DIFFERENT transaction is unconfirmed, never a success', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-succ-other' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-SUCC-OTHER') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        mockUltraExecuteFn = () => ({ status: 'Success', signature: _txParser.transactionId(burnerSignedTx('ANOTHER-TX')) });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.error, 'execute_unconfirmed', JSON.stringify(r));
        assert.match(r.reason, /different transaction/);
        assert.ok(!r.retryable);
        assert.strictEqual(jupiterUltraOrderCalls, 1);
        assert.ok(!bridgeCalls.some(c => c.endpoint === '/burner/commit'), 'never committed as a success');
    });
    await check('BAT-1735 (Codex efe9eccc): a Success response with a MALFORMED signature is unconfirmed', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-succ-bad' };
        // No trustworthy submitted ID here, so only the well-formedness check can catch it.
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-SUCC-BAD', { firstSigZero: true }) };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        mockUltraExecuteFn = () => ({ status: 'Success', signature: 'not-a-signature' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.error, 'execute_unconfirmed', JSON.stringify(r));
        assert.match(r.reason, /no valid signature/);
        assert.ok(!bridgeCalls.some(c => c.endpoint === '/burner/commit'));
    });
    await check('BAT-1735 (Codex efe9eccc, defensive): a signed tx whose ID cannot be read → no auto re-quote, and a Success is unconfirmed', async () => {
        // SYNTHETIC bridge response. The real signing path can't emit it: this route refuses any
        // order whose fee payer isn't the burner (fee_payer_mismatch), so the burner signs first and
        // the submitted ID is always readable. This pins only the consumer's fail-closed handling of
        // a null ID (an unsigned first slot), for both a slippage failure and a Success.
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-noid' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-NOID', { firstSigZero: true }) };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        const someId = _txParser.transactionId(burnerSignedTx('LANDED-ELSEWHERE'));
        mockUltraExecuteFn = () => ({ status: 'Failed', signature: someId, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(!r.retryable, JSON.stringify(r));
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no auto re-quote without a binding');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:unknown:counted']);

        _burnerOn();
        jupiterUltraOrderCalls = 0;
        jupiterUltraExecuteCalls = [];
        bridgeCalls.length = 0;
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-noid-ok' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-NOID-OK', { firstSigZero: true }) };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        mockUltraExecuteFn = () => ({ status: 'Success', signature: someId });
        const un = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(un.error, 'execute_unconfirmed', JSON.stringify(un));
        assert.match(un.reason, /could not be tied to the transaction submitted/);
        assert.ok(!un.retryable);
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1, 'one execute');
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no fresh order');
        assert.ok(!bridgeCalls.some(c => c.endpoint === '/burner/commit'), 'never committed as a success');
        // Signed-hold accounting: the attempt is released and the release counts it.
        assert.ok(bridgeCalls.some(c => c.endpoint === '/burner/release'), 'the signed hold is released');
        assert.deepStrictEqual(_attemptOutcomes(un), ['1:unknown:counted']);
        assert.strictEqual(un.capAccounting, 'counted');
    });
    await check('BAT-1735: a slippage-looking reason from a NON-execution failure (the sign step) never drives a retry', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct7' };
        bridgeResponses['/burner/sign-transaction'] = { error: 'sign_failed', reason: 'SlippageToleranceExceeded 0x1771' };
        bridgeResponses['/burner/release'] = { ok: true, counted: false };
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(r.error, JSON.stringify(r));
        assert.ok(!r.retryable, 'free text is not a typed outcome');
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no re-quote');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:not_submitted:not_counted']);
    });
    await check('BAT-1735: a quote failure AFTER a counted slippage attempt still reports that attempt', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-acct8' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-ACCT8') };
        bridgeResponses['/burner/release'] = { ok: true, counted: true };
        mockUltraOrderFn = (n) => { if (n === 2) throw new Error('Jupiter order unavailable'); return { transaction: _defaultUltraOrderTx(), requestId: 'q-' + n }; };
        mockUltraExecuteFn = () => ({ status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.ok(r.error, JSON.stringify(r));
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted']);
        assert.strictEqual(r.capAccounting, 'counted');
        assert.match(r.capAccountingNote, /^One attempt was signed before it failed/);
    });

    await check('BAT-1061/1062: ai.js carries the swap-slippage + conversion-quote retry doors (drift guard)', () => {
        const src = require('fs').readFileSync(path.join(BUNDLE, 'ai.js'), 'utf8');
        assert.match(src, /BAT-1061/, 'ai.js must carry the BAT-1061 slippage door');
        assert.match(src, /slippage[\s\S]{0,300}(transient|retry)/i, 'door must frame slippage as transient/retryable');
        assert.match(src, /retryable/i, 'door must reference the retryable signal');
        assert.match(src, /conversion_quote_unverifiable/, 'door must carry the BAT-1062 conversion quote-gate retry guidance');
    });

    await check('solana_swap: burner OFF → MWA /solana/sign-only + Jupiter Ultra executes', async () => {
        _burnerOff();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MWA-SWAP' };
        const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'main');
        const signOnlyCall = bridgeCalls.find(c => c.endpoint === '/solana/sign-only');
        assert.ok(signOnlyCall, 'expected /solana/sign-only call');
        // Confirm NO burner reserve happened
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'));
    });

    // ── BAT-1038: Token-2022 swap output — correct ATA derivation ───────────
    const _PYUSD_MINT = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
    const _USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const _BURNER_DEFAULT = '11111111111111111111111111111112'; // _burnerOn() default pubkey
    const { deriveAtaBase58: _deriveAta } = require(path.join(BUNDLE, 'wallet', 'ata'));

    await check('BAT-1038: SOL→PYUSD (Token-2022 output) → credit ATA derived with Token-2022 program, NOT the phantom classic', async () => {
        _burnerOn(); // 5 USDC cap; under-cap USDC input → burner
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-t22' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-T22-SWAP') };
        bridgeResponses['/burner/commit'] = { ok: true };
        // PYUSD mint is Token-2022; USDC mint is classic.
        mockAccountInfoFn = (pk) => pk === _PYUSD_MINT ? _mintAccountInfo(_TKN_2022_PROGRAM, 6) : _mintAccountInfo(_TKN_PROGRAM, 6);
        const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'PYUSD', amount: 0.001 });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        const ed = lastValidateBurnerTxArgs && lastValidateBurnerTxArgs.expectedDelta;
        assert.ok(ed, 'expectedDelta must reach validateBurnerTx');
        const correctAta = _deriveAta(_BURNER_DEFAULT, _PYUSD_MINT, _TKN_2022_PROGRAM);
        const phantomClassic = _deriveAta(_BURNER_DEFAULT, _PYUSD_MINT); // the OLD wrong (2-arg) derivation
        assert.strictEqual(ed.burnerCreditMin.account, correctAta, 'credit account MUST be the Token-2022 ATA');
        assert.notStrictEqual(ed.burnerCreditMin.account, phantomClassic, 'must NOT be the phantom classic ATA (the BAT-1038 bug)');
        assert.strictEqual(ed.burnerCreditMin.mint, _PYUSD_MINT);
        // debit side is native SOL (input is SOL) → the burner pubkey, not an ATA
        assert.strictEqual(ed.burnerDebit.account, _BURNER_DEFAULT);
        assert.strictEqual(ed.burnerDebit.mint, 'native_sol');
    });

    await check('BAT-1066 (CodeRabbit #413): unrecognized output-mint owner on a BURNER route → fail closed (expected_delta_unbuildable); burner-taker order NOT re-routed to MWA', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-eunbuild' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: 'X' };
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-UNKNOWN' };
        // PYUSD's mint owner is a non-token program (System) → _mintTokenProgram THROWS →
        // expectedDelta can't be built. The order was built with the burner as taker, so
        // the OLD code's flip-to-main + MWA-sign reused that SAME burner-taker order on the
        // main wallet — invalid (the BAT-1038 Amendment 1 risk class). Must fail closed
        // BEFORE routeAndSign — no reserve, no sign, no broadcast, no unsafe main fallback.
        mockAccountInfoFn = (pk) => pk === _PYUSD_MINT ? _mintAccountInfo('11111111111111111111111111111111', 6) : _mintAccountInfo(_TKN_PROGRAM, 6);
        const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'PYUSD', amount: 0.001 });
        assert.strictEqual(result.error, 'expected_delta_unbuildable', JSON.stringify(result));
        assert.strictEqual(result.retryable, true, JSON.stringify(result));
        // SOL→PYUSD is NOT a conversion (input SOL is a cap asset), so the remediation SHOULD
        // offer the main wallet (the user can redo the swap with main-wallet funds).
        assert.ok(/run the swap from your main wallet/i.test(result.reason), `non-conversion remediation should offer the main wallet: ${result.reason}`);
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve when the safety check is unbuildable');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'burner must NOT sign an ungated order');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'MWA must NOT sign the burner-taker order (no unsafe main fallback)');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 0, 'no execute/broadcast');
    });

    await check('BAT-1066: unrecognized output-mint owner on a MAIN route → proceeds via MWA (order built for main taker; expectedDelta unused on MWA path)', async () => {
        _burnerOff();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-UNKNOWN-MAIN' };
        // Same unbuildable expectedDelta, but burner OFF → main route. The order was built
        // for the main wallet as taker, so MWA signing it is valid (MWA is taker by
        // construction); the catch nulls the unused expectedDelta and proceeds.
        mockAccountInfoFn = (pk) => pk === _PYUSD_MINT ? _mintAccountInfo('11111111111111111111111111111111', 6) : _mintAccountInfo(_TKN_PROGRAM, 6);
        const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'PYUSD', amount: 0.001 });
        if (result.error) throw new Error(`main route must proceed, got: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'main', 'main route signs via MWA (MWA is taker by construction)');
        assert.ok(bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'main route signs via MWA despite unbuildable expectedDelta');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'burner must NOT sign on a main route');
    });

    await check('BAT-1038 Amendment 1: Ultra order fee payer != burner → fee_payer_mismatch, no reserve/sign/broadcast', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-fpm' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: 'X' };
        // Build a VALID order tx whose fee payer (account[0]) is NOT the burner.
        const x402b = require(path.join(BUNDLE, 'payment', 'x402'));
        const NON_BURNER = 'So11111111111111111111111111111111111111112';
        const built = x402b.buildClassicSplTransferTx({
            payerAuthority: NON_BURNER, recipientOwner: _USDC_MINT, mint: _USDC_MINT,
            decimals: 6, amountAtomic: 1n, recentBlockhash: '11111111111111111111111111111111', createRecipientAta: false,
        });
        jupiterUltraOrderResponse = { transaction: built.txBuffer.toString('base64'), requestId: 'ultra-fpm' };
        try {
            const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
            assert.strictEqual(result.error, 'fee_payer_mismatch', JSON.stringify(result));
            assert.strictEqual(result.retryable, true);
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve on fee-payer mismatch');
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'no burner sign on fee-payer mismatch');
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'no MWA sign — the burner order is NOT reused on main');
            assert.strictEqual(jupiterUltraExecuteCalls.length, 0, 'no execute/broadcast');
        } finally {
            jupiterUltraOrderResponse = null;
        }
    });

    await check('BAT-1038 Amendment 1: fee-payer introspection FAILS on burner route → fail closed, no reserve/sign/broadcast', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-introspect' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: 'X' };
        // An undecodable order tx (invalid base64) makes _extractFeePayerBase58
        // throw. On a burner route that's the same risk class as a mismatch —
        // CodeRabbit #409 made it fail closed rather than proceed.
        jupiterUltraOrderResponse = { transaction: 'not%valid%base64', requestId: 'ultra-bad' };
        try {
            const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
            assert.strictEqual(result.error, 'fee_payer_mismatch', JSON.stringify(result));
            assert.strictEqual(result.retryable, true, JSON.stringify(result)); // CodeRabbit #409: pin the retryable contract
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve on unverifiable fee payer');
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'no burner sign on unverifiable fee payer');
            assert.strictEqual(jupiterUltraExecuteCalls.length, 0, 'no execute/broadcast');
        } finally {
            jupiterUltraOrderResponse = null;
        }
    });

    await check('BAT-1038 Amendment 1: fee-payer introspection failure on MAIN route → proceeds (MWA is fee payer by construction)', async () => {
        _burnerOff();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-INTROSPECT' };
        jupiterUltraOrderResponse = { transaction: 'not%valid%base64', requestId: 'ultra-bad-main' };
        try {
            const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
            if (result.error) throw new Error(`main route must proceed, got: ${JSON.stringify(result)}`);
            assert.strictEqual(result.wallet, 'main');
            assert.ok(bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'main route signs via MWA despite introspection failure');
        } finally {
            jupiterUltraOrderResponse = null;
        }
    });

    // ── jupiter_trigger_create routing + ownership ──────────────────────────
    await check('jupiter_trigger_create: burner ON → records ownership=burner', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-trig' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BURNER-TRIG') };
        bridgeResponses['/burner/commit'] = { ok: true };
        bridgeResponses['/jupiter/order-owner/set'] = { ok: true };
        const result = await tools.handlers.jupiter_trigger_create({
            inputToken: 'SOL',
            outputToken: 'USDC',
            inputAmount: 0.001,
            triggerPrice: 100,
        });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        const ownershipCall = bridgeCalls.find(c => c.endpoint === '/jupiter/order-owner/set');
        assert.ok(ownershipCall, 'must record ownership after successful broadcast');
        assert.strictEqual(ownershipCall.body.creatorWalletRole, 'burner');
        assert.strictEqual(ownershipCall.body.orderId, 'order-trigger-123');
    });

    await check('jupiter_trigger_create: burner OFF → records ownership=main', async () => {
        _burnerOff();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-TRIG' };
        bridgeResponses['/jupiter/order-owner/set'] = { ok: true };
        const result = await tools.handlers.jupiter_trigger_create({
            inputToken: 'SOL',
            outputToken: 'USDC',
            inputAmount: 0.001,
            triggerPrice: 100,
        });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'main');
        const ownershipCall = bridgeCalls.find(c => c.endpoint === '/jupiter/order-owner/set');
        assert.ok(ownershipCall, 'must record ownership after successful broadcast');
        assert.strictEqual(ownershipCall.body.creatorWalletRole, 'main');
    });

    // ── jupiter_dca_create routing + ownership ──────────────────────────────
    await check('jupiter_dca_create: burner OFF → main, records ownership=main', async () => {
        _burnerOff();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-DCA' };
        bridgeResponses['/jupiter/order-owner/set'] = { ok: true };
        const result = await tools.handlers.jupiter_dca_create({
            inputToken: 'USDC',
            outputToken: 'SOL',
            amountPerCycle: 100,
            cycleInterval: 'daily',
            totalCycles: 5,
        });
        if (result.error) {
            // jupiter_dca_create may reject on USD-min validation. The price-check
            // mock returns empty {} so the validation is gracefully skipped (per
            // tool source: "Continue without USD validation"). If we hit a different
            // error, surface it for debugging.
            throw new Error(`unexpected error: ${JSON.stringify(result)} | bridgeCalls: ${JSON.stringify(bridgeCalls.map(c => c.endpoint))}`);
        }
        assert.strictEqual(result.wallet, 'main');
        const ownershipCall = bridgeCalls.find(c => c.endpoint === '/jupiter/order-owner/set');
        assert.ok(ownershipCall, 'must record ownership after successful broadcast');
        assert.strictEqual(ownershipCall.body.creatorWalletRole, 'main');
    });

    // ── v8.3 behavioral assertions (Codex amendment): autonomous burner must
    //    NOT be invoked for deposit flows that cannot verify destination ──────
    await check('v8.3: jupiter_trigger_create V1 missing data.order → routes to main, burner NOT invoked', async () => {
        // Jupiter responds WITHOUT the `order` PDA — autonomous burner cannot
        // verify deposit destination. Call site must forceRouting='main'.
        triggerCreateApiResponse = { status: 200, data: JSON.stringify({ transaction: 'UNSIGNED-TRIGGER-TX', requestId: 'trig-req-no-order' }) };
        _burnerOn(); // burner is available but should NOT be used
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-TRIG-FALLBACK' };
        bridgeResponses['/jupiter/order-owner/set'] = { ok: true };
        try {
            const result = await tools.handlers.jupiter_trigger_create({
                inputToken: 'SOL',
                outputToken: 'USDC',
                inputAmount: 0.001,
                triggerPrice: 100,
            });
            if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
            assert.strictEqual(result.wallet, 'main', 'V1 with missing data.order must route to main');
            // Burner must NOT have been reserved or invoked
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'burner must not reserve when data.order missing');
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'burner must not sign when data.order missing');
            // MWA path was used instead
            assert.ok(bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'expected /solana/sign-only call for main routing');
        } finally {
            triggerCreateApiResponse = null;
        }
    });

    await check('v8.3: jupiter_dca_create always routes to main, burner NOT invoked even when ON', async () => {
        // DCA create has no pre-sign vault pubkey from Jupiter Recurring API.
        // v8.3 call site sets forceRouting='main' unconditionally. Even with
        // burner ON and ample caps, the burner must NOT be invoked.
        _burnerOn({ capPerTxUsdc: '50000000', capDailyUsdc: '100000000' }); // 50 USDC per-tx
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-DCA-FORCED' };
        bridgeResponses['/jupiter/order-owner/set'] = { ok: true };
        const result = await tools.handlers.jupiter_dca_create({
            inputToken: 'USDC',
            outputToken: 'SOL',
            amountPerCycle: 1,
            cycleInterval: 'daily',
            totalCycles: 5,
        });
        if (result.error) {
            throw new Error(`unexpected error: ${JSON.stringify(result)} | bridgeCalls: ${JSON.stringify(bridgeCalls.map(c => c.endpoint))}`);
        }
        assert.strictEqual(result.wallet, 'main', 'DCA create must always route to main (v8.3)');
        // Burner must NOT have been reserved or invoked
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'burner must not reserve for DCA create');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'burner must not sign DCA create');
    });

    // ── jupiter_trigger_cancel routing by creator role ──────────────────────
    await check('jupiter_trigger_cancel: creator=burner → signs via burner (zero-amount reserve)', async () => {
        _burnerOn();
        bridgeResponses['/jupiter/order-owner/get'] = { creatorWalletRole: 'burner' };
        bridgeResponses['/burner/reserve'] = (body) => {
            // Verify cancels reserve 0 (the contract path).
            assert.strictEqual(body.atomicAmount, '0', `cancel must reserve 0, got ${body.atomicAmount}`);
            return { reservationId: 'res-cancel-1' };
        };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-CANCEL') };
        bridgeResponses['/burner/release'] = { ok: true };
        const result = await tools.handlers.jupiter_trigger_cancel({ orderId: 'order-trigger-123' });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        assert.strictEqual(result.creatorRole, 'burner');
        // Cancels release (don't commit) — burner ledger stays pristine.
        const releaseCall = bridgeCalls.find(c => c.endpoint === '/burner/release');
        assert.ok(releaseCall, 'cancel must release reservation, not commit');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/commit'), 'cancel must NOT commit');
        // Did NOT use MWA
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'burner cancel must NOT call MWA');
    });

    await check('jupiter_trigger_cancel: creator=main → signs via MWA', async () => {
        _burnerOn();
        bridgeResponses['/jupiter/order-owner/get'] = { creatorWalletRole: 'main' };
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-CANCEL' };
        const result = await tools.handlers.jupiter_trigger_cancel({ orderId: 'order-trigger-123' });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'main');
        assert.strictEqual(result.creatorRole, 'main');
        const signOnly = bridgeCalls.find(c => c.endpoint === '/solana/sign-only');
        assert.ok(signOnly, 'main-owned cancel uses MWA /solana/sign-only');
        // Did NOT touch burner reserve
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'));
    });

    await check('jupiter_trigger_cancel: creator=unknown → defaults to MWA', async () => {
        _burnerOn();
        bridgeResponses['/jupiter/order-owner/get'] = { creatorWalletRole: null };
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-CANCEL' };
        const result = await tools.handlers.jupiter_trigger_cancel({ orderId: 'unknown-order' });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.creatorRole, 'unknown');
        assert.strictEqual(result.wallet, 'main');
    });

    // ── jupiter_dca_cancel routing by creator role ──────────────────────────
    await check('jupiter_dca_cancel: creator=burner → signs via burner', async () => {
        _burnerOn();
        bridgeResponses['/jupiter/order-owner/get'] = { creatorWalletRole: 'burner' };
        bridgeResponses['/burner/reserve'] = (body) => {
            assert.strictEqual(body.atomicAmount, '0', 'DCA cancel must reserve 0');
            return { reservationId: 'res-dca-cancel' };
        };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-DCA-CANCEL') };
        bridgeResponses['/burner/release'] = { ok: true };
        const result = await tools.handlers.jupiter_dca_cancel({ orderId: 'order-dca-456' });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign-only'));
    });

    await check('jupiter_dca_cancel: creator=main → signs via MWA', async () => {
        _burnerOn();
        bridgeResponses['/jupiter/order-owner/get'] = { creatorWalletRole: 'main' };
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-DCA-CANCEL' };
        const result = await tools.handlers.jupiter_dca_cancel({ orderId: 'order-dca-456' });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'main');
    });

    // ── C2: Jupiter response base58 validation ──────────────────────────────
    // Pre-fix, only truthy-checking `data.order` / `vaultPubkey` allowed a
    // string like 'not_a_pubkey' or 'undefined' to be tunneled into
    // expectedDelta.depositVault.pubkey. The followup adds isValidSolanaAddress
    // at the call site BEFORE the value reaches the policy gate.

    await check('C2: jupiter_trigger_create V1 data.order non-base58 → routes to main, burner NOT invoked', async () => {
        // Jupiter returns a string that's truthy but NOT a base58 pubkey
        // (matches the C2 attack: 'pending', 'undefined', 'true', etc.).
        triggerCreateApiResponse = { status: 200, data: JSON.stringify({ transaction: 'UNSIGNED-TRIGGER-TX', requestId: 'trig-req-c2', order: 'not_a_pubkey' }) };
        _burnerOn();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-TRIG-C2' };
        bridgeResponses['/jupiter/order-owner/set'] = { ok: true };
        try {
            const result = await tools.handlers.jupiter_trigger_create({
                inputToken: 'SOL',
                outputToken: 'USDC',
                inputAmount: 0.001,
                triggerPrice: 100,
            });
            if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
            assert.strictEqual(result.wallet, 'main', 'non-base58 data.order must force main routing');
            // Burner must NOT have been reserved or invoked
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'burner must not reserve when data.order is non-base58');
            assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'burner must not sign when data.order is non-base58');
            // Main MWA path was used
            assert.ok(bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'expected /solana/sign-only call for main routing');
        } finally {
            triggerCreateApiResponse = null;
        }
    });

    // ── B1: Jupiter Ultra native-SOL → wsolAtaExemption is built ────────────
    // For native-SOL Jupiter Ultra swaps, Jupiter's documented wrapping
    // pattern is open-wSOL-ATA → swap → CloseAccount(wSOL-ATA, destination=
    // burner). burner-policy treats CloseAccount as drainer-class by default;
    // tools/solana.js must attach an explicit wsolAtaExemption so the policy
    // gate can accept this single CloseAccount instance and reject any
    // deviation. The exemption MUST be { ata: burner-wSOL-ATA, destination:
    // burner } — anything else is fail-closed.

    await check('B1: solana_swap native-SOL (burner) → expectedDelta carries wsolAtaExemption {ata, destination=burner}', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-swap-b1' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BURNER-SWAP-B1') };
        bridgeResponses['/burner/commit'] = { ok: true };
        lastValidateBurnerTxArgs = null;
        const result = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        if (result.error) throw new Error(`unexpected error: ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner');
        // expectedDelta must have been forwarded to the policy gate stub.
        assert.ok(lastValidateBurnerTxArgs, 'validateBurnerTx must have been called with expectedDelta');
        const ed = lastValidateBurnerTxArgs.expectedDelta;
        assert.ok(ed, 'expectedDelta must be present');
        assert.strictEqual(ed.kind, 'jupiter_swap_immediate', 'kind must be jupiter_swap_immediate');
        assert.ok(ed.wsolAtaExemption, 'native-SOL Jupiter Ultra swap must build wsolAtaExemption');
        assert.strictEqual(typeof ed.wsolAtaExemption.ata, 'string', 'wsolAtaExemption.ata must be a base58 string');
        assert.ok(ed.wsolAtaExemption.ata.length >= 32 && ed.wsolAtaExemption.ata.length <= 44, 'wsolAtaExemption.ata must be a base58 pubkey length');
        // destination MUST equal the burner pubkey (the fixture default).
        assert.strictEqual(ed.wsolAtaExemption.destination, '11111111111111111111111111111112', 'wsolAtaExemption.destination must equal burner pubkey');
    });

    await check('B1: solana_swap USDC→USDT (no native SOL) → expectedDelta has NO wsolAtaExemption', async () => {
        _burnerOn({ capPerTxUsdc: '50000000', capDailyUsdc: '100000000' });
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-swap-b1b' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BURNER-SWAP-B1B') };
        bridgeResponses['/burner/commit'] = { ok: true };
        lastValidateBurnerTxArgs = null;
        // resolveToken mock only knows SOL + USDC; USDT will return null.
        // Use SOL on both sides so the swap doesn't reject on unknown token —
        // but we need a non-native swap. Resolve a different mint by using
        // the USDC ↔ USDC happy-path workaround: input USDC, output USDC.
        // The intent is structural: neither input nor output mint is native_sol.
        const result = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'USDC', amount: 0.001 });
        // The handler may reject or proceed; we only care about the expectedDelta
        // shape IF validateBurnerTx was reached. If validateBurnerTx ran, the
        // exemption MUST be absent for non-native-SOL pairs.
        if (lastValidateBurnerTxArgs && lastValidateBurnerTxArgs.expectedDelta) {
            const ed = lastValidateBurnerTxArgs.expectedDelta;
            if (ed.kind === 'jupiter_swap_immediate') {
                assert.ok(!ed.wsolAtaExemption, 'non-native-SOL swap must NOT carry wsolAtaExemption');
            }
        }
        // If the handler errored before reaching the policy gate (e.g. resolveToken
        // surfaced a different rejection), that's fine — the structural invariant
        // is "no wsolAtaExemption when neither side is native SOL", and unreached
        // expectedDelta-build paths don't violate that.
        void result;
    });

    // ── Copilot PR #398 R13 regression: _extractFeePayerBase58 version guard ─
    // Strict `=== 0x80` check would silently treat future versioned-message
    // prefixes (0x81 = v1, 0x82 = v2, ...) as legacy, returning the wrong
    // fee payer with no error signal. The bitmask + version-guard fix throws
    // unsupported_tx_version instead.
    function buildMinimalFeePayerTx(versionPrefix, sigCount) {
        const FEE_PAYER_BYTE = 0xAB;
        const parts = [];
        parts.push(Buffer.from([sigCount])); // compact-u16 sig count (single byte for 0/1)
        parts.push(Buffer.alloc(sigCount * 64, 0x00)); // sig slots
        if (versionPrefix !== undefined) parts.push(Buffer.from([versionPrefix]));
        parts.push(Buffer.from([0x01, 0x00, 0x01])); // 3-byte header
        parts.push(Buffer.from([0x01])); // 1 account
        parts.push(Buffer.alloc(32, FEE_PAYER_BYTE));
        return Buffer.concat(parts).toString('base64');
    }

    await check('R13: _extractFeePayerBase58 — legacy tx returns fee payer', async () => {
        const tx = buildMinimalFeePayerTx(undefined, 0);
        const r = tools._extractFeePayerBase58(tx);
        assert.ok(typeof r === 'string' && r.length > 0, 'legacy tx must return non-empty fee payer');
    });

    await check('R13: _extractFeePayerBase58 — v0 tx (0x80) returns fee payer', async () => {
        const tx = buildMinimalFeePayerTx(0x80, 1);
        const r = tools._extractFeePayerBase58(tx);
        assert.ok(typeof r === 'string' && r.length > 0, 'v0 tx must return non-empty fee payer');
    });

    await check('R13: _extractFeePayerBase58 — v1 tx (0x81) throws unsupported_tx_version', async () => {
        const tx = buildMinimalFeePayerTx(0x81, 1);
        try {
            tools._extractFeePayerBase58(tx);
            assert.fail('expected throw on v1 prefix');
        } catch (e) {
            assert.match(e.message, /unsupported_tx_version.*v1/, `expected v1 error, got: ${e.message}`);
        }
    });

    await check('R13: _extractFeePayerBase58 — v2 tx (0x82) throws unsupported_tx_version', async () => {
        const tx = buildMinimalFeePayerTx(0x82, 1);
        try { tools._extractFeePayerBase58(tx); assert.fail(); }
        catch (e) { assert.match(e.message, /unsupported_tx_version.*v2/); }
    });

    await check('R13: _extractFeePayerBase58 — v127 tx (0xFF) throws unsupported_tx_version', async () => {
        const tx = buildMinimalFeePayerTx(0xFF, 1);
        try { tools._extractFeePayerBase58(tx); assert.fail(); }
        catch (e) { assert.match(e.message, /unsupported_tx_version.*v127/); }
    });

    await check('R-next-16 ordering: oversized + invalid-charset → tx_oversize (cap fires before regex)', async () => {
        // Discriminating input: '@' is NOT a valid base64 char, and the
        // string is also > 1644 chars (over the cap). If the charset regex
        // runs BEFORE the length cap (the pre-R-next-16 bug), this throws
        // 'invalid base64'. If the length cap runs FIRST (the R-next-16
        // fix), this throws 'tx_oversize'. Pinning 'tx_oversize' here makes
        // a future regression of the ordering caught by this test.
        const oversizedInvalid = '@'.repeat(2000);
        try {
            tools._extractFeePayerBase58(oversizedInvalid);
            assert.fail('expected throw');
        } catch (e) {
            assert.match(e.message, /tx_oversize/,
                `R-next-16 ordering regression: length cap MUST run before charset regex; got message=${e.message}`);
        }
    });

    // ── BAT-1013 foundation patch: solana_send source param + self-send + pre-flight ──
    await check('foundation: source="main" forces main routing even when burner ON + under cap', async () => {
        _burnerOn();
        bridgeResponses['/solana/sign'] = { signature: Buffer.from('FAKESIG-MAIN-FORCED').toString('base64') };
        const result = await tools.handlers.solana_send({ to: 'RECIPIENT-DIFFERENT-FROM-MAIN', amount: 0.001, source: 'main' });
        assert.ok(result.success || result.signature, `expected MWA path success, got ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'main', 'source="main" must produce wallet=main even when burner has capacity');
        const signCall = bridgeCalls.find(c => c.endpoint === '/solana/sign');
        assert.ok(signCall, 'expected /solana/sign call for main-forced routing');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'burner must NOT reserve when source="main"');
    });

    await check('foundation: source="auto" (default) routes by cap as before', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-source-auto' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-BURNER-AUTO') };
        bridgeResponses['/burner/commit'] = { ok: true };
        const result = await tools.handlers.solana_send({ to: 'RECIPIENT-DIFFERENT', amount: 0.001, source: 'auto' });
        assert.ok(result.success || result.signature, `expected burner success, got ${JSON.stringify(result)}`);
        assert.strictEqual(result.wallet, 'burner', 'source="auto" under cap must route to burner');
        const reserveCall = bridgeCalls.find(c => c.endpoint === '/burner/reserve');
        assert.ok(reserveCall, 'expected /burner/reserve call for auto-routed burner path');
    });

    await check('foundation: self-send REJECTED with clean error (no bridge calls)', async () => {
        _burnerOn();
        // Read the burner pubkey the test rigs into _burnerOn (matches BURNER_USDC_ATA fixture pattern).
        const burnerPub = bridgeResponses['/burner/status'].pubkey;
        const result = await tools.handlers.solana_send({ to: burnerPub, amount: 0.001 });
        assert.ok(result.error, `expected error for self-send, got ${JSON.stringify(result)}`);
        assert.strictEqual(result.error, 'self_send_rejected', `expected self_send_rejected, got ${result.error}`);
        assert.match(result.reason, /same address|self|recipient/i);
        // Critical: NO bridge calls (no reserve, no sign)
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'self-send must not reserve');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'self-send must not sign');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign'), 'self-send must not MWA-sign');
    });

    // Note: a test that fully exercises the "main not connected" pre-flight
    // requires swapping the getConnectedWalletAddress stub at module-cache
    // level AFTER tools/solana.js has already destructured it at load time
    // (the destructuring captures the original reference; runtime stub
    // swaps don't apply). That refactor (call via namespace `solana.getX()`
    // instead of destructure) is a separate quality cleanup. For now, the
    // pre-flight behavior is verified via:
    //  - burner-policy self-send REJECT test (covers the policy-gate side
    //    of the same defense — see burner-policy.test.js)
    //  - the source="main" routing test above (verifies forceRouting works)
    //  - device test (real "main not connected" scenario hits the pre-flight)
    // TODO(BAT-1013-followup): refactor tools/solana.js to call
    // solana.getConnectedWalletAddress() via namespace, enabling cleaner
    // stub-based test of this pre-flight path.

    // ── solana_send_token (BAT-1036) ─────────────────────────────────────────
    const _USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const _BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
    const _RCPT = 'So11111111111111111111111111111111111111112';
    const _BURNER_PK = '11111111111111111111111111111112';

    await check('solana_send_token: Token-2022 mint → token_2022_send_unsupported, zero side effects', async () => {
        _burnerOn();
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_2022_PROGRAM, 6) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '1' });
        assert.strictEqual(r.error, 'token_2022_send_unsupported', JSON.stringify(r));
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'must not reserve on Token-2022');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'must not sign on Token-2022');
    });

    // SAB-AUDIT-v55 gap 4: the agent's guidance ("send it from your own wallet app; do not
    // retry with source=main") rests on this — source="main" is refused too, before routing.
    await check('solana_send_token: Token-2022 mint with source="main" → token_2022_send_unsupported, nothing signed', async () => {
        _burnerOn();
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_2022_PROGRAM, 6) : _tokenAccountInfo();
        const before = bridgeCalls.length;
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '1', source: 'main' });
        assert.strictEqual(r.error, 'token_2022_send_unsupported', JSON.stringify(r));
        const after = bridgeCalls.slice(before).map(c => c.endpoint);
        assert.ok(!after.some(e => /sign|reserve/i.test(e)), `no signing or reservation: ${JSON.stringify(after)}`);
        assert.ok(/wallet app/i.test(r.reason) && !/MWA/.test(r.reason), `reason points at the wallet app, not an MWA retry: ${r.reason}`);
    });

    await check('solana_send_token: non-Token-program mint owner → unsupported_mint', async () => {
        _burnerOn();
        mockAccountInfoFn = (pk) => pk === _BONK ? _mintAccountInfo('11111111111111111111111111111111', 5) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _BONK, amount: '1' });
        assert.strictEqual(r.error, 'unsupported_mint', JSON.stringify(r));
    });

    await check('solana_send_token: mint not on-chain → mint_not_found, no reserve/sign', async () => {
        _burnerOn();
        mockAccountInfoFn = () => ({ value: null });
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '1' });
        assert.strictEqual(r.error, 'mint_not_found', JSON.stringify(r));
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve on pin fail');
    });

    await check('solana_send_token: spoofed USDC decimals (8≠6) → usdc_decimals_mismatch', async () => {
        _burnerOn();
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_PROGRAM, 8) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '1' });
        assert.strictEqual(r.error, 'usdc_decimals_mismatch', JSON.stringify(r));
    });

    await check('solana_send_token: source="burner" + non-USDC → unsupported_cap_asset (never silent main)', async () => {
        _burnerOn();
        mockAccountInfoFn = (pk) => pk === _BONK ? _mintAccountInfo(_TKN_PROGRAM, 5) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _BONK, amount: '1', source: 'burner' });
        assert.strictEqual(r.error, 'unsupported_cap_asset', JSON.stringify(r));
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve');
    });

    await check('solana_send_token: self-send (to === source wallet) → self_send_rejected', async () => {
        _burnerOn({ pubkey: _BURNER_PK });
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_PROGRAM, 6) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _BURNER_PK, mint: _USDC, amount: '1', source: 'burner' });
        assert.strictEqual(r.error, 'self_send_rejected', JSON.stringify(r));
    });

    await check('solana_send_token: source ATA missing → source_ata_missing_or_insufficient (no sign)', async () => {
        _burnerOn({ pubkey: _BURNER_PK });
        const { deriveAtaBase58 } = require(path.join(BUNDLE, 'wallet', 'ata'));
        const srcAta = deriveAtaBase58(_BURNER_PK, _USDC);
        mockAccountInfoFn = (pk) => {
            if (pk === _USDC) return _mintAccountInfo(_TKN_PROGRAM, 6);
            if (pk === srcAta) return { value: null }; // source ATA missing
            return _tokenAccountInfo();
        };
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '1', source: 'burner' });
        assert.strictEqual(r.error, 'source_ata_missing_or_insufficient', JSON.stringify(r));
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'must not sign');
    });

    await check('solana_send_token: zero amount → zero_amount', async () => {
        _burnerOn();
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_PROGRAM, 6) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '0', source: 'burner' });
        assert.strictEqual(r.error, 'zero_amount', JSON.stringify(r));
    });

    await check('solana_send_token: burner USDC under cap → expectedDelta declares ATAs (security invariant) + USDC cap reserve', async () => {
        _burnerOn({ pubkey: _BURNER_PK }); // 5 USDC per-tx cap
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-tok-1' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-TOK-TX') };
        bridgeResponses['/burner/commit'] = { ok: true };
        const { deriveAtaBase58 } = require(path.join(BUNDLE, 'wallet', 'ata'));
        const srcAta = deriveAtaBase58(_BURNER_PK, _USDC);
        const dstAta = deriveAtaBase58(_RCPT, _USDC);
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_PROGRAM, 6) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: _RCPT, mint: _USDC, amount: '1', source: 'burner' });
        assert.ok(r.success, `expected success, got ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner');
        const ed = lastValidateBurnerTxArgs && lastValidateBurnerTxArgs.expectedDelta;
        assert.ok(ed, 'expectedDelta must reach validateBurnerTx');
        assert.strictEqual(ed.kind, 'solana_send');
        assert.strictEqual(ed.burnerDebit.mint, _USDC);
        assert.strictEqual(ed.burnerDebit.atomicAmount, '1000000'); // 1 USDC @ 6 decimals
        assert.strictEqual(ed.burnerDebit.account, srcAta, 'burnerDebit.account must be the SOURCE ATA, not the wallet');
        assert.strictEqual(ed.recipient.account, dstAta, 'recipient.account must be the DEST ATA, not the wallet');
        assert.strictEqual(ed.recipient.mint, _USDC);
        assert.notStrictEqual(ed.burnerDebit.account, ed.recipient.account, 'debit and recipient ATAs must differ');
        const reserve = bridgeCalls.find(c => c.endpoint === '/burner/reserve');
        assert.ok(reserve && reserve.body.name === 'burner.pertx.usdc', 'must reserve against the USDC per-tx cap');
        assert.strictEqual(reserve.body.atomicAmount, '1000000');
    });

    await check('solana_send_token: whitespace-padded to/mint are trimmed (CodeRabbit #408) → not rejected, reaches mint pin', async () => {
        _burnerOn({ pubkey: _BURNER_PK });
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-pad-1' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-PAD-TX') };
        bridgeResponses['/burner/commit'] = { ok: true };
        // mock keys are the TRIMMED values — proves the handler uses trimmed inputs downstream
        mockAccountInfoFn = (pk) => pk === _USDC ? _mintAccountInfo(_TKN_PROGRAM, 6) : _tokenAccountInfo();
        const r = await tools.handlers.solana_send_token({ to: `  ${_RCPT}\t`, mint: ` ${_USDC} `, amount: ' 1 ', source: 'burner' });
        assert.ok(r.success, `padded inputs must be trimmed + succeed, got ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner');
        // expectedDelta must reference the ATA of the TRIMMED mint, not a padded string
        const ed = lastValidateBurnerTxArgs && lastValidateBurnerTxArgs.expectedDelta;
        assert.strictEqual(ed.burnerDebit.mint, _USDC, 'mint must be the trimmed value');
        assert.strictEqual(ed.burnerDebit.atomicAmount, '1000000');
    });

    // ── BAT-1057: held-token → cap-asset CONVERSION swap-out ─────────────────
    const _CONV_PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
    const _CONV_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const _CONV_BURNER = '11111111111111111111111111111112';
    const { deriveAtaBase58: _convDeriveAta } = require(path.join(BUNDLE, 'wallet', 'ata'));
    const _convMints = (pk) => pk === _CONV_PYUSD ? _mintAccountInfo(_TKN_2022_PROGRAM, 6) : _mintAccountInfo(_TKN_PROGRAM, 6);
    const _convOrder = (over = {}) => ({ transaction: _defaultUltraOrderTx(), requestId: 'ultra-conv', otherAmountThreshold: '499000', outAmount: '500000', priceImpact: 0.0648, slippageBps: 22, ...over });
    function _convSetup(orderOver = {}) {
        _burnerOn(); // /burner/status configured, pubkey 111..2, 5 USDC per-tx cap
        mockAccountInfoFn = _convMints;
        mockTokenAccountsFn = () => _heldTokenAccts('1.0', 6); // burner holds 1 PYUSD
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-conv' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-CONV') };
        bridgeResponses['/burner/commit'] = { ok: true };
        jupiterUltraOrderResponse = _convOrder(orderOver);
    }

    await check('BAT-1057 conversion: PYUSD→USDC routes to BURNER; expectedDelta declares conversion + Token-2022 + burner credit ATA', async () => {
        _convSetup();
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner', 'conversion must route to burner');
        const ed = lastValidateBurnerTxArgs && lastValidateBurnerTxArgs.expectedDelta;
        assert.ok(ed, 'expectedDelta must reach validateBurnerTx');
        assert.strictEqual(ed.burnerDebit.mint, _CONV_PYUSD);
        assert.strictEqual(ed.burnerCreditMin.mint, _CONV_USDC);
        assert.strictEqual(ed.burnerCreditMin.account, _convDeriveAta(_CONV_BURNER, _CONV_USDC), 'credit = burner USDC ATA');
        assert.strictEqual(ed.burnerCreditMin.atomicAmount, '499000', 'minOut from order');
        assert.strictEqual(ed.conversionPriceImpactBps, 7, 'ceil(0.0648 * 100) = 7 bps');
        assert.strictEqual(ed.tokenStandard, 'token_2022', 'Token-2022 input declared');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1, 'executed');
    });

    await check('BAT-1066 + BAT-1057 (CodeRabbit #419): expected_delta_unbuildable on a CONVERSION → route-aware remediation (retry; the held token is in the burner, so NOT "use the main wallet")', async () => {
        _convSetup();
        // PYUSD (input) stays a valid fee-free Token-2022 so the swap classifies as a burner
        // conversion; USDC (output) mint owner is unrecognized → _mintTokenProgram(USDC) throws
        // during the expectedDelta build → expected_delta_unbuildable on a burner CONVERSION.
        mockAccountInfoFn = (pk) => pk === _CONV_PYUSD ? _mintAccountInfo(_TKN_2022_PROGRAM, 6)
            : pk === _CONV_USDC ? _mintAccountInfo('11111111111111111111111111111111', 6)
            : _mintAccountInfo(_TKN_PROGRAM, 6);
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.strictEqual(r.error, 'expected_delta_unbuildable', JSON.stringify(r));
        assert.strictEqual(r.retryable, true, JSON.stringify(r));
        // The conversion's input asset is held in the burner — the remediation must NOT
        // SUGGEST the main wallet (it doesn't hold the token); it must say retry. (It may
        // still mention the main wallet to explain why it's NOT an option.)
        assert.ok(!/run the swap from your main wallet/i.test(r.reason), `conversion remediation must NOT suggest running it from the main wallet: ${r.reason}`);
        assert.ok(/burner/i.test(r.reason) && /retry/i.test(r.reason), `conversion remediation should say retry (token held in burner): ${r.reason}`);
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve on unbuildable safety check');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'burner must NOT sign an ungated order');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 0, 'no execute/broadcast');
    });

    await check('BAT-1057 conversion: PYUSD→SOL routes to burner; credit = burner pubkey (native SOL)', async () => {
        _convSetup({ otherAmountThreshold: '3000000' });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'SOL', amount: 0.5 });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner');
        const ed = lastValidateBurnerTxArgs.expectedDelta;
        assert.strictEqual(ed.burnerCreditMin.mint, 'native_sol');
        assert.strictEqual(ed.burnerCreditMin.account, _CONV_BURNER, 'SOL credit = burner pubkey');
    });

    await check('BAT-1057 conversion: PYUSD→BONK (output non-cap) is NOT a conversion → no burner reserve', async () => {
        _convSetup();
        bridgeResponses['/solana/sign-only'] = { signedTransaction: 'SIGNED-MAIN-CONV' };
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'BONK', amount: 0.5 });
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'non-cap output must NOT reserve a burner conversion');
        if (!r.error) assert.notStrictEqual(r.wallet, 'burner');
    });

    await check('BAT-1057 conversion: high price impact (>100 bps) → refuse, no reserve/sign', async () => {
        _convSetup({ priceImpact: 1.5 });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.ok(r.error && /price impact/i.test(r.error), `expected high-impact refusal, got ${JSON.stringify(r)}`);
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve on high impact');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 0);
    });

    await check('BAT-1057 conversion: CodeRabbit #411 ceil edge — 1.004% (100.4 bps) → refuse (round would pass)', async () => {
        _convSetup({ priceImpact: 1.004 });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.ok(r.error && /price impact/i.test(r.error), 'ceil(1.004*100)=101 must refuse');
    });

    await check('BAT-1057 conversion: fee-bearing Token-2022 input → refuse (→ main wallet app), no reserve', async () => {
        _convSetup();
        mockAccountInfoFn = (pk) => pk === _CONV_PYUSD ? _t2022MintInfoWithFee(50) : _mintAccountInfo(_TKN_PROGRAM, 6);
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.ok(r.error && /transfer fee|fee-bearing|wallet app/i.test(r.error), `expected fee-bearing refusal, got ${JSON.stringify(r)}`);
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'no reserve for fee-bearing Token-2022');
    });

    await check('BAT-1062: persistent zero/missing minOut → re-quote (bounded) → conversion_quote_unverifiable, never signs (CR#411 fail-closed preserved)', async () => {
        _convSetup({ otherAmountThreshold: '0', outAmount: '0' });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.strictEqual(r.error, 'conversion_quote_unverifiable');
        assert.strictEqual(r.retryable, true);
        assert.strictEqual(r.attempts, 3, 'bounded: 1 + MAX_SWAP_RETRIES(2)');
        assert.strictEqual(jupiterUltraOrderCalls, 3, 'fresh order each attempt');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/reserve'), 'NO reserve — continue before routeAndSign');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'NEVER signs with zero minOut (CR#411 invariant)');
        assert.ok(!/main wallet/i.test(r.next_step || ''), `next_step must not defer to main wallet: ${r.next_step}`);
    });

    await check('BAT-1062: price-impact unreadable on attempt 1 → re-quote → readable attempt 2 → ACCEPT + execute', async () => {
        _convSetup();
        const readable = jupiterUltraOrderResponse;
        const unreadable = { ...readable, priceImpact: undefined, priceImpactPct: undefined };
        mockUltraOrderFn = (n) => n === 1 ? unreadable : readable;
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner');
        assert.strictEqual(jupiterUltraOrderCalls, 2, 're-quoted once on the unreadable price-impact');
        assert.strictEqual(bridgeCalls.filter(c => c.endpoint === '/burner/reserve').length, 1, 'attempt 1 (unreadable) did NOT reserve — continued before routeAndSign');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1, 'executed once (on the readable attempt)');
    });

    await check('BAT-1062: persistent unreadable price-impact → bounded → conversion_quote_unverifiable, no sign', async () => {
        _convSetup();
        const readable = jupiterUltraOrderResponse;
        mockUltraOrderFn = () => ({ ...readable, priceImpact: undefined, priceImpactPct: undefined });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.strictEqual(r.error, 'conversion_quote_unverifiable');
        assert.strictEqual(r.retryable, true);
        assert.strictEqual(r.attempts, 3);
        assert.strictEqual(jupiterUltraOrderCalls, 3, 'fresh order each attempt');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'never signs an unverifiable-impact order');
        assert.ok(!/main wallet/i.test(r.next_step || ''));
    });

    await check('BAT-1062: >1% price impact stays TERMINAL — no retry (genuine market signal)', async () => {
        _convSetup({ priceImpact: 1.5, priceImpactPct: '0.015' }); // 1.5% > 1% limit
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.ok(r.error && /price impact/i.test(r.error), `expected >1% terminal refusal, got ${JSON.stringify(r)}`);
        assert.ok(!r.retryable, '>1% impact must NOT be retryable');
        assert.strictEqual(jupiterUltraOrderCalls, 1, '>1% must NOT re-quote');
    });

    await check('BAT-1062+1061: MIXED path — unreadable quote → readable → slippage execute fail → fresh success (ONE shared bounded loop)', async () => {
        _convSetup();
        const readable = jupiterUltraOrderResponse;
        mockUltraOrderFn = (n) => n === 1 ? { ...readable, priceImpact: undefined, priceImpactPct: undefined } : readable;
        bridgeResponses['/burner/release'] = { ok: true };
        mockUltraExecuteFn = (n) => n === 1 ? { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' } : { status: 'Success', signature: SUBMITTED };
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        assert.strictEqual(r.wallet, 'burner');
        // attempt1: unreadable quote → continue (no execute); attempt2: readable → slippage execute fail → continue; attempt3: readable → success
        assert.strictEqual(jupiterUltraOrderCalls, 3, '3 order fetches (unreadable + slippage + success) — shared 3-attempt budget');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 2, '2 executes (slippage fail + success); the unreadable attempt never executed');
    });

    await check('BAT-1057 conversion: FORGERY — agent-supplied minOut/priceImpact ignored; delta uses the signed order', async () => {
        _convSetup();
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5, minOut: '999999999', priceImpact: 0, conversionPriceImpactBps: 0, principalAtomic: '1' });
        if (r.error) throw new Error(`unexpected error: ${JSON.stringify(r)}`);
        const ed = lastValidateBurnerTxArgs.expectedDelta;
        assert.strictEqual(ed.conversionPriceImpactBps, 7, 'bps from order.priceImpact, NOT the forged 0');
        assert.strictEqual(ed.burnerCreditMin.atomicAmount, '499000', 'minOut from order, NOT the forged 999999999');
    });

    await check('BAT-1057 conversion: reserve over-cap → fail before sign/execute (reserve = cap authority)', async () => {
        _convSetup();
        bridgeResponses['/burner/reserve'] = { error: 'over_cap', reason: 'exceeds daily cap' };
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'USDC', amount: 0.5 });
        assert.ok(r.error, `over-cap reserve must fail the swap, got ${JSON.stringify(r)}`);
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/sign-transaction'), 'no sign after reserve rejection');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 0, 'no execute after reserve rejection');
    });

    // ── BAT-1055: solana_balance Token-2022 visibility ──────────────────────
    const _CLASSIC_PROG = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    const _T2022_PROG = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
    const _USDC_M = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const _PYUSD_M = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
    const _tokenAcct = (mint, uiAmount, decimals) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { uiAmountString: String(uiAmount), decimals } } } } } });

    await check('BAT-1055 solana_balance: classic-only wallet → token tagged tokenStandard=classic, no incomplete flag', async () => {
        mockTokenAccountsFn = (owner, filter) => filter.programId === _CLASSIC_PROG ? { value: [_tokenAcct(_USDC_M, '5', 6)] } : { value: [] };
        const r = await tools.handlers.solana_balance({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.strictEqual(r.tokenCount, 1, JSON.stringify(r));
        assert.strictEqual(r.tokens[0].mint, _USDC_M);
        assert.strictEqual(r.tokens[0].tokenStandard, 'classic');
        // CodeRabbit #410: stable schema — both fields ALWAYS present
        assert.strictEqual(r.balanceIncomplete, false, 'always present, false on a full read');
        assert.strictEqual(r.failedTokenStandards, null, 'always present, null when nothing failed');
    });

    await check('BAT-1055 solana_balance: Token-2022-only wallet → PYUSD visible, tokenStandard=token_2022 (the bug)', async () => {
        mockTokenAccountsFn = (owner, filter) => filter.programId === _T2022_PROG ? { value: [_tokenAcct(_PYUSD_M, '0.1', 6)] } : { value: [] };
        const r = await tools.handlers.solana_balance({ address: 'Wa11et2222222222222222222222222222222222222' });
        assert.strictEqual(r.tokenCount, 1, 'PYUSD must now be visible (was invisible pre-fix)');
        assert.strictEqual(r.tokens[0].mint, _PYUSD_M);
        assert.strictEqual(r.tokens[0].tokenStandard, 'token_2022');
        assert.ok(!r.balanceIncomplete);
    });

    await check('BAT-1055 solana_balance: mixed wallet → both standards, tokenCount=2', async () => {
        mockTokenAccountsFn = (owner, filter) => filter.programId === _CLASSIC_PROG
            ? { value: [_tokenAcct(_USDC_M, '5', 6)] } : { value: [_tokenAcct(_PYUSD_M, '0.1', 6)] };
        const r = await tools.handlers.solana_balance({ address: 'Wa11et3333333333333333333333333333333333333' });
        assert.strictEqual(r.tokenCount, 2);
        const byStd = Object.fromEntries(r.tokens.map(t => [t.tokenStandard, t.mint]));
        assert.strictEqual(byStd.classic, _USDC_M);
        assert.strictEqual(byStd.token_2022, _PYUSD_M);
        assert.ok(!r.balanceIncomplete);
    });

    await check('BAT-1055 solana_balance: one program query errors → balanceIncomplete + failedTokenStandards, other still returned', async () => {
        mockTokenAccountsFn = (owner, filter) => filter.programId === _CLASSIC_PROG
            ? { value: [_tokenAcct(_USDC_M, '5', 6)] } : { error: { code: -32000, message: 'rpc unavailable' } };
        const r = await tools.handlers.solana_balance({ address: 'Wa11et4444444444444444444444444444444444444' });
        assert.strictEqual(r.tokenCount, 1, 'classic balances still returned despite Token-2022 failure');
        assert.strictEqual(r.tokens[0].tokenStandard, 'classic');
        assert.strictEqual(r.balanceIncomplete, true, 'partial read MUST be signalled');
        assert.deepStrictEqual(r.failedTokenStandards, ['token_2022']);
    });

    await check('BAT-1055 solana_balance: zero-balance accounts filtered out; empty success is NOT incomplete', async () => {
        mockTokenAccountsFn = (owner, filter) => filter.programId === _CLASSIC_PROG
            ? { value: [_tokenAcct(_USDC_M, '0', 6)] } : { value: [_tokenAcct(_PYUSD_M, '0', 6)] };
        const r = await tools.handlers.solana_balance({ address: 'Wa11et5555555555555555555555555555555555555' });
        assert.strictEqual(r.tokenCount, 0, 'zero-balance accounts dropped');
        assert.ok(!r.balanceIncomplete, 'value:[] is a successful empty read, not a failure');
    });

    // ── BAT-1056: jupiter_wallet_holdings real-shape parse ───────────────────
    const _HOLD_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const _HOLD_PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
    const _WSOL = 'So11111111111111111111111111111111111111112';
    const _holdEntry = (over) => ({ account: 'Acc', amount: '1000000', uiAmount: 1, uiAmountString: '1', isFrozen: false, isAssociatedTokenAccount: true, decimals: 6, programId: _TKN_PROGRAM, excludeFromNetWorth: false, lamports: 2039280, ...(over || {}) });
    const _holdingsResp = (tokens) => ({ status: 200, data: JSON.stringify({ amount: '43000000', uiAmount: 0.043, uiAmountString: '0.043', tokens }) });
    const _row = (r, mint) => r.holdings.find(h => h.address === mint);

    await check('BAT-1056 holdings: {tokens:{mint:[entry]}} parses into non-empty holdings (was always empty)', async () => {
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry()] });
        mockJupiterPriceFn = () => ({ [_HOLD_USDC]: { usdPrice: 1 } });
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.ok(r.success && r.count >= 1, JSON.stringify(r).slice(0, 200));
        assert.ok(_row(r, _HOLD_USDC), 'USDC row present');
    });

    await check('BAT-1056 holdings: multi-account same mint sums raw amount', async () => {
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry({ amount: '1000000', account: 'A1' }), _holdEntry({ amount: '500000', account: 'A2' })] });
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        const row = _row(r, _HOLD_USDC);
        assert.strictEqual(row.amountRaw, '1500000');
        assert.strictEqual(row.balance, '1.5');
        assert.strictEqual(row.accountCount, 2);
    });

    await check('BAT-1056 holdings: Token-2022 programId → tokenStandard token_2022', async () => {
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_PYUSD]: [_holdEntry({ programId: _TKN_2022_PROGRAM })] });
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.strictEqual(_row(r, _HOLD_PYUSD).tokenStandard, 'token_2022');
    });

    await check('BAT-1056 holdings: native SOL row included (tokenStandard native_sol)', async () => {
        mockJupiterRequestFn = () => _holdingsResp({});
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        const sol = r.holdings.find(h => h.tokenStandard === 'native_sol');
        assert.ok(sol, 'SOL row present');
        assert.strictEqual(sol.balance, '0.043');
    });

    await check('BAT-1056 holdings: missing price → valueUsd N/A + valuationPartial, NOT $0.00', async () => {
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry()] });
        mockJupiterPriceFn = () => ({}); // no prices
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.strictEqual(_row(r, _HOLD_USDC).valueUsd, 'N/A');
        assert.strictEqual(r.totalValueUsd, 'N/A', 'never $0.00 when nothing priced');
        assert.strictEqual(r.valuationPartial, true);
        assert.ok(r.unpricedCount >= 1);
    });

    await check('BAT-1056 holdings: excludeFromNetWorth shown but excluded from total', async () => {
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry({ excludeFromNetWorth: true })] });
        mockJupiterPriceFn = () => ({ [_HOLD_USDC]: { usdPrice: 1 }, [_WSOL]: { usdPrice: 100 } });
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        const row = _row(r, _HOLD_USDC);
        assert.ok(row && row.excludeFromNetWorth === true, 'excluded token still shown');
        assert.strictEqual(r.totalValueUsd, '$4.30', 'total = SOL (0.043*100) only, excluded USDC omitted');
    });

    await check('BAT-1056 holdings: top-level drift ({holdings:[]}) → error, NOT silent empty', async () => {
        mockJupiterRequestFn = () => ({ status: 200, data: JSON.stringify({ holdings: [] }) });
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.strictEqual(r.error, 'unexpected_jupiter_holdings_shape');
    });

    await check('BAT-1056 holdings: tool description drops the guaranteed-USD promise (D8)', () => {
        const src = require('fs').readFileSync(path.join(BUNDLE, 'tools', 'solana.js'), 'utf8');
        const m = src.match(/name: 'jupiter_wallet_holdings',\s*\n\s*description: '([^']*)'/);
        assert.ok(m, 'found description');
        assert.match(m[1], /best-effort|N\/A|never reports/i);
    });

    await check('BAT-1056 holdings (CodeRabbit #412): included holding unpriced + only excluded row priced → total N/A, not $0.00', async () => {
        // USDC excluded+priced, PYUSD included+unpriced, SOL included+unpriced.
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry({ excludeFromNetWorth: true })], [_HOLD_PYUSD]: [_holdEntry({ programId: _TKN_2022_PROGRAM })] });
        mockJupiterPriceFn = () => ({ [_HOLD_USDC]: { usdPrice: 1 } }); // only the excluded row is priced
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.strictEqual(r.totalValueUsd, 'N/A', 'a net-worth holding is unpriced → total must be N/A, never a false $0.00');
        assert.strictEqual(r.valuationPartial, true);
    });

    await check('BAT-1056 holdings (CodeRabbit #412): SOL balance derived from amount when uiAmountString absent', async () => {
        mockJupiterRequestFn = () => ({ status: 200, data: JSON.stringify({ amount: '43000000', tokens: {} }) }); // no uiAmountString/uiAmount
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        const sol = r.holdings.find(h => h.tokenStandard === 'native_sol');
        assert.strictEqual(sol.balance, '0.043', 'derived from 43000000 lamports / 1e9, not silently 0');
    });

    await check('BAT-1056 holdings (CodeRabbit #412 r2): partial mint exclusion — included account still counts toward total', async () => {
        // USDC: account A 2.0 included, account B 1.0 excluded. Display balance 3.0; total counts only 2.0.
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry({ amount: '2000000', account: 'A', excludeFromNetWorth: false }), _holdEntry({ amount: '1000000', account: 'B', excludeFromNetWorth: true })] });
        mockJupiterPriceFn = () => ({ [_HOLD_USDC]: { usdPrice: 1 } }); // SOL unpriced
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        const row = _row(r, _HOLD_USDC);
        assert.strictEqual(row.balance, '3', 'displayed balance = full aggregate');
        assert.strictEqual(row.netWorthBalance, '2', 'net-worth portion = included account only');
        assert.strictEqual(row.excludeFromNetWorth, false, 'partially-excluded mint is not fully excluded');
        assert.strictEqual(r.totalValueUsd, '$2.00', 'total counts the included 2.0 USDC, not the excluded 1.0');
    });

    await check('BAT-1056 holdings (CodeRabbit #412 r2): negative/malformed amount skipped, not BigInt-coerced', async () => {
        mockJupiterRequestFn = () => _holdingsResp({ [_HOLD_USDC]: [_holdEntry({ amount: '-5', account: 'A' }), _holdEntry({ amount: '1000000', account: 'B' })] });
        const r = await tools.handlers.jupiter_wallet_holdings({ address: 'Wa11et1111111111111111111111111111111111111' });
        assert.strictEqual(_row(r, _HOLD_USDC).amountRaw, '1000000', 'negative -5 dropped, only valid 1000000 summed');
    });

    // ── BAT-1735 fee amendment v3 (Codex 58cb3073): burner swaps that pay out SOL ──
    //
    // (1) the guaranteed minimum is `otherAmountThreshold` only — never the
    //     `outAmount` estimate; (2) the owner's 10% / 0.01 SOL fee ceiling covers
    //     the WHOLE swap: each submitted attempt's fee (decoded from its signed
    //     bytes) is passed to the next attempt's policy check; (3) a fee that
    //     can't be priced stops automatic retries.
    const _B_KEY = _txParser.base58Decode('11111111111111111111111111111112');      // burner = fee payer
    const _CB_KEY = _txParser.base58Decode('ComputeBudget111111111111111111111111111111');
    // A real, strictly parseable burner-paid transaction carrying ComputeBudget
    // instructions. `price === null` → no price; `limit === null` → no limit.
    function burnerFeeTx(label, limit, price) {
        const ixs = [];
        if (limit !== null) { const d = Buffer.alloc(5); d[0] = 2; d.writeUInt32LE(limit, 1); ixs.push(d); }
        if (price !== null) { const d = Buffer.alloc(9); d[0] = 3; d.writeBigUInt64LE(BigInt(price), 1); ixs.push(d); }
        const sig = _crypto.createHash('sha512').update(label).digest();
        const bh = _crypto.createHash('sha256').update(label + 'bh').digest();
        const parts = [Buffer.from([1]), sig, Buffer.from([1, 0, 1, 2]), _B_KEY, _CB_KEY, bh, Buffer.from([ixs.length])];
        for (const d of ixs) parts.push(Buffer.from([1, 0, d.length]), d);
        return Buffer.concat(parts).toString('base64');
    }
    // Fee = 5000 + ceil(price × limit / 1e6). With limit 1 000 000 the price IS the priority fee.
    const feeTxFor = (label, totalFee) => burnerFeeTx(label, 1000000, totalFee - 5000);
    const _realPolicy = _realBurnerPolicy;
    // The REAL whole-swap ceiling, applied the way the policy applies it (last check):
    // fee from the bytes being signed + the declared earlier attempts' fees vs the minimum.
    const realCeiling = (txB64, ed) => {
        const dec = _realPolicy.decodeComputeBudgetFee(_txParser.parseTransaction(txB64));
        if (!dec.ok) return dec;
        const prior = BigInt(ed.priorAttemptFeeLamports || '0');
        return _realPolicy._checkSwapFeeCeiling(dec.feeLamports, prior, BigInt(ed.burnerCreditMin.atomicAmount)) || { ok: true, simulated: true };
    };
    const SLIP = { status: 'Failed', signature: SUBMITTED, slot: '368661931', code: 6001, error: 'Slippage tolerance exceeded' };
    // USDC → SOL from the burner (5 USDC per-tx cap; 0.1 USDC is under it).
    function solOutSetup({ fees = [40000], mins = ['1000000'], outAmount = '1500000', releaseCounted = true, refusedReleaseCounted = false } = {}) {
        _burnerOn();
        mockTokenAccountsFn = () => _heldTokenAccts('10', 6);
        // CodeRabbit (review 6412386472): every reservation has its own ID and its own
        // lifecycle, so a handler that signs, commits or releases the WRONG reservation
        // (e.g. attempt 1's again after attempt 2 is refused) is caught, not hidden.
        // Closing an unknown or already-closed ID is answered like the bridge would
        // (an error, no `counted`) and recorded in _ledgerViolations.
        const ledger = new Map();   // id → 'held' | 'signed' | 'closed'
        let nextId = 0;
        bridgeResponses['/burner/reserve'] = () => { const id = `res-solout-${++nextId}`; ledger.set(id, 'held'); return { reservationId: id }; };
        // The burner signs the exact order bytes (a fee-bearing transaction per attempt).
        bridgeResponses['/burner/sign-transaction'] = (body) => {
            if (ledger.get(body.reservationId) !== 'held') { _ledgerViolations.push(`sign ${body.reservationId} (${ledger.get(body.reservationId) || 'unknown'})`); return { error: 'reservation_not_found' }; }
            ledger.set(body.reservationId, 'signed');
            return { signedTxBase64: body.txBase64 };
        };
        const close = (op, body, ok) => {
            const st = ledger.get(body.reservationId);
            if (st !== 'held' && st !== 'signed') { _ledgerViolations.push(`${op} ${body.reservationId} (${st || 'unknown'})`); return { error: 'reservation_not_found' }; }
            ledger.set(body.reservationId, 'closed');
            return ok(st === 'signed');
        };
        bridgeResponses['/burner/commit'] = (body) => close('commit', body, () => ({ ok: true, counted: true }));
        // A signed attempt's hold counts; a refused (never signed) attempt's does not.
        bridgeResponses['/burner/release'] = (body) => close('release', body, (signed) => (signed
            ? { ok: true, counted: releaseCounted }
            : { ok: true, ...(refusedReleaseCounted === null ? {} : { counted: refusedReleaseCounted }) }));
        mockUltraOrderFn = (n) => ({
            transaction: feeTxFor(`SOLOUT-${n}`, fees[Math.min(n - 1, fees.length - 1)]),
            requestId: `ultra-solout-${n}`,
            otherAmountThreshold: mins[Math.min(n - 1, mins.length - 1)],
            outAmount,
            slippageBps: 31,
        });
        mockValidateBurnerTxFn = realCeiling;
    }
    const _signs = () => bridgeCalls.filter(c => c.endpoint === '/burner/sign-transaction').length;
    const _reserves = () => bridgeCalls.filter(c => c.endpoint === '/burner/reserve');

    // ── (1) guaranteed minimum only ──
    for (const [label, thr] of [['missing', undefined], ['malformed "1.5"', '1.5'], ['a number, not a string', 1000000], ['negative', '-1000'], ['zero', '0']]) {
        await check(`BAT-1735 USDC→SOL burner swap, otherAmountThreshold ${label} (larger outAmount present) → swap_min_output_unavailable, nothing reserved or signed`, async () => {
            solOutSetup();
            mockUltraOrderFn = (n) => ({ transaction: feeTxFor(`NOMIN-${n}`, 10000), requestId: 'r', ...(thr === undefined ? {} : { otherAmountThreshold: thr }), outAmount: '1500000', slippageBps: 31 });
            const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
            assert.strictEqual(r.error, 'swap_min_output_unavailable', JSON.stringify(r));
            assert.strictEqual(r.retryable, true);
            assert.match(r.reason, /Nothing was sent\./);
            assert.ok(!/main wallet/i.test(r.reason) && /main wallet/i.test(r.next_step) && /not offer/i.test(r.next_step), 'never suggests the main wallet');
            assert.strictEqual(_reserves().length, 0, 'no reservation');
            assert.strictEqual(_signs(), 0, 'no sign');
            assert.strictEqual(jupiterUltraExecuteCalls.length, 0);
        });
    }
    await check('BAT-1735 USDC→SOL: a valid threshold with a LARGER outAmount → the threshold (not the estimate) reaches the policy; the USDC input is reserved', async () => {
        solOutSetup({ fees: [10000], mins: ['1234567'], outAmount: '9999999' });
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.success, true, JSON.stringify(r));
        const ed = lastValidateBurnerTxArgs.expectedDelta;
        assert.strictEqual(ed.burnerCreditMin.mint, 'native_sol');
        assert.strictEqual(ed.burnerCreditMin.atomicAmount, '1234567');
        assert.strictEqual(ed.priorAttemptFeeLamports, '0');
        const res = _reserves();
        assert.strictEqual(res.length, 1);
        assert.strictEqual(res[0].body.atomicAmount, '100000', 'a plain swap reserves its USDC input, not the SOL minimum');
        assert.match(res[0].body.name, /usdc/);
        assert.strictEqual(r.gasless, false, 'a burner swap pays its own network fee');
        assert.strictEqual(r.failedAttemptFeesLamports, undefined, 'no earlier paid attempt');
    });
    await check('BAT-1735 SOL-input swap is out of scope: no priorAttemptFeeLamports, minimum handling unchanged', async () => {
        _burnerOn();
        bridgeResponses['/burner/reserve'] = { reservationId: 'res-solin' };
        bridgeResponses['/burner/sign-transaction'] = { signedTxBase64: burnerSignedTx('SIGNED-SOLIN') };
        bridgeResponses['/burner/commit'] = { ok: true };
        mockUltraOrderFn = () => ({ transaction: _defaultUltraOrderTx(), requestId: 'r', outAmount: '777' });
        const r = await tools.handlers.solana_swap({ inputToken: 'SOL', outputToken: 'USDC', amount: 0.001 });
        assert.strictEqual(r.success, true, JSON.stringify(r));
        const ed = lastValidateBurnerTxArgs.expectedDelta;
        assert.strictEqual(ed.priorAttemptFeeLamports, undefined);
        assert.strictEqual(ed.burnerCreditMin.atomicAmount, '777', 'non-SOL output keeps its existing fallback');
    });
    await check('BAT-1735 PYUSD→SOL conversion: threshold missing (outAmount present) → bounded re-quote, then conversion_quote_unverifiable; never reserved', async () => {
        _convSetup({ otherAmountThreshold: undefined, outAmount: '9000000' });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'SOL', amount: 0.5 });
        assert.strictEqual(r.error, 'conversion_quote_unverifiable', JSON.stringify(r));
        assert.strictEqual(jupiterUltraOrderCalls, 3, 'bounded re-quote');
        assert.strictEqual(_reserves().length, 0);
        assert.strictEqual(_signs(), 0);
    });
    await check('BAT-1735 PYUSD→SOL conversion: reserves the SOL threshold, not the larger outAmount', async () => {
        _convSetup({ otherAmountThreshold: '3000000', outAmount: '9000000' });
        const r = await tools.handlers.solana_swap({ inputToken: 'PYUSD', outputToken: 'SOL', amount: 0.5 });
        if (r.error) throw new Error(JSON.stringify(r));
        const res = _reserves();
        assert.strictEqual(res[0].body.atomicAmount, '3000000');
        assert.strictEqual(res[0].body.name, 'burner.pertx.sol', 'unit: lamports on the SOL cap');
        assert.strictEqual(lastValidateBurnerTxArgs.expectedDelta.burnerCreditMin.atomicAmount, '3000000');
    });

    // ── (2) whole-swap fee ceiling across automatic retries ──
    await check('BAT-1735 (Codex pinned sequence): attempt 1 at 6% fails on slippage; attempt 2 at 6% (12% total) refused BEFORE signing', async () => {
        solOutSetup({ fees: [60000] });
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'network_fee_too_high', JSON.stringify(r));
        assert.strictEqual(r.policyClass, 'availability');
        assert.match(r.reason, /This attempt wasn't sent\./);
        assert.match(r.reason, /0\.00006 SOL already paid in network fees earlier in this swap/);
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1, 'exactly one execute');
        assert.strictEqual(_signs(), 1, 'no second sign');
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/solana/sign-only'), 'no main-wallet fallback');
        assert.strictEqual(lastValidateBurnerTxArgs.expectedDelta.priorAttemptFeeLamports, '60000');
        assert.strictEqual(r.failedAttemptFeesLamports, '60000', 'the first attempt\'s fee is kept in the result');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted', '2:not_submitted:not_counted']);
    });
    await check('BAT-1735 (Codex attempt three): 4% + 4% fail on slippage; a proposed 4% (12% total) stops before the THIRD sign', async () => {
        solOutSetup({ fees: [40000] });
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'network_fee_too_high', JSON.stringify(r));
        assert.strictEqual(jupiterUltraExecuteCalls.length, 2);
        assert.strictEqual(_signs(), 2, 'stopped before the third bridge sign');
        assert.strictEqual(lastValidateBurnerTxArgs.expectedDelta.priorAttemptFeeLamports, '80000', 'BOTH earlier fees, not only the last');
        const ids = (ep) => bridgeCalls.filter(c => c.endpoint === ep).map(c => c.body.reservationId);
        assert.deepStrictEqual(ids('/burner/sign-transaction'), ['res-solout-1', 'res-solout-2']);
        assert.deepStrictEqual(ids('/burner/release'), ['res-solout-1', 'res-solout-2', 'res-solout-3'], 'each attempt releases its OWN reservation');
        assert.strictEqual(r.failedAttemptFeesLamports, '80000');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted', '2:slippage_failed:counted', '3:not_submitted:not_counted']);
    });
    await check('BAT-1735 positive control: three attempts at 2% each (6% total) still retry to success', async () => {
        solOutSetup({ fees: [20000] });
        mockUltraExecuteFn = (n) => n < 3 ? SLIP : { status: 'Success', signature: SUBMITTED };
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.success, true, JSON.stringify(r));
        assert.strictEqual(jupiterUltraExecuteCalls.length, 3);
        assert.strictEqual(r.failedAttemptFeesLamports, '40000', 'a success still reports what the failed attempts paid');
        assert.strictEqual(r.gasless, false);
    });
    await check('BAT-1735 a changed minimum on the retry: 4% then 4% of a SMALLER fresh minimum → refused', async () => {
        // Attempt 2's own fee (40 000) is 5.7% of 700 000; with attempt 1's 40 000 it is 11.4%.
        solOutSetup({ fees: [40000], mins: ['1000000', '700000'] });
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'network_fee_too_high', JSON.stringify(r));
        assert.strictEqual(_signs(), 1);
        assert.strictEqual(lastValidateBurnerTxArgs.expectedDelta.burnerCreditMin.atomicAmount, '700000', 'the FRESH minimum');
    });
    await check('BAT-1735 an absolute-only cumulative breach: 0.004 SOL fees on a 1 SOL minimum stop the third attempt', async () => {
        solOutSetup({ fees: [4000000], mins: ['1000000000'] });
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'network_fee_too_high', JSON.stringify(r));
        assert.match(r.reason, /above the 0\.01 SOL fee limit/);
        assert.strictEqual(_signs(), 2);
        assert.strictEqual(r.failedAttemptFeesLamports, '8000000');
    });
    await check('BAT-1735 a refused attempt whose release is NOT acknowledged stays unconfirmed (not_counted needs evidence)', async () => {
        solOutSetup({ fees: [60000], refusedReleaseCounted: null });
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'network_fee_too_high', JSON.stringify(r));
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted', '2:not_submitted:unconfirmed']);
        assert.strictEqual(r.capAccounting, 'unconfirmed');
    });
    await check('BAT-1735 first-attempt refusal: order A-sized fee → network_fee_too_high, "Nothing was sent", released not_counted, no fallback', async () => {
        solOutSetup({ fees: [1112453], mins: ['1800717'] });
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'network_fee_too_high', JSON.stringify(r));
        assert.match(r.reason, /Nothing was sent\./);
        assert.ok(!/tamper|audit/i.test(JSON.stringify(r)), 'never framed as tampering');
        assert.strictEqual(_signs(), 0);
        assert.strictEqual(jupiterUltraExecuteCalls.length, 0);
        assert.ok(!bridgeCalls.find(c => c.endpoint === '/burner/commit'), 'no commit');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:not_submitted:not_counted']);
        assert.strictEqual(r.capAccounting, 'not_counted');
        assert.strictEqual(r.failedAttemptFeesLamports, undefined);
    });

    await check('BAT-1735 swap_min_output_unavailable AFTER a signed slippage attempt → "This attempt wasn\'t sent", the earlier attempt and its fee kept', async () => {
        solOutSetup({ fees: [20000] });
        // Attempt 1's order is fine and fails on-chain (slippage); the fresh order for
        // attempt 2 has no guaranteed minimum.
        mockUltraOrderFn = (n) => ({
            transaction: feeTxFor(`MINLATER-${n}`, 20000), requestId: `r-${n}`,
            ...(n === 1 ? { otherAmountThreshold: '1000000' } : {}), outAmount: '1500000', slippageBps: 31,
        });
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'swap_min_output_unavailable', JSON.stringify(r));
        assert.match(r.reason, /This attempt wasn't sent\./);
        assert.ok(!/Nothing was sent/.test(r.reason), 'never claims nothing was sent after a signed attempt');
        assert.strictEqual(_signs(), 1, 'only attempt 1 was signed');
        assert.strictEqual(_reserves().length, 1, 'attempt 2 never reserved');
        assert.strictEqual(r.failedAttemptFeesLamports, '20000');
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted']);
    });

    // ── (3) an unpriceable fee stops automatic retries ──
    await check('BAT-1735 a submitted attempt whose fee can\'t be priced from its signed bytes → no automatic retry; still a confirmed slippage failure', async () => {
        solOutSetup({ fees: [10000] });
        // The bridge hands back bytes the strict decoder can't price (a price without a limit).
        const _ledgerSign = bridgeResponses['/burner/sign-transaction'];
        bridgeResponses['/burner/sign-transaction'] = (body) => {
            const r = _ledgerSign(body);
            return r.error ? r : { signedTxBase64: burnerFeeTx('UNPRICED', null, 5000) };
        };
        mockUltraExecuteFn = () => SLIP;
        const r = await tools.handlers.solana_swap({ inputToken: 'USDC', outputToken: 'SOL', amount: 0.1 });
        assert.strictEqual(r.error, 'execute_failed', JSON.stringify(r));
        assert.strictEqual(r.retryable, true);
        assert.match(r.next_step, /could not be priced/);
        assert.strictEqual(jupiterUltraOrderCalls, 1, 'no re-quote');
        assert.strictEqual(jupiterUltraExecuteCalls.length, 1);
        assert.deepStrictEqual(_attemptOutcomes(r), ['1:slippage_failed:counted'], 'outcome not relabelled');
        assert.strictEqual(r.failedAttemptFeesLamports, undefined, 'an unknown fee is never reported as zero or a number');
    });

    if (failures > 0) {
        console.error(`\n${failures} failure(s).`);
        process.exit(1);
    }
    console.log(`\nPASS: tools-solana-routing.test.js (${passes} routing scenarios verified).`);
})();
