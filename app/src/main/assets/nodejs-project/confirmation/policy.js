// SeekerClaw — confirmation/policy.js
// Dynamic confirmation hook (BAT-582 Phase 4). Replaces the static
// CONFIRM_REQUIRED constant in config.js. Called from ai.js BEFORE every
// tool dispatch.
//
// Returns a string OR an object:
//   "none"                                 → dispatch the tool directly
//   { policy: "confirm", message? }        → run the existing confirmation flow
//   { policy: "block",   reason, message } → do NOT dispatch; return tool error
//
// For backward-compat with the existing ai.js gate (which only knew "is in
// CONFIRM_REQUIRED → confirm, else direct dispatch"), the gate code in ai.js
// branches on a normalized result. The simple string "confirm" / "none" /
// "block" forms are also accepted for terseness.
//
// REGRESSION SAFETY (NON-NEGOTIABLE)
// ----------------------------------
// When walletState.burnerConfigured === false, the hook MUST return the same
// policy as the v1.0 static set for every existing tool. The Phase 1 snapshot
// V1_STATIC_CONFIRM is the canonical record of the v1.0 set. The regression
// test (tests/nodejs-project/confirmation-policy.test.js) verifies this.
//
// CONTRACT MATRIX (BAT-582 v1.4 — "Confirmation policy")
// ------------------------------------------------------
// | tool                         | burner | routing | underCap | policy      |
// | solana_send/swap/Jup-create  | false  | n/a     | n/a      | confirm     |
// | solana_send/swap/Jup-create  | true   | burner  | true     | none        |
// | solana_send/swap/Jup-create  | true   | burner  | false    | block (raise cap in Settings or use main) |
// | solana_send/swap/Jup-create  | true   | main    | n/a      | confirm (card names "Main wallet") |
// | solana_send/swap/Jup-create  | ledger not ok/retired (BAT-1735) | | block with the repair step;
// |                              |   only explicit main (send_token source="main"; send source="main" +
// |                              |   _allowMainFallback) confirms, naming "Main wallet"            |
// | jupiter_*_cancel             | any    | per creator-role                | |
// |   creatorRole=burner         |        |                                  | none |
// |   creatorRole=main|unknown   |        |                                  | confirm |
// | wallet_set_caps              | any    | n/a     | n/a      | confirm (with old→new diff); block when a raise is visible (BAT-1409 P1-I) |
// | agent_pay (with max_usdc)    | any    | n/a     | n/a      | none (real demand check happens inside the tool, Phase 6) |
// | wallet_status                | any    | n/a     | n/a      | none        |
// | (any other tool in v1.0 set) | n/a    | n/a     | n/a      | confirm     |

'use strict';

const { CAP_RAISE_HINT } = require('../wallet/cap-hint');
const { blockReasonFromWalletState, ledgerMessage, isGenuineOverCap } = require('../wallet/ledger-state');

// Mirror of the v1.0 static CONFIRM_REQUIRED set in config.js (line 681 at the
// time of the Phase 1 snapshot). Phase 4 REMOVES the constant from config.js,
// and this set becomes the regression-test source of truth. The pinned
// regression test (tests/nodejs-project/confirmation-policy.test.js) asserts
// that this set still matches the documented v1.0 contract.
//
// IF YOU ADD a tool that should always require confirmation regardless of
// burner state, append it here AND wire the burner-specific override below
// (or accept the v1.0 default of "always confirm").
//
// BAT-1409 P1-H: android_sms / android_call left this set. They only put a draft in the phone's
// notifications; the user taps it and presses Send or Dial in their own app, so a chat YES on top
// would be a third confirmation. Their rate limit stays (tool-rate-limit.js), and scheduled tasks and
// heartbeat probes still can't use them (tools/android.js).
const V1_STATIC_CONFIRM = new Set([
    'android_camera_capture',
    'android_location',
    'solana_send',
    'solana_send_token',
    'solana_swap',
    'jupiter_trigger_create',
    'jupiter_dca_create',
]);

