#!/usr/bin/env node
// model-catalog.test.js — unit tests for the pure-logic helpers in
// app/src/main/assets/nodejs-project/model-catalog.js.
//
// Run:  node tests/nodejs-project/model-catalog.test.js
// Exit: 0 = all pass, 1 = at least one failure.
//
// WHY THIS FILE EXISTS
// --------------------
// model-catalog.js drives validation for the /model and /provider Telegram
// slash commands. A regression here is user-visible: either a bad model
// gets accepted and the next request fails silently, or a legitimate
// switch gets rejected with a confusing message.
//
// The module is also the Node mirror of Kotlin's Providers.kt / Models.kt.
// Drift between the two would let Settings UI and Telegram commands
// disagree about which models are valid. These tests lock in the contract.
//
// Invariants these tests protect:
//   - openai has NO per-auth model split: every listed model answers 200 on BOTH
//     api_key and oauth (re-swept live 2026-07-17 via the BAT-1144 exact-agent-copy
//     harness), so the registry carries no `modelsByAuth.oauth` override and oauth
//     resolves through the documented `modelsByAuth.oauth ?: models` fallback.
//     (An earlier BAT-1151 verdict marked gpt-5.6-luna oauth-404 and pinned that
//     asymmetry here; the re-sweep showed luna 200s on oauth 5/5 — the exclusion
//     would have hidden a working model. Do NOT re-snapshot the roster here; assert
//     the mechanism, plus the few membership facts this PR deliberately decided
//     (luna reachable on oauth, 5.4-mini on api_key, 5.3-codex retired from both).
//     BAT-1661 (2026-11-05): the roster IS now pinned — owner decision D1 picked an
//     explicit list (GPT-6.1 + GPT-6, "line = generation" for OpenAI; superseded by
//     v2.11, 2026-11-18: latest + one previous per TIER line, default gpt-6.2-sol), and OpenAI
//     retired 5.5/5.4/5.4-mini for ChatGPT sign-in (live 400s), recorded as registry
//     data in `retiredForAuth.oauth`.
//
//     KNOWN GAP (follow-up): openai was the ONLY provider carrying `modelsByAuth`, so
//     with the override gone NO Node test exercises the override branch of
//     `modelsByAuth[auth] ?: models` — the schema loops below short-circuit on
//     `if (!p.modelsByAuth) continue`. Kotlin still covers it via a SYNTHETIC fixture
//     (ModelRegistryTest / ConfigManagerModelReconcileTest). Giving Node the same
//     coverage needs `modelsForProvider` to accept an injected provider (it resolves
//     `_byId[providerId]` from the module-level registry today) — a production change
//     deliberately kept out of this PR's scope.
//   - defaultModelForProvider('openai') returns gpt-6.2-sol, present in BOTH
//     auth lists (a legitimate shared default; not tier-gated).
//   - Defaults are EXPLICIT constants, not list-order-derived — a new
//     model added at the top of a display list must not change defaults.
//   - Freeform providers (openrouter, custom) accept any non-blank model
//     but still reject blanks.
//   - Credential check reads the exact field names Kotlin writes to
//     config.json (anthropicApiKey, setupToken, openaiApiKey,
//     openaiOAuthToken, openrouterApiKey, customApiKey, customBaseUrl).

'use strict';

const mc = require('../../app/src/main/assets/nodejs-project/model-catalog');

let failures = 0;
function check(label, actual, expected) {
    const actualStr = JSON.stringify(actual);
    const expectedStr = JSON.stringify(expected);
    if (actualStr === expectedStr) {
        console.log('PASS: ' + label);
    } else {
        failures++;
        console.log('FAIL: ' + label);
        console.log('  got:  ' + actualStr);
        console.log('  want: ' + expectedStr);
    }
}

