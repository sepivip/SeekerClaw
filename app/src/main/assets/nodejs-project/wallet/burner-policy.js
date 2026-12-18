// SeekerClaw — wallet/burner-policy.js
//
// BAT-1013 Tier 2: Autonomous burner signing policy.
//
// WHY THIS EXISTS
// ---------------
// BAT-582's burner wallet lets the agent sign Solana transactions WITHOUT
// user click-through. That's the named 2026 "agentic drainer" attack
// surface (Helius/Turnkey/Crossmint/Phantom-MCP all explicitly flag it):
// when the human review step is removed, the integrator becomes the only
// defense against drainer-instruction injection, supply-chain-tampered
// upstream responses, and unexpected on-chain mutations.
//
// This module is the policy gate. Burner signs go through
// `BurnerSigner.signTransaction()` / `signAndSend()`, which call
// `validateBurnerTx()` before any bridge HTTP call when the caller
// supplies `opts.expectedDelta`. If policy rejects, no signature ever
// leaves the device.
//
// TRANSITIONAL: `wallet/burner-signer.js` retains a warn-pass-through
// path for callers that have NOT yet been migrated to pass
// `expectedDelta`. When the bypass fires, a console warning is logged
// and the tx proceeds without policy gating (this is the v1 behavior
// preserved for backward-compat during the BAT-582 → BAT-1013 caller
// migration). The bypass MUST be removed once every caller in the
// codebase wires `expectedDelta` — tracking this in a follow-up. As of
// BAT-1013 ship, every production caller (solana_swap, solana_send,
// agent_pay, jupiter_trigger_*, jupiter_dca_*) IS migrated; the bypass
// remains only as a defense against an unknown future caller.
//
// ARCHITECTURE (per BAT-1013 contract v1.1 + Codex sign-off 2026-06-04)
// --------------------------------------------------------------------
// 1. Parse the tx (shared `wallet/tx-parser.js`) — fail closed on
//    malformed bytes.
// 2. Validate signer mode (one of three: `burner_only` / `sponsored` /
//    `cosigned`) against the per-tool `expectedDelta`. The single
//    "sole signer == burner" invariant from v1 was wrong for x402 v2,
//    which is a 2-of-2 cosigned tx (facilitator at slot 0, burner at
//    slot 1).
// 3. Walk instructions and reject drainer SPL Token / System Program
//    opcodes targeting burner-owned accounts. Phantom's pattern is
//    BLOCKLIST + simulation, not allowlist — drainer opcodes are stable
//    SPL primitives and won't decay.
// 4. Validate `expectedDelta` shape per kind. Seven kinds, each with
//    its own validator — Trigger create + DCA create are DEPOSITS, not
//    swaps, so they have no `burnerCreditMin` field.
// 5. (Phase 2c, IMPLEMENTED) Run `simulateTransaction` + same-RPC
//    `getMultipleAccounts` pre-snapshot and assert burner's net delta
//    matches `expectedDelta` within caller-provided tolerance. The
//    structural + drainer + signer-mode checks PLUS this simulation
//    delta validator close the immediate failure modes from the
//    BAT-995 device incident (whitelist DoS) and from the Crypto
//    Copilot drainer class (extra SystemProgram::transfer instructions
//    slipped into a swap — caught here by per-shape delta validation
//    + drainer blocklist + per-burner-owned-account zero-delta guards
//    for zero_value kinds).
//
// CODEX AMENDMENTS RESPONDED TO
// -----------------------------
// (A1) Parser: uses `wallet/tx-parser.js` (extracted, tested). No
//      reference to a nonexistent `_decodeVersionedMessage`.
// (A2) Simulation: IMPLEMENTED. Uses `loadedAddresses` from the
//      simulation response (NOT `value.accountKeys`, which doesn't
//      exist). See `_lazyDefaultSimulator` in `wallet/burner-signer.js`
//      for the dual-source contract (accounts config +
//      getMultipleAccounts pre-snapshot, both same-RPC same-commitment).
// (A3) Burner pubkey is REQUIRED as a parameter to `validateBurnerTx`.
//      Missing → reject `payer_missing` before any other check. The
//      caller (`BurnerSigner`) is responsible for fetching it from
//      `/burner/status`.
// (A4) Signer modes (3) handle x402 v2 cosigned tx; allowlists are
//      caller-declared per-tx, NEVER a global file.
// (A5) Token-2022: detected at the program-ID level; if any instruction
//      uses Token-2022, `expectedDelta.tokenStandard` must be declared
//      as `'token_2022'`. Live route coverage deferred per Codex
//      (no supported autonomous flow produces Token-2022 today).
// (A6) Rejection wording: see `REJECT_CLASS` map below. Security-class
//      rejections explicitly do NOT recommend MWA retry.
// (A7) Live simulation gate: enforced in Tier 6 live test
//      `tests/jupiter-ultra/live-burner-policy-helius.js`, NOT in this module.
// (A8) Foundation/security review class — R10+ Copilot expected.

'use strict';

const { TxParseError, parseTransaction } = require('./tx-parser');

const { readAccountInfo, tokenDelta, lamportsDelta } = require('./spl-token-layout');

// Sentinel for SPL accounts whose mint is unknown at expectedDelta build
// time but whose amount delta MUST equal zero (Copilot PR #398 R7:
// burner-owned SPL token accounts in zero_value flows). Recognized by
// validateSimDelta: skips the declared-vs-decoded mint match check and
// uses tokenDelta for delta computation.
const SPL_MINT_AGNOSTIC = '__spl_mint_agnostic__';

// ─── Reject codes (locked: REJECT_CODES.length must equal 30) ─────────────
//
// Length changelog (chronological — current count is 30; the drift-guard test
// asserts 30 and the ai.js system-prompt door states 30):
//   - 26  baseline (BAT-1013).
//   - 29  BAT-1013-followup: +3 fail-closed paths shipped with producers —
//         `drainer_burn` (B2: SPL Burn/BurnChecked on a burner-owned account),
//         `token_2022_extension_unsupported` (B3: Token-2022 extension opcode),
//         `token_2022_send_unsupported` (C6/B3: SPL-Token-2022 send/pay without
//         caller-declared tokenStandardConfig).
//   - 28  BAT-1031: -1 — removed `simulation_recipient_mismatch`, the only fire
//         site for the prior `validateSimDelta expectedTokenOwner` branch (a
//         depositVault-destination-owner binding that did not work against the
//         prod burner). If a future BAT revives recipient-owner binding,
//         re-introduce the code with its producer + tests.
//   - 29  BAT-1027: +1 — `drainer_undeclared_burner_ata` (security), the
//         post-simulation per-account loss invariant rejecting an undeclared
//         burner-owned SPL account that loses balance across the simulated tx
//         (ALT-resolved or undeclared-static drain). Producer + fixtures ship
//         in the same PR.
//   - 30  BAT-1735 (fee amendment v2+v3): +1 — `network_fee_too_high`
//         (availability), the owner's whole-swap network-fee ceiling on a burner
//         swap that pays out native SOL: the fee written in the signed bytes, plus
//         every earlier submitted attempt's fee, must stay within 10% of the
//         guaranteed SOL output and within 0.01 SOL. Checked LAST, after every
//         security check.

const REJECT_CODES = Object.freeze([
    // Structural / parsing
    'tx_unparseable',
    'policy_parse_uncertainty',
    'alt_unresolved',
    // Signer modes
    'payer_missing',
    'payer_mismatch',
    'fee_payer_not_in_allowlist',
    'signer_set_unexpected',
    'signer_count_mismatch',
    'burner_not_signer',
    'cosigner_not_in_allowlist',
    // Drainer opcodes
    'drainer_set_authority',
    'drainer_approve',
    'drainer_close_account',
    'drainer_assign',
    'drainer_nonce_blank_check',
    'drainer_burn',              // NEW (B2): SPL Burn/BurnChecked on burner-owned account
    // Account ownership
    'account_ownership_uncertain',
    'token_2022_undeclared',
    'token_2022_extension_unsupported', // NEW (B3): Token-2022 extension opcode without declaration
    'token_2022_send_unsupported',      // NEW (C6/B3): solana_send/pay to Token-2022 mint
    // Expected delta shape
    'expected_delta_required',
    'expected_delta_invalid_kind',
    'expected_delta_invalid_shape',
    // Simulation (Phase 2c+ — enforced in production mode; when no simulator
    // is wired, structural checks still run via { allowStructuralOnly: true })
    'simulation_failed',
    'simulation_returned_error',
    'simulation_metadata_missing',
    'simulation_delta_mismatch',
    'simulation_mint_mismatch',
    // Post-simulation per-account loss invariant (BAT-1027): a burner-owned
    // SPL token account that is NOT the declared permitted debit lost balance
    // across the simulated tx — an undeclared-static or ALT-resolved burner
    // ATA drain that the declared-account delta checks above do not cover.
    'drainer_undeclared_burner_ata',
    // BAT-1735: whole-swap network-fee ceiling on a burner SOL-output swap.
    // Availability, but NOT a main-wallet fallback case (a main-wallet swap pays
    // the same network fee): wait for a fresh quote.
    'network_fee_too_high',
]);

// Each rejection code's class — drives agent guidance in DIAGNOSTICS.md
// (Tier 4, Phase 5). Per Codex amendment #6: security-class rejections
// MUST NOT recommend MWA retry; availability-class MAY ask the user
// (except network_fee_too_high: the main wallet pays the same fee — BAT-1735).
const REJECT_CLASS = Object.freeze({
    // security: refuse; surface reason verbatim; NO MWA retry suggestion
    drainer_set_authority: 'security',
    drainer_approve: 'security',
    drainer_close_account: 'security',
    drainer_assign: 'security',
    drainer_nonce_blank_check: 'security',
    drainer_burn: 'security',                       // NEW (B2)
    signer_set_unexpected: 'security',
    signer_count_mismatch: 'security',
    burner_not_signer: 'security',
    payer_mismatch: 'security',
    fee_payer_not_in_allowlist: 'security',
    cosigner_not_in_allowlist: 'security',
    simulation_delta_mismatch: 'security',
    simulation_mint_mismatch: 'security',
    drainer_undeclared_burner_ata: 'security',      // NEW (BAT-1027): post-sim per-account loss invariant
    account_ownership_uncertain: 'security',
    token_2022_undeclared: 'security',
    token_2022_extension_unsupported: 'security',   // NEW (B3)
    token_2022_send_unsupported: 'security',        // NEW (C6/B3)
    // availability: ask user; offer explicit MWA fallback (not for network_fee_too_high)
    simulation_failed: 'availability',
    simulation_returned_error: 'availability',
    simulation_metadata_missing: 'availability',
    tx_unparseable: 'availability',
    policy_parse_uncertainty: 'availability',
    alt_unresolved: 'availability',
    network_fee_too_high: 'availability',          // BAT-1735: wait + fresh quote; no MWA fallback
    // contract-gap: internal bug; report as bug, do not retry/bypass
    expected_delta_required: 'contract_gap',
    expected_delta_invalid_kind: 'contract_gap',
    expected_delta_invalid_shape: 'contract_gap',
    payer_missing: 'contract_gap',
});

// ─── Solana primitive program IDs (stable since 2020) ─────────────────────

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
// BAT-1735: signature-verification precompiles. Their signatures add to a
// transaction's fee, so the fee decoder refuses any transaction that calls one
// (it can't be priced from the ComputeBudget instructions alone). IDs verified
// against anza-xyz/solana-sdk sdk-ids/src/lib.rs (2026-12-18).
const PRECOMPILE_PROGRAM_IDS = Object.freeze([
    'Ed25519SigVerify111111111111111111111111111',
    'KeccakSecp256k11111111111111111111111111111',
    'Secp256r1SigVerify1111111111111111111111111',
]);
// Wrapped-SOL native mint — used to derive the canonical burner wSOL ATA when
// validating an expectedDelta.wsolAtaExemption (BAT-1027 hardening).
const NATIVE_MINT_BASE58 = 'So11111111111111111111111111111111111111112';

// BAT-1057: cap assets the burner may autonomously hold/spend. A swap whose
// burner DEBIT (input) is NOT one of these but whose CREDIT (output) IS one is
// a held-token → cap-asset CONVERSION (the burner rearranging its OWN holdings,
// not an outflow). Conversions get a dedicated policy re-gate
// (validateExpectedDeltaShape + a credit-account==burner check in
// validateBurnerTx) — routing is only a hint; the policy is the gate.
const USDC_MINT_BASE58 = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CONVERSION_MAX_PRICE_IMPACT_BPS = 100; // 1% — above this routes to main (Codex BAT-1057 v2)
const _isCapAssetMint = (m) => m === 'native_sol' || m === USDC_MINT_BASE58;

// SPL Token instruction discriminators (drainer primitives — first byte of data).
// Source: github.com/solana-program/token, Token v3 + Token-2022 share these IDs.
//
// NOTE (BAT-1013-followup): this object is the per-program opcode registry
// referenced by the architecture's "TokenInstructionRegistry" abstraction.
// Adding a new drainer opcode is a 1-line registry addition + matching
// handler in validateDrainerOpcodes — no new conditional branch needed
// beyond the dispatch table.
const TOKEN_IX = Object.freeze({
    TRANSFER: 3,              // NEW (R11): only drainer-class in zero_value flows
    APPROVE: 4,
    SET_AUTHORITY: 6,
    BURN: 8,                  // NEW (B2): drainer Burn opcode
    CLOSE_ACCOUNT: 9,
    TRANSFER_CHECKED: 12,     // NEW (R11): only drainer-class in zero_value flows
    APPROVE_CHECKED: 13,
    BURN_CHECKED: 15,         // NEW (B2): drainer BurnChecked opcode
});

// Token-2022 extension instruction discriminators (first byte of data when
// programId == TOKEN_2022_PROGRAM_ID). The Token-2022 program reuses
// 0x00..0x1F for the legacy SPL Token opcodes (shared layout with TOKEN_IX
// above), and uses 0x20..0x3F+ for Token-2022 specific extensions. Any
// extension opcode targeting a burner-owned account when the caller has
// NOT declared `tokenStandard: 'token_2022'` is fail-closed under
// `token_2022_extension_unsupported`. The named extensions below are
// documented for clarity; the gate is range-based (any byte >= 0x20).
//
// Source: github.com/solana-program/token-2022 src/instruction.rs
const TOKEN_2022_EXTENSION_MIN_OPCODE = 0x20;
const TOKEN_2022_EXTENSION_NAMES = Object.freeze({
    0x22: 'PermanentDelegate',
    0x2b: 'TransferHook',
    0x32: 'ConfidentialTransfer',
    0x21: 'TransferFee',
    0x23: 'InterestBearingMint',
    0x25: 'CpiGuard',
});

// System Program instruction discriminators (little-endian u32, first 4 bytes).
// Source: github.com/solana-labs/solana/blob/master/runtime/src/system_processor.rs
const SYSTEM_IX = Object.freeze({
    ASSIGN: 1,
    ADVANCE_NONCE_ACCOUNT: 4,
});

// Token-2022 send/pay guard: a list of mints that REQUIRE
// tokenStandardConfig (with transferFeeBps) to be declared before the
// burner will sign a transfer to them. v1 implementation: if the caller
// declares `tokenStandard: 'token_2022'` on solana_send / agent_pay_x402
// but does NOT supply tokenStandardConfig.transferFeeBps, we fail closed
// with token_2022_send_unsupported. Closes C6 — no more hardcoded 50%
// tolerance default for Token-2022 recipients.
const TOKEN_2022_SEND_KINDS = new Set(['solana_send', 'agent_pay_x402']);

// ─── Expected-delta `kind` constants (closed enum) ────────────────────────

const DELTA_KINDS = Object.freeze([
    'jupiter_swap_immediate',
    'jupiter_trigger_create_deposit',
    'jupiter_dca_create_deposit',
    'solana_send',
    'agent_pay_x402',
    'zero_value_cancel',
    'zero_value_auth',
]);

const SIGNER_MODES = Object.freeze(['burner_only', 'sponsored', 'cosigned']);