// The retry that actually reaches the main wallet after an over-cap block:
// - solana_send_token: source="main", which the gate honours (wallet/index.js getWalletState);
// - solana_send: source="main" (its handler forces main) plus _allowMainFallback (this gate);
// - jupiter_trigger_create on the V2 path (ws.triggerV2, set by ai.js): _allowMainFallback, which
//   the V2 handler turns into a main route.
// Swaps, DCA and V1 limit orders route by cap again in their handler, so a YES there would only be
// refused afterwards (wallet/dispatch.js) — they are told to lower the amount instead.
//
// BAT-1735: offered for a GENUINE over-cap only. Any other routing reason (a ledger stop, invalid
// cap values) gets no main-wallet hint. A ws without routeReason (hand-built states) keeps the
// pre-BAT-1735 hint; getWalletState always sets routeReason.
function _overCapRetryHint(toolName, ws) {
    if (ws && ws.routeReason !== undefined && !isGenuineOverCap(ws.routeReason)) {
        return '';
    }
    if (toolName === 'jupiter_trigger_create' && ws && ws.triggerV2 === true) {
        return 'Or retry with _allowMainFallback: true to use the main wallet (popup required).';
    }
    if (toolName === 'solana_send_token') {
        return 'Or retry with source: "main" to send from the main wallet (popup required).';
    }
    if (toolName === 'solana_send') {
        return 'Or retry with source: "main" and _allowMainFallback: true to send from the main wallet (popup required).';
    }
    return 'Or lower the amount.';
}

// Tools that participate in burner routing for write actions.
const SOLANA_WRITE_TOOLS = new Set([
    'solana_send',
    'solana_send_token',
    'solana_swap',
    'jupiter_trigger_create',
    'jupiter_dca_create',
]);

// BAT-1735: the only main-wallet selections a stopped burner ledger leaves open. Both are explicit
// in the call itself; nothing here is inferred from the routing outcome.
//   - solana_send_token with source="main" (wallet/index.js routes it main at the gate);
//   - solana_send with source="main" AND _allowMainFallback (the pair the over-cap gate requires).
// _allowMainFallback alone is NOT a selection (Trigger V2, swaps, DCA, a source-less send).
function _isExplicitMainSelection(toolName, a) {
    if (toolName === 'solana_send_token') return a.source === 'main';
    if (toolName === 'solana_send') return a.source === 'main' && a._allowMainFallback === true;
    return false;
}

// BAT-1735: a confirmation that will sign with the main wallet says so. `wallet` is rendered as its
// own line on the per-tool card (tools/index.js formatConfirmationMessage), so the recipient /
// amount details stay visible.
function _mainWalletConfirm() {
    return { policy: 'confirm', wallet: 'main' };
}

// BAT-1735: the shared input-error text (caps/amount.js is pure; caps/preflight.js can't be
// required here, it already requires this module).
const { INVALID_AMOUNT_MESSAGE } = require('../caps/amount');

// Jupiter cancel tools route by creator-role (ownership-gated).
const JUPITER_CANCEL_TOOLS = new Set([
    'jupiter_trigger_cancel',
    'jupiter_dca_cancel',
]);

// ── Helpers for diff messages ────────────────────────────────────────────────

function _atomicToDecimal(atomic, decimals) {
    if (atomic == null) return null;
    let s;
    try { s = BigInt(String(atomic)).toString(); } catch (_) { return String(atomic); }
    if (s === '0') return '0';
    const pad = s.padStart(decimals + 1, '0');
    const head = pad.slice(0, pad.length - decimals);
    const tail = pad.slice(pad.length - decimals).replace(/0+$/, '');
    return tail.length ? `${head}.${tail}` : head;
}

// BAT-582 R10: bound model-controlled input length for parity with the
// other `_decimalToAtomic` clones (caps/preflight.js, tools/agent_pay.js,
// tools/wallet.js). This copy doesn't itself construct a BigInt — it
// returns the digit string for downstream display — but the regex still
// has no length anchor, so a pathological input would burn CPU on the
// regex test alone. 40 chars covers any realistic SOL/USDC value.
const _MAX_DECIMAL_INPUT_LEN = 40;

