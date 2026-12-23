#!/usr/bin/env node
// session-expiry-owner-chat.test.js — BAT-1784. The autonomous "session expired" notice goes to
// the owner's chat only. When no owner chat is known yet at expiry (Discord before the owner's
// DM channel is known) nothing is sent and the notice stays due; the next counted auth failure
// (a later probe) after the chat is known sends it, once. When the chat is known at expiry, the
// notice goes out on the third failure, as before.
//
// claudeApiCall is driven with the REAL ai.js and providers/claude.js; only I/O edges (config,
// channel, bridge, memory, DB, the HTTP transport) are stubbed. Date.now is shifted to step over
// the 5-minute probe window.
//
// SC_TEST_BUNDLE=<dir> runs the same cases against another bundle (to show they fail without the
// fix).
//
// Run:  node tests/nodejs-project/session-expiry-owner-chat.test.js

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BUNDLE = process.env.SC_TEST_BUNDLE
    ? fs.realpathSync(process.env.SC_TEST_BUNDLE)
    : path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bat1784-expiry-'));
const TASKS_DIR = path.join(TMP, 'tasks');
fs.mkdirSync(TASKS_DIR, { recursive: true });
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });

const LOGS = [];
function log(msg, level) { LOGS.push(`${level || 'INFO'} ${msg}`); }