console.log('── modelsForProvider ────────────────────────────');
// List head = the most capable model, which is picker ORDER, not the default --
// defaults are explicit constants (asserted below), never list-order-derived. The
// claude list follows the same convention with Fable 5.2 at the head.
// gpt-6-astra took the head from gpt-5.6-sol when it was added: it is a generation
// above, and OpenAI's own docs route "use GPT-6 Astra" for the hardest work while
// skipping Sol in the recommendation flow. Sol is NOT deprecated and stays listed.
// Astra is deliberately NOT the default -- $10/$50 per MTok against Sol's $4/$20.
// Verified live 2026-09-07 on BOTH auth paths (api_key 200/3300ms, oauth-Codex
// 200/4070ms), so it needs no modelsByAuth.oauth override.
// BAT-1661 v2.11: gpt-6.2-astra is the newest Astra, so it heads the list (200 on BOTH
// auth paths with the exact agent payload, live 2026-11-18); gpt-6-astra stays as the
// previous Astra.
// BAT-1786: gpt-6.3-astra takes the head, gpt-6.2-astra is the previous Astra, and
// gpt-6-astra leaves the picker (not retired).
check('openai api_key list starts with gpt-6.3-astra (most capable first; NOT the default)', mc.modelsForProvider('openai', 'api_key')[0].id, 'gpt-6.3-astra');
check('openai oauth list includes gpt-6.3-astra (Codex path verified live 2026-12-23)', mc.modelsForProvider('openai', 'oauth').some((m) => m.id === 'gpt-6.3-astra'), true);
// BAT-1661 D2 moved the default to gpt-6.1-sol; v2.11 (owner, 2026-11-18) moves it to
// gpt-6.2-sol — still the Sol tier/price class, never Astra.
check('openai default is gpt-6.2-sol — astra is offered, not defaulted (cost; BAT-1661 D2, v2.11)', mc.defaultModelForProvider('openai', 'api_key'), 'gpt-6.2-sol');
// BAT-1151 (re-swept 2026-07-17): EVERY listed openai model answers 200 on BOTH auth paths
// (verified live via the BAT-1144 exact-agent-copy harness), so there is no per-auth split and
// the registry carries NO `modelsByAuth.oauth` override. These pin the documented fallback
// (`modelsByAuth.oauth ?: models`, model-catalog.js:89/131 + Kotlin) — oauth resolves to `models`.
// The fallback IS "oauth resolves to the base `models`", and api_key returns `models`
// verbatim — so asserting the two lists are equal proves the fallback without snapshotting
// the roster (a snapshot would fail on every legitimate model add/retire).
check('openai oauth list === api_key list (fallback: no modelsByAuth override)',
    mc.modelsForProvider('openai', 'oauth').map((m) => m.id),
    mc.modelsForProvider('openai', 'api_key').map((m) => m.id));