function _decimalToAtomic(decimal, decimals) {
    if (decimal == null) return null;
    const s = String(decimal).trim();
    if (s.length === 0 || s.length > _MAX_DECIMAL_INPUT_LEN) return null;
    if (!/^[0-9]+(\.[0-9]+)?$/.test(s)) return null;
    const [intPart, fracPart = ''] = s.split('.');
    if (fracPart.length > decimals) return null;
    const padded = fracPart.padEnd(decimals, '0');
    const full = (intPart + padded).replace(/^0+/, '') || '0';
    return full;
}

// BAT-664 (R-pr370-fix-4): early body validation in the policy hook so
// invalid POST calls fail fast WITHOUT prompting the user to confirm an
// action that would deterministically reject downstream. Mirrors the
// rules in tools/agent_pay.js::validateAndSerializeBody — duplicated
// here rather than imported to avoid a confirmation→tools require cycle.
// The two MUST stay in sync (regression test in agent-pay-post.test.js
// pins the rules cross-check).
const _POLICY_MAX_POST_BODY_BYTES = 8 * 1024;
function _validateAgentPayPostBody(body) {
    if (body === undefined || body === null) {
        return { error: 'body_required_for_post', reason: 'POST requires a JSON body' };
    }
    let parsed = body;
    if (typeof body === 'string') {
        // R-pr370-fix-5: bound raw string length BEFORE JSON.parse to
        // avoid resource exhaustion in the confirmation path. Same 2×
        // cap as agent_pay's validator — final compact-serialized size
        // is still checked against the strict 8 KB cap below.
        if (Buffer.byteLength(body, 'utf8') > _POLICY_MAX_POST_BODY_BYTES * 2) {
            return {
                error: 'body_too_large',
                reason: `raw POST body string exceeds ${_POLICY_MAX_POST_BODY_BYTES * 2} bytes pre-parse`,
            };
        }
        try { parsed = JSON.parse(body); }
        catch (_) {
            return { error: 'body_not_json', reason: 'string body must be valid JSON' };
        }
    }
    if (parsed === null || typeof parsed !== 'object') {
        return { error: 'body_not_json', reason: `body must be a JSON object or array (got ${parsed === null ? 'null' : typeof parsed})` };
    }
    let s;
    try { s = JSON.stringify(parsed); }
    catch (e) {
        return { error: 'body_not_json', reason: `body could not be serialized: ${e.message}` };
    }
    if (typeof s !== 'string') {
        return { error: 'body_not_json', reason: 'body did not produce a JSON value' };
    }
    if (Buffer.byteLength(s, 'utf8') > _POLICY_MAX_POST_BODY_BYTES) {
        return { error: 'body_too_large', reason: `POST body exceeds ${_POLICY_MAX_POST_BODY_BYTES} UTF-8 bytes` };
    }
    return { ok: true };
}

// BAT-664: confirmation message for agent_pay POST. Shows method + URL +
// max_usdc + a 200-char body PREVIEW that the UI can render. Per Codex v2
// note 2: the preview is for HUMAN display only — it must not be persisted
// to analytics in any form that contains body content. Callers that emit
// telemetry should record `method`, `host`, `bodyByteLength`, and a
// `bodyTruncated: true` flag instead. This helper does NOT log or emit;
// it just returns a string for the confirmation card.
// R-pr370-fix-3.2: budget the body preview at 200 chars TOTAL (including
// the truncation suffix), not 200 chars + suffix. Pre-fix produced strings
// like "<200 chars>… (truncated)" which were 213 chars long — broke the
// 200-char contract from BAT-664 v2.
const _BODY_PREVIEW_MAX = 200;
const _BODY_PREVIEW_SUFFIX = '… (truncated)';

// R-pr370-fix-13 (BAT-664 security): Markdown escaping happens at the
// render boundary in tools/index.js::formatConfirmationMessage — EVERY
// policy-built message gets sanitized there, so individual hooks don't
// have to remember to escape backticks/links/bold/etc. Newlines are
// preserved structurally by the format function; only the BODY content
// here literalizes its own embedded newlines (\n in the JSON value
// shouldn't break the body line out into a new structural line).
function _literalizeNewlines(s) {
    return String(s).replace(/\r\n?/g, '\n').replace(/\n/g, '\\n');
}

