#!/usr/bin/env node
// discord-owner-dm-channel.test.js — BAT-1784 Part B. The owner's Discord DM channel (where
// heartbeat alerts, scheduled-task results and the back-online notice go) is never taken from an
// inbound DM before the owner gate. It is set only by a successful open for the configured owner,
// or by handleMessage() after a message passed the owner gate; a failed open is logged and retried
// on the next gateway READY / RESUMED.
//
// SECTIONS
//   1. message-handler.js: noteOwnerChat runs only past the owner gate (owner, fresh claim), never
//      for a stranger.
//   2. discord.js, REAL module, driven through start() and gateway frames over a fake WebSocket,
//      with the REST transport (http.js) scripted per request: stranger DMs, failed / malformed /
//      hung opens, READY and RESUMED in both orders, a learned owner DM racing the open,
//      stop()/start(), and an install with no configured owner id.
//   3. End to end: the REAL main.js on Discord with a stranger DMing first. With every owner-DM
//      open answered HTTP 500, the back-online notice (main.js, 3 s after start) reaches nobody and
//      the stranger's message is dropped by the owner gate. With only the startup open failing, the
//      retry on READY finds the owner's DM and the notice goes there, and only there.
//   4. Built-in negative controls: (i) the old pre-gate cache put back into discord.js makes 3 fail
//      (the stranger gets "Back online"); (ii) a noteOwnerChat call before the owner gate makes the
//      stranger case in 1 fail.
//
// SC_TEST_BUNDLE=<dir> runs the stranger-DM cases (2: first case, 3) against another bundle.
//
// Run:  node tests/nodejs-project/discord-owner-dm-channel.test.js

'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./main-boot-harness');

const BUNDLE = H.BUNDLE;
const OTHER_BUNDLE = process.env.SC_TEST_BUNDLE ? fs.realpathSync(process.env.SC_TEST_BUNDLE) : null;
const OWNER = H.DC_OWNER;
const OWNER_DM = H.DC_OWNER_DM;
const STRANGER = '200000009';
const STRANGER_DM = '300000009';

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
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

// A Discord MESSAGE_CREATE for a DM, as the gateway sends it (no guild_id).
let nextId = 0;
function dmCreate(authorId, channelId, content) {
    return {
        id: '9200000000000000' + (++nextId), channel_id: channelId, type: 0, content,
        author: { id: authorId, username: authorId === OWNER ? 'harness_owner' : 'stranger', global_name: null, discriminator: '0' },
        attachments: [], embeds: [], mentions: [], mention_roles: [], timestamp: new Date().toISOString(),
        tts: false, pinned: false, mention_everyone: false, flags: 0,
    };
}

// ============================================================================
// 1. message-handler.js
// ============================================================================
async function handlerCases(bundle, tag) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bat1784-dm-'));
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ botToken: 'placeholder', anthropicApiKey: 'placeholder', ownerId: '', channel: 'discord', discordBotToken: 'placeholder', discordOwnerId: '' }));
    process.argv[2] = tmp;
    process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });
    const mh = require(path.join(bundle, 'message-handler.js'));
    const noop = () => {};
    function harness(owner, bridgeReply = {}) {
        const s = { owner, noted: [] };
        mh.init({
            getOwnerId: () => s.owner,
            setOwnerId: (id) => { s.owner = id; },
            log: noop,
            androidBridgeCall: async () => bridgeReply,
            sendMessage: async () => {},
            noteOwnerChat: (chatId) => s.noted.push(chatId),
            createStatusReactionController: () => ({ setQueued: noop, setThinking: noop, setTool: noop, setDone: async () => {}, setError: async () => {}, clear: async () => {} }),
        });
        return s;
    }
    const message = async (senderId, chatId) => {
        try { await mh.handleMessage({ chatId, senderId, text: 'hello', messageId: 'm' + (++nextId) }); } catch (_) { /* past the gate the full agent is needed */ }
    };

    await check(`${tag}: a stranger's DM never notes the owner chat`, async () => {
        const s = harness(OWNER);
        await message(STRANGER, STRANGER_DM);
        assert.deepStrictEqual(s.noted, []);
    });
    await check(`${tag}: the owner's DM notes its channel`, async () => {
        const s = harness(OWNER);
        await message(OWNER, OWNER_DM);
        assert.deepStrictEqual(s.noted, [OWNER_DM]);
    });
    await check(`${tag}: a fresh claim notes the claiming DM; a refused claim does not`, async () => {
        const s = harness('', {});
        await message(OWNER, OWNER_DM);
        assert.strictEqual(s.owner, OWNER);
        assert.deepStrictEqual(s.noted, [OWNER_DM]);
        const r = harness('', { error: 'owner already set', code: 'owner_already_set' });
        await message(STRANGER, STRANGER_DM);
        assert.deepStrictEqual(r.noted, []);
    });
}