check('openai oauth list is non-empty', mc.modelsForProvider('openai', 'oauth').length > 0, true);
// BAT-1661 D1 (owner, 2026-11-05) made "line" = GENERATION (GPT-6.1 + GPT-6). SUPERSEDED by
// v2.11 (owner, 2026-11-18): the latest plus one previous per TIER line — Astra 6.2 + 6,
// Sol 6.2 + 6.1, Terra 6.1, Luna 6 — most capable first, newest first within a line.
// gpt-6-sol leaves the picker (not retired). Evidence: /v1/models, the Codex catalog and the
// exact agent payload on both transports (live, 2026-11-18; see the amendment's table).
// BAT-1786 applies the same rule: Astra 6.3 + 6.2.
check('openai list is latest + one previous per tier, most capable first (BAT-1786)',
    mc.modelsForProvider('openai', 'api_key').map((m) => m.id),
    ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna']);
check('claude list is latest + one previous per line, most capable first (BAT-1786)',
    mc.modelsForProvider('claude', 'api_key').map((m) => m.id),
    ['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-6', 'claude-opus-5-5',
     'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5']);
check('claude default is claude-opus-5-6 (BAT-1786, owner 2026-12-23)',
    mc.defaultModelForProvider('claude', 'api_key'), 'claude-opus-5-6');
check('openai lists none of the dropped 5.x ids (BAT-1661 D1)',
    mc.modelsForProvider('openai', 'api_key').some((m) => /^gpt-5\./.test(m.id)), false);
// gpt-5.3-codex retired (superseded; also 400s on oauth "not supported with a ChatGPT account").
check('openai lists NO gpt-5.3-codex on either path',
    mc.modelsForProvider('openai', 'api_key').concat(mc.modelsForProvider('openai', 'oauth')).some((m) => m.id === 'gpt-5.3-codex'),
    false);
check('claude list non-empty', mc.modelsForProvider('claude', 'api_key').length > 0, true);
check('openrouter is freeform (empty list)', mc.modelsForProvider('openrouter', 'api_key'), []);
check('custom is freeform (empty list)', mc.modelsForProvider('custom', null), []);
check('unknown provider returns empty list', mc.modelsForProvider('bogus', null), []);
check('openai with null authType returns empty (strict)', mc.modelsForProvider('openai', null), []);
check('openai with undefined authType returns empty (strict)', mc.modelsForProvider('openai', undefined), []);
check('openai with bogus authType returns empty (strict)', mc.modelsForProvider('openai', 'bogus'), []);

console.log();
console.log('── displayNameForProvider (canonical brand casing) ─────');
check('claude → Anthropic (match Kotlin Settings displayName)', mc.displayNameForProvider('claude'), 'Anthropic');
check('openai → OpenAI (not Openai)', mc.displayNameForProvider('openai'), 'OpenAI');
check('openrouter → OpenRouter (not Openrouter)', mc.displayNameForProvider('openrouter'), 'OpenRouter');
check('custom → Custom', mc.displayNameForProvider('custom'), 'Custom');
check('unknown provider → capitalized fallback', mc.displayNameForProvider('futurething'), 'Futurething');
check('empty string → Unknown', mc.displayNameForProvider(''), 'Unknown');
check('null → Unknown', mc.displayNameForProvider(null), 'Unknown');

console.log();
console.log('── defaultModelForProvider (decoupled from list order) ──');
check('claude default explicit (NOT list[0])', mc.defaultModelForProvider('claude', 'api_key'), mc.CLAUDE_DEFAULT_MODEL);
check('openai api_key default is gpt-6.2-sol', mc.defaultModelForProvider('openai', 'api_key'), 'gpt-6.2-sol');
check('openai oauth default is gpt-6.2-sol (shared — present in both auth lists)', mc.defaultModelForProvider('openai', 'oauth'), 'gpt-6.2-sol');
check('openai default is IN the list it defaults for', mc.modelsForProvider('openai', 'oauth').some((m) => m.id === mc.defaultModelForProvider('openai', 'oauth')), true);
check('openrouter default is anthropic/claude-sonnet-4-6', mc.defaultModelForProvider('openrouter', 'api_key'), 'anthropic/claude-sonnet-4-6');
check('custom default is blank (user must type model)', mc.defaultModelForProvider('custom', 'api_key'), '');
check('unknown provider default is blank', mc.defaultModelForProvider('bogus', null), '');
check('exports CLAUDE_DEFAULT_MODEL const', typeof mc.CLAUDE_DEFAULT_MODEL === 'string' && mc.CLAUDE_DEFAULT_MODEL.length > 0, true);
check('exports OPENAI_DEFAULT_MODEL const', mc.OPENAI_DEFAULT_MODEL, 'gpt-6.2-sol');

console.log();
console.log('── authTypesForProvider ─────────────────────────');
check('openai has api_key + oauth', mc.authTypesForProvider('openai'), ['api_key', 'oauth']);
check('claude has api_key + setup_token', mc.authTypesForProvider('claude'), ['api_key', 'setup_token']);
check('openrouter has api_key only', mc.authTypesForProvider('openrouter'), ['api_key']);
check('custom has api_key only', mc.authTypesForProvider('custom'), ['api_key']);

console.log();
console.log('── validateModelForProvider (allowlist) ─────────');
// No per-auth split: every listed model validates on BOTH paths (BAT-1151, re-confirmed BAT-1661).
check('gpt-6.1-sol valid on openai api_key', mc.validateModelForProvider('openai', 'api_key', 'gpt-6.1-sol').ok, true);
check('gpt-6.2-sol valid on openai oauth', mc.validateModelForProvider('openai', 'oauth', 'gpt-6.2-sol').ok, true);
check('gpt-6.2-astra valid on openai api_key', mc.validateModelForProvider('openai', 'api_key', 'gpt-6.2-astra').ok, true);
check('gpt-6-luna valid on openai oauth', mc.validateModelForProvider('openai', 'oauth', 'gpt-6-luna').ok, true);
check('gpt-6.1-terra valid on openai oauth', mc.validateModelForProvider('openai', 'oauth', 'gpt-6.1-terra').ok, true);
// BAT-1661: dropped ids are no longer offered (existing users keep them via the Kotlin equality gate).
check('gpt-5.4 INVALID on openai api_key (dropped from the picker)', mc.validateModelForProvider('openai', 'api_key', 'gpt-5.4').ok, false);
check('gpt-5.6-sol INVALID on openai oauth (dropped from the picker)', mc.validateModelForProvider('openai', 'oauth', 'gpt-5.6-sol').ok, false);
// A retired id must still be rejected by the allowlist on both paths.
check('gpt-5.3-codex INVALID on openai api_key (retired)', mc.validateModelForProvider('openai', 'api_key', 'gpt-5.3-codex').ok, false);
check('gpt-5.3-codex INVALID on openai oauth (retired)', mc.validateModelForProvider('openai', 'oauth', 'gpt-5.3-codex').ok, false);

const bogus = mc.validateModelForProvider('openai', 'api_key', 'gpt-99');
check('unknown model rejected with reason', bogus.ok === false && typeof bogus.reason === 'string', true);
check('unknown model returns options list', Array.isArray(bogus.options) && bogus.options.length > 0, true);

check('claude-opus-5-5 valid on claude', mc.validateModelForProvider('claude', 'api_key', 'claude-opus-5-5').ok, true);
// BAT-1786: left the picker; a stored selection survives through the Kotlin equality gate.
check('claude-opus-5 INVALID on claude (dropped from the picker)', mc.validateModelForProvider('claude', 'api_key', 'claude-opus-5').ok, false);
for (const id of ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    check(`${id} valid on claude setup_token`, mc.validateModelForProvider('claude', 'setup_token', id).ok, true);
}

console.log();
console.log('── validateModelForProvider (freeform) ──────────');
check('openrouter accepts arbitrary ID', mc.validateModelForProvider('openrouter', null, 'openai/gpt-5.5').ok, true);
check('custom accepts arbitrary ID', mc.validateModelForProvider('custom', null, 'my-custom-model').ok, true);
check('openrouter rejects blank', mc.validateModelForProvider('openrouter', null, '').ok, false);
check('openai rejects whitespace-only', mc.validateModelForProvider('openai', 'api_key', '   ').ok, false);

console.log();
console.log('── hasCredentialsFor (field names mirror Kotlin config.json) ──');
check('claude api_key set', mc.hasCredentialsFor({ anthropicApiKey: 'sk-ant-xxx' }, 'claude', 'api_key').ok, true);
check('claude api_key blank → rejected', mc.hasCredentialsFor({}, 'claude', 'api_key').ok, false);
check('claude setup_token set', mc.hasCredentialsFor({ setupToken: 'abc' }, 'claude', 'setup_token').ok, true);
check('claude setup_token blank → rejected', mc.hasCredentialsFor({}, 'claude', 'setup_token').ok, false);

check('openai api_key set', mc.hasCredentialsFor({ openaiApiKey: 'sk-xxx' }, 'openai', 'api_key').ok, true);
check('openai api_key missing → rejected', mc.hasCredentialsFor({}, 'openai', 'api_key').ok, false);
check('openai oauth token set', mc.hasCredentialsFor({ openaiOAuthToken: 'tok' }, 'openai', 'oauth').ok, true);
check('openai oauth token missing → rejected', mc.hasCredentialsFor({}, 'openai', 'oauth').ok, false);

check('openrouter key set', mc.hasCredentialsFor({ openrouterApiKey: 'sk-or-xxx' }, 'openrouter', 'api_key').ok, true);
check('openrouter key missing → rejected', mc.hasCredentialsFor({}, 'openrouter', 'api_key').ok, false);

check('custom both (key + URL) set', mc.hasCredentialsFor({ customApiKey: 'k', customBaseUrl: 'https://x.com' }, 'custom', 'api_key').ok, true);
check('custom missing URL → rejected', mc.hasCredentialsFor({ customApiKey: 'k' }, 'custom', 'api_key').ok, false);
check('custom missing KEY → rejected', mc.hasCredentialsFor({ customBaseUrl: 'https://x.com' }, 'custom', 'api_key').ok, false);

check('unknown provider → rejected', mc.hasCredentialsFor({}, 'bogus', 'api_key').ok, false);

// Reason messages should exist and be non-empty on rejection — these become
// user-facing Telegram messages, so keep them informative.
check('rejection reason is a non-empty string', typeof mc.hasCredentialsFor({}, 'claude', 'api_key').reason === 'string' && mc.hasCredentialsFor({}, 'claude', 'api_key').reason.length > 0, true);

console.log();
console.log('── KNOWN_PROVIDERS ──────────────────────────────');
// BAT-1124: xai added as a 5th provider (inserted 3rd, NOT last — openai stays
// index 0; Custom stays last). Order is asserted separately below.
check('KNOWN_PROVIDERS has 5 entries', mc.KNOWN_PROVIDERS.length, 5);
check('includes claude', mc.KNOWN_PROVIDERS.includes('claude'), true);
check('includes openai', mc.KNOWN_PROVIDERS.includes('openai'), true);
check('includes openrouter', mc.KNOWN_PROVIDERS.includes('openrouter'), true);
check('includes custom', mc.KNOWN_PROVIDERS.includes('custom'), true);
check('includes xai (BAT-1124)', mc.KNOWN_PROVIDERS.includes('xai'), true);
// Provider order pin (BAT-517 Codex finding 1): preserve fallback target.
// BAT-1124 inserts xai as the 3rd provider but keeps openai at index 0 (never
// prepends), so the unknown-id fallback target is unchanged.
check('KNOWN_PROVIDERS[0] is openai (preserves pre-BAT-517 unknown-id fallback)', mc.KNOWN_PROVIDERS[0], 'openai');

console.log();
console.log('── xai (BAT-1124) ───────────────────────────────');
check('xai → xAI display name', mc.displayNameForProvider('xai'), 'xAI');
check('xai has api_key + oauth', mc.authTypesForProvider('xai'), ['api_key', 'oauth']);
check('provider order = openai, claude, xai, openrouter, custom (xAI 3rd, Custom always last — BAT-1124)', mc.KNOWN_PROVIDERS, ['openai', 'claude', 'xai', 'openrouter', 'custom']);
check('xai default is grok-4.6 (OAuth probe 2026-09-07: firstByte 912ms w/ 24 tools vs 60s timeout, reasoningStreamed=Y)', mc.defaultModelForProvider('xai', 'oauth'), 'grok-4.6');
check('xai list is latest + one previous (grok-4.6 + grok-4.5)', mc.modelsForProvider('xai', 'api_key').length, 2);
check('xai model list includes grok-4.6', mc.modelsForProvider('xai', 'api_key').some((m) => m.id === 'grok-4.6'), true);
check('xai model list includes grok-4.5', mc.modelsForProvider('xai', 'api_key').some((m) => m.id === 'grok-4.5'), true);
check('xai dropped grok-4.3 from the dropdown (latest+previous rule; still runs for existing users via reconcile)', mc.modelsForProvider('xai', 'api_key').some((m) => m.id === 'grok-4.3'), false);
check('xai dropped grok-4.20-multi-agent-0309 (broken on chat/completions)', mc.modelsForProvider('xai', 'api_key').some((m) => m.id === 'grok-4.20-multi-agent-0309'), false);
check('xai is NOT freeform — rejects unknown model', mc.validateModelForProvider('xai', 'api_key', 'grok-nope').ok, false);
check('xai accepts grok-4.6', mc.validateModelForProvider('xai', 'api_key', 'grok-4.6').ok, true);
check('xai accepts grok-4.5', mc.validateModelForProvider('xai', 'api_key', 'grok-4.5').ok, true);

check('xai does NOT ship image/video models', mc.modelsForProvider('xai', 'api_key').some((m) => /imagine/.test(m.id)), false);
check('xai oauth creds present', mc.hasCredentialsFor({ xaiOAuthToken: 'eyJabc' }, 'xai', 'oauth').ok, true);
check('xai oauth creds missing → rejected', mc.hasCredentialsFor({}, 'xai', 'oauth').ok, false);
check('xai api_key creds present', mc.hasCredentialsFor({ xaiApiKey: 'xai-abc' }, 'xai', 'api_key').ok, true);
check('xai api_key creds missing → rejected', mc.hasCredentialsFor({}, 'xai', 'api_key').ok, false);

console.log();
console.log('── BAT-517 schema invariants (model-registry.json contract) ──');
// Re-read the registry directly so we can pin schema-level invariants
// independent of the derived export shape — if a future edit breaks
// the registry's own rules, this catches it BEFORE we ever shipped a
// catalog with garbage values. Mirrors ModelRegistryTest.kt.
const fs = require('fs');
const path = require('path');
const REGISTRY_PATH = path.join(
    __dirname, '..', '..',
    'app', 'src', 'main', 'assets', 'nodejs-project', 'model-registry.json',
);
const REGISTRY = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));