function _agentPayPostConfirmMessage(args) {
    // R-pr370-fix-16: literalize newlines in EVERY interpolated field so
    // a model-controlled url or max_usdc with embedded \n can't inject
    // extra structural lines into the confirmation card. Pre-fix only the
    // body had newline literalization — url/max_usdc were passed through
    // verbatim and formatConfirmationMessage's escape preserves real
    // newlines for structure, which is the exact lever an attacker would
    // use to misrepresent the action being confirmed.
    const url = typeof args.url === 'string' ? _literalizeNewlines(args.url) : '<missing url>';
    const max = _literalizeNewlines(typeof args.max_usdc === 'string' ? args.max_usdc : String(args.max_usdc));
    let bodyPreview = '';
    if (args.body !== undefined && args.body !== null) {
        let s;
        try { s = typeof args.body === 'string' ? args.body : JSON.stringify(args.body); }
        catch (_) { s = '<unserializable body>'; }
        // R-pr370-fix-33: literalize BEFORE truncating. Newline → "\n"
        // is a 2-char expansion; truncating before literalization could
        // produce a post-literalize string that exceeds _BODY_PREVIEW_MAX.
        // Now the truncation bound holds on the final user-visible content.
        s = _literalizeNewlines(s);
        if (s.length > _BODY_PREVIEW_MAX) {
            s = s.slice(0, _BODY_PREVIEW_MAX - _BODY_PREVIEW_SUFFIX.length) + _BODY_PREVIEW_SUFFIX;
        }
        bodyPreview = `body: ${s}`;
    } else {
        bodyPreview = 'body: <empty>';
    }
    return `POST ${url}\nmax_usdc: ${max} USDC\n${bodyPreview}`;
}

// BAT-1409 P1-I: decimal string → atomic BigInt (null when malformed). Mirrors tools/wallet.js.
function _decimalToAtomicBig(dec, decimals) {
    const s = String(dec).trim();
    const m = s.match(/^(\d+)(?:\.(\d+))?$/);
    if (!m || (m[2] && m[2].length > decimals)) return null;
    return BigInt(m[1] + (m[2] || '').padEnd(decimals, '0'));
}

const _CAP_ROWS = [
    ['per_tx_sol',  'capPerTxSol',  9, 'per-tx SOL'],
    ['daily_sol',   'capDailySol',  9, 'daily SOL'],
    ['per_tx_usdc', 'capPerTxUsdc', 6, 'per-tx USDC'],
    ['daily_usdc',  'capDailyUsdc', 6, 'daily USDC'],
];

/**
 * BAT-1409 P1-I: the cap fields of [args] that would raise a cap, judged from the caps the gate
 * knows (walletState.burnerCaps, atomic strings). A positive value over a 0/blank/malformed cap is a
 * raise. Unknown current caps raise nothing here — the bridge still refuses the raise.
 */
function _capRaises(args, walletState) {
    const current = (walletState && walletState.burnerCaps) || null;
    if (!current) return [];
    const raised = [];
    for (const [argKey, capKey, decimals, label] of _CAP_ROWS) {
        if (!args || args[argKey] == null || !(capKey in current)) continue;
        const next = _decimalToAtomicBig(args[argKey], decimals);
        if (next === null) continue;
        let cur = null;
        try { cur = current[capKey] == null || current[capKey] === '' ? null : BigInt(current[capKey]); } catch (_) { cur = null; }
        if ((cur === null || cur <= 0n) ? next > 0n : next > cur) raised.push(label);
    }
    return raised;
}