function _stub(rel, exports) {
    const resolved = require.resolve(path.join(BUNDLE, rel));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

const MODEL = 'claude-opus-5-5';
_stub('config.js', {
    workDir: TMP, TASKS_DIR,
    MODEL, resolveActiveModel: () => MODEL,
    PROVIDER: 'claude', CHANNEL: 'discord',
    ANTHROPIC_KEY: 'sk-ant-test-EXPIRY-0123456789', OPENAI_KEY: '', XAI_KEY: '', OPENROUTER_KEY: '', CUSTOM_KEY: '',
    CUSTOM_BASE_URL: '', CUSTOM_FORMAT: '', OPENROUTER_FALLBACK_MODEL: '',
    OPENROUTER_MODEL_CONTEXT: 0, OPENROUTER_FALLBACK_CONTEXT: 0,
    AUTH_TYPE: 'api_key', OPENAI_AUTH_TYPE: 'api_key',
    REACTION_GUIDANCE: 'on', REACTION_NOTIFICATIONS: 'on', MEMORY_DIR: path.join(TMP, 'memory'),
    TOOL_RATE_LIMITS: {}, TOOL_STATUS_MAP: {}, RICH_MESSAGES_ENABLED: false,
    API_TIMEOUT_RETRIES: 0, API_TIMEOUT_BACKOFF_MS: 10, API_TIMEOUT_MAX_BACKOFF_MS: 10,
    truncateToolResult: (s) => s,
    localTimestamp: () => '2026-12-21T00:00:00Z',
    localDateStr: () => '2026-12-21',
    log,
    getOwnerId: () => '200000001',
    USER_ENV_KEYS: [],
    config: { agentName: 'TestAgent', jupiterApiKey: '' },
    runtimeState: { read: () => ({ reasoningEnabled: false, reasoningDisplayInChat: false }) },
});
_stub('security.js', { redactSecrets: (s) => s });

// The channel: the owner chat is whatever the case sets; every send is recorded.
const CHANNEL = { ownerChat: null, sent: [] };
_stub('channel.js', {
    sendMessage: async (chatId, text) => { CHANNEL.sent.push({ chatId, text }); },
    sendTyping: () => {},
    getOwnerChatId: () => CHANNEL.ownerChat,
});
_stub('telegram.js', {
    sentMessageCache: new Map(), SENT_CACHE_TTL: 60000,
    deferStatus: () => ({ cleanup: async () => {} }),
    deferThinkingStatus: () => ({ cleanup: async () => {} }),
});
_stub('bridge.js', { androidBridgeCall: async () => ({ error: 'mocked' }), fetchMcpToken: async () => '' });
_stub('memory.js', {
    loadSoul: () => '', loadBootstrap: () => '', loadIdentity: () => '', loadUser: () => '',
    loadMemory: () => '', loadDailyMemory: () => '',
});
_stub('skills.js', { findMatchingSkills: () => [], loadSkills: () => [] });
_stub('database.js', {
    getDb: () => null, markDbDirty: () => {}, markDbSummaryDirty: () => {}, indexMemoryFiles: () => {},
    saveSession: () => {}, getRecentSessions: () => [],
});
_stub('confirmation/index.js', {
    getConfirmationPolicy: () => 'none',
    normalizePolicy: (r) => (typeof r === 'string' ? { policy: r } : r),
});
_stub('wallet/index.js', { getWalletState: async () => ({ burnerConfigured: false }) });

const claude = require(path.join(BUNDLE, 'providers', 'claude.js'));
_stub('providers/index.js', { getAdapter: () => claude });

// The transport: every request is answered from REPLIES (default: a 401 from the Messages API).
const realHttp = require(path.join(BUNDLE, 'http.js'));
const REQUESTS = [];
const REPLIES = [];
const unauthorized = { status: 401, data: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
const okReply = { status: 200, data: { id: 'msg_ok', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } };
_stub('http.js', Object.assign({}, realHttp, {
    httpStreamingRequest: async () => {
        REQUESTS.push(Date.now());
        return REPLIES.shift() || unauthorized;
    },
}));

const ai = require(path.join(BUNDLE, 'ai.js'));

// Shift the clock forward without waiting.
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
const SIX_MINUTES = 6 * 60 * 1000;

let failures = 0;
async function check(label, fn) {
    try {
        await fn();
        console.log('PASS: ' + label);
    } catch (e) {
        console.log('FAIL: ' + label + ' — ' + (e && e.message ? e.message : e));
        failures++;
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const body = () => ({ model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
/** One API call; resolves to 'sent' when a request went out, 'blocked' for SESSION_EXPIRED. */
async function call() {
    const before = REQUESTS.length;
    try {
        await ai._claudeApiCallForTest(body(), null, {});
    } catch (e) {
        if (e && e.code === 'SESSION_EXPIRED') return 'blocked';
    }
    return REQUESTS.length > before ? 'sent' : 'none';
}
const notices = () => CHANNEL.sent.filter((s) => /session has expired/i.test(s.text));
const flush = () => new Promise((r) => setImmediate(r));
function reset(ownerChat) {
    ai.resetSessionExpiry();
    CHANNEL.ownerChat = ownerChat;
    CHANNEL.sent.length = 0;
    REPLIES.length = 0;
    clockOffset += SIX_MINUTES;
}

(async () => {
    await check('owner chat known at expiry: one notice on the third 401, none on later probes', async () => {
        reset('300000001');
        for (let i = 0; i < 3; i++) assert(await call() === 'sent', `call ${i + 1} should reach the API`);
        await flush();
        assert(ai.isSessionExpired(), 'the session should be marked expired');
        assert(notices().length === 1, `expected one notice, got ${notices().length}`);
        assert(notices()[0].chatId === '300000001', 'the notice goes to the owner chat');
        assert(await call() === 'blocked', 'inside the probe window calls are blocked');
        clockOffset += SIX_MINUTES;
        assert(await call() === 'sent', 'a probe after 5 minutes reaches the API');
        await flush();
        assert(notices().length === 1, 'no second notice for the same expiry');
    });

    await check('owner chat unknown at expiry: nothing sent; once known, the next failed probe sends one notice there', async () => {
        reset(null);
        for (let i = 0; i < 3; i++) await call();
        await flush();
        assert(ai.isSessionExpired(), 'the session should be marked expired');
        assert(CHANNEL.sent.length === 0, 'nothing may be sent while no owner chat is known');
        clockOffset += SIX_MINUTES;
        await call(); // a failed probe while the chat is still unknown
        await flush();
        assert(CHANNEL.sent.length === 0, 'still nothing while no owner chat is known');
        CHANNEL.ownerChat = '300000001'; // the owner's DM becomes known
        assert(await call() === 'blocked', 'inside the probe window calls are blocked');
        await flush();
        assert(notices().length === 0, 'a blocked call sends nothing');
        clockOffset += SIX_MINUTES;
        assert(await call() === 'sent', 'the next probe reaches the API');
        await flush();
        assert(notices().length === 1, `the deferred notice should go out on that failed probe (got ${notices().length})`);
        assert(notices()[0].chatId === '300000001', 'to the owner chat');
        clockOffset += SIX_MINUTES;
        await call();
        await flush();
        assert(notices().length === 1, 'and only once');
    });

    await check('recovery clears a deferred notice: no stale notice after the token works again', async () => {
        reset(null);
        for (let i = 0; i < 3; i++) await call();
        clockOffset += SIX_MINUTES;
        REPLIES.push(okReply);
        assert(await call() === 'sent', 'the probe reaches the API');
        assert(!ai.isSessionExpired(), 'a 200 probe recovers the session');
        CHANNEL.ownerChat = '300000001';
        await call(); // one 401 after recovery: below the threshold
        await flush();
        assert(CHANNEL.sent.length === 0, `no notice for an expiry that already ended (got ${CHANNEL.sent.length})`);
    });

    Date.now = realNow;
    if (failures) {
        console.log(`\n${failures} check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll session-expiry owner-chat checks passed.');
    process.exit(0);
})();