// ============================================================================
// 2. discord.js through start() and gateway frames
// ============================================================================
function loadDiscord(bundle, { ownerId = OWNER } = {}) {
    const key = (rel) => require.resolve(path.join(bundle, rel));
    const keys = { config: key('config.js'), http: key('http.js'), security: key('security.js'), ws: key(path.join('node_modules', 'ws')), discord: key('discord.js') };
    const saved = {};
    for (const [k, p] of Object.entries(keys)) saved[k] = require.cache[p];
    const put = (p, exports) => { require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

    const t = { logs: [], calls: [], sockets: [], received: [] };
    class FakeWebSocket extends EventEmitter {
        constructor(url) { super(); this.url = url; this.readyState = 1; this.sent = []; t.sockets.push(this); }
        send(s) { this.sent.push(s); }
        close() { this.readyState = 3; }
    }
    put(keys.config, { DISCORD_TOKEN: 'HARNESS.TOKEN.PLACEHOLDER', DISCORD_OWNER_ID: ownerId, log: (m, l) => t.logs.push(`${l || 'INFO'} ${m}`) });
    put(keys.http, {
        // Each request waits until the case answers it: t.calls[i].reply({...}) or .fail(err).
        httpRequest: (opts, body) => new Promise((resolve, reject) => {
            t.calls.push({ route: `${opts.method} ${opts.path}`, body, reply: resolve, fail: reject });
        }),
    });
    put(keys.security, { redactSecrets: (s) => s });
    put(keys.ws, FakeWebSocket);
    delete require.cache[keys.discord];
    t.discord = require(keys.discord);
    t.restore = () => {
        try { t.discord.stop(); } catch (_) { /* best-effort */ }
        for (const [k, p] of Object.entries(keys)) {
            if (saved[k]) require.cache[p] = saved[k];
            else delete require.cache[p];
        }
    };
    let s = 0;
    t.frame = (type, data) => t.sockets[t.sockets.length - 1].emit('message', Buffer.from(JSON.stringify({ op: 0, t: type, s: ++s, d: data })));
    t.ready = () => t.frame('READY', { session_id: 'sess-' + s, resume_gateway_url: 'wss://gateway.discord.gg', user: { id: '999000', username: H.BOT_USERNAME } });
    t.resumed = () => t.frame('RESUMED', {});
    t.start = () => t.discord.start((m) => t.received.push(m));
    t.opens = () => t.calls.filter((c) => c.route === 'POST /api/v10/users/@me/channels');
    t.warns = () => t.logs.filter((l) => l.startsWith('WARN') && l.includes('DM channel open failed'));
    return t;
}
const opened = (id) => ({ status: 200, data: { id, type: 1, recipients: [{ id: OWNER, username: 'harness_owner' }] } });
const http500 = { status: 500, data: { message: '500: Internal Server Error', code: 0 } };

async function withDiscord(bundle, opts, fn) {
    const t = loadDiscord(bundle, opts);
    try { await fn(t); } finally { t.restore(); }
}

async function strangerWhileOpenFailed(bundle, tag) {
    await check(`${tag}: a stranger's DM while the startup open failed does not become the owner channel`, () => withDiscord(bundle, {}, async (t) => {
        t.start();
        assert.strictEqual(t.opens().length, 1, 'start() opens the owner DM');
        t.opens()[0].reply(http500);
        await flush();
        t.frame('MESSAGE_CREATE', dmCreate(STRANGER, STRANGER_DM, 'hi'));
        await flush();
        assert.strictEqual(t.received.length, 1, 'the message still reaches the ingress (and then the owner gate)');
        assert.strictEqual(t.discord.getOwnerChatId(), null, `owner chat is ${t.discord.getOwnerChatId()}`);
    }));
}

async function discordCases(bundle) {
    await strangerWhileOpenFailed(bundle, 'discord');
    await check('discord: a successful startup open is kept when a stranger DMs later', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.opens()[0].reply(opened(OWNER_DM));
        await flush();
        t.frame('MESSAGE_CREATE', dmCreate(STRANGER, STRANGER_DM, 'hi'));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
        assert.deepStrictEqual(t.warns(), []);
    }));
    await check('discord: HTTP 500 at start is logged and retried on READY', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.opens()[0].reply(http500);
        await flush();
        assert.deepStrictEqual(t.warns(), ['WARN [Discord] DM channel open failed: HTTP 500 (start)']);
        t.ready();
        assert.strictEqual(t.opens().length, 2);
        t.opens()[1].reply(opened(OWNER_DM));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
        t.ready();
        assert.strictEqual(t.opens().length, 2, 'no open once the channel is known');
    }));
    await check('discord: a network error at start is logged and retried on RESUMED', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.opens()[0].fail(new Error('getaddrinfo EAI_AGAIN discord.com'));
        await flush();
        assert.deepStrictEqual(t.warns(), ['WARN [Discord] DM channel open failed: getaddrinfo EAI_AGAIN discord.com (start)']);
        t.resumed();
        t.opens()[1].reply(opened(OWNER_DM));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
    await check('discord: READY and RESUMED during an open are coalesced into one follow-up after it fails', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.ready();
        t.resumed();
        assert.strictEqual(t.opens().length, 1, 'no second request while one is in flight');
        t.opens()[0].reply(http500);
        await flush();
        assert.strictEqual(t.opens().length, 2, 'exactly one follow-up');
        t.opens()[1].reply(http500);
        await flush();
        assert.strictEqual(t.opens().length, 2, 'the follow-up does not chain another');
        assert.deepStrictEqual(t.warns(), [
            'WARN [Discord] DM channel open failed: HTTP 500 (start)',
            'WARN [Discord] DM channel open failed: HTTP 500 (start, then a reconnect)',
        ]);
        t.ready();
        t.opens()[2].reply(opened(OWNER_DM));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
    await check('discord: a READY during an open that succeeds sends nothing more', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.ready();
        t.opens()[0].reply(opened(OWNER_DM));
        await flush();
        assert.strictEqual(t.opens().length, 1);
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
    await check('discord: a 2xx without a valid channel id is a failure', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.opens()[0].reply({ status: 200, data: {} });
        await flush();
        t.ready();
        t.opens()[1].reply({ status: 201, data: { id: 'not-a-snowflake', type: 1 } });
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), null);
        assert.deepStrictEqual(t.warns(), [
            'WARN [Discord] DM channel open failed: HTTP 200 without a channel id (start)',
            'WARN [Discord] DM channel open failed: HTTP 201 without a channel id (ready)',
        ]);
    }));
    await check('discord: the owner DM learned during an open wins; a late success or failure changes nothing', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.ready(); // a follow-up is now due if this open fails
        t.discord.noteOwnerChat(OWNER_DM);
        t.opens()[0].reply(opened('399999999999999999'));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM, 'a late open result must not overwrite the owner\'s DM');
        assert.strictEqual(t.opens().length, 1, 'no follow-up once the channel is known');
    }));
    await check('discord: a failed open after the owner DM was learned is silent and not retried', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.ready();
        t.discord.noteOwnerChat(OWNER_DM);
        t.opens()[0].reply(http500);
        await flush();
        assert.deepStrictEqual(t.warns(), []);
        assert.strictEqual(t.opens().length, 1);
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
    await check('discord: after stop() and start(), a completion from before is ignored', () => withDiscord(bundle, {}, async (t) => {
        t.start();
        t.discord.stop();
        t.start();
        assert.strictEqual(t.opens().length, 2);
        t.opens()[0].reply(opened('399999999999999999'));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), null, 'a stale success must not set the channel');
        t.opens()[1].reply(opened(OWNER_DM));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
    await check('discord: an open still unanswered after 15 s is replaced on the next READY', () => withDiscord(bundle, {}, async (t) => {
        const realNow = Date.now;
        try {
            t.start();
            const startedAt = realNow();
            Date.now = () => startedAt + 16000;
            t.ready();
            assert.strictEqual(t.opens().length, 2, 'a new request replaces the hung one');
            assert.ok(t.logs.some((l) => l.startsWith('DEBUG') && l.includes('never finished')), 'logged at DEBUG');
            t.opens()[1].reply(opened(OWNER_DM));
            await flush();
            t.opens()[0].reply(opened('399999999999999999')); // the hung one finally answers
            await flush();
            assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
        } finally {
            Date.now = realNow;
        }
    }));
    await check('discord: noteOwnerChat accepts only a channel id', () => withDiscord(bundle, {}, async (t) => {
        for (const bad of [undefined, null, '', 'abc', 300000001, '-100123']) t.discord.noteOwnerChat(bad);
        assert.strictEqual(t.discord.getOwnerChatId(), null);
        t.discord.noteOwnerChat(OWNER_DM);
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
    await check('discord: no configured owner id (claimed on first DM): no opens, and only the gate\'s note sets the channel', () => withDiscord(bundle, { ownerId: '' }, async (t) => {
        t.start();
        t.ready();
        assert.strictEqual(t.opens().length, 0);
        t.frame('MESSAGE_CREATE', dmCreate(STRANGER, STRANGER_DM, 'hi'));
        await flush();
        assert.strictEqual(t.discord.getOwnerChatId(), null);
        t.discord.noteOwnerChat(OWNER_DM);
        assert.strictEqual(t.discord.getOwnerChatId(), OWNER_DM);
    }));
}

// ============================================================================
// 3. End to end: back-online notice with the owner DM open failing
// ============================================================================
/** @param {number} failingOpens how many owner-DM opens answer HTTP 500 (Infinity = all) */
function backOnlineScenario(bundle, failingOpens = Infinity) {
    let opensSeen = 0;
    return H.runBoot({
        bundle,
        channel: 'discord',
        model: () => ({ text: 'Harness reply to the owner.' }),
        discordRest: (route) => {
            if (route !== 'POST /users/@me/channels') return null;
            return ++opensSeen <= failingOpens ? http500 : null; // null: the harness opens OWNER_DM
        },
    }, async (boot) => {
        boot.gwDispatch('MESSAGE_CREATE', dmCreate(STRANGER, STRANGER_DM, 'hi bot'));
        // main.js sends "Back online" 3 s after the channel starts, to the owner chat if known.
        await boot.waitFor(() => boot.log().includes('[AutoResume]'), 'the 3 s startup timers', 10000);
        await boot.sleep(300);
        const log = boot.log();
        return {
            toStranger: boot.rec.dcSends.filter((x) => x.channelId === STRANGER_DM).map((x) => x.content),
            backOnline: boot.rec.dcSends.filter((x) => /Back online/.test(x.content)).map((x) => x.channelId),
            opens: boot.rec.dcRest.filter((r) => r === 'POST /users/@me/channels').length,
            strangerDropped: H.logLines(log, `Ignoring message from ${STRANGER} (not owner)`).length,
            aiCalls: boot.rec.ai.length,
        };
    });
}
function assertNothingToStranger(o) {
    assert.deepStrictEqual(o.toStranger, [], `the stranger received: ${JSON.stringify(o.toStranger)}`);
    assert.deepStrictEqual(o.backOnline, [], 'no back-online notice while the owner DM is unknown');
    assert.strictEqual(o.strangerDropped, 1, 'the stranger\'s message is dropped by the owner gate');
    assert.strictEqual(o.aiCalls, 0, 'and starts no turn');
}

async function endToEnd(bundle, tag) {
    await check(`${tag}: Discord with the owner-DM open failing — a stranger who DMs first gets nothing, not even "Back online"`, async () => {
        const o = await backOnlineScenario(bundle);
        assertNothingToStranger(o);
        if (bundle === BUNDLE) assert.ok(o.opens >= 2, `the failed open is retried on READY (opens: ${o.opens})`);
    });
    await check(`${tag}: Discord with only the startup open failing — the retry finds the owner's DM and "Back online" goes there, not to the stranger`, async () => {
        const o = await backOnlineScenario(bundle, 1);
        assert.deepStrictEqual(o.toStranger, [], `the stranger received: ${JSON.stringify(o.toStranger)}`);
        assert.deepStrictEqual(o.backOnline, [OWNER_DM], `back-online went to ${JSON.stringify(o.backOnline)}`);
        assert.strictEqual(o.opens, 2, 'one failed startup open, one successful retry');
    });
}

// ============================================================================
// 4. Built-in negative controls
// ============================================================================
async function negativeControls() {
    // The anchors below span a line break, so a Windows checkout (core.autocrlf=true) must match too.
    await check('mutation helper: an anchor with a line break matches LF and CRLF exactly once, keeping that line ending', async () => {
        const m = { file: 'x.js', from: 'a;\nb;\n', to: 'a;\nX;\nb;\n' };
        assert.strictEqual(H.applyMutation('0;\na;\nb;\nc;\n', m), '0;\na;\nX;\nb;\nc;\n');
        assert.strictEqual(H.applyMutation('0;\r\na;\r\nb;\r\nc;\r\n', m), '0;\r\na;\r\nX;\r\nb;\r\nc;\r\n');
        assert.throws(() => H.applyMutation('a;\r\nb;\r\na;\nb;\n', m), /matched 2 times/);
        assert.throws(() => H.applyMutation('a; b;\n', m), /matched 0 times/);
        assert.strictEqual(H.applyMutation('p $& q\r\n', { file: 'x.js', from: '$& q', to: '$1\nr' }), 'p $1\r\nr\r\n');
    });
    await check('mutation helper: a copy whose anchor does not match is removed before the error', async () => {
        // A private root, so only this call's copy is looked at.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cleanup-check-'));
        try {
            const bad = [{ file: 'discord.js', from: 'no such anchor in discord.js', to: '' }];
            assert.throws(() => H.copyBundle(bad, { tmpRoot: root }), /matched 0 times/);
            assert.deepStrictEqual(fs.readdirSync(root), [], 'the failed copy was left behind');
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
    await check('negative control: with the old pre-gate cache back in discord.js, the stranger gets "Back online"', async () => {
        const copy = H.copyBundle([{
            file: 'discord.js',
            from: '    if (!senderId) return;\n',
            to: '    if (!senderId) return;\n    if (!ownerDmChannelId) ownerDmChannelId = msg.channel_id;\n',
        }]);
        try {
            const o = await backOnlineScenario(copy.dir);
            assert.throws(() => assertNothingToStranger(o), /the stranger received: \["Back online/);
        } finally {
            copy.cleanup();
        }
    });
    await check('negative control: a noteOwnerChat call before the owner gate fails the stranger case', async () => {
        const copy = H.copyBundle([{
            file: 'message-handler.js',
            from: '    if (!combinedText && !media) return;\n',
            to: '    if (!combinedText && !media) return;\n    if (typeof deps.noteOwnerChat === \'function\') deps.noteOwnerChat(chatId);\n',
        }]);
        try {
            const before = failures;
            const quiet = console.log;
            const lines = [];
            console.log = (l) => lines.push(String(l));
            try { await handlerCases(copy.dir, 'mutant'); } finally { console.log = quiet; }
            const strangerLine = lines.find((l) => l.includes('a stranger\'s DM never notes the owner chat'));
            failures = before; // the mutant is expected to fail; only its verdict below counts
            assert.ok(strangerLine && strangerLine.startsWith('FAIL:'), `the mutant passed the stranger case: ${strangerLine}`);
        } finally {
            copy.cleanup();
        }
    });
}

(async () => {
    if (OTHER_BUNDLE) {
        console.log(`Stranger-DM cases against ${OTHER_BUNDLE}`);
        await strangerWhileOpenFailed(OTHER_BUNDLE, 'other bundle');
        await endToEnd(OTHER_BUNDLE, 'other bundle');
    } else {
        await handlerCases(BUNDLE, 'handler');
        await discordCases(BUNDLE);
        await endToEnd(BUNDLE, 'e2e');
        await negativeControls();
    }
    if (failures) {
        console.log(`\n${failures} check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll owner DM channel checks passed.');
    process.exit(0);
})();