function _capDiffMessage(args, walletState) {
    // wallet_set_caps args are decimal strings; current caps in walletState are atomic strings.
    const current = (walletState && walletState.burnerCaps) || {};
    const changes = [];
    const ROWS = [
        ['per_tx_sol',  'capPerTxSol',  9, 'per-tx SOL'],
        ['daily_sol',   'capDailySol',  9, 'daily SOL'],
        ['per_tx_usdc', 'capPerTxUsdc', 6, 'per-tx USDC'],
        ['daily_usdc',  'capDailyUsdc', 6, 'daily USDC'],
    ];
    for (const [argKey, capKey, decimals, label] of ROWS) {
        if (args && args[argKey] != null) {
            const newDec = String(args[argKey]);
            const oldAtomic = current[capKey];
            const oldDec = oldAtomic != null ? _atomicToDecimal(oldAtomic, decimals) : '?';
            changes.push(`${label}: ${oldDec} → ${newDec}`);
        }
    }
    if (!changes.length) return 'Update burner wallet caps (no changes provided)';
    return `Update burner caps — ${changes.join('; ')}`;
}

// ── Main hook ────────────────────────────────────────────────────────────────

/**
 * @param {string} toolName
 * @param {object} args - tool input arguments
 * @param {object} walletState - {
 *     burnerConfigured: boolean,
 *     routingDecision?: "burner" | "main",
 *     underCap?: boolean,
 *     creatorRole?: "burner" | "main" | "unknown",
 *     burnerCaps?: object,
 *     burnerSpentToday?: object,
 * }
 * @returns {"none" | {policy: "confirm", message?: string} | {policy: "block", reason: string, message: string}}
 *
 * IMPORTANT: when walletState fields are missing, behave conservatively —
 * fall back to the v1.0 static behavior. This preserves regression safety.
 */