check('registry version is 1', REGISTRY.version, 1);
check('registry has providers array', Array.isArray(REGISTRY.providers), true);
// BAT-1124: xai added as a 5th provider (inserted 3rd, NOT last — openai stays
// index 0; Custom stays last). Order is asserted separately below.
check('registry has 5 providers', REGISTRY.providers.length, 5);

// Per-auth default-model invariant (Codex v2 Fix 4): for every
// non-freeform provider AND every authType in `authTypes`,
// `defaultModel` must appear in `modelsByAuth[authType] ?? models`.
let perAuthInvariantOk = true;
let perAuthFailures = [];
for (const p of REGISTRY.providers) {
    if (p.freeform) continue;
    for (const auth of p.authTypes) {
        const effective = (p.modelsByAuth && p.modelsByAuth[auth]) || p.models;
        const ids = effective.map((m) => m.id);
        if (!ids.includes(p.defaultModel)) {
            perAuthInvariantOk = false;
            perAuthFailures.push(`${p.id}/${auth}: defaultModel '${p.defaultModel}' not in [${ids.join(', ')}]`);
        }
    }
}
check('per-auth defaultModel invariant holds (Codex Fix 4)', perAuthInvariantOk, true);
if (!perAuthInvariantOk) {
    console.log('  failures:');
    for (const f of perAuthFailures) console.log('    - ' + f);
}