// ─── BAT-1024: on-chain simulation error decoder ──────────────────────────
//
// When sim.value.err is `{InstructionError: [N, {Custom: M}]}`, Solana's
// json-stringified form is opaque to humans ("Custom:1" tells you nothing).
// To make the agent's reply actionable, we:
//   1. Translate Custom:M against the per-program error enum (table below)
//   2. Name the program even when the code is unknown
//   3. Surface the simulation's `logs[]` tail (the Program log lines that
//      explain what actually failed — most simulators include them)
//
// Sources for each table are upstream program repos. Per the
// `feedback_official_docs_over_memory` rule, every entry MUST be traceable
// to a source URL in the // SOURCE: comment below the table. Do not add
// codes from memory.
//
// Common case (today's BAT-1013 device test, 2026-06-08): Jupiter Trigger V2
// createOrder fails with `{"InstructionError":[3,{"Custom":1}]}`. ix index 3
// is the SPL Token transfer that funds the deposit vault — Custom:1 = SPL
// Token TokenError::InsufficientFunds, which means the burner's source ATA
// didn't have enough lamports (almost always SOL rent for newly-created
// vault/order accounts, NOT the input-token balance — because the SOL math
// for rent must succeed independently of the input transfer).

const PROGRAM_ERROR_TABLES = Object.freeze({
    // SPL Token program (classic SPL token, not Token-2022).
    // SOURCE: github.com/solana-labs/solana-program-library
    //         token/program/src/error.rs  (TokenError enum)
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA': {
        name: 'SPL Token',
        codes: Object.freeze({
            0: { name: 'NotRentExempt', description: 'Lamport balance below rent-exempt threshold.' },
            1: { name: 'InsufficientFunds', description: 'Source account does not have enough tokens (or lamports for rent) to fund the transfer.' },
            2: { name: 'InvalidMint', description: 'Token mint mismatch.' },
            3: { name: 'MintMismatch', description: 'Account mint does not match the operation mint.' },
            4: { name: 'OwnerMismatch', description: 'Owner does not match expected.' },
            5: { name: 'FixedSupply', description: 'Mint is fixed supply; cannot mint more.' },
            6: { name: 'AlreadyInUse', description: 'Account is already initialized.' },
            7: { name: 'InvalidNumberOfProvidedSigners', description: 'Invalid number of provided signers for multisig.' },
            8: { name: 'InvalidNumberOfRequiredSigners', description: 'Invalid number of required signers for multisig.' },
            9: { name: 'UninitializedState', description: 'State is uninitialized.' },
            10: { name: 'NativeNotSupported', description: 'Native mint is not supported by this instruction.' },
            11: { name: 'NonNativeHasBalance', description: 'Non-native account can only be closed if its balance is zero.' },
            12: { name: 'InvalidInstruction', description: 'Invalid instruction.' },
            13: { name: 'InvalidState', description: 'State is invalid for the requested operation.' },
            14: { name: 'Overflow', description: 'Arithmetic overflow during token operation.' },
            15: { name: 'AuthorityTypeNotSupported', description: 'Authority type not supported.' },
            16: { name: 'MintCannotFreeze', description: 'Mint has no freeze authority.' },
            17: { name: 'AccountFrozen', description: 'Token account is frozen.' },
            18: { name: 'MintDecimalsMismatch', description: 'Mint decimals do not match decimals declared in the instruction.' },
            19: { name: 'NonNativeNotSupported', description: 'Non-native account is not supported by this instruction.' },
        }),
    },
    // System Program — base lamport movement + account create.
    // SOURCE: docs.solana.com & solana SDK system_instruction error enum
    '11111111111111111111111111111111': {
        name: 'System Program',
        codes: Object.freeze({
            0: { name: 'AccountAlreadyInUse', description: 'Account is already in use (already created).' },
            1: { name: 'ResultWithNegativeLamports', description: 'Transfer would leave the source account with negative lamports.' },
            2: { name: 'InvalidProgramId', description: 'Invalid program id supplied.' },
            3: { name: 'InvalidAccountDataLength', description: 'Invalid account data length.' },
            4: { name: 'MaxSeedLengthExceeded', description: 'Seed length exceeds limit.' },
            5: { name: 'AddressWithSeedMismatch', description: 'Derived address does not match supplied address.' },
            6: { name: 'NonceNoRecentBlockhashes', description: 'No recent blockhashes available to advance the nonce.' },
            7: { name: 'NonceBlockhashNotExpired', description: 'Nonce blockhash has not yet expired.' },
            8: { name: 'NonceUnexpectedBlockhashValue', description: 'Unexpected blockhash value in nonce account.' },
        }),
    },
    // SPL Associated Token Account program.
    // SOURCE: github.com/solana-labs/solana-program-library
    //         associated-token-account/program/src/error.rs
    'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL': {
        name: 'SPL Associated Token Account',
        codes: Object.freeze({
            0: { name: 'InvalidOwner', description: 'Account is not owned by the expected program.' },
        }),
    },
    // Token-2022 program (extensions). Shares the SPL Token base codes 0-19;
    // extension codes start higher. Only the base codes are listed here —
    // extension codes can be added as encountered.
    // SOURCE: github.com/solana-labs/solana-program-library
    //         token/program-2022/src/error.rs
    'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb': {
        name: 'Token-2022',
        codes: Object.freeze({
            0: { name: 'NotRentExempt', description: 'Lamport balance below rent-exempt threshold.' },
            1: { name: 'InsufficientFunds', description: 'Source account does not have enough tokens (or lamports for rent) to fund the transfer.' },
            2: { name: 'InvalidMint', description: 'Token mint mismatch.' },
            3: { name: 'MintMismatch', description: 'Account mint does not match the operation mint.' },
            4: { name: 'OwnerMismatch', description: 'Owner does not match expected.' },
            14: { name: 'Overflow', description: 'Arithmetic overflow during token operation.' },
            17: { name: 'AccountFrozen', description: 'Token account is frozen.' },
        }),
    },
});

function programNameOf(programId) {
    if (!programId || typeof programId !== 'string') return 'unknown program';
    const t = PROGRAM_ERROR_TABLES[programId];
    if (t) return t.name;
    // Friendly truncation: first 4 + last 4 chars so logs stay scannable.
    const head = programId.slice(0, 4);
    const tail = programId.slice(-4);
    return `unknown program (${head}…${tail})`;
}

function decodeCustomError(programId, customCode) {
    if (!programId || typeof customCode !== 'number') return null;
    const t = PROGRAM_ERROR_TABLES[programId];
    if (!t) return null;
    const entry = t.codes[customCode];
    if (!entry) return null;
    return { program: t.name, name: entry.name, description: entry.description };
}

function summarizeSimulationLogs(logs, maxLines = 5, maxLineLen = 160) {
    if (!Array.isArray(logs) || logs.length === 0) return '';
    return logs.slice(-maxLines)
        .map((l) => {
            const s = String(l == null ? '' : l);
            return s.length > maxLineLen ? s.slice(0, maxLineLen - 3) + '...' : s;
        })
        .join('\n  ');
}

/**
 * Build the human-readable reject reason for a simulation_returned_error.
 * Decodes InstructionError[idx, {Custom: code}] against per-program tables;
 * appends `unitsConsumed` + the tail of `sim.value.logs[]` for diagnostics.
 *
 * `combinedAccountKeys` may be null when the err is detected before ALT
 * resolution runs; in that case the program-name lookup falls back to
 * static account keys only (still useful — most failing instructions
 * reference statically-listed programs like SPL Token).
 */