// eslint-disable-next-line no-unused-vars
function getConfirmationPolicy(toolName, args, walletState) {
    const ws = walletState || {};
    const a = args || {};
    const burnerConfigured = ws.burnerConfigured === true;

    // ── Burner-specific overrides (always apply, regardless of v1.0 set) ─────

    // wallet_status is purely informational — never confirm.
    if (toolName === 'wallet_status') {
        return 'none';
    }

    // wallet_set_caps confirms with a diff. A raise the gate can see is blocked up front (BAT-1409
    // P1-I: raising is Settings-only), so the user is never asked to confirm a change that the app
    // would then refuse.
    if (toolName === 'wallet_set_caps') {
        const raised = _capRaises(a, ws);
        if (raised.length) {
            return {
                policy: 'block',
                reason: 'cap_raise_settings_only',
                message: `${CAP_RAISE_HINT} (would raise: ${raised.join(', ')})`,
            };
        }
        return {
            policy: 'confirm',
            message: _capDiffMessage(a, ws),
        };
    }

    // agent_pay — Phase 4 authorizes the call when max_usdc is provided.
    // Phase 6 does the real demand-vs-max_usdc check inside the tool itself
    // (Node has no way to know the demand pre-fetch). When max_usdc is
    // missing, block at the gate to fail fast.
    //
    // BAT-664: POST always requires user confirmation (side-effect-aware).
    // POST endpoints can send SMS, post content, or trigger paid actions.
    // _agentPayPostConfirmMessage() below builds the preview text that the
    // confirmation UI will render verbatim (method + URL + 200-char body
    // preview + max_usdc). The UI shows this string in the card; this
    // hook is the source of truth for the preview content. GET keeps its
    // existing under-cap silent behavior.
    if (toolName === 'agent_pay') {
        if (typeof a.max_usdc !== 'string' && typeof a.max_usdc !== 'number') {
            return {
                policy: 'block',
                reason: 'agent_pay_missing_max_usdc',
                message: 'agent_pay requires a max_usdc cap (decimal string).',
            };
        }
        // R-pr370-fix-9: gate-level method validation. Pre-fix any method
        // other than POST silently fell through to GET behavior (return
        // 'none'), so an invalid method only failed at the handler. Now
        // block unsupported methods at the policy so the agent gets a
        // clear, immediate reason without going through the confirmation
        // or dispatch path.
        let method;
        if (a.method === undefined || a.method === null) {
            method = 'GET';
        } else if (typeof a.method !== 'string') {
            return {
                policy: 'block',
                reason: 'method_not_allowed',
                message: `agent_pay: method must be a string (got ${typeof a.method})`,
            };
        } else {
            method = a.method.toUpperCase();
        }
        if (method !== 'GET' && method !== 'POST') {
            return {
                policy: 'block',
                reason: 'method_not_allowed',
                message: `agent_pay: method must be GET or POST (got ${method})`,
            };
        }
        if (method === 'POST') {
            // R-pr370-fix-39/43: validate url here — if missing/non-string,
            // unparseable, or non-HTTPS, the tool deterministically rejects
            // downstream. Don't prompt the user to confirm an action that
            // can't succeed. We don't replicate the FULL preflight here
            // (private IP / debug-localhost) since those need DNS — just
            // the cheap pre-DNS checks.
            if (typeof a.url !== 'string' || a.url.length === 0) {
                return {
                    policy: 'block',
                    reason: 'invalid_input',
                    message: 'agent_pay POST requires a non-empty url string.',
                };
            }
            let parsedUrl;
            try { parsedUrl = new URL(a.url); }
            catch (_) {
                return {
                    policy: 'block',
                    reason: 'invalid_url',
                    message: 'agent_pay POST: url failed to parse as a URL.',
                };
            }
            // R-pr370-fix-44: mirror tools/agent_pay.js::preflightUrlSync.
            // https:// always OK. http:// only OK for localhost AND debug
            // build — otherwise non_https. Any other scheme → non_https.
            // Pre-fix the gate only blocked non-http(s); plain `http://x`
            // would reach 'confirm' even though the tool deterministically
            // rejects it as non_https.
            if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
                return {
                    policy: 'block',
                    reason: 'non_https',
                    message: `agent_pay POST: url scheme must be https (got ${parsedUrl.protocol}).`,
                };
            }
            if (parsedUrl.protocol === 'http:') {
                const host = (parsedUrl.hostname || '').toLowerCase();
                const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
                const isDebug = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
                if (!isLocal || !isDebug) {
                    return {
                        policy: 'block',
                        reason: 'non_https',
                        message: 'agent_pay POST: http:// only allowed for localhost in debug builds.',
                    };
                }
            }
            // BAT-1735: a stopped burner ledger (or an unknown one) blocks
            // BEFORE the configured check — the handler would refuse, so the
            // user is never asked to confirm it. agent_pay is burner-only:
            // there is no main-wallet alternative to offer.
            const apLedgerBlock = blockReasonFromWalletState(ws);
            if (apLedgerBlock) {
                return {
                    policy: 'block',
                    reason: apLedgerBlock,
                    message: `agent_pay: ${ledgerMessage(apLedgerBlock, ws.spendBlockedUntilMs)}`,
                };
            }
            // R-pr370-fix-20: fail-fast at gate when no burner. POST
            // deterministically rejects with burner_not_configured at the
            // handler — prompting the user to confirm an action that
            // can't succeed is bad UX. Block early so the agent gets the
            // signal without involving the user.
            if (!burnerConfigured) {
                return {
                    policy: 'block',
                    reason: 'burner_not_configured',
                    message: 'agent_pay POST requires a burner wallet. Configure one in Settings → Burner Wallet.',
                };
            }
            // R-pr370-fix-4: validate the body here BEFORE asking the user
            // to confirm. Pre-fix the user could confirm a POST that the
            // tool then deterministically rejects with body_required_for_post
            // / body_not_json / body_too_large — wasted UX. Block at the
            // policy gate with a clear reason so the agent fixes the call
            // without involving the user.
            const v = _validateAgentPayPostBody(a.body);
            if (v.error) {
                return {
                    policy: 'block',
                    reason: v.error,
                    message: `agent_pay POST rejected: ${v.reason}`,
                };
            }
            return {
                policy: 'confirm',
                message: _agentPayPostConfirmMessage(a),
            };
        }
        // GET: keep the existing under-cap-silent behavior.
        return 'none';
    }

    // Jupiter cancel tools route by creator-role.
    if (JUPITER_CANCEL_TOOLS.has(toolName)) {
        const role = ws.creatorRole;
        if (role === 'burner') return 'none';
        // main OR unknown OR undefined → confirm (per contract: unknown defaults to main + confirm + diagnostic)
        return { policy: 'confirm' };
    }

    // Solana write tools — burner routing + cap-aware policy.
    if (SOLANA_WRITE_TOOLS.has(toolName)) {
        // BAT-1735 (contract v2.2 §2): the ledger outranks `configured`. A
        // ledger that is not ok/retired — or unknown, or a failed status read —
        // STOPS the burner spend here, ahead of the !burnerConfigured branch
        // (mid-Wipe / mid-Import `configured` is false, which pre-fix confirmed
        // a main-wallet route). Only an explicit main selection still confirms,
        // with a card that names "Main wallet". No automatic substitution.
        // This holds whatever the asset (Codex, PR #477): an uncapped input
        // (e.g. a BONK→JUP swap, a non-USDC send_token) is blocked too — swaps,
        // limit orders and DCA have no main-wallet selection here at all.
        const ledgerBlock = blockReasonFromWalletState(ws);
        if (ledgerBlock) {
            if (_isExplicitMainSelection(toolName, a)) {
                return _mainWalletConfirm();
            }
            const needsPair = toolName === 'solana_send' && a.source === 'main'
                ? ' (source="main" needs _allowMainFallback: true while burner spending is stopped.)'
                : '';
            return {
                policy: 'block',
                reason: ledgerBlock,
                message: `${ledgerMessage(ledgerBlock, ws.spendBlockedUntilMs)}${needsPair}`,
            };
        }

        // BAT-1735 (Codex decision 2): a SOL / USDC amount that can't be read exactly is an input
        // error, not an over-cap and not a main route: refused before any confirmation, burner or
        // not (routeFor reports it ahead of `burner_not_configured`), with no cap-raise or
        // main-wallet hint. An explicit main selection keeps its confirmation (the handler then
        // refuses the amount itself).
        if (ws.routeReason === 'invalid_amount') {
            if (_isExplicitMainSelection(toolName, a)) return _mainWalletConfirm();
            return { policy: 'block', reason: 'invalid_amount', message: INVALID_AMOUNT_MESSAGE };
        }

        // Burner not configured (ledger ok, no key) or retired → fall through
        // to v1.0 static behavior (always confirm).
        if (!burnerConfigured) {
            return { policy: 'confirm' };
        }
        const routing = ws.routingDecision;

        // Defensive: routing decision missing → conservative confirm.
        if (routing !== 'burner' && routing !== 'main') {
            return { policy: 'confirm' };
        }

        if (routing === 'main') {
            // User-explicit main selection or an uncapped asset → MWA popup.
            // BAT-1735: the card names the wallet. A swap with an uncapped input
            // may still be a burner conversion (BAT-1057), so it stays unlabeled.
            if (toolName === 'solana_swap' && ws.routeReason !== 'explicit_main') {
                return { policy: 'confirm' };
            }
            return _mainWalletConfirm();
        }

        // routing === 'burner'
        if (ws.underCap === true) {
            return 'none';
        }

        // Over cap — agent must EITHER raise the cap OR opt into main wallet
        // fallback by passing _allowMainFallback: true (then this branch
        // re-enters with routing='main' and returns confirm).
        if (a._allowMainFallback === true) {
            // BAT-1735: an over-cap retry on the main wallet names the wallet on the card.
            return { policy: 'confirm', wallet: 'main' };
        }
        const retryHint = _overCapRetryHint(toolName, ws);
        return {
            policy: 'block',
            reason: 'burner_cap_exceeded',
            message: `Burner cap exceeded. ${CAP_RAISE_HINT}${retryHint ? ` ${retryHint}` : ''}`,
        };
    }

    // ── v1.0 static fallback ────────────────────────────────────────────────
    if (V1_STATIC_CONFIRM.has(toolName)) {
        return { policy: 'confirm' };
    }
    return 'none';
}

/**
 * Normalize the policy result into a uniform { policy, ... } object.
 * Useful for consumers that don't want to branch on string-vs-object.
 */
function normalizePolicy(result) {
    if (typeof result === 'string') return { policy: result };
    return result;
}

module.exports = {
    getConfirmationPolicy,
    normalizePolicy,
    V1_STATIC_CONFIRM,
    SOLANA_WRITE_TOOLS,
    JUPITER_CANCEL_TOOLS,
};