// modelsByAuth keys must be a subset of authTypes.
let authKeysOk = true;
for (const p of REGISTRY.providers) {
    if (!p.modelsByAuth) continue;
    for (const k of Object.keys(p.modelsByAuth)) {
        if (!p.authTypes.includes(k)) {
            authKeysOk = false;
            console.log(`  ${p.id}: modelsByAuth key '${k}' not in authTypes [${p.authTypes.join(', ')}]`);
        }
    }
}
check('modelsByAuth keys ⊆ authTypes', authKeysOk, true);

// Freeform providers MUST have empty `models`.
let freeformShapeOk = true;
for (const p of REGISTRY.providers) {
    if (p.freeform && p.models.length !== 0) {
        freeformShapeOk = false;
        console.log(`  ${p.id}: freeform but models has ${p.models.length} entries`);
    }
}
check('freeform providers have empty models list', freeformShapeOk, true);

// No duplicate provider ids; no duplicate model ids within a provider.
const providerIds = REGISTRY.providers.map((p) => p.id);
check('no duplicate provider ids', providerIds.length, new Set(providerIds).size);
let dupeModelOk = true;
for (const p of REGISTRY.providers) {
    const allLists = [p.models, ...Object.values(p.modelsByAuth || {})];
    for (const list of allLists) {
        const ids = list.map((m) => m.id);
        if (new Set(ids).size !== ids.length) {
            dupeModelOk = false;
            console.log(`  ${p.id}: duplicate ids in [${ids.join(', ')}]`);
        }
    }
}
check('no duplicate model ids within any per-provider list', dupeModelOk, true);