function formatSimulationErrorReason(simValue, parsed, combinedAccountKeys) {
    const err = simValue.err;
    const errStr = typeof err === 'string' ? err : JSON.stringify(err);
    let primary = `simulation failed on-chain: ${errStr}`;

    if (err && typeof err === 'object' && Array.isArray(err.InstructionError)) {
        const ixIdx = err.InstructionError[0];
        const body = err.InstructionError[1];
        if (typeof ixIdx === 'number' && body && typeof body.Custom === 'number'
            && parsed && Array.isArray(parsed.instructions)
            && ixIdx >= 0 && ixIdx < parsed.instructions.length) {
            const instr = parsed.instructions[ixIdx];
            const keys = combinedAccountKeys || parsed.staticAccountKeys || [];
            const programId = (instr && typeof instr.programIdIdx === 'number' && instr.programIdIdx < keys.length)
                ? keys[instr.programIdIdx]
                : null;
            const decoded = programId ? decodeCustomError(programId, body.Custom) : null;
            if (decoded) {
                primary = `${decoded.program} returned ${decoded.name} (code ${body.Custom}): ${decoded.description}`;
                // BAT-1024 Layer 2: SPL Token InsufficientFunds is the
                // most common burner failure mode — almost always SOL
                // rent for newly-created accounts. Append an actionable
                // suggestion so the agent doesn't have to guess.
                if ((programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
                     || programId === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
                    && body.Custom === 1) {
                    primary += ' — burner likely needs SOL top-up for rent (typical: ~0.01-0.02 SOL covers Order PDA + vault ATA). Suggest solana_send(source=main, to=<burner pubkey>, amount=0.02) and retry.';
                }
            } else {
                primary = `${programNameOf(programId)} rejected at instruction ${ixIdx} with Custom:${body.Custom}`;
            }
        }
    }

    const units = (typeof simValue.unitsConsumed === 'number')
        ? ` (unitsConsumed=${simValue.unitsConsumed})`
        : '';
    const logTail = summarizeSimulationLogs(simValue.logs);
    return logTail
        ? `${primary}${units}\n  logs[-5..]:\n  ${logTail}`
        : `${primary}${units}`;
}

// ─── Structured response helpers ──────────────────────────────────────────

function reject(code, reason, extra) {
    return Object.assign(
        { ok: false, error: code, reason: String(reason), class: REJECT_CLASS[code] || 'security' },
        extra || {}
    );
}

function accept(extra) {
    return Object.assign({ ok: true }, extra || {});
}

// ─── Signer-mode validator ────────────────────────────────────────────────

/**
 * Validate that the parsed tx's fee-payer and required-signer set match
 * the caller's declared `signerMode`. The three modes encode three real
 * Solana signing flows:
 *
 *   - `burner_only`: classic single-signer self-paid tx (Jupiter Ultra
 *     single-signer path, Trigger/DCA create, solana_send, cancels,
 *     zero-cap auth). Fee payer == burner. Exactly 1 required signer.
 *   - `sponsored`: gasless relayer pays fees; burner is one of N
 *     required signers; the fee payer must match a caller-declared
 *     allowlist parsed from the protocol response (e.g. Jupiter Ultra
 *     gasless relayer set when/if that flow ships).
 *   - `cosigned`: facilitator co-signs server-side (x402 v2 USDC
 *     payment). Fee payer is in `feePayerAllowlist`; every additional
 *     required signer must be in `cosignerAllowlist`; numRequired must
 *     equal `1 (burner) + cosignerAllowlist.length`.
 */
// Solana protocol cap on signers per tx (per `compact-u16` slot 0 of the
// transaction header — values 0 and >16 are protocol-invalid for any
// reasonable mainnet flow). Used by sponsored mode upper-bound check (C3).
const MAX_SIGNERS_PER_TX = 16;

function validateSignerMode(parsed, burnerPubkey, expectedDelta) {
    const mode = expectedDelta.signerMode;
    const feePayerAllowlist = Array.isArray(expectedDelta.feePayerAllowlist)
        ? expectedDelta.feePayerAllowlist
        : [];
    const cosignerAllowlist = Array.isArray(expectedDelta.cosignerAllowlist)
        ? expectedDelta.cosignerAllowlist
        : [];

    if (parsed.staticAccountKeys.length === 0) {
        return reject('payer_missing', 'tx has zero account keys');
    }
    const feePayer = parsed.staticAccountKeys[0];
    const requiredSigners = parsed.staticAccountKeys.slice(0, parsed.numRequiredSignatures);

    switch (mode) {
        case 'burner_only': {
            if (feePayer !== burnerPubkey) {
                return reject('payer_mismatch', `fee payer ${feePayer} ≠ burner ${burnerPubkey}`);
            }
            if (parsed.numRequiredSignatures !== 1) {
                return reject('signer_count_mismatch',
                    `burner_only requires exactly 1 signer, got ${parsed.numRequiredSignatures}`);
            }
            if (requiredSigners.length !== 1 || requiredSigners[0] !== burnerPubkey) {
                return reject('signer_set_unexpected',
                    `burner_only requires {${burnerPubkey}} as sole signer, got ${JSON.stringify(requiredSigners)}`);
            }
            return accept();
        }
        case 'sponsored': {
            // C3 (BAT-1013-followup): sponsored mode had NO upper bound on
            // numRequiredSignatures. Solana protocol caps at 16 signers per
            // tx; sponsored mode requires at least 1 (the burner). Enforce
            // both bounds explicitly — without them, a tampered tx claiming
            // 100 signers would be parsed and slip through.
            if (parsed.numRequiredSignatures < 1) {
                return reject('signer_count_mismatch',
                    `sponsored mode requires at least 1 signer, got ${parsed.numRequiredSignatures}`);
            }
            if (parsed.numRequiredSignatures > MAX_SIGNERS_PER_TX) {
                return reject('signer_count_mismatch',
                    `sponsored mode allows at most ${MAX_SIGNERS_PER_TX} signers (Solana protocol cap), got ${parsed.numRequiredSignatures}`);
            }
            if (!feePayerAllowlist.includes(feePayer)) {
                return reject('fee_payer_not_in_allowlist',
                    `fee payer ${feePayer} not in declared feePayerAllowlist`);
            }
            if (!requiredSigners.includes(burnerPubkey)) {
                return reject('burner_not_signer', `burner ${burnerPubkey} not in required-signer set`);
            }
            const otherSigners = requiredSigners.filter(s => s !== burnerPubkey);
            for (const s of otherSigners) {
                if (!cosignerAllowlist.includes(s) && !feePayerAllowlist.includes(s)) {
                    return reject('cosigner_not_in_allowlist',
                        `unknown additional required signer ${s} not in feePayer or cosigner allowlist`);
                }
            }
            return accept();
        }
        case 'cosigned': {
            // C4 (BAT-1013-followup): tighten the documented invariants.
            // In cosigned mode the burner is NOT the fee-payer — the
            // facilitator (or whichever cosigner-allowlist member) pays
            // network fees. Allowing the burner to also appear in
            // feePayerAllowlist would mean a tampered tx could put the
            // burner at slot 0 and slip past the "burner_not_signer"
            // check (the burner IS a signer, just not the expected one).
            // Reject explicitly under fee_payer_not_in_allowlist — the
            // class is security; the agent must not silently retry.
            if (feePayerAllowlist.includes(burnerPubkey)) {
                return reject('fee_payer_not_in_allowlist',
                    `cosigned mode invariant: burner ${burnerPubkey} must NOT appear in feePayerAllowlist (burner is co-signer, not fee-payer)`);
            }
            if (!feePayerAllowlist.includes(feePayer)) {
                return reject('fee_payer_not_in_allowlist',
                    `fee payer ${feePayer} not in declared feePayerAllowlist`);
            }
            if (!requiredSigners.includes(burnerPubkey)) {
                return reject('burner_not_signer', `burner ${burnerPubkey} not in required-signer set`);
            }
            const expectedCount = 1 + cosignerAllowlist.length;
            if (parsed.numRequiredSignatures !== expectedCount) {
                return reject('signer_count_mismatch',
                    `cosigned mode expects ${expectedCount} signers (burner + ${cosignerAllowlist.length} cosigners), got ${parsed.numRequiredSignatures}`);
            }
            const otherSigners = requiredSigners.filter(s => s !== burnerPubkey);
            for (const s of otherSigners) {
                if (!cosignerAllowlist.includes(s)) {
                    return reject('cosigner_not_in_allowlist',
                        `cosigner ${s} not in declared cosignerAllowlist`);
                }
            }
            return accept();
        }
        default:
            return reject('expected_delta_invalid_shape',
                `signerMode must be one of [${SIGNER_MODES.join(', ')}], got "${mode}"`);
    }
}

// ─── Drainer-opcode blocklist ─────────────────────────────────────────────

/**
 * Walk every instruction and reject drainer SPL Token / System Program
 * opcodes targeting a burner-owned account. Phantom-pattern blocklist
 * over Turnkey-style program allowlist (industry consensus per workflows
 * `wx2c95307` + `wejjbmfpz`): drainer opcodes are stable SPL primitives
 * that won't decay, while allowlists rot every time a DEX ships a new
 * router.
 *
 * `burnerOwnedAccounts` is the layered-detection union (Codex amendment
 * #4): caller-declared `expectedDelta.burnerOwnedAccounts[]` ∪
 * simulation-derived owners (Phase 2c). For drainer instructions where
 * the target account's ownership cannot be resolved from either layer,
 * we fail closed with `account_ownership_uncertain` rather than guess.
 *
 * Returns `accept()` on clean walk OR `reject(drainer_*, ...)` on first
 * drainer hit. Token-2022 program use REQUIRES caller to declare
 * `tokenStandard: 'token_2022'` (Codex amendment #5).
 */
/**
 * Resolve account-index in instruction → static-key. Returns null when the
 * index is out of range. Single source of truth for the "subject account"
 * lookup pattern across every drainer opcode.
 *
 * C5 fix (BAT-1013-followup): the legacy walker had inconsistent fail-
 * closed behavior — SetAuthority would correctly reject
 * `account_ownership_uncertain` on out-of-range index, but Approve /
 * CloseAccount / Assign / AdvanceNonce silently CONTINUED past undefined
 * subjects (truthy-check guard). An attacker who could nudge accountIdxs
 * out of range would slip those four opcodes past the policy. Now every
 * call resolves through this helper and rejects identically.
 *
 * Q3 fix: bounds-check uses the combined-keys array length, not the
 * caller-provided slice — the re-walk pass after ALT resolution passes
 * combined keys via parsed.staticAccountKeys; pre-resolution pass uses
 * the actual static keys. Both flows reject the same way.
 */
function resolveSubjectAccount(parsed, instr, subjectIdx, instrIdx, opcodeName) {
    const accountIdxs = instr.accountIdxs;
    if (!accountIdxs || subjectIdx >= accountIdxs.length) {
        return {
            err: reject('account_ownership_uncertain',
                `instruction[${instrIdx}] ${opcodeName} expected account at position ${subjectIdx} but instruction has only ${accountIdxs ? accountIdxs.length : 0} accounts`),
        };
    }
    const acctIdx = accountIdxs[subjectIdx];
    // Bounds-check against the keys we have. If the index points past the
    // end (combinedAccountKeys.length on re-walk, staticAccountKeys.length
    // on first pass), the subject is unresolvable — fail closed.
    if (typeof acctIdx !== 'number' || acctIdx < 0 || acctIdx >= parsed.staticAccountKeys.length) {
        return {
            err: reject('account_ownership_uncertain',
                `instruction[${instrIdx}] ${opcodeName} account index ${acctIdx} out of range (have ${parsed.staticAccountKeys.length} keys)`),
        };
    }
    const acct = parsed.staticAccountKeys[acctIdx];
    if (!acct) {
        return {
            err: reject('account_ownership_uncertain',
                `instruction[${instrIdx}] ${opcodeName} resolved subject is null at index ${acctIdx}`),
        };
    }
    return { acct };
}

function validateDrainerOpcodes(parsed, burnerOwnedAccounts, expectedDelta, burnerPubkey) {
    const ownedSet = new Set(burnerOwnedAccounts);
    // Copilot PR #398 R14 finding #1: burnerPubkey is always implicitly
    // "burner-owned" — it's the system account that holds the burner's
    // native SOL. Without this addition, a System::Assign (or SetAuthority/
    // Approve/CloseAccount/Burn) targeting burnerPubkey directly would
    // escape the drainer-walk because burnerOwnedAccounts only contains
    // SPL-token ATAs supplied by the caller. The most dangerous case is
    // System::Assign(subject=burnerPubkey, new_program_owner=attacker_program):
    // it doesn't move lamports so the delta validator's SOL floor check
    // doesn't catch it, but on-chain the burner's account ownership is
    // reassigned to an attacker-controlled program. Defensive `if (burnerPubkey)`
    // guard so the function is also safe when called directly from tests
    // without the fourth argument.
    if (burnerPubkey) ownedSet.add(burnerPubkey);
    const wsolExemption = (expectedDelta && expectedDelta.kind === 'jupiter_swap_immediate'
        && expectedDelta.wsolAtaExemption
        && isNonEmptyBase58(expectedDelta.wsolAtaExemption.ata)
        && isNonEmptyBase58(expectedDelta.wsolAtaExemption.destination))
        ? expectedDelta.wsolAtaExemption
        : null;
    // Single-fire replay defense (verifier follow-up #4): the wSOL exemption
    // covers EXACTLY ONE CloseAccount in the documented Jupiter Ultra
    // wrapping pattern. A malicious tx with TWO matching CloseAccount
    // instructions would otherwise both fall through the `continue` branch.
    // Track consumption; second matching exemption use rejects.
    let wsolExemptionConsumed = false;

    for (let i = 0; i < parsed.instructions.length; i++) {
        const instr = parsed.instructions[i];
        // For ALT-resolved program IDs (programIdIdx >= staticAccountKeys.length),
        // we cannot determine the program identity from this commit's structural
        // pass alone. Phase 2c will use simulation.loadedAddresses to resolve.
        // For now, ALT-resolved program references are NOT checked for drainer
        // opcodes — the per-shape validator + signer-mode check above provide
        // structural defense for the current Jupiter/x402 flows. Flag as
        // policy_parse_uncertainty if we ever land an autonomous flow that uses
        // ALT-resolved drainer-class programs.
        if (instr.programIdIdx >= parsed.staticAccountKeys.length) continue;

        const programId = parsed.staticAccountKeys[instr.programIdIdx];
        const dataBytes = instr.dataBytes;
        if (!dataBytes || dataBytes.length === 0) continue;

        if (programId === TOKEN_PROGRAM_ID || programId === TOKEN_2022_PROGRAM_ID) {
            if (programId === TOKEN_2022_PROGRAM_ID && expectedDelta.tokenStandard !== 'token_2022') {
                return reject('token_2022_undeclared',
                    `instruction[${i}] uses Token-2022 program but expectedDelta.tokenStandard is not declared`);
            }
            const ix = dataBytes[0];

            // B3: Token-2022 extension opcode (>= 0x20) is a drainer class
            // unless the caller has explicitly declared tokenStandard +
            // tokenStandardConfig (per-extension config not yet wired).
            // For v1 we fail-closed on ANY Token-2022 extension opcode,
            // even when tokenStandard is declared — extensions like
            // PermanentDelegate/TransferHook/ConfidentialTransfer change
            // the on-chain semantics of the SPL transfer in ways the
            // current delta-validator cannot reason about.
            if (programId === TOKEN_2022_PROGRAM_ID && ix >= TOKEN_2022_EXTENSION_MIN_OPCODE) {
                const name = TOKEN_2022_EXTENSION_NAMES[ix] || `extension_opcode_0x${ix.toString(16)}`;
                return reject('token_2022_extension_unsupported',
                    `instruction[${i}] Token-2022 extension opcode ${name} (0x${ix.toString(16)}) is not allowed for autonomous burner signing in v1`);
            }

            // Drainer instructions on burner-owned accounts:
            // Copilot R11 finding #2 + R-next-8: SPL Token Transfer / TransferChecked
            // is not generally a drainer (it's the WHOLE POINT of swap/send/pay),
            // BUT for zero_value_auth / zero_value_cancel — kinds that mean
            // "no value moves" — a Transfer authorized by the burner drains
            // tokens without being caught by Auth/Close/Approve/Assign/Burn
            // checks.
            //
            // R-next-8 hardening: key the check off the TRANSFER AUTHORITY
            // (chain-enforced semantic) in ADDITION to ownedSet membership
            // (caller-supplied list). The old code only checked
            // ownedSet.has(source) — if a caller forgot to populate
            // burnerOwnedAccounts with the source ATA, a malicious tx
            // could slip through. Authority is at accountIdxs[2] (TRANSFER)
            // or accountIdxs[3] (TRANSFER_CHECKED). Reject unless the
            // caller declares the specific source account via
            // allowedTransferAccounts (parallel to allowedBurnAccounts).
            if ((ix === TOKEN_IX.TRANSFER || ix === TOKEN_IX.TRANSFER_CHECKED)
                && (expectedDelta.kind === 'zero_value_auth' || expectedDelta.kind === 'zero_value_cancel')) {
                const sub = resolveSubjectAccount(parsed, instr, 0, i, 'Transfer');
                if (sub.err) return sub.err;
                const authIdx = (ix === TOKEN_IX.TRANSFER) ? 2 : 3;
                const authority = resolveSubjectAccount(parsed, instr, authIdx, i, 'Transfer.authority');
                if (authority.err) return authority.err;
                const burnerAuthorizes = (burnerPubkey && authority.acct === burnerPubkey);
                const sourceIsBurnerOwned = ownedSet.has(sub.acct);
                if (burnerAuthorizes || sourceIsBurnerOwned) {
                    // Note: burner-as-DELEGATE on a third-party account in a
                    // zero_value flow also lands here (authority=burner but
                    // source not owned). That's the right call — zero_value
                    // kinds mean "no value moves", so a delegate-authorized
                    // transfer is also disallowed. allowedTransferAccounts
                    // is the escape hatch if a legitimate future flow needs it.
                    //
                    // Asymmetry: only zero_value_CANCEL has the allowlist.
                    // zero_value_AUTH (memo-only auth challenges) has no
                    // legitimate token-movement use case so we don't expose
                    // an escape hatch there. This is by design; if a future
                    // auth flow legitimately needs Transfer, add it here AND
                    // file a Codex contract amendment.
                    const allowed = (expectedDelta.kind === 'zero_value_cancel'
                        && Array.isArray(expectedDelta.allowedTransferAccounts))
                        ? expectedDelta.allowedTransferAccounts.filter(isNonEmptyBase58)
                        : [];
                    if (!allowed.includes(sub.acct)) {
                        const reason = burnerAuthorizes
                            ? `burner ${burnerPubkey} is transfer authority`
                            : `source ${sub.acct} is in burnerOwnedAccounts`;
                        return reject('drainer_approve',
                            `instruction[${i}] SPL Transfer in ${expectedDelta.kind}: ${reason}; allowedTransferAccounts does not whitelist source ${sub.acct}`);
                    }
                }
            }
            if (ix === TOKEN_IX.SET_AUTHORITY) {
                const sub = resolveSubjectAccount(parsed, instr, 0, i, 'SetAuthority');
                if (sub.err) return sub.err;
                if (ownedSet.has(sub.acct)) {
                    return reject('drainer_set_authority',
                        `instruction[${i}] SetAuthority targets burner-owned account ${sub.acct}`);
                }
            } else if (ix === TOKEN_IX.APPROVE || ix === TOKEN_IX.APPROVE_CHECKED) {
                // C5: was previously a silent-skip on undefined account; now
                // fails closed via resolveSubjectAccount.
                const sub = resolveSubjectAccount(parsed, instr, 0, i, 'Approve');
                if (sub.err) return sub.err;
                if (ownedSet.has(sub.acct)) {
                    return reject('drainer_approve',
                        `instruction[${i}] Approve on burner-owned account ${sub.acct}`);
                }
            } else if (ix === TOKEN_IX.BURN || ix === TOKEN_IX.BURN_CHECKED) {
                // B2 (BAT-1013-followup): SPL Burn / BurnChecked on a burner-
                // owned ATA destroys tokens — equivalent to a drain from the
                // burner's perspective.
                //
                // Cancel flows legitimately burn the protocol order/position
                // marker token; covered by BAT-1013 cancel test. Accept only when:
                //   (a) expectedDelta.kind === 'zero_value_cancel', AND
                //   (b) target account is in expectedDelta.allowedBurnAccounts
                //       (caller MUST declare the specific order/position
                //       marker accounts that may be burned).
                // Burns on arbitrary burner-owned trade ATAs still reject
                // even in zero_value_cancel. Burns on ownership-uncertain
                // accounts reject via resolveSubjectAccount (C5 fix).
                const sub = resolveSubjectAccount(parsed, instr, 0, i, 'Burn');
                if (sub.err) return sub.err;
                if (ownedSet.has(sub.acct)) {
                    const allowedBurnAccounts = (expectedDelta.kind === 'zero_value_cancel'
                        && Array.isArray(expectedDelta.allowedBurnAccounts))
                        ? expectedDelta.allowedBurnAccounts.filter(isNonEmptyBase58)
                        : [];
                    if (allowedBurnAccounts.includes(sub.acct)) {
                        continue; // declared protocol marker burn in cancel flow
                    }
                    return reject('drainer_burn',
                        `instruction[${i}] Burn on burner-owned account ${sub.acct}` +
                        (expectedDelta.kind === 'zero_value_cancel'
                            ? ' (not in expectedDelta.allowedBurnAccounts)'
                            : ''));
                }
            } else if (ix === TOKEN_IX.CLOSE_ACCOUNT) {
                // C5: fail-closed on undefined subject (was previously silent-skip).
                const sub = resolveSubjectAccount(parsed, instr, 0, i, 'CloseAccount');
                if (sub.err) return sub.err;
                if (ownedSet.has(sub.acct)) {
                    // B1 (BAT-1013-followup): the documented Jupiter Ultra
                    // wrapping pattern for native-SOL swaps is:
                    //   create wSOL ATA → swap → CloseAccount(wSOL ATA, dest=burner)
                    // The CloseAccount unwraps the wSOL back to native SOL at
                    // the burner. We accept this ONLY when the caller has
                    // declared expectedDelta.wsolAtaExemption with both
                    // matching ata + destination. Anything else (different
                    // destination, different ATA, exemption absent) → drain.
                    if (wsolExemption && !wsolExemptionConsumed) {
                        const destIdx = instr.accountIdxs[1];
                        const authIdx = instr.accountIdxs[2];
                        const destAcct = (typeof destIdx === 'number' && destIdx >= 0
                            && destIdx < parsed.staticAccountKeys.length)
                            ? parsed.staticAccountKeys[destIdx] : null;
                        // wSOL-exemption close authority MUST be the burner
                        // (the wSOL ATA was created by the burner; only the
                        // burner can legitimately close it). Without this
                        // check, a tx could declare a wsolExemption with the
                        // right ata + destination but a different authority,
                        // potentially allowing a relayer to redirect rent.
                        const authAcct = (typeof authIdx === 'number' && authIdx >= 0
                            && authIdx < parsed.staticAccountKeys.length)
                            ? parsed.staticAccountKeys[authIdx] : null;
                        if (sub.acct === wsolExemption.ata
                            && destAcct === wsolExemption.destination
                            && authAcct === burnerPubkey) {
                            wsolExemptionConsumed = true; // single-fire
                            continue; // allowed: documented wSOL unwrap
                        }
                    }
                    // Cancel flows legitimately close ATAs.
                    if (expectedDelta.kind === 'zero_value_cancel') continue;
                    return reject('drainer_close_account',
                        `instruction[${i}] CloseAccount on burner-owned account ${sub.acct} (allowed only in zero_value_cancel or declared wsolAtaExemption)`);
                }
            }
        } else if (programId === SYSTEM_PROGRAM_ID) {
            // System Program ix discriminator is u32 little-endian.
            if (dataBytes.length < 4) continue;
            const ix = dataBytes.readUInt32LE(0);
            if (ix === SYSTEM_IX.ASSIGN) {
                // C5: fail-closed on undefined subject.
                const sub = resolveSubjectAccount(parsed, instr, 0, i, 'Assign');
                if (sub.err) return sub.err;
                if (ownedSet.has(sub.acct)) {
                    return reject('drainer_assign',
                        `instruction[${i}] System::Assign reassigns ownership of burner account ${sub.acct}`);
                }
            } else if (ix === SYSTEM_IX.ADVANCE_NONCE_ACCOUNT && i === 0) {
                // Durable nonce blank-check defense: a tx using durable-nonce
                // semantics MUST start with AdvanceNonceAccount as instruction 0.
                // If an autonomous burner tx uses this, the agent is signing a
                // potentially-arbitrary tx — fail closed unless explicitly
                // declared (no current flow declares it).
                // C5: also fail closed if the instruction is malformed
                // (account-index slot missing) so the validator is
                // deterministic across all bytes.
                return reject('drainer_nonce_blank_check',
                    `instruction[0] is AdvanceNonceAccount — durable-nonce blank-check signing not allowed for autonomous burner`);
            }
        }
    }
    return accept();
}

// ─── expectedDelta shape validators ───────────────────────────────────────

function isNonEmptyBase58(s) {
    // Solana pubkeys are exactly 32 bytes; base58 encoding produces strings
    // of length 32–44 (typical 43–44). Copilot PR #398 R15: every call site
    // of this helper expects a Solana pubkey or SPL mint address (both
    // 32-byte values); without the upper bound, arbitrarily long base58-
    // alphabet strings (e.g. 88-char ed25519 signatures, or longer attacker
    // injections) would pass the predicate and propagate into account
    // ownership checks. Cap at 44.
    return typeof s === 'string' && s.length >= 32 && s.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(s);
}

function isBigintAtomicString(s) {
    return typeof s === 'string' && /^\d+$/.test(s);
}

function validateMint(s) {
    return s === 'native_sol' || isNonEmptyBase58(s);
}

function validateExpectedDeltaShape(expectedDelta) {
    if (!expectedDelta || typeof expectedDelta !== 'object') {
        return reject('expected_delta_required', 'expectedDelta must be an object');
    }
    if (!DELTA_KINDS.includes(expectedDelta.kind)) {
        return reject('expected_delta_invalid_kind',
            `expectedDelta.kind must be one of [${DELTA_KINDS.join(', ')}], got "${expectedDelta.kind}"`);
    }
    if (!SIGNER_MODES.includes(expectedDelta.signerMode)) {
        return reject('expected_delta_invalid_shape',
            `expectedDelta.signerMode must be one of [${SIGNER_MODES.join(', ')}], got "${expectedDelta.signerMode}"`);
    }

    const requireBurnerDebit = (d) => {
        if (!d || typeof d !== 'object') return 'burnerDebit must be object';
        if (!isNonEmptyBase58(d.account)) return 'burnerDebit.account must be a base58 pubkey';
        if (!validateMint(d.mint)) return 'burnerDebit.mint must be base58 mint or "native_sol"';
        if (!isBigintAtomicString(d.atomicAmount)) return 'burnerDebit.atomicAmount must be a non-negative integer string';
        return null;
    };

    // BAT-1735 (fee amendment v3): the running total of earlier submitted
    // attempts' network fees. It only TIGHTENS the fee ceiling (never the
    // simulation allowance), and is meaningful only on a burner-paid swap that
    // pays out native SOL; anywhere else it is a contract bug. The credit
    // account == burner binding needs the pubkey and lives in validateBurnerTx.
    if (expectedDelta.priorAttemptFeeLamports !== undefined) {
        if (!isBigintAtomicString(expectedDelta.priorAttemptFeeLamports)) {
            return reject('expected_delta_invalid_shape',
                'priorAttemptFeeLamports must be a non-negative integer string');
        }
        const _cm = expectedDelta.burnerCreditMin;
        if (expectedDelta.kind !== 'jupiter_swap_immediate'
            || expectedDelta.signerMode !== 'burner_only'
            || !_cm || typeof _cm !== 'object' || _cm.mint !== 'native_sol') {
            return reject('expected_delta_invalid_shape',
                'priorAttemptFeeLamports is only valid on a burner_only jupiter_swap_immediate that credits native SOL');
        }
    }

    switch (expectedDelta.kind) {
        case 'jupiter_swap_immediate': {
            const dErr = requireBurnerDebit(expectedDelta.burnerDebit);
            if (dErr) return reject('expected_delta_invalid_shape', dErr);
            const cm = expectedDelta.burnerCreditMin;
            if (!cm || typeof cm !== 'object') return reject('expected_delta_invalid_shape', 'burnerCreditMin required');
            if (!isNonEmptyBase58(cm.account)) return reject('expected_delta_invalid_shape', 'burnerCreditMin.account must be base58');
            if (!validateMint(cm.mint)) return reject('expected_delta_invalid_shape', 'burnerCreditMin.mint required');
            if (!isBigintAtomicString(cm.atomicAmount)) return reject('expected_delta_invalid_shape', 'burnerCreditMin.atomicAmount required');
            if (typeof expectedDelta.toleranceBps !== 'number' || expectedDelta.toleranceBps < 0) {
                return reject('expected_delta_invalid_shape', 'toleranceBps required (non-negative number)');
            }
            // C15 (BAT-1013-followup): toleranceBps boundary. 10000 bps =
            // 100% — anything above that is meaningless ("delta below
            // floor of zero"). The on-the-wire upper bound we accept is
            // 200 bps (2%); higher tolerances should route to main wallet
            // for human confirmation.
            if (expectedDelta.toleranceBps > 200) {
                return reject('expected_delta_invalid_shape',
                    `toleranceBps ${expectedDelta.toleranceBps} exceeds maximum 200 (2%); route to main wallet for human confirmation`);
            }
            // B1 (BAT-1013-followup): wSOL ATA exemption is OPTIONAL. When
            // declared, both `ata` and `destination` must be base58. The
            // drainer-walker accepts CloseAccount(target=ata, dest=destination)
            // as the documented Jupiter Ultra wSOL unwrap; any other
            // CloseAccount on a burner-owned account still fails closed.
            if (expectedDelta.wsolAtaExemption !== undefined && expectedDelta.wsolAtaExemption !== null) {
                const ex = expectedDelta.wsolAtaExemption;
                if (typeof ex !== 'object') {
                    return reject('expected_delta_invalid_shape', 'wsolAtaExemption must be an object');
                }
                if (!isNonEmptyBase58(ex.ata)) {
                    return reject('expected_delta_invalid_shape', 'wsolAtaExemption.ata must be a base58 pubkey');
                }
                if (!isNonEmptyBase58(ex.destination)) {
                    return reject('expected_delta_invalid_shape', 'wsolAtaExemption.destination must be a base58 pubkey');
                }
            }
            // BAT-1057 A1 (defense-in-depth — routing is a HINT, the policy is
            // the gate): when the burner DEBIT is a NON-cap asset, this is a
            // held-token → cap-asset CONVERSION. Independently enforce here that
            // (i) the credit IS a cap asset and (ii) a finite, in-bounds
            // conversionPriceImpactBps is declared — so a forged expectedDelta
            // (e.g. non-cap output, or no price-impact) is rejected even if
            // routing said burner. The credit-account==burner-destination check
            // needs the burner pubkey and lives in validateBurnerTx.
            if (!_isCapAssetMint(expectedDelta.burnerDebit.mint)) {
                if (!_isCapAssetMint(cm.mint)) {
                    return reject('expected_delta_invalid_shape',
                        'conversion swap (non-cap-asset input) must credit a cap asset (native_sol or USDC)');
                }
                // CodeRabbit #411: a conversion with ZERO guaranteed credit must
                // fail closed (defense-in-depth vs a forged/malformed delta that
                // would spend the held token with no minimum proceeds). The
                // generic shape check only requires a non-negative integer.
                let _cmAtomic;
                try { _cmAtomic = BigInt(cm.atomicAmount); } catch (_) { _cmAtomic = 0n; }
                if (_cmAtomic <= 0n) {
                    return reject('expected_delta_invalid_shape',
                        'conversion swap requires a positive burnerCreditMin.atomicAmount (non-zero guaranteed proceeds)');
                }
                const bps = expectedDelta.conversionPriceImpactBps;
                if (typeof bps !== 'number' || !isFinite(bps) || bps < 0) {
                    return reject('expected_delta_invalid_shape',
                        'conversion swap requires a finite non-negative conversionPriceImpactBps');
                }
                if (bps > CONVERSION_MAX_PRICE_IMPACT_BPS) {
                    return reject('expected_delta_invalid_shape',
                        `conversion price impact ${bps}bps exceeds max ${CONVERSION_MAX_PRICE_IMPACT_BPS}bps — route to main wallet`);
                }
            }
            return accept();
        }
        case 'jupiter_trigger_create_deposit':
        case 'jupiter_dca_create_deposit': {
            // BAT-1031 (Option A, Codex v1.2 sign-off 2026-06-09):
            // trust Jupiter for the deposit destination; validate only
            // burner-side state.
            //
            // Background — why depositVault was removed. The prior
            // implementation attempted to bind `depositVault.pubkey` to
            // Jupiter's `craft.inputTokenAccount` and assert
            // `postAI.splToken.owner === expectedTokenOwner` on the
            // destination. It was device-tested on the PROD BURNER
            // 2026-06-09 and STILL failed with `simulation_mint_mismatch`
            // because Jupiter's prod-burner response routes to an
            // Anchor PDA (data.length=372), not a classic 165-byte SPL
            // Token Account. The SPL decoder reads bytes [0..32] as
            // "mint" and produces a garbage pubkey that can never match
            // the declared USDC mint. That architecture was built against
            // a capture from the wrong wallet (the test wallet at
            // tests/jupiter-ultra/.env.test happens to return a real
            // SPL Token Account; prod burner does not).
            //
            // Option A: same trust class as `jupiter_swap_immediate` /
            // `jupiter_ultra` (shipped since BAT-582 with no
            // destination binding and no incidents). BAT-1031 protects
            // the declared `burnerDebit.account` by exact mint +
            // atomic-amount delta. It does NOT add general zero-delta
            // enforcement for `burnerOwnedAccounts` or sim-discovered
            // burner-owned ATAs in non-zero deposit flows; BAT-1027
            // owns that. Drainer walker is unchanged. No `simOwned`
            // propagation in BAT-1031.
            //
            // Residual risk = the declared atomic amount (bounded).
            // Burner SOL is protected by `wantsBurnerSolFloor` for SPL
            // inputs; native-SOL inputs use `sol_fee_headroom`.
            //
            // DCA-on-burner remains main-wallet-only via the existing
            // `dcaForceRouting` routing decision in tools/solana.js;
            // see tests/nodejs-project/solana-dca-routing.test.js for
            // the regression pin.
            // V1 trigger stays on BAT-1029 (main-wallet routing).
            const dErr = requireBurnerDebit(expectedDelta.burnerDebit);
            if (dErr) return reject('expected_delta_invalid_shape', dErr);
            return accept();
        }
        case 'solana_send': {
            const dErr = requireBurnerDebit(expectedDelta.burnerDebit);
            if (dErr) return reject('expected_delta_invalid_shape', dErr);
            const r = expectedDelta.recipient;
            if (!r || typeof r !== 'object') return reject('expected_delta_invalid_shape', 'recipient required');
            if (!isNonEmptyBase58(r.account)) return reject('expected_delta_invalid_shape', 'recipient.account required');
            if (!validateMint(r.mint)) return reject('expected_delta_invalid_shape', 'recipient.mint required');
            // BAT-1013 foundation patch: defense-in-depth self-send guard.
            // The solana_send tool handler now has its own self-send check
            // (clean error before any RPC call), but if a caller bypasses
            // the handler and builds expectedDelta directly with
            // burnerDebit.account === recipient.account, the burner-policy
            // gate must still reject. Without this, simulation would return
            // AccountLoadedTwice — a cryptic on-chain error.
            if (expectedDelta.burnerDebit.account === r.account) {
                return reject('expected_delta_invalid_shape',
                    'self-send rejected: burnerDebit.account equals recipient.account (same address)');
            }
            // C6 (BAT-1013-followup): Token-2022 send fail-closed until
            // per-mint transfer-fee validation lands. Without
            // tokenStandardConfig.transferFeeBps declared by the caller,
            // we cannot compute the expected recipient credit (transfer
            // fees skim a caller-mint-config-dependent slice). Hardcoded
            // 50% tolerance was a sanctioned drain window in v8.x; v1 of
            // BAT-1013-followup fails closed instead.
            if (expectedDelta.tokenStandard === 'token_2022') {
                const cfg = expectedDelta.tokenStandardConfig;
                if (!cfg || typeof cfg !== 'object'
                    || typeof cfg.transferFeeBps !== 'number'
                    || cfg.transferFeeBps < 0 || cfg.transferFeeBps > 10000) {
                    return reject('token_2022_send_unsupported',
                        'Token-2022 solana_send requires expectedDelta.tokenStandardConfig.transferFeeBps (0..10000). SeekerClaw cannot send Token-2022 tokens from any wallet yet.');
                }
            }
            return accept();
        }
        case 'agent_pay_x402': {
            const dErr = requireBurnerDebit(expectedDelta.burnerDebit);
            if (dErr) return reject('expected_delta_invalid_shape', dErr);
            const r = expectedDelta.recipient;
            if (!r || typeof r !== 'object') return reject('expected_delta_invalid_shape', 'recipient required');
            if (!isNonEmptyBase58(r.account)) return reject('expected_delta_invalid_shape', 'recipient.account required');
            if (!validateMint(r.mint)) return reject('expected_delta_invalid_shape', 'recipient.mint required');
            // BAT-1013 foundation patch: mirror the solana_send self-send
            // guard for x402. A facilitator-constructed tx with burnerDebit
            // == recipient would also produce AccountLoadedTwice on-chain.
            if (expectedDelta.burnerDebit.account === r.account) {
                return reject('expected_delta_invalid_shape',
                    'self-send rejected: burnerDebit.account equals recipient.account in agent_pay_x402');
            }
            if (expectedDelta.x402Version !== 1 && expectedDelta.x402Version !== 2) {
                return reject('expected_delta_invalid_shape', 'x402Version must be 1 or 2');
            }
            if (expectedDelta.x402Version === 2 && expectedDelta.signerMode !== 'cosigned') {
                return reject('expected_delta_invalid_shape', 'x402 v2 must use signerMode "cosigned"');
            }
            if (expectedDelta.signerMode === 'cosigned') {
                if (!Array.isArray(expectedDelta.feePayerAllowlist) || expectedDelta.feePayerAllowlist.length === 0) {
                    return reject('expected_delta_invalid_shape', 'cosigned mode requires non-empty feePayerAllowlist');
                }
                if (!Array.isArray(expectedDelta.cosignerAllowlist)) {
                    return reject('expected_delta_invalid_shape', 'cosigned mode requires cosignerAllowlist array');
                }
            }
            // C6 (BAT-1013-followup): same Token-2022 send guard as
            // solana_send. x402 v2 is a USDC-only flow today (legacy SPL),
            // but if a future facilitator advertises a Token-2022 payment
            // mint, the policy must fail closed.
            if (expectedDelta.tokenStandard === 'token_2022') {
                const cfg = expectedDelta.tokenStandardConfig;
                if (!cfg || typeof cfg !== 'object'
                    || typeof cfg.transferFeeBps !== 'number'
                    || cfg.transferFeeBps < 0 || cfg.transferFeeBps > 10000) {
                    return reject('token_2022_send_unsupported',
                        'Token-2022 agent_pay_x402 requires expectedDelta.tokenStandardConfig.transferFeeBps (0..10000).');
                }
            }
            return accept();
        }
        case 'zero_value_cancel':
        case 'zero_value_auth': {
            if (!Array.isArray(expectedDelta.allowedInstructionClasses)) {
                return reject('expected_delta_invalid_shape', 'allowedInstructionClasses must be an array');
            }
            return accept();
        }
        default:
            return reject('expected_delta_invalid_kind', `unhandled kind "${expectedDelta.kind}"`);
    }
}

// ─── Simulation helpers (v8.1 — accounts-config primary + auxiliary x-check) ──

/**
 * Resolve a base58 pubkey to its index in the combined account keys
 * (static + ALT.writable + ALT.readonly). Returns -1 if not found.
 * Used by the auxiliary pre/post-balance-array cross-check.
 */
function indexOfPubkey(combinedAccountKeys, pubkey) {
    for (let i = 0; i < combinedAccountKeys.length; i++) {
        if (combinedAccountKeys[i] === pubkey) return i;
    }
    return -1;
}

/**
 * Auxiliary path (Codex amendment #8.1 §2): if `value.preTokenBalances` and
 * `value.postTokenBalances` are present for a specific (combinedIndex, mint)
 * pair, compute the delta. Returns null when the entries are absent — the
 * primary accounts-config path is authoritative when auxiliary is missing.
 */
function auxiliaryTokenDelta(simValue, combinedIndex, mint) {
    if (!Array.isArray(simValue.preTokenBalances) && !Array.isArray(simValue.postTokenBalances)) {
        return null;
    }
    const findEntry = (arr) => {
        if (!Array.isArray(arr)) return null;
        for (const b of arr) {
            if (b && b.accountIndex === combinedIndex && b.mint === mint) return b;
        }
        return null;
    };
    const preE = findEntry(simValue.preTokenBalances);
    const postE = findEntry(simValue.postTokenBalances);
    if (!preE && !postE) return null;
    const getAmt = (e) => {
        if (!e || !e.uiTokenAmount || typeof e.uiTokenAmount.amount !== 'string') return 0n;
        try { return BigInt(e.uiTokenAmount.amount); } catch { return 0n; }
    };
    return getAmt(postE) - getAmt(preE);
}

/**
 * Auxiliary path for native SOL: `value.preBalances[i]` and `postBalances[i]`
 * are indexed by combined account keys. Returns null when arrays are absent
 * or the index is out of range.
 */
function auxiliarySolDelta(simValue, combinedIndex) {
    if (!Array.isArray(simValue.preBalances) || !Array.isArray(simValue.postBalances)) return null;
    if (combinedIndex < 0 || combinedIndex >= simValue.preBalances.length) return null;
    if (combinedIndex >= simValue.postBalances.length) return null;
    try {
        return BigInt(simValue.postBalances[combinedIndex]) - BigInt(simValue.preBalances[combinedIndex]);
    } catch {
        return null;
    }
}

// Network fee + ATA rent ceiling for "zero-value" cancel/auth shapes.
// Solana base fee is 5000 lamports per signature; ATA rent-exempt minimum
// is ~2_039_280 lamports (165 bytes). Allow generous headroom: 10 SOL-
// cents-equivalent (~0.01 SOL = 10_000_000 lamports) as the upper bound
// on what an autonomous zero-value tx is allowed to consume from the
// burner. Larger SOL delta on a "zero_value_*" shape indicates the agent
// is signing something other than the declared no-movement contract.
const ZERO_VALUE_SOL_HEADROOM_LAMPORTS = 10_000_000n;

// ─── BAT-1735: network fee written in the signed bytes ────────────────────
//
// On a burner swap that pays out native SOL, the burner is the fee payer AND
// the credit holder, so its SOL delta is the swap output minus the network fee.
// The credit check grants exactly that fee — derived ONLY from the bytes being
// signed, never from Jupiter's response fields — and the owner's ceiling bounds
// it (fee amendment v2 dc3d3313 + v3 ba857db1, Codex sign-off 58cb3073).
//
// fee = SIGNATURE_FEE_LAMPORTS × numRequiredSignatures
//     + ceil(cuPrice µlamports × cuLimit / 1_000_000)
// Priority is charged on the REQUESTED limit, so this is exactly what the burner
// can be charged. The 5000-lamport base is a current network assumption, not a
// value encoded in the bytes.
const SIGNATURE_FEE_LAMPORTS = 5000n;
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000n;
// Owner decision (Beka, 2026-12-15/18): refuse when the whole swap's network
// fee exceeds 10% of the guaranteed SOL output, or 0.01 SOL (the same absolute
// bound the burner's other SOL paths use).
const SWAP_FEE_MAX_SHARE_DIVISOR = 10n;
const SWAP_FEE_MAX_LAMPORTS = ZERO_VALUE_SOL_HEADROOM_LAMPORTS;

// ComputeBudget instruction tags → exact data length (tag byte included).
const _CB_SET_HEAP_FRAME = 1;            // RequestHeapFrame(u32)               — no fee effect
const _CB_SET_LIMIT = 2;                 // SetComputeUnitLimit(u32)
const _CB_SET_PRICE = 3;                 // SetComputeUnitPrice(u64 µlamports)
const _CB_SET_LOADED_DATA = 4;           // SetLoadedAccountsDataSizeLimit(u32) — no fee effect
const _CB_DATA_LEN = Object.freeze({ 1: 5, 2: 5, 3: 9, 4: 5 });

/**
 * Decode the network fee a parsed transaction can charge its fee payer.
 * Strict and fail-closed: anything it cannot price exactly is a
 * `simulation_delta_mismatch` (security) reject — including tag 0
 * (RequestUnitsDeprecated), an unknown tag, wrong-length data, a duplicate of
 * any instruction, a price without a limit (the runtime's default allowance is
 * per-instruction, not 200k), a limit above 1.4M (the runtime would clamp it;
 * the policy refuses it), any signature precompile, and any program index
 * outside the static keys (a program ID can never come from a lookup table).
 *
 * @param {{ staticAccountKeys: string[], numRequiredSignatures: number, instructions: Array<{programIdIdx:number,dataBytes:Buffer}> }} parsed
 * @returns {{ ok: true, feeLamports: bigint, signatureFeeLamports: bigint, priorityFeeLamports: bigint, cuLimit: bigint|null, cuPriceMicroLamports: bigint|null } | object} accept or reject
 */
function decodeComputeBudgetFee(parsed) {
    const bad = (why) => reject('simulation_delta_mismatch', `network fee could not be priced from the signed bytes: ${why}`);
    if (!parsed || !Array.isArray(parsed.staticAccountKeys) || !Array.isArray(parsed.instructions)
        || !Number.isInteger(parsed.numRequiredSignatures) || parsed.numRequiredSignatures < 1) {
        return bad('transaction shape unreadable');
    }
    const keys = parsed.staticAccountKeys;
    const seen = new Set();
    let cuLimit = null;
    let cuPrice = null;
    for (let i = 0; i < parsed.instructions.length; i++) {
        const ix = parsed.instructions[i];
        const idx = ix && ix.programIdIdx;
        if (!Number.isInteger(idx) || idx < 0 || idx >= keys.length) {
            return bad(`instruction[${i}] program index ${idx} is outside the static account keys`);
        }
        const program = keys[idx];
        if (PRECOMPILE_PROGRAM_IDS.includes(program)) {
            return bad(`instruction[${i}] calls signature precompile ${program}`);
        }
        if (program !== COMPUTE_BUDGET_PROGRAM_ID) continue;
        const data = ix.dataBytes;
        if (!Buffer.isBuffer(data) || data.length === 0) {
            return bad(`ComputeBudget instruction[${i}] has no data`);
        }
        const tag = data[0];
        const wantLen = _CB_DATA_LEN[tag];
        if (wantLen === undefined) {
            return bad(`ComputeBudget instruction[${i}] has ${tag === 0 ? 'deprecated tag 0 (RequestUnitsDeprecated)' : `unknown tag ${tag}`}`);
        }
        if (data.length !== wantLen) {
            return bad(`ComputeBudget instruction[${i}] tag ${tag} has ${data.length} data bytes, expected ${wantLen}`);
        }
        if (seen.has(tag)) {
            return bad(`duplicate ComputeBudget instruction tag ${tag}`);
        }
        seen.add(tag);
        if (tag === _CB_SET_LIMIT) cuLimit = BigInt(data.readUInt32LE(1));
        else if (tag === _CB_SET_PRICE) cuPrice = data.readBigUInt64LE(1);
        // _CB_SET_HEAP_FRAME / _CB_SET_LOADED_DATA: accepted, no fee effect.
    }
    if (cuPrice !== null && cuLimit === null) {
        return bad('a compute-unit price is set without an explicit compute-unit limit');
    }
    if (cuLimit !== null && cuLimit > MAX_COMPUTE_UNIT_LIMIT) {
        return bad(`compute-unit limit ${cuLimit} exceeds ${MAX_COMPUTE_UNIT_LIMIT}`);
    }
    const signatureFeeLamports = SIGNATURE_FEE_LAMPORTS * BigInt(parsed.numRequiredSignatures);
    const priorityFeeLamports = (cuPrice === null || cuPrice === 0n)
        ? 0n
        : (cuPrice * cuLimit + 999_999n) / 1_000_000n; // ceil
    return accept({
        feeLamports: signatureFeeLamports + priorityFeeLamports,
        signatureFeeLamports,
        priorityFeeLamports,
        cuLimit,
        cuPriceMicroLamports: cuPrice,
    });
}

// Lamports → a short SOL string for user-facing reasons (exact, no float).
function _lamportsToSolString(lamports) {
    const neg = lamports < 0n;
    const abs = neg ? -lamports : lamports;
    const whole = abs / 1_000_000_000n;
    const frac = (abs % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
    return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
}

/**
 * The owner's whole-swap fee ceiling (BAT-1735). `totalFee` = this attempt's
 * fee + every earlier submitted attempt's fee; `minOut` = this fresh order's
 * guaranteed SOL output. Returns null when within both limits, else the
 * `network_fee_too_high` reject — percentage breach first, absolute-only second.
 */
function checkSwapFeeCeiling(feeLamports, priorAttemptFeeLamports, minOutLamports) {
    const total = feeLamports + priorAttemptFeeLamports;
    const pctBreach = total * SWAP_FEE_MAX_SHARE_DIVISOR > minOutLamports;
    const absBreach = total > SWAP_FEE_MAX_LAMPORTS;
    if (!pctBreach && !absBreach) return null;
    const earlier = priorAttemptFeeLamports > 0n;
    const feeText = earlier
        ? `Jupiter's network fee for this attempt (${_lamportsToSolString(feeLamports)} SOL) plus the ${_lamportsToSolString(priorAttemptFeeLamports)} SOL already paid by an earlier attempt that failed on-chain comes to ${_lamportsToSolString(total)} SOL`
        : `Jupiter's network fee for this swap (${_lamportsToSolString(total)} SOL)`;
    const limitText = pctBreach
        ? `is more than 10% of the SOL you'd receive (${_lamportsToSolString(minOutLamports)} SOL guaranteed)`
        : `is above the 0.01 SOL fee limit`;
    const sentText = earlier ? 'This attempt wasn\'t sent.' : 'Nothing was sent.';
    return reject('network_fee_too_high',
        `${feeText}, which ${limitText}. ${sentText} Wait a minute and ask for a fresh quote; network fees are usually lower.`,
        {
            breach: pctBreach ? 'percent' : 'absolute',
            feeLamports: feeLamports.toString(),
            priorAttemptFeeLamports: priorAttemptFeeLamports.toString(),
            totalFeeLamports: total.toString(),
            minOutLamports: minOutLamports.toString(),
        });
}

// ─── Per-shape delta validators ────────────────────────────────────────────

function rejectDeltaMismatch(reason, ctx) {
    const detail = ctx ? ` (${JSON.stringify(ctx)})` : '';
    return reject('simulation_delta_mismatch', `${reason}${detail}`);
}

/**
 * Build the list of accounts whose delta we'll validate, with per-account
 * existence policy + expected delta semantics, given `expectedDelta`.
 *
 * Each entry:
 *   {
 *     address: base58,
 *     mint: <base58> | 'native_sol',
 *     role: 'debit' | 'credit' | 'recipient' | 'vault' | 'cancel-target' | 'burner-system',
 *     expectedDeltaAtomic: bigint (signed; negative = burner spends),
 *     existencePolicy: {
 *       mustExistBefore: boolean,  // pre=null → simulation_metadata_missing
 *       allowCreate: boolean,      // pre=null → post=exists is OK (ATA created in tx)
 *       allowClose: boolean,       // post=null is OK (cancel/close)
 *     },
 *     deltaTolerance: { mode: 'exact' | 'gte_min_minus_bps' | 'sol_fee_headroom' | 'zero_within_headroom' | 'nonneg', minRequired?: bigint, bps?: bigint },
 *   }
 *
 * Codex amendment #2: debit/source = mustExistBefore; recipient/output ATA
 * + deposit vault = allowCreate; cancel/close target = allowClose; any
 * undeclared null transition stays fail-closed.
 */
function buildAccountChecks(expectedDelta, burnerPubkey, feeAllowanceLamports) {
    const kind = expectedDelta.kind;
    // BAT-1735: the network fee decoded from the signed bytes. validateBurnerTx
    // passes it ONLY for a burner_only swap whose native-SOL credit lands on the
    // burner (the fee payer); it reaches that one check and nothing else.
    const feeAllowance = typeof feeAllowanceLamports === 'bigint' && feeAllowanceLamports > 0n
        ? feeAllowanceLamports : 0n;
    const checks = [];

    const debitTolerance = (mint) => mint === 'native_sol'
        ? { mode: 'sol_fee_headroom', headroom: ZERO_VALUE_SOL_HEADROOM_LAMPORTS }
        : { mode: 'exact' };

    if (kind === 'zero_value_auth' || kind === 'zero_value_cancel') {
        // Constrain the burner's native SOL delta (fee-budget tolerance)
        // AND every declared burner-owned SPL token account to zero delta.
        // Without the SPL constraint (Copilot PR #398 R7), a zero-value-
        // labeled tx could quietly move SPL tokens out of a burner-owned
        // token account — drainer-walk catches authority/approve/close
        // but a plain Transfer of tokens out would NOT be flagged.
        checks.push({
            address: burnerPubkey,
            mint: 'native_sol',
            role: 'burner-system',
            expectedDeltaAtomic: 0n,
            existencePolicy: { mustExistBefore: true, allowCreate: false, allowClose: false },
            deltaTolerance: { mode: 'zero_within_headroom', headroom: ZERO_VALUE_SOL_HEADROOM_LAMPORTS },
        });
        const ownedAccounts = Array.isArray(expectedDelta.burnerOwnedAccounts) ? expectedDelta.burnerOwnedAccounts : [];
        for (const acct of ownedAccounts) {
            if (acct === burnerPubkey) continue; // already covered by the SOL check above
            checks.push({
                address: acct,
                mint: SPL_MINT_AGNOSTIC, // see validateSimDelta — skips mint match, checks amount delta only
                role: 'burner-owned-spl',
                expectedDeltaAtomic: 0n,
                // zero_value_cancel allows account close as a documented
                // exception (see drainer-walk for kind === 'zero_value_cancel');
                // zero_value_auth does not.
                existencePolicy: {
                    mustExistBefore: true,
                    allowCreate: false,
                    allowClose: kind === 'zero_value_cancel',
                },
                deltaTolerance: { mode: 'exact' },
            });
        }
        return checks;
    }

    const debit = expectedDelta.burnerDebit;
    if (debit) {
        checks.push({
            address: debit.account,
            mint: debit.mint,
            role: 'debit',
            expectedDeltaAtomic: -BigInt(debit.atomicAmount),
            existencePolicy: { mustExistBefore: true, allowCreate: false, allowClose: false },
            deltaTolerance: debitTolerance(debit.mint),
        });
    }

    // C7 (BAT-1013-followup): when the burnerDebit is SPL (mint != native_sol),
    // the burner is still paying network fees + potential ATA-rent in SOL.
    // Without an explicit burner-SOL constraint, a tampered SPL-input swap
    // could quietly drain native SOL from the burner while passing the SPL
    // debit / credit checks. Add a "burnerSolFloor" check: native SOL delta
    // must be in [-ZERO_VALUE_SOL_HEADROOM_LAMPORTS, 0]. The burner can pay
    // fees + rent (negative delta up to headroom) but cannot lose more nor
    // gain SOL on an SPL-only flow (a SOL gain would indicate Jupiter or
    // the recipient was reimbursing — not the declared shape).
    //
    // Applied to all non-zero-value kinds that have an SPL burnerDebit AND
    // where the burner is NOT also the credit/recipient native_sol holder.
    // For native-SOL debit kinds the existing debit check already constrains
    // the burner native-SOL bound; skip the extra check.
    const splDebit = debit && debit.mint !== 'native_sol';
    const wantsBurnerSolFloor = splDebit && (
        kind === 'jupiter_swap_immediate'
        || kind === 'jupiter_trigger_create_deposit'
        || kind === 'jupiter_dca_create_deposit'
        || kind === 'solana_send'
        || kind === 'agent_pay_x402'
    );

    if (kind === 'jupiter_swap_immediate') {
        const credit = expectedDelta.burnerCreditMin;
        if (credit) {
            checks.push({
                address: credit.account,
                mint: credit.mint,
                role: 'credit',
                expectedDeltaAtomic: BigInt(credit.atomicAmount), // positive
                // burnerCreditMin's ATA may be created inside the swap tx
                // (Jupiter inserts CreateAssociatedTokenAccount when needed).
                existencePolicy: { mustExistBefore: false, allowCreate: true, allowClose: false },
                deltaTolerance: {
                    mode: 'gte_min_minus_bps',
                    minRequired: BigInt(credit.atomicAmount),
                    bps: BigInt(expectedDelta.toleranceBps || 0),
                    ...((credit.mint === 'native_sol' && credit.account === burnerPubkey && feeAllowance > 0n)
                        ? { feeAllowance } : {}),
                },
            });
        }
        // If burnerCreditMin is native_sol, the credit check already
        // covers the burner's native-SOL lower bound — don't double-add
        // a competing burnerSolFloor entry on the same address.
        const creditIsNativeSolOnBurner = credit && credit.mint === 'native_sol' && credit.account === burnerPubkey;
        if (wantsBurnerSolFloor && !creditIsNativeSolOnBurner) {
            checks.push({
                address: burnerPubkey,
                mint: 'native_sol',
                role: 'burner-system',
                expectedDeltaAtomic: 0n,
                existencePolicy: { mustExistBefore: true, allowCreate: false, allowClose: false },
                deltaTolerance: { mode: 'sol_fee_headroom', headroom: ZERO_VALUE_SOL_HEADROOM_LAMPORTS },
            });
        }
    } else if (kind === 'solana_send' || kind === 'agent_pay_x402') {
        const recipient = expectedDelta.recipient;
        if (recipient) {
            const expectedReceived = BigInt(debit.atomicAmount);
            // C6 (BAT-1013-followup): Token-2022 with caller-declared
            // tokenStandardConfig.transferFeeBps uses the exact declared
            // bps as tolerance ceiling. Without the declared config we'd
            // have rejected at validateExpectedDeltaShape (above) —
            // reaching this point means the caller has declared either
            // legacy SPL or Token-2022 with an explicit fee config.
            let tolerance;
            if (recipient.mint === 'native_sol') {
                // Native SOL transfer — exact (sender bears fee, not recipient).
                tolerance = { mode: 'exact' };
            } else if (expectedDelta.tokenStandard === 'token_2022') {
                const bps = BigInt(expectedDelta.tokenStandardConfig.transferFeeBps);
                tolerance = { mode: 'gte_min_minus_bps', minRequired: expectedReceived, bps };
            } else {
                tolerance = { mode: 'exact' };
            }
            checks.push({
                address: recipient.account,
                mint: recipient.mint,
                role: 'recipient',
                expectedDeltaAtomic: expectedReceived,
                // Recipient ATA may be created inside the transfer tx.
                existencePolicy: { mustExistBefore: false, allowCreate: true, allowClose: false },
                deltaTolerance: tolerance,
            });
        }
        if (wantsBurnerSolFloor) {
            checks.push({
                address: burnerPubkey,
                mint: 'native_sol',
                role: 'burner-system',
                expectedDeltaAtomic: 0n,
                existencePolicy: { mustExistBefore: true, allowCreate: false, allowClose: false },
                deltaTolerance: { mode: 'sol_fee_headroom', headroom: ZERO_VALUE_SOL_HEADROOM_LAMPORTS },
            });
        }
    } else if (kind === 'jupiter_trigger_create_deposit' || kind === 'jupiter_dca_create_deposit') {
        // BAT-1031 (Option A): trust Jupiter for the deposit destination.
        // No vault check is pushed — `burnerDebit` is already encoded
        // upstream in the `if (expectedDelta.burnerDebit) { ... }` block
        // earlier in this function and provides the exact mint +
        // atomic-amount enforcement on the declared burner-source ATA.
        //
        // The previous vault-check push asserted
        // `postAI.splToken.owner === expectedTokenOwner` against the
        // depositVault account. That check rejected on the prod burner
        // because Jupiter's actual destination is an Anchor PDA
        // (data.length=372), not a classic SPL Token Account. See the
        // explainer in validateExpectedDeltaShape's
        // `jupiter_trigger_create_deposit` case for the full background.
        //
        // C7 (BAT-1013-followup, preserved): SPL-input deposits must
        // constrain the burner's native-SOL delta the same way
        // SPL-input swaps do — the burner pays network fees + potential
        // ATA rent in SOL, and without the floor a tampered deposit
        // could quietly drain SOL.
        if (wantsBurnerSolFloor) {
            checks.push({
                address: burnerPubkey,
                mint: 'native_sol',
                role: 'burner-system',
                expectedDeltaAtomic: 0n,
                existencePolicy: { mustExistBefore: true, allowCreate: false, allowClose: false },
                deltaTolerance: { mode: 'sol_fee_headroom', headroom: ZERO_VALUE_SOL_HEADROOM_LAMPORTS },
            });
        }
    }

    return checks;
}

/**
 * Apply tolerance band to compare observed vs expected delta. Returns:
 *   null if within tolerance, OR { reason, ctx } reject info if out-of-band.
 */
function applyTolerance(observedDelta, expectedDelta, deltaTolerance, mint) {
    const { mode } = deltaTolerance;
    if (mode === 'exact') {
        if (observedDelta !== expectedDelta) {
            return {
                reason: `delta does not match exactly (mint=${mint})`,
                ctx: { expected: expectedDelta.toString(), observed: observedDelta.toString() },
            };
        }
        return null;
    }
    if (mode === 'sol_fee_headroom') {
        // observed should be in [expected - headroom, expected] — burner can
        // pay UP TO `headroom` more (network fees + rent) but NEVER less.
        const headroom = deltaTolerance.headroom;
        if (observedDelta > expectedDelta) {
            return {
                reason: 'burner spent less SOL than declared (delta higher than expected)',
                ctx: { expected: expectedDelta.toString(), observed: observedDelta.toString() },
            };
        }
        if (observedDelta < expectedDelta - headroom) {
            return {
                reason: 'burner spent more SOL than declared + fee headroom',
                ctx: { expected: expectedDelta.toString(), observed: observedDelta.toString(), headroom: headroom.toString() },
            };
        }
        return null;
    }
    if (mode === 'gte_min_minus_bps') {
        const { minRequired, bps } = deltaTolerance;
        // BAT-1735: a burner SOL-output swap's credit is net of the network fee
        // the burner pays; feeAllowance is exactly that fee (signed bytes only).
        const feeAllowance = typeof deltaTolerance.feeAllowance === 'bigint' ? deltaTolerance.feeAllowance : 0n;
        const floor = (minRequired * (10000n - bps)) / 10000n - feeAllowance;
        if (observedDelta < floor) {
            return {
                reason: `delta ${observedDelta} below floor ${floor} (min=${minRequired}, bps=${bps}${feeAllowance > 0n ? `, feeAllowance=${feeAllowance}` : ''})`,
                ctx: {
                    minRequired: minRequired.toString(), floor: floor.toString(), observed: observedDelta.toString(), bps: bps.toString(),
                    ...(feeAllowance > 0n ? { feeAllowance: feeAllowance.toString() } : {}),
                },
            };
        }
        return null;
    }
    if (mode === 'zero_within_headroom') {
        const headroom = deltaTolerance.headroom;
        // observed should be in [-headroom, +headroom] — net zero ± fees.
        if (observedDelta < -headroom) {
            return {
                reason: 'burner drained more than zero-value headroom',
                ctx: { observed: observedDelta.toString(), headroom: headroom.toString() },
            };
        }
        return null;
    }
    if (mode === 'nonneg') {
        if (observedDelta < 0n) {
            return { reason: 'expected non-negative delta', ctx: { observed: observedDelta.toString() } };
        }
        return null;
    }
    return { reason: `unknown tolerance mode "${mode}"`, ctx: {} };
}

/**
 * Validate burner balance changes from a dual-source simulation against the
 * caller's declared `expectedDelta`. Per Codex amendment #8.1:
 *   - PRIMARY: accounts-config + getMultipleAccounts pre-snapshot.
 *     `sim.value.accounts[i]` (post-state, base64-decoded) + `preSnapshot[i]`
 *     (pre-state, also base64-decoded via spl-token-layout helpers).
 *     Address order is the order declared in `requestedAddresses`.
 *   - AUXILIARY: `sim.value.preTokenBalances` / `postTokenBalances` /
 *     `preBalances` / `postBalances`. Cross-check ONLY when present;
 *     disagreement → simulation_delta_mismatch (security-class).
 *
 * Per-account existence policy (Codex amendment #2) applied at primary
 * resolution time: undeclared null transition fails closed.
 *
 * @param {object} sim                  - { value: {...} } shape from simulateTransaction
 * @param {Array<object|null>} preSnapshot - getMultipleAccounts response array, same order as requestedAddresses
 * @param {string[]} requestedAddresses - addresses passed in accounts.config.addresses
 * @param {string[]} combinedAccountKeys - static + loadedAddresses (for aux index lookup)
 * @param {string} burnerPubkey
 * @param {object} expectedDelta
 * @param {bigint} [feeAllowanceLamports] - BAT-1735: network fee decoded from the
 *        signed bytes; applied only to a burner_only native-SOL credit on the burner
 * @returns {{ ok: boolean, error?: string, reason?: string, class?: string }}
 */
function validateSimDelta(sim, preSnapshot, requestedAddresses, combinedAccountKeys, burnerPubkey, expectedDelta, feeAllowanceLamports) {
    const checks = buildAccountChecks(expectedDelta, burnerPubkey, feeAllowanceLamports);
    const simValue = sim && sim.value;
    if (!simValue) {
        return reject('simulation_failed', 'sim.value missing from simulator response');
    }
    const postAccounts = Array.isArray(simValue.accounts) ? simValue.accounts : null;

    for (const check of checks) {
        // ── Resolve primary pre + post ──
        const reqIdx = requestedAddresses.indexOf(check.address);
        if (reqIdx < 0) {
            return reject('simulation_metadata_missing',
                `address ${check.address} (role=${check.role}) was not requested in accounts.config — caller bug`);
        }
        if (!postAccounts || postAccounts.length <= reqIdx) {
            return reject('simulation_metadata_missing',
                `value.accounts[${reqIdx}] missing for ${check.address} (role=${check.role})`);
        }
        const preAI = readAccountInfo(preSnapshot[reqIdx]);
        const postAI = readAccountInfo(postAccounts[reqIdx]);

        // ── Existence-policy gate (Codex amendment #2) ──
        if (!preAI.exists && !check.existencePolicy.allowCreate && check.existencePolicy.mustExistBefore) {
            return reject('simulation_metadata_missing',
                `pre-snapshot for ${check.address} (role=${check.role}) is null and mustExistBefore=true`);
        }
        if (!postAI.exists && !check.existencePolicy.allowClose) {
            return reject('simulation_delta_mismatch',
                `post-state for ${check.address} (role=${check.role}) is null but allowClose=false — unexpected account closure`);
        }
        if (!preAI.exists && postAI.exists && !check.existencePolicy.allowCreate && !check.existencePolicy.mustExistBefore) {
            return reject('simulation_delta_mismatch',
                `account ${check.address} (role=${check.role}) was created in tx but neither allowCreate nor mustExistBefore declared`);
        }

        // ── Compute primary delta ──
        let primaryDelta;
        if (check.mint === 'native_sol') {
            primaryDelta = lamportsDelta(preAI, postAI).delta;
        } else {
            // SPL token: both pre and post must decode as SPL Token accounts
            // WHEN THEY EXIST. R-next-7 fix: previously the path silently
            // accepted accounts that existed but couldn't be decoded as SPL
            // Token (splToken undefined) — e.g. a Token-2022 account with
            // extensions our decoder doesn't recognize. tokenDelta() would
            // then return a zero/create/close result that doesn't reflect
            // reality, letting an attacker craft a state change we can't see.
            // Fail closed: when account exists but isn't SPL-decodable, we
            // cannot verify the delta — reject as simulation_metadata_missing
            // (availability class) so the agent can offer MWA fallback.
            // This guard runs even for SPL_MINT_AGNOSTIC checks because the
            // amount-delta computation itself needs splToken.amountAtomic.
            if (preAI.exists && !preAI.splToken) {
                return reject('simulation_metadata_missing',
                    `pre ${check.address} (role=${check.role}) exists but is not decodable as SPL Token (declared mint: ${check.mint})`);
            }
            if (postAI.exists && !postAI.splToken) {
                return reject('simulation_metadata_missing',
                    `post ${check.address} (role=${check.role}) exists but is not decodable as SPL Token (declared mint: ${check.mint})`);
            }
            // If pre is missing data but post has it (allowCreate), pre side
            // contributes 0 to the delta — this is fine because pre.exists=false
            // is a legitimate ATA-creation case caught by the existence-policy
            // gate above, not a decode failure.
            const td = tokenDelta(preAI, postAI);
            primaryDelta = td.delta;
            // Optional sanity: declared mint should match the decoded mint
            // (when both sides have splToken metadata). The SPL_MINT_AGNOSTIC
            // sentinel skips this check (used by zero_value kinds where the
            // caller only cares that the amount delta is zero regardless of
            // which mint the burner-owned account holds).
            if (check.mint !== SPL_MINT_AGNOSTIC) {
                if (preAI.exists && preAI.splToken && preAI.splToken.mint !== check.mint) {
                    return reject('simulation_mint_mismatch',
                        `pre ${check.address} mint ${preAI.splToken.mint} != declared ${check.mint}`);
                }
                if (postAI.exists && postAI.splToken && postAI.splToken.mint !== check.mint) {
                    return reject('simulation_mint_mismatch',
                        `post ${check.address} mint ${postAI.splToken.mint} != declared ${check.mint}`);
                }
            }
        }
        // ── Apply tolerance ──
        const toleranceErr = applyTolerance(primaryDelta, check.expectedDeltaAtomic, check.deltaTolerance, check.mint);
        if (toleranceErr) {
            return rejectDeltaMismatch(`primary delta out of band for ${check.address} (role=${check.role}): ${toleranceErr.reason}`, toleranceErr.ctx);
        }

        // ── Auxiliary cross-check (Codex amendment #6: OPTIONAL when present) ──
        const combinedIdx = indexOfPubkey(combinedAccountKeys, check.address);
        let auxDelta = null;
        if (combinedIdx >= 0) {
            if (check.mint === 'native_sol') {
                auxDelta = auxiliarySolDelta(simValue, combinedIdx);
            } else {
                auxDelta = auxiliaryTokenDelta(simValue, combinedIdx, check.mint);
            }
        }
        if (auxDelta !== null && auxDelta !== primaryDelta) {
            return rejectDeltaMismatch(
                `primary vs auxiliary delta disagreement for ${check.address} (role=${check.role})`,
                {
                    primary: primaryDelta.toString(),
                    auxiliary: auxDelta.toString(),
                    mint: check.mint,
                }
            );
        }
    }

    return accept();
}

// ─── BAT-1027: two-pass complete-state per-account loss invariant ──────────
//
// Closes the residual drain vector that the declared-account delta checks
// (validateSimDelta) and the opcode walk do not cover: a burner-owned SPL
// token account that is NOT the declared permitted debit losing balance across
// the tx — whether referenced by a static index the caller never declared, or
// resolved late via an Address Lookup Table.
//
// WHY TWO PASSES. The production simulator (`_lazyDefaultSimulator`) only
// returns post-state for the addresses the policy requested up front (pass 1),
// and the complete writable-account set is not known until pass 1 resolves
// `loadedAddresses`. Pass 2 re-simulates requesting post-state for EVERY
// writable account (static-writable ∪ ALT-writable). Writable-only is provably
// complete for token loss: the Solana runtime forbids mutating a readonly
// account, including through CPI, so a readonly account can never lose balance.

// Conservative fail-closed ceiling on the candidate (writable) address count.
// Covers every current Jupiter / trigger / DCA / send / x402 flow with wide
// margin; anything larger fails closed rather than fanning out an unbounded
// getMultipleAccounts on the autonomous-signing hot path.
const MAX_CANDIDATE_ADDRESSES = 128;

// Build the candidate set = every WRITABLE account key (static-writable ∪
// ALT-writable). Static writability is derived from the parsed message header
// per the canonical Solana layout (Codex pin #2):
//   - signed writable:   indices [0, numRequiredSignatures - numReadonlySigned)
//   - unsigned writable:  indices [numRequiredSignatures,
//                                  staticAccountKeys.length - numReadonlyUnsigned)
// All header counts/ranges are validated BEFORE slicing; a malformed
// combination fails closed as `policy_parse_uncertainty` rather than producing
// a truncated/garbage candidate set. Returns `{ candidateSet }` or `{ err }`.
function buildCandidateSet(parsed, writableALT) {
    const nSig = parsed.numRequiredSignatures;
    const nroSigned = parsed.numReadonlySigned;
    const nroUnsigned = parsed.numReadonlyUnsigned;
    const staticKeys = Array.isArray(parsed.staticAccountKeys) ? parsed.staticAccountKeys : null;
    const staticLen = staticKeys ? staticKeys.length : -1;

    if (!Number.isInteger(nSig) || !Number.isInteger(nroSigned) || !Number.isInteger(nroUnsigned)
        || staticLen < 0
        || nSig < 0 || nroSigned < 0 || nroUnsigned < 0
        || nroSigned > nSig                       // readonly-signed cannot exceed signers
        || nSig > staticLen                       // signers cannot exceed static keys
        || (nSig + nroUnsigned) > staticLen) {    // unsigned-readonly tail must fit
        return { err: reject('policy_parse_uncertainty',
            `malformed tx header for candidate-set derivation: numRequiredSignatures=${nSig}, numReadonlySigned=${nroSigned}, numReadonlyUnsigned=${nroUnsigned}, staticKeys=${staticLen}`) };
    }

    const candidate = new Set();
    for (let i = 0; i < nSig - nroSigned; i++) {                 // signed writable
        if (isNonEmptyBase58(staticKeys[i])) candidate.add(staticKeys[i]);
    }
    for (let i = nSig; i < staticLen - nroUnsigned; i++) {       // unsigned writable
        if (isNonEmptyBase58(staticKeys[i])) candidate.add(staticKeys[i]);
    }
    for (const k of writableALT) {                              // ALT-resolved writable
        if (isNonEmptyBase58(k)) candidate.add(k);
    }

    if (candidate.size > MAX_CANDIDATE_ADDRESSES) {
        return { err: reject('simulation_metadata_missing',
            `candidate writable-account count ${candidate.size} exceeds MAX ${MAX_CANDIDATE_ADDRESSES} — failing closed (BAT-1027 conservative V1 ceiling)`) };
    }
    return { candidateSet: [...candidate] };
}

// Exact equality of two `loadedAddresses` objects (writable + readonly arrays,
// same order). ALT resolution MUST be identical between pass 1 and pass 2; any
// drift means the two passes saw different lookup-table contents and the loss
// comparison would be meaningless — fail closed.
function loadedAddressesEqual(a, b) {
    const aw = Array.isArray(a && a.writable) ? a.writable : [];
    const ar = Array.isArray(a && a.readonly) ? a.readonly : [];
    const bw = Array.isArray(b && b.writable) ? b.writable : [];
    const br = Array.isArray(b && b.readonly) ? b.readonly : [];
    if (aw.length !== bw.length || ar.length !== br.length) return false;
    for (let i = 0; i < aw.length; i++) if (aw[i] !== bw[i]) return false;
    for (let i = 0; i < ar.length; i++) if (ar[i] !== br[i]) return false;
    return true;
}

/**
 * BAT-1027 — run the per-account loss invariant over the complete writable set.
 *
 * Accept iff, for every candidate account that decodes as an SPL token account
 * owned by the burner AND is not already validated by `validateSimDelta`
 * (declared checks) or the declared wSOL transient exemption:
 *   netDelta = post.amount - pre.amount  >=  0
 * Any undeclared negative delta → reject('drainer_undeclared_burner_ata').
 *
 * Skipped for zero_value kinds — those already enroll every declared
 * burner-owned account with an exact-zero check (buildAccountChecks) and gate
 * SPL Transfer / Burn / Close through the drainer walk, so the residual
 * undeclared-drain vector this invariant targets does not apply there (and a
 * legitimate cancel-flow account closure would otherwise look like a loss).
 *
 * LIMITATION: this invariant catches token BALANCE loss. A pure SetAuthority /
 * Approve on an undeclared burner-owned ATA (one not in burnerOwnedAccounts, so
 * not in the drainer-walk ownedUnion) with NO immediate balance change is not
 * caught here (netDelta 0). Callers must declare every burner-owned ATA in
 * burnerOwnedAccounts to get drainer-walk SetAuthority/Approve protection; this
 * is a pre-existing ownedUnion property, not introduced or worsened by BAT-1027.
 *
 * @returns {Promise<{ ok: boolean, error?, reason?, class? }>}
 */
async function validatePerAccountLoss(ctx) {
    const {
        parsed, writableALT, requestedAddresses, preSnapshot, sim,
        pass1PinnedRpcUrl, pass1Loaded, burnerPubkey, expectedDelta,
        checks, simulator, txBase64,
    } = ctx;

    if (expectedDelta.kind === 'zero_value_auth' || expectedDelta.kind === 'zero_value_cancel') {
        return accept();
    }

    // 1. Candidate set = all writable keys (static-writable ∪ ALT-writable).
    const built = buildCandidateSet(parsed, writableALT);
    if (built.err) return built.err;
    const candidateSet = built.candidateSet;
    if (candidateSet.length === 0) return accept();

    // 2. Accounts validateSimDelta already owns (declared checks) + the
    //    declared wSOL transient exemption are validated elsewhere with their
    //    proper per-kind tolerances; the loss invariant only scans the rest.
    //    NOTE: declaredAddresses is intentionally built ONLY from
    //    buildAccountChecks() entries, NOT from expectedDelta.burnerOwnedAccounts.
    //    Only burnerDebit.account is a permitted negative delta — an account a
    //    caller lists in burnerOwnedAccounts (for drainer-walk ownership) is
    //    still subject to this loss invariant unless it is also the declared
    //    debit. wsolAtaExemption.ata was already pinned to the burner's
    //    canonical wSOL ATA in validateBurnerTx step 1b, so it cannot be an
    //    arbitrary attacker-chosen account here.
    const declaredAddresses = new Set(checks.map(c => c.address));
    if (expectedDelta.kind === 'jupiter_swap_immediate'
        && expectedDelta.wsolAtaExemption && isNonEmptyBase58(expectedDelta.wsolAtaExemption.ata)) {
        // Kind-gated to jupiter_swap_immediate to match the drainer-walk
        // CloseAccount exemption — a stray wsolAtaExemption on a non-swap
        // payload cannot silently carve an account out of the loss scan.
        declaredAddresses.add(expectedDelta.wsolAtaExemption.ata);
    }

    // 3. Resolve pre/post for every candidate. Skip pass 2 ONLY when every
    //    candidate is already covered by pass 1 (candidateSet ⊆
    //    requestedAddresses). The naive "skip when no ALT" is unsafe: a
    //    static-writable burner ATA the caller never declared is absent from
    //    pass 1's requested set, so non-zero burner flows almost always pay
    //    pass 2.
    const reqIndex = new Map();
    for (let i = 0; i < requestedAddresses.length; i++) {
        if (!reqIndex.has(requestedAddresses[i])) reqIndex.set(requestedAddresses[i], i);
    }
    const needPass2 = candidateSet.some(a => !reqIndex.has(a));

    let preArr, postArr;
    if (!needPass2) {
        const post1 = (sim && sim.value && Array.isArray(sim.value.accounts)) ? sim.value.accounts : null;
        if (!post1) return reject('simulation_metadata_missing', 'BAT-1027 pass-1 sim.value.accounts missing for candidate loss scan');
        preArr = candidateSet.map(a => preSnapshot[reqIndex.get(a)]);
        postArr = candidateSet.map(a => post1[reqIndex.get(a)]);
    } else {
        // Pass 2 required. Pinned RPC is MANDATORY (Codex pin #1): a security
        // comparison across two passes must not resolve against different
        // backings. A missing pinnedRpcUrl (URL accessor unavailable) fails
        // closed rather than running an unpinned second pass.
        if (typeof pass1PinnedRpcUrl !== 'string' || !pass1PinnedRpcUrl) {
            return reject('simulation_failed',
                'BAT-1027 second pass requires a pinned RPC URL from pass 1, but none was provided (URL accessor unavailable) — failing closed rather than running an unpinned second pass');
        }
        let pass2;
        try {
            pass2 = await simulator(txBase64, { addresses: candidateSet, pinnedRpcUrl: pass1PinnedRpcUrl });
        } catch (e) {
            return reject('simulation_failed', `BAT-1027 second pass simulation threw: ${e && e.message ? e.message : String(e)}`);
        }
        if (!pass2 || typeof pass2 !== 'object' || !pass2.sim || typeof pass2.sim !== 'object'
            || !pass2.sim.value || typeof pass2.sim.value !== 'object') {
            return reject('simulation_failed', 'BAT-1027 second pass returned no sim.value object');
        }
        if (pass2.sim.value.err !== null && pass2.sim.value.err !== undefined) {
            // Decode consistently with pass 1 (formatSimulationErrorReason):
            // human-readable program + error + a logs tail, not raw JSON.
            const p2l = pass2.sim.value.loadedAddresses || {};
            const p2w = Array.isArray(p2l.writable) ? p2l.writable.filter(isNonEmptyBase58) : [];
            const p2r = Array.isArray(p2l.readonly) ? p2l.readonly.filter(isNonEmptyBase58) : [];
            const p2Combined = [...parsed.staticAccountKeys, ...p2w, ...p2r];
            return reject('simulation_returned_error', formatSimulationErrorReason(pass2.sim.value, parsed, p2Combined));
        }
        const pass2Pre = Array.isArray(pass2.preSnapshot) ? pass2.preSnapshot : null;
        const pass2Post = Array.isArray(pass2.sim.value.accounts) ? pass2.sim.value.accounts : null;
        if (!pass2Pre || pass2Pre.length !== candidateSet.length) {
            return reject('simulation_metadata_missing', `BAT-1027 second pass preSnapshot length ${pass2Pre ? pass2Pre.length : 'null'} != candidate count ${candidateSet.length}`);
        }
        if (!pass2Post || pass2Post.length !== candidateSet.length) {
            return reject('simulation_metadata_missing', `BAT-1027 second pass value.accounts length ${pass2Post ? pass2Post.length : 'null'} != candidate count ${candidateSet.length}`);
        }
        const p2Loaded = pass2.sim.value.loadedAddresses || {};
        const p2Filtered = {
            writable: Array.isArray(p2Loaded.writable) ? p2Loaded.writable.filter(isNonEmptyBase58) : [],
            readonly: Array.isArray(p2Loaded.readonly) ? p2Loaded.readonly.filter(isNonEmptyBase58) : [],
        };
        if (!loadedAddressesEqual(pass1Loaded, p2Filtered)) {
            return reject('simulation_metadata_missing', 'BAT-1027 loadedAddresses drifted between pass 1 and pass 2 — ALT resolution inconsistent');
        }
        preArr = pass2Pre;
        postArr = pass2Post;
    }

    // 4. Per-account loss check.
    for (let i = 0; i < candidateSet.length; i++) {
        const addr = candidateSet[i];
        if (declaredAddresses.has(addr)) continue;   // owned by validateSimDelta / wSOL exemption
        // null = legitimately absent account; undefined = the simulator
        // returned a short/holey array (metadata gap). Fail closed on undefined.
        if (postArr[i] === undefined || preArr[i] === undefined) {
            return reject('simulation_metadata_missing', `BAT-1027 candidate ${addr} has undefined pre/post state — metadata gap`);
        }
        const preAI = readAccountInfo(preArr[i]);
        const postAI = readAccountInfo(postArr[i]);
        // Only an account actually program-owned by the SPL Token / Token-2022
        // runtime can hold a token balance. Without this gate a non-token
        // Anchor PDA (e.g. a 372-byte Jupiter Trigger order PDA) whose raw
        // bytes happen to embed the burner pubkey at data offset 32 would be
        // misread as a burner-owned token account, and a decreasing numeric
        // field at offset 64 would fire a FALSE-POSITIVE drainer_undeclared_
        // burner_ata — permanently halting a legitimate non-zero flow. The
        // on-chain program owner is authoritative; the embedded data `owner`
        // alone is not.
        const isSplProgramOwned = preAI.programOwner === TOKEN_PROGRAM_ID
            || preAI.programOwner === TOKEN_2022_PROGRAM_ID
            || postAI.programOwner === TOKEN_PROGRAM_ID
            || postAI.programOwner === TOKEN_2022_PROGRAM_ID;
        if (!isSplProgramOwned) continue;                  // not a token account at all
        const burnerOwnsPre = preAI.exists && preAI.splToken && preAI.splToken.owner === burnerPubkey;
        const burnerOwnsPost = postAI.exists && postAI.splToken && postAI.splToken.owner === burnerPubkey;
        if (!burnerOwnsPre && !burnerOwnsPost) continue;   // not a burner-owned token account
        const { delta } = tokenDelta(preAI, postAI);
        if (delta < 0n) {
            return reject('drainer_undeclared_burner_ata',
                `burner-owned SPL account ${addr} lost ${(-delta).toString()} atomic units across the tx but is not the declared permitted debit `
                + `(expectedDelta.kind=${expectedDelta.kind}) — undeclared burner-ATA drain; refusing to sign`);
        }
    }

    return accept();
}

// ─── Public entry point ───────────────────────────────────────────────────

/**
 * Validate an autonomous burner tx against the per-tool expectedDelta
 * contract. Returns a structured `{ ok, error?, reason?, class? }`
 * object — callers (`BurnerSigner.signTransaction()` and
 * `signAndSend()`) MUST NOT call the bridge if `ok === false`.
 *
 * SIMULATOR INTERFACE (v8.1, Codex amendment #1 + dual-source contract):
 *   The simulator is an async fn:
 *     `simulator(txBase64, { addresses }) → { sim, preSnapshot, slot }`
 *   - `addresses`: array of base58 pubkeys the policy declares interest in
 *     (built from `expectedDelta` via `buildAccountChecks` + burnerPubkey +
 *     burnerOwnedAccounts).
 *   - Returns:
 *     - `sim`: result of `solanaRpc('simulateTransaction', [tx, { sigVerify:
 *       false, replaceRecentBlockhash: true, encoding: 'base64',
 *       innerInstructions: true, accounts: { addresses, encoding: 'base64' } }])`.
 *       Shape: `{ value: { err, logs, loadedAddresses, accounts, ... } }`
 *       Optional auxiliary fields: `value.preTokenBalances` /
 *       `value.postTokenBalances` / `value.preBalances` / `value.postBalances`.
 *     - `preSnapshot`: array of `accountInfo|null`, same order as `addresses`,
 *       fetched via `getMultipleAccounts(addresses, { encoding: 'base64',
 *       commitment: 'processed' })` IMMEDIATELY before `simulateTransaction`.
 *     - `slot` (optional, for diagnostics).
 *   - The simulator MUST use the same RPC URL/source AND the same commitment
 *     for both calls (Codex amendment #8.1 §3).
 *
 * @param {string} txBase64
 * @param {object} expectedDelta - caller-declared per-tx contract.
 * @param {object} options
 * @param {string} options.burnerPubkey - REQUIRED.
 * @param {Function} [options.simulator] - REQUIRED in production. See above.
 * @param {boolean} [options.allowStructuralOnly] - When true AND no simulator
 *   is provided, returns `{ ok: true, structuralOnly: true }` after the
 *   structural + signer + drainer checks. Defaults to `false`. In production
 *   (`BurnerSigner`) this option is hard-disabled — unit tests opt in.
 * @returns {Promise<{ ok: boolean, error?: string, reason?: string,
 *   class?: 'security'|'availability'|'contract_gap',
 *   programs?: string[], structuralOnly?: boolean, simulated?: boolean }>}
 *
 *   `programs` contains the resolved program-ID base58 strings for each
 *   instruction's programIdIdx (one entry per instruction). Mirrors the
 *   shape of solana.js verifySwapTransaction's `programs` field for
 *   forensic-log compatibility. Copilot PR #398 R15: previously contained
 *   raw programIdIdx integers (misleading — they're positional indices,
 *   not program identities).
 */
async function validateBurnerTx(txBase64, expectedDelta, options) {
    options = options || {};

    // (A3) Burner pubkey must be supplied. Caller (`BurnerSigner`) fetches
    // from `/burner/status`.
    if (!isNonEmptyBase58(options.burnerPubkey)) {
        return reject('payer_missing', 'options.burnerPubkey is required and must be a base58 pubkey');
    }

    // ── 1. expectedDelta shape ──
    const deltaCheck = validateExpectedDeltaShape(expectedDelta);
    if (!deltaCheck.ok) return deltaCheck;

    // ── 1b. wSOL exemption must be the burner's CANONICAL wSOL ATA ──
    //      (BAT-1027 adversarial-review hardening) A declared wsolAtaExemption
    //      exempts its `ata` from the per-account loss invariant AND the
    //      drainer-walk CloseAccount gate. If a caller (or a future tool bug)
    //      put an arbitrary burner-owned SPL ATA here, that account could be
    //      drained without any reject firing (Transfer is not drainer-gated for
    //      non-zero kinds, and the loss scan would skip it). Pin it to the
    //      address actually derived from the burner + native mint; anything
    //      else is a contract bug and fails closed. Gated to
    //      jupiter_swap_immediate — the only kind where wsolAtaExemption is
    //      meaningful (matches the drainer-walk CloseAccount exemption); on any
    //      other kind a stray exemption is ignored (not verified, not exempted).
    if (expectedDelta.kind === 'jupiter_swap_immediate'
        && expectedDelta.wsolAtaExemption && isNonEmptyBase58(expectedDelta.wsolAtaExemption.ata)) {
        let expectedWsolAta = null;
        try {
            // eslint-disable-next-line global-require
            expectedWsolAta = require('./ata').deriveAtaBase58(options.burnerPubkey, NATIVE_MINT_BASE58);
        } catch (e) {
            return reject('policy_parse_uncertainty',
                `could not derive canonical wSOL ATA to validate wsolAtaExemption: ${e && e.message ? e.message : String(e)}`);
        }
        if (expectedWsolAta !== expectedDelta.wsolAtaExemption.ata) {
            return reject('expected_delta_invalid_shape',
                `wsolAtaExemption.ata ${expectedDelta.wsolAtaExemption.ata} is not the burner's canonical wSOL ATA (${expectedWsolAta}) — refusing to exempt an arbitrary account from the loss invariant`);
        }
    }

    // ── 1c. BAT-1057 A1: conversion credit MUST land in the burner's OWN
    //      destination. The shape check already enforced (non-cap debit →
    //      cap-asset credit + bounded conversionPriceImpactBps); here we bind the
    //      credit ACCOUNT to the burner (needs the pubkey), so a forged
    //      expectedDelta can't declare an attacker's account as the "burner
    //      credit". native_sol → the burner pubkey itself; USDC → the burner's
    //      canonical USDC ATA. Routing is a hint; this is the gate.
    if (expectedDelta.kind === 'jupiter_swap_immediate'
        && !_isCapAssetMint(expectedDelta.burnerDebit.mint)) {
        const cm = expectedDelta.burnerCreditMin;
        let expectedCreditAccount;
        if (cm.mint === 'native_sol') {
            expectedCreditAccount = options.burnerPubkey;
        } else {
            try {
                // eslint-disable-next-line global-require
                expectedCreditAccount = require('./ata').deriveAtaBase58(options.burnerPubkey, cm.mint);
            } catch (e) {
                return reject('policy_parse_uncertainty',
                    `could not derive burner credit ATA for conversion: ${e && e.message ? e.message : String(e)}`);
            }
        }
        if (cm.account !== expectedCreditAccount) {
            return reject('expected_delta_invalid_shape',
                `conversion credit account ${cm.account} is not the burner's own ${cm.mint === 'native_sol' ? 'pubkey' : 'USDC ATA'} (${expectedCreditAccount}) — refusing to credit a non-burner account`);
        }
    }

    // ── 2. Parse tx ──
    let parsed;
    try {
        parsed = parseTransaction(txBase64);
    } catch (e) {
        if (e instanceof TxParseError) {
            return reject('tx_unparseable', e.message);
        }
        return reject('policy_parse_uncertainty', `unexpected parse error: ${e.message}`);
    }

    // ── 3. Signer mode ──
    const signerCheck = validateSignerMode(parsed, options.burnerPubkey, expectedDelta);
    if (!signerCheck.ok) return signerCheck;

    // ── 3b. BAT-1735: network fee on a burner-paid SOL-output swap ──
    //      Only after step 3 has verified burner_only (fee payer == burner, sole
    //      signer) AND the native-SOL credit lands on the burner itself. The fee
    //      is decoded from THESE bytes; caller metadata never sets the allowance.
    //      priorAttemptFeeLamports (earlier submitted attempts) only tightens the
    //      ceiling in step 14.
    const _cmFee = expectedDelta.kind === 'jupiter_swap_immediate' ? expectedDelta.burnerCreditMin : null;
    const feeRuleApplies = !!_cmFee
        && expectedDelta.signerMode === 'burner_only'
        && _cmFee.mint === 'native_sol'
        && _cmFee.account === options.burnerPubkey;
    if (expectedDelta.priorAttemptFeeLamports !== undefined && !feeRuleApplies) {
        return reject('expected_delta_invalid_shape',
            'priorAttemptFeeLamports is only valid when the native-SOL credit lands on the burner itself');
    }
    let networkFee = null;
    if (feeRuleApplies) {
        networkFee = decodeComputeBudgetFee(parsed);
        if (!networkFee.ok) return networkFee;
    }

    // ── 4. Drainer opcodes (static-key only; ALT-resolved instructions
    //       are re-walked after simulation with combined keys) ──
    const declaredOwned = Array.isArray(expectedDelta.burnerOwnedAccounts)
        ? expectedDelta.burnerOwnedAccounts.filter(isNonEmptyBase58)
        : [];
    const drainerCheck = validateDrainerOpcodes(parsed, declaredOwned, expectedDelta, options.burnerPubkey);
    if (!drainerCheck.ok) return drainerCheck;

    // ── 5. Structural-only short-circuit (test mode only) ──
    if (typeof options.simulator !== 'function') {
        if (options.allowStructuralOnly === true) {
            // Copilot PR #398 R15: resolve programIdIdx → base58 string so
            // programs[] contains program identities (matching solana.js
            // verifySwapTransaction shape) instead of opaque positional
            // indices. The structural-only path uses staticAccountKeys
            // (ALT-resolved keys aren't available without simulation).
            return accept({
                structuralOnly: true,
                programs: parsed.instructions.map(i =>
                    parsed.staticAccountKeys[i.programIdIdx] || `idx:${i.programIdIdx}`),
            });
        }
        // Production default: missing simulator is fail-closed (Codex amendment
        // #8.1 §7 — no structural-only production path).
        return reject('simulation_failed', 'simulator is required (allowStructuralOnly=false in production)');
    }

    // ── 6. Build requested-addresses list (Codex amendment #8.1 §1) ──
    //     The simulator MUST request post-state for every address whose
    //     delta we'll validate. Order is the order we'll index into
    //     sim.value.accounts[] and preSnapshot[].
    const checks = buildAccountChecks(expectedDelta, options.burnerPubkey);
    const addressSet = new Set();
    for (const c of checks) addressSet.add(c.address);
    // Also include declared burner-owned accounts so the simulation-derived
    // ownership detection (step 9 below) can use the preSnapshot owner field.
    for (const a of declaredOwned) addressSet.add(a);
    const requestedAddresses = [...addressSet];

    // ── 7. Simulation (v8.1 dual-source) ──
    let simResult;
    try {
        simResult = await options.simulator(txBase64, { addresses: requestedAddresses });
    } catch (e) {
        return reject('simulation_failed', e && e.message ? e.message : String(e));
    }
    if (!simResult || typeof simResult !== 'object') {
        return reject('simulation_failed', 'simulator returned non-object result');
    }
    const sim = simResult.sim;
    const preSnapshot = Array.isArray(simResult.preSnapshot) ? simResult.preSnapshot : null;
    if (!sim || typeof sim !== 'object' || !sim.value || typeof sim.value !== 'object') {
        return reject('simulation_failed', 'simulator returned no sim.value object');
    }
    if (!preSnapshot || preSnapshot.length !== requestedAddresses.length) {
        return reject('simulation_metadata_missing',
            `preSnapshot missing or wrong length (expected ${requestedAddresses.length}, got ${preSnapshot ? preSnapshot.length : 'null'})`);
    }
    if (sim.value.err !== null && sim.value.err !== undefined) {
        // BAT-1024: decode err.InstructionError[idx,{Custom:M}] + append
        // sim.value.logs[] tail so the agent / user see actionable diagnostics
        // instead of raw `{"InstructionError":[3,{"Custom":1}]}` JSON.
        // combinedAccountKeys is built a few lines below; recompute the
        // minimal version here so we can name the failing program. ALT
        // entries may be missing (we don't have loadedAddresses yet) — the
        // decoder gracefully falls back to static keys.
        const _loadedHint = sim.value.loadedAddresses || {};
        const _altWritable = Array.isArray(_loadedHint.writable) ? _loadedHint.writable.filter(isNonEmptyBase58) : [];
        const _altReadonly = Array.isArray(_loadedHint.readonly) ? _loadedHint.readonly.filter(isNonEmptyBase58) : [];
        const _combinedHint = [...parsed.staticAccountKeys, ..._altWritable, ..._altReadonly];
        const reason = formatSimulationErrorReason(sim.value, parsed, _combinedHint);
        return reject('simulation_returned_error', reason);
    }

    // ── 8. Build combined account keys (static + loadedAddresses) ──
    const loaded = sim.value.loadedAddresses || {};
    const writableALT = Array.isArray(loaded.writable) ? loaded.writable.filter(isNonEmptyBase58) : [];
    const readonlyALT = Array.isArray(loaded.readonly) ? loaded.readonly.filter(isNonEmptyBase58) : [];
    const combinedAccountKeys = [
        ...parsed.staticAccountKeys,
        ...writableALT,
        ...readonlyALT,
    ];

    // ── 9. ALT resolution check (Codex amendment #2) ──
    for (let i = 0; i < parsed.instructions.length; i++) {
        const idx = parsed.instructions[i].programIdIdx;
        if (idx >= combinedAccountKeys.length) {
            return reject('alt_unresolved',
                `instruction[${i}] programIdIdx ${idx} not resolved via static (${parsed.staticAccountKeys.length}) + loadedAddresses (${writableALT.length + readonlyALT.length})`);
        }
    }

    // ── 10. Simulation-derived burner-owned set (Codex amendment #4) ──
    //      Layer 2 ownership: preSnapshot SPL token accounts whose
    //      decoded `owner` == burnerPubkey, plus auxiliary
    //      preTokenBalances/postTokenBalances when present.
    const simOwned = new Set();
    simOwned.add(options.burnerPubkey);
    // From preSnapshot (primary)
    for (let i = 0; i < preSnapshot.length; i++) {
        const ai = readAccountInfo(preSnapshot[i]);
        if (ai.exists && ai.splToken && ai.splToken.owner === options.burnerPubkey) {
            simOwned.add(requestedAddresses[i]);
        }
    }
    // From auxiliary pre/post token balance arrays (when present)
    const addOwnedFromBalances = (balances) => {
        if (!Array.isArray(balances)) return;
        for (const b of balances) {
            if (!b || b.owner !== options.burnerPubkey) continue;
            if (!Number.isInteger(b.accountIndex)) continue;
            if (b.accountIndex >= 0 && b.accountIndex < combinedAccountKeys.length) {
                simOwned.add(combinedAccountKeys[b.accountIndex]);
            }
        }
    };
    addOwnedFromBalances(sim.value.preTokenBalances);
    addOwnedFromBalances(sim.value.postTokenBalances);

    // ── 11. Drainer re-walk with combined keys + full ownership union ──
    const ownedUnion = [...new Set([...declaredOwned, ...simOwned])];
    const combinedParsed = {
        staticAccountKeys: combinedAccountKeys,
        numRequiredSignatures: parsed.numRequiredSignatures,
        instructions: parsed.instructions,
    };
    const drainerCheck2 = validateDrainerOpcodes(combinedParsed, ownedUnion, expectedDelta, options.burnerPubkey);
    if (!drainerCheck2.ok) return drainerCheck2;

    // ── 12. Per-shape delta validation (v8.1 dual-source) ──
    const deltaResult = validateSimDelta(sim, preSnapshot, requestedAddresses, combinedAccountKeys, options.burnerPubkey, expectedDelta,
        networkFee ? networkFee.feeLamports : 0n);
    if (!deltaResult.ok) return deltaResult;

    // ── 13. BAT-1027: two-pass complete-state per-account loss invariant ──
    //      Closes the residual undeclared / ALT-resolved burner-ATA drain
    //      vector that the declared-account delta checks (step 12) and the
    //      opcode walk do not cover. Runs a second, candidate-set simulation
    //      (pinned to pass-1's RPC) when any writable account was not already
    //      requested in pass 1. No-op for zero_value kinds (already covered by
    //      the drainer-walk Transfer gating + per-account zero checks).
    let lossResult;
    try {
        lossResult = await validatePerAccountLoss({
            parsed,
            writableALT,
            requestedAddresses,
            preSnapshot,
            sim,
            pass1PinnedRpcUrl: simResult.pinnedRpcUrl,
            // Filtered to match the keys that actually feed the candidate set
            // (writableALT/readonlyALT are isNonEmptyBase58-filtered above), so
            // the pass-1↔pass-2 drift compare and the candidate set operate on
            // the same view of loadedAddresses.
            pass1Loaded: { writable: writableALT, readonly: readonlyALT },
            burnerPubkey: options.burnerPubkey,
            expectedDelta,
            checks,
            simulator: options.simulator,
            txBase64,
        });
    } catch (e) {
        // A throw here must NOT escape as an unstructured exception — dispatch
        // would surface it as a class-less 'sign_failed', losing the security
        // classification of a genuine reject. Fail closed as availability.
        return reject('simulation_failed', `BAT-1027 per-account loss check threw: ${e && e.message ? e.message : String(e)}`);
    }
    if (!lossResult.ok) return lossResult;

    // ── 14. BAT-1735: whole-swap network-fee ceiling (owner decision) ──
    //      LAST, after every security check above, so a transaction that is
    //      both tampered and expensive is still reported as security class.
    //      Availability class, but no main-wallet fallback (same fee there).
    if (networkFee) {
        const prior = expectedDelta.priorAttemptFeeLamports !== undefined
            ? BigInt(expectedDelta.priorAttemptFeeLamports) : 0n;
        const ceiling = checkSwapFeeCeiling(networkFee.feeLamports, prior, BigInt(_cmFee.atomicAmount));
        if (ceiling) return ceiling;
    }

    // Copilot PR #398 R15: resolve programIdIdx → base58 string using the
    // ALT-resolved combinedAccountKeys (which includes loadedAddresses from
    // the simulation response). Matches verifySwapTransaction's shape;
    // forensic logs now show actual program identities, not opaque indices.
    return accept({
        simulated: true,
        programs: parsed.instructions.map(i =>
            combinedAccountKeys[i.programIdIdx] || `idx:${i.programIdIdx}`),
        ...(networkFee ? { networkFeeLamports: networkFee.feeLamports.toString() } : {}),
    });
}

module.exports = {
    REJECT_CODES,
    REJECT_CLASS,
    DELTA_KINDS,
    SIGNER_MODES,
    validateBurnerTx,
    // Internal helpers exported for testing only.
    _validateSignerMode: validateSignerMode,
    _validateDrainerOpcodes: validateDrainerOpcodes,
    _validateExpectedDeltaShape: validateExpectedDeltaShape,
    _validateSimDelta: validateSimDelta,
    _validatePerAccountLoss: validatePerAccountLoss,   // BAT-1027 two-pass loss invariant
    _buildCandidateSet: buildCandidateSet,             // BAT-1027 candidate (writable) set
    _buildAccountChecks: buildAccountChecks,
    _applyTolerance: applyTolerance,
    _indexOfPubkey: indexOfPubkey,
    // BAT-1024 decoder helpers (test surface)
    _decodeCustomError: decodeCustomError,
    _programNameOf: programNameOf,
    _summarizeSimulationLogs: summarizeSimulationLogs,
    _formatSimulationErrorReason: formatSimulationErrorReason,
    _PROGRAM_ERROR_TABLES: PROGRAM_ERROR_TABLES,
    // BAT-1735 fee amendment
    decodeComputeBudgetFee,
    _checkSwapFeeCeiling: checkSwapFeeCeiling,
    _lamportsToSolString,
    SWAP_FEE_MAX_LAMPORTS,
};