console.log();
console.log('── exported constants match registry-derived values (drift guard) ──');
// If someone touches the catalog code without re-running the loader (or
// hardcodes a value), this guard catches the drift between exports and
// the JSON source of truth.
const byId = Object.fromEntries(REGISTRY.providers.map((p) => [p.id, p]));
// BAT-517 R3 Copilot: mirror the production code's optional handling
// of `modelsByAuth` here too. Direct `.modelsByAuth.oauth` access would
// TypeError and ABORT the test run if a future registry omits the
// override; the guarded access lets `check()` report a clean FAIL
// instead.
const expectedOpenaiOauthModels =
    (byId.openai.modelsByAuth && byId.openai.modelsByAuth.oauth) || byId.openai.models;
check('CLAUDE_MODELS == registry.claude.models', mc.CLAUDE_MODELS, byId.claude.models);
check('OPENAI_API_KEY_MODELS == registry.openai.models', mc.OPENAI_API_KEY_MODELS, byId.openai.models);
check('OPENAI_OAUTH_MODELS == registry.openai.modelsByAuth.oauth (or fallback to models)', mc.OPENAI_OAUTH_MODELS, expectedOpenaiOauthModels);
check('CLAUDE_DEFAULT_MODEL matches registry', mc.CLAUDE_DEFAULT_MODEL, byId.claude.defaultModel);
check('OPENAI_DEFAULT_MODEL matches registry', mc.OPENAI_DEFAULT_MODEL, byId.openai.defaultModel);
check('OPENROUTER_DEFAULT_MODEL matches registry', mc.OPENROUTER_DEFAULT_MODEL, byId.openrouter.defaultModel);
check('PROVIDER_DISPLAY_NAMES matches registry',
    mc.PROVIDER_DISPLAY_NAMES,
    Object.fromEntries(REGISTRY.providers.map((p) => [p.id, p.displayName])));

console.log();
console.log('── _validateRegistry: explicit failure paths (BAT-517 R4 Copilot) ──');
// Pin the loader-side validation Copilot asked for: duplicate provider
// ids and missing required providers must throw clear errors at
// require-time, not surface as obscure "Cannot read properties of
// undefined" TypeErrors when the constant derivations dereference
// _byId.{claude,openai,openrouter}.
function expectThrow(label, fn, messageSubstring) {
    try {
        fn();
    } catch (e) {
        if (typeof e.message === 'string' && e.message.includes(messageSubstring)) {
            console.log(`PASS: ${label}`);
            return;
        }
        console.log(`FAIL: ${label} — wrong error message: ${e.message}`);
        failures++;
        return;
    }
    console.log(`FAIL: ${label} — did not throw`);
    failures++;
}

const baseRegistry = JSON.parse(JSON.stringify(REGISTRY));
const _validate = mc._validateRegistry;

expectThrow(
    'rejects null',
    () => _validate(null),
    'is not a JSON object',
);
expectThrow(
    'rejects bad version',
    () => _validate({ ...baseRegistry, version: 999 }),
    'version=999',
);
expectThrow(
    'rejects empty providers',
    () => _validate({ version: 1, providers: [] }),
    'has no providers',
);
expectThrow(
    'rejects duplicate provider ids',
    () => _validate({
        version: 1,
        providers: [...baseRegistry.providers, baseRegistry.providers[0]],
    }),
    'duplicate provider ids',
);
expectThrow(
    'rejects missing required claude',
    () => _validate({
        version: 1,
        providers: baseRegistry.providers.filter((p) => p.id !== 'claude'),
    }),
    'missing required provider(s): claude',
);
expectThrow(
    'rejects missing required openai',
    () => _validate({
        version: 1,
        providers: baseRegistry.providers.filter((p) => p.id !== 'openai'),
    }),
    'missing required provider(s): openai',
);
expectThrow(
    'rejects missing required openrouter',
    () => _validate({
        version: 1,
        providers: baseRegistry.providers.filter((p) => p.id !== 'openrouter'),
    }),
    'missing required provider(s): openrouter',
);
// And the happy path: live registry passes validation.
try {
    _validate(baseRegistry);
    console.log('PASS: live registry passes _validateRegistry');
} catch (e) {
    console.log(`FAIL: live registry rejected by _validateRegistry — ${e.message}`);
    failures++;
}

console.log();
console.log('── BAT-549 Commit 3: reasoningSupportFor tri-state resolver ──');

// Known reasoning-capable Claude models
for (const id of ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6']) {
    for (const auth of ['api_key', 'setup_token']) {
        check(`claude/${id} (${auth}) → yes`, mc.reasoningSupportFor('claude', id, auth), 'yes');
    }
}
check('claude/claude-opus-5-5 → yes',
    mc.reasoningSupportFor('claude', 'claude-opus-5-5', 'api_key'), 'yes');
check('claude/claude-sonnet-5-5 → yes',
    mc.reasoningSupportFor('claude', 'claude-sonnet-5-5', 'api_key'), 'yes');
// Haiku 5.5 reasons: it returned thinking on both auths (live, 2026-11-18). Haiku 4.5 stays "no".
check('claude/claude-haiku-5-5 → yes',
    mc.reasoningSupportFor('claude', 'claude-haiku-5-5', 'setup_token'), 'yes');
check('claude/claude-fable-5-1 → yes',
    mc.reasoningSupportFor('claude', 'claude-fable-5-1', 'api_key'), 'yes');
// BAT-1661 v2.11 §2a: opus-4-8 and sonnet-4-6 left the picker, so they resolve "unknown"
// and Extended Thinking stops applying to a stored selection (BAT-1032 behaviour).
check('claude/claude-opus-4-8 → unknown (left the picker, v2.11)',
    mc.reasoningSupportFor('claude', 'claude-opus-4-8', 'api_key'), 'unknown');
check('claude/claude-sonnet-4-6 → unknown (left the picker, v2.11)',
    mc.reasoningSupportFor('claude', 'claude-sonnet-4-6', 'api_key'), 'unknown');
// BAT-1786: the same for the three models this update drops.
for (const id of ['claude-fable-5', 'claude-opus-5', 'claude-sonnet-5']) {
    check(`claude/${id} → unknown (left the picker, BAT-1786)`,
        mc.reasoningSupportFor('claude', id, 'api_key'), 'unknown');
}

// Known non-reasoning Claude model
check('claude/claude-haiku-4-5 → no',
    mc.reasoningSupportFor('claude', 'claude-haiku-4-5', 'api_key'), 'no');

// OpenAI api_key path
check('openai/gpt-6.3-astra (api_key) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.3-astra', 'api_key'), 'yes');
check('openai/gpt-6.3-astra (oauth) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.3-astra', 'oauth'), 'yes');
check('openai/gpt-6.1-sol (api_key) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', 'api_key'), 'yes');
check('openai/gpt-6.2-sol (api_key) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.2-sol', 'api_key'), 'yes');
check('openai/gpt-6.2-astra (oauth) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.2-astra', 'oauth'), 'yes');
// BAT-1661 v2.11 §2a: gpt-6-sol left the picker (not retired) → "unknown" on both paths.
check('openai/gpt-6-sol (api_key) → unknown (left the picker, v2.11)',
    mc.reasoningSupportFor('openai', 'gpt-6-sol', 'api_key'), 'unknown');
check('openai/gpt-6-sol (oauth) → unknown (left the picker, v2.11)',
    mc.reasoningSupportFor('openai', 'gpt-6-sol', 'oauth'), 'unknown');

// No per-auth split — every listed model resolves on BOTH paths.
check('openai/gpt-6.1-terra (oauth) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.1-terra', 'oauth'), 'yes');
check('openai/gpt-6-luna (api_key) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6-luna', 'api_key'), 'yes');
check('openai/gpt-6-luna (oauth) → yes',
    mc.reasoningSupportFor('openai', 'gpt-6-luna', 'oauth'), 'yes');
// BAT-1661 D4 (owner-accepted, documented in CHANGELOG): an API-key user still on a dropped id
// keeps the model but it resolves "unknown", so Extended Thinking is no longer sent for it.
check('openai/gpt-5.4 (api_key) → unknown after the drop (BAT-1661 D4 accepted reasoning loss)',
    mc.reasoningSupportFor('openai', 'gpt-5.4', 'api_key'), 'unknown');

// The strict-authType semantics still hold regardless of the roster: an unlisted/retired id
// is "unknown" on both paths, and a null authType never falls through to the api_key list.
check('openai/gpt-5.3-codex (api_key) → unknown (retired, unlisted)',
    mc.reasoningSupportFor('openai', 'gpt-5.3-codex', 'api_key'), 'unknown');
check('openai/gpt-6.1-sol (null authType) → unknown (strict)',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', null), 'unknown');

// Freeform providers → always unknown (we don't list specific models)
check('openrouter/<any> → unknown',
    mc.reasoningSupportFor('openrouter', 'anthropic/claude-sonnet-4-6'), 'unknown');
check('openrouter/deepseek-r1 → unknown (freeform)',
    mc.reasoningSupportFor('openrouter', 'deepseek/deepseek-r1'), 'unknown');
check('custom/<any> → unknown',
    mc.reasoningSupportFor('custom', 'deepseek-v4-pro'), 'unknown');

// Unknown provider → unknown
check('nonexistent/foo → unknown',
    mc.reasoningSupportFor('nonexistent', 'foo'), 'unknown');

// Unknown model under known provider → unknown
check('claude/claude-future-9-9 → unknown',
    mc.reasoningSupportFor('claude', 'claude-future-9-9', 'api_key'), 'unknown');

// Edge: empty/null modelId
check('null modelId → unknown',
    mc.reasoningSupportFor('claude', null, 'api_key'), 'unknown');
check('empty modelId → unknown',
    mc.reasoningSupportFor('claude', '', 'api_key'), 'unknown');

// 3a R1 thread 2: OpenAI strict authType handling — match modelsForProvider
check('openai/gpt-6.1-sol with null authType → unknown (NOT yes)',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', null), 'unknown');
check('openai/gpt-6.1-sol with undefined authType → unknown',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', undefined), 'unknown');
check('openai/gpt-6.1-sol with bogus authType → unknown',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', 'invalid'), 'unknown');
// Sanity: explicit api_key / oauth still resolves correctly
check('openai/gpt-6.1-sol with api_key → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', 'api_key'), 'yes');
check('openai/gpt-6.1-sol with oauth → yes',
    mc.reasoningSupportFor('openai', 'gpt-6.1-sol', 'oauth'), 'yes');

console.log();
console.log('── BAT-1661 retired-for-auth read rule ──────────');
// Evidence: live 2026-11-05 — gpt-5.5 / gpt-5.4 / gpt-5.4-mini return HTTP 400 "not supported when
// using Codex with a ChatGPT account" on oauth, 200 on api_key. Registry data: retiredForAuth.oauth.
check('retiredModelsFor(openai, oauth) is the three ids OpenAI retired for ChatGPT sign-in',
    mc.retiredModelsFor('openai', 'oauth'), ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini']);
check('retiredModelsFor(openai, api_key) is empty (API keys still serve them)', mc.retiredModelsFor('openai', 'api_key'), []);
check('retiredModelsFor(claude, api_key) is empty', mc.retiredModelsFor('claude', 'api_key'), []);
check('retiredModelsFor(unknown provider) is empty', mc.retiredModelsFor('bogus', 'oauth'), []);
check('retiredModelsFor(openai, null) is empty', mc.retiredModelsFor('openai', null), []);
for (const id of ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini']) {
    check(`rule: ${id} on openai oauth → gpt-6.2-sol`, mc.applyRetiredModelRule('openai', 'oauth', id), 'gpt-6.2-sol');
    check(`rule: ${id} on openai api_key → unchanged`, mc.applyRetiredModelRule('openai', 'api_key', id), id);
}
check('rule: padded retired id still matches (trimmed exact)', mc.applyRetiredModelRule('openai', 'oauth', ' gpt-5.4 '), 'gpt-6.2-sol');
check('rule: custom id sharing a prefix is NOT retired (exact, not prefix)', mc.applyRetiredModelRule('openai', 'oauth', 'gpt-5.4-mini-ft'), 'gpt-5.4-mini-ft');
check('rule: non-retired dropped id (gpt-5.6-sol) passes on oauth', mc.applyRetiredModelRule('openai', 'oauth', 'gpt-5.6-sol'), 'gpt-5.6-sol');
check('rule: listed id passes', mc.applyRetiredModelRule('openai', 'oauth', 'gpt-6.3-astra'), 'gpt-6.3-astra');
check('rule: a non-retired value is returned byte-identical (no trim)', mc.applyRetiredModelRule('openai', 'oauth', ' gpt-6-astra '), ' gpt-6-astra ');
check('rule: other provider untouched even with a retired-looking id', mc.applyRetiredModelRule('claude', 'oauth', 'gpt-5.4'), 'gpt-5.4');
check('rule: null model passes through (never throws at config load)', mc.applyRetiredModelRule('openai', 'oauth', null), null);
check('rule: undefined model passes through', mc.applyRetiredModelRule('openai', 'oauth', undefined), undefined);

console.log();
if (failures === 0) {
    console.log('ALL TESTS PASS');
    process.exit(0);
} else {
    console.log(`${failures} TEST(S) FAILED`);
    process.exit(1);
}
