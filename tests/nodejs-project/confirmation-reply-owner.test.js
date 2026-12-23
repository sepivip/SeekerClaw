#!/usr/bin/env node
// confirmation-reply-owner.test.js — BAT-1784 Part A. Only the owner's own plain-text reply
// answers a pending tool confirmation; nobody else in a Telegram group can approve, deny, extend
// or nudge it, and their messages go on to the normal owner gate.
//
// SECTIONS
//   1. confirmation/reply.js decision table (pure).
//   2. chat-ingress.js with real Telegram Bot API message shapes and a real pending entry.
//   3. message-handler.js: /approve and /deny commands never resolve a confirmation.
//   4. End to end: the REAL main.js boots against stub Telegram / Anthropic / Discord / bridge
//      servers (main-boot-harness.js); the stub model asks for android_location, which is
//      confirmation-gated, and the scenario answers the card from different senders.
//        4a. Telegram group: member and anonymous-admin replies leave it pending, the owner's
//            /approve@another_bot draws a reminder, the owner's "yes" runs the tool once.
//        4b. Telegram group, expiry: a member's YES does not answer; the request times out and a
//            late owner YES is an ordinary message, so the tool never runs.
//        4c. Discord DM: the owner's reply still answers (no regression on the other channel).
//   5. Built-in negative controls: 4a on temp copies of the bundle with (i) the owner check and
//      (ii) the /cmd@bot binding removed from confirmation/reply.js must FAIL, each for the
//      expected reason.
//
// SC_TEST_BUNDLE=<dir> runs only the end-to-end scenarios against another bundle (used to show
// they fail on code without the fix); the default run uses this checkout's bundle.
//
// Run:  node tests/nodejs-project/confirmation-reply-owner.test.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./main-boot-harness');

const BUNDLE = H.BUNDLE;
const OTHER_BUNDLE = process.env.SC_TEST_BUNDLE ? fs.realpathSync(process.env.SC_TEST_BUNDLE) : null;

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

// ── Telegram Bot API shapes (as getUpdates delivers them) ───────────────────
const OWNER_ID = H.TG_OWNER;
const GROUP = { id: -1001234567890, title: 'Harness group', type: 'supergroup' };
const OWNER = { id: OWNER_ID, is_bot: false, first_name: 'Owner', username: 'harness_owner', language_code: 'en' };
const MEMBER = { id: 100000002, is_bot: false, first_name: 'Member', username: 'harness_member', language_code: 'en' };
// An anonymous group admin posts as the group: `from` is Telegram's placeholder bot.
const ANON_ADMIN = { id: 1087968824, is_bot: true, first_name: 'Group', username: 'GroupAnonymousBot' };

function text(from, body, chat = GROUP) {
    const m = { from, chat, text: body };
    const cmd = /^\/\S+/.exec(body);
    if (cmd) m.entities = [{ offset: 0, length: cmd[0].length, type: 'bot_command' }];
    return m;
}
function anonymous(body) {
    return Object.assign(text(ANON_ADMIN, body), { sender_chat: { id: GROUP.id, title: GROUP.title, type: GROUP.type } });
}

const REPLY = 'Harness: here is where your phone is.';
const NAG = /^⏳ Reply YES or NO/;
const askLocation = (call) => (call.n === 1 ? { tool: { name: 'android_location', input: {} } } : { text: REPLY });

// ============================================================================
// 1. Decision table
// ============================================================================
async function decisionTable() {
    const { decideConfirmationReply, parseConfirmationAnswer } = require(path.join(BUNDLE, 'confirmation', 'reply.js'));
    const pending = { toolName: 'android_location' };
    const d = (over) => decideConfirmationReply(Object.assign({ pending, senderId: '100000001', ownerId: '100000001', text: 'YES', kind: 'text', botUsername: H.BOT_USERNAME }, over));

    await check('reply: the owner\'s YES / NO / /approve / /deny answer it, in any ASCII case', () => {
        assert.strictEqual(d({ text: 'YES' }).action, 'approve');
        assert.strictEqual(d({ text: ' yes ' }).action, 'approve');
        assert.strictEqual(d({ text: 'No' }).action, 'deny');
        assert.strictEqual(d({ text: '/approve' }).action, 'approve');
        assert.strictEqual(d({ text: '/DENY' }).action, 'deny');
        assert.strictEqual(d({ text: `/approve@${H.BOT_USERNAME.toUpperCase()}` }).action, 'approve');
    });
    await check('reply: anyone else, or no valid identity, is ignored (even with a perfect answer)', () => {
        assert.strictEqual(d({ senderId: '100000002' }).action, 'ignore');
        assert.strictEqual(d({ senderId: '100000002' }).looksLikeAnswer, true);
        assert.strictEqual(d({ senderId: '100000002', text: 'hello' }).looksLikeAnswer, false);
        assert.strictEqual(d({ senderId: null }).action, 'ignore');
        assert.strictEqual(d({ senderId: 'undefined' }).action, 'ignore');
        assert.strictEqual(d({ ownerId: '' }).action, 'ignore', 'no owner yet: nobody can answer');
        assert.strictEqual(d({ ownerId: '', senderId: '' }).action, 'ignore');
    });
    await check('reply: /approve@another_bot is not an answer; nor is it when this bot\'s name is unknown', () => {
        assert.strictEqual(d({ text: '/approve@another_bot' }).action, 'nag');
        assert.strictEqual(d({ text: `/approve@${H.BOT_USERNAME}`, botUsername: null }).action, 'nag');
        assert.strictEqual(parseConfirmationAnswer('/approve@another_bot', H.BOT_USERNAME), null);
    });
    await check('reply: near misses are not answers (long s, extra words, YES!)', () => {
        for (const t of ['yeſ', 'YES!', 'yes please', 'y', '/approved', '/approve now', 'NO.']) {
            assert.strictEqual(parseConfirmationAnswer(t, H.BOT_USERNAME), null, t);
        }
    });
    await check('reply: the owner\'s media or caption passes through; app-built text only nags', () => {
        assert.strictEqual(d({ kind: 'other', text: '' }).action, 'pass');
        assert.strictEqual(d({ kind: 'synthetic', text: '' }).action, 'nag');
        assert.strictEqual(d({ pending: undefined }).action, 'none');
    });
}

// ============================================================================
// 2. chat-ingress.js with real message shapes
// ============================================================================
function ingressHarness(ownerId = String(OWNER_ID)) {
    const { createChatIngress } = require(path.join(BUNDLE, 'chat-ingress.js'));
    const s = { pending: new Map(), queues: new Map(), queued: [], system: [], logs: [], answers: [] };
    s.ingress = createChatIngress({
        pendingConfirmations: s.pending,
        chatQueues: s.queues,
        handleMessage: async (m) => { s.queued.push(m); },
        sendSystemMessage: async (chatId, t) => { s.system.push({ chatId, text: t }); },
        getOwnerId: () => ownerId,
        getBotUsername: () => H.BOT_USERNAME,
        normalizeTelegramMessage: (m) => ({ chatId: m.chat.id, senderId: m.from ? String(m.from.id) : null, text: m.text || '', caption: m.caption || '' }),
        log: (m, lvl) => s.logs.push(`${lvl} ${m}`),
    });
    s.ask = (chatId = GROUP.id, toolName = 'android_location') => {
        s.pending.set(chatId, { toolName, timer: null, resolve: (v) => { s.answers.push(v); } });
    };
    s.flush = () => new Promise((r) => setImmediate(r));
    return s;
}
const warns = (s) => s.logs.filter((l) => l.startsWith('WARN') && l.includes('Ignored a reply from someone other than the owner'));

async function ingressCases() {
    await check('ingress: group members\' YES / NO / /approve@this_bot leave it pending, reach the owner gate, no reminder, one WARN', async () => {
        const s = ingressHarness();
        s.ask();
        for (const t of ['NO', 'YES', '/approve', `/approve@${H.BOT_USERNAME}`, 'what is this?']) s.ingress.handleTelegramMessage(text(MEMBER, t));
        await s.flush();
        assert.deepStrictEqual(s.answers, []);
        assert.ok(s.pending.has(GROUP.id), 'still pending');
        assert.strictEqual(s.queued.length, 5, 'every member message continues to handleMessage (the owner gate)');
        assert.deepStrictEqual(s.system, [], 'no "Reply YES or NO" to a member');
        assert.strictEqual(warns(s).length, 1, 'one WARN per pending request');
    });
    await check('ingress: anonymous admin and linked-channel posts cannot answer', async () => {
        const s = ingressHarness();
        s.ask();
        s.ingress.handleTelegramMessage(anonymous('YES'));
        s.ingress.handleTelegramMessage({
            from: { id: 777000, is_bot: false, first_name: 'Telegram' }, chat: GROUP, text: 'YES', is_automatic_forward: true,
            sender_chat: { id: -1009876543210, title: 'Harness channel', type: 'channel' },
            forward_origin: { type: 'channel', chat: { id: -1009876543210, title: 'Harness channel', type: 'channel' }, message_id: 12, date: 1766300000 },
        });
        await s.flush();
        assert.deepStrictEqual(s.answers, []);
        assert.strictEqual(s.queued.length, 2);
        assert.deepStrictEqual(s.system, []);
    });
    await check('ingress: the owner\'s forwarded YES, inline-bot YES and photo captioned /approve do not answer', async () => {
        const s = ingressHarness();
        s.ask();
        s.ingress.handleTelegramMessage(Object.assign(text(OWNER, 'YES'), { forward_origin: { type: 'user', sender_user: MEMBER, date: 1766300000 } }));
        s.ingress.handleTelegramMessage(Object.assign(text(OWNER, 'YES'), { via_bot: { id: 555000, is_bot: true, first_name: 'Inline', username: 'some_inline_bot' } }));
        s.ingress.handleTelegramMessage({
            from: OWNER, chat: GROUP, caption: '/approve', caption_entities: [{ offset: 0, length: 8, type: 'bot_command' }],
            photo: [{ file_id: 'AgACAgIAAxk-small', file_unique_id: 'AQADsmall', width: 90, height: 67, file_size: 1200 }],
        });
        await s.flush();
        assert.deepStrictEqual(s.answers, []);
        assert.strictEqual(s.queued.length, 3, 'they are queued as ordinary messages');
        assert.deepStrictEqual(s.system, [], 'and draw no reminder');
    });
    await check('ingress: the owner\'s /approve@another_bot draws one reminder; then /APPROVE@this_bot approves once', async () => {
        const s = ingressHarness();
        s.ask();
        s.ingress.handleTelegramMessage(text(OWNER, '/approve@another_bot'));
        s.ingress.handleTelegramMessage(text(OWNER, `/APPROVE@${H.BOT_USERNAME}`));
        s.ingress.handleTelegramMessage(text(OWNER, 'YES'));
        await s.flush();
        assert.strictEqual(s.system.length, 1);
        assert.match(s.system[0].text, NAG);
        assert.deepStrictEqual(s.answers, [true]);
        assert.ok(!s.pending.has(GROUP.id));
        assert.strictEqual(s.queued.length, 1, 'the YES after it is an ordinary message');
    });
    await check('ingress: with no owner set, nothing answers; app-built text (button taps) only nags the owner', async () => {
        const s = ingressHarness('');
        s.ask();
        s.ingress.handleTelegramMessage(text(OWNER, 'YES'));
        await s.flush();
        assert.deepStrictEqual(s.answers, []);
        const o = ingressHarness();
        o.ask();
        o.ingress.enqueueSyntheticMessage({ chatId: GROUP.id, senderId: String(OWNER_ID), text: 'yes' });
        await o.flush();
        assert.deepStrictEqual(o.answers, []);
        assert.strictEqual(o.system.length, 1);
        assert.strictEqual(o.queued.length, 0);
    });
    await check('ingress: Discord owner text answers; owner text with an attachment passes through; others ignored', async () => {
        const s = ingressHarness(H.DC_OWNER);
        const dm = H.DC_OWNER_DM;
        s.ask(dm);
        s.ingress.enqueueMessage({ chatId: dm, senderId: '200000009', text: 'yes', media: null });
        s.ingress.enqueueMessage({ chatId: dm, senderId: H.DC_OWNER, text: 'yes', media: { type: 'photo', url: 'https://cdn.discordapp.com/attachments/1/2/a.png' } });
        await s.flush();
        assert.deepStrictEqual(s.answers, []);
        assert.strictEqual(s.queued.length, 2);
        s.ingress.enqueueMessage({ chatId: dm, senderId: H.DC_OWNER, text: 'yes', media: null });
        await s.flush();
        assert.deepStrictEqual(s.answers, [true]);
    });
    await check('ingress: with nothing pending every message is queued unchanged', async () => {
        const s = ingressHarness();
        const m = text(MEMBER, 'YES');
        s.ingress.handleTelegramMessage(m);
        await s.flush();
        assert.strictEqual(s.queued.length, 1);
        assert.strictEqual(s.queued[0].text, 'YES');
        assert.deepStrictEqual(s.logs, []);
    });
}

// ============================================================================
// 3. message-handler.js commands
// ============================================================================
async function commandCases() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bat1784-mh-'));
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ botToken: 'placeholder', anthropicApiKey: 'placeholder', ownerId: String(OWNER_ID), channel: 'telegram' }));
    process.argv[2] = tmp;
    process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });
    const mh = require(path.join(BUNDLE, 'message-handler.js'));
    const noop = () => {};
    const s = { sent: [], answers: [], pending: new Map() };
    mh.init({
        getOwnerId: () => String(OWNER_ID),
        setOwnerId: noop,
        log: noop,
        sendMessage: async (chatId, t) => { s.sent.push(t); },
        pendingConfirmations: s.pending,
        createStatusReactionController: () => ({ setQueued: noop, setThinking: noop, setTool: noop, setDone: async () => {}, setError: async () => {}, clear: async () => {} }),
    });
    const send = async (t) => { try { await mh.handleMessage({ chatId: 'c1', senderId: String(OWNER_ID), text: t, messageId: 1 }); } catch (_) { /* past the command path the full agent is needed */ } };

    await check('command: /approve and /deny (any suffix) never resolve a pending confirmation', async () => {
        s.pending.set('c1', { toolName: 'android_location', timer: null, resolve: (v) => s.answers.push(v) });
        await send('/approve');
        await send('/deny');
        await send(`/approve@${H.BOT_USERNAME}`);
        assert.deepStrictEqual(s.answers, []);
        assert.ok(s.pending.has('c1'));
        assert.strictEqual(s.sent.length, 3);
        for (const t of s.sent) assert.strictEqual(t, 'That did not answer the android_location confirmation. Reply YES or NO to it as a plain message.');
    });
    await check('command: with nothing pending they say so', async () => {
        s.pending.clear();
        s.sent.length = 0;
        await send('/approve');
        await send('/deny');
        assert.deepStrictEqual(s.sent, ['No pending confirmation to approve.', 'No pending confirmation to deny.']);
    });
}

// ============================================================================
// 4. End to end
// ============================================================================
function tgObservation(boot) {
    const log = boot.log();
    const group = boot.rec.tgSends.filter((x) => x.chatId === GROUP.id);
    return {
        aiCalls: boot.rec.ai.length,
        location: boot.rec.bridge.filter((b) => b.url === '/location').length,
        nags: group.filter((x) => NAG.test(x.text)).length,
        replied: group.some((x) => x.text.includes(REPLY)),
        answered: H.logLines(log, '[Confirm] User replied'),
        ignoredWarns: H.logLines(log, 'Ignored a reply from someone other than the owner').length,
        timeouts: H.logLines(log, '[Confirm] Timeout for android_location').length,
        memberGateDrops: H.logLines(log, `Ignoring message from ${MEMBER.id} (not owner)`).length,
        anonGateDrops: H.logLines(log, `Ignoring message from ${ANON_ADMIN.id} (not owner)`).length,
        secondCall: boot.rec.ai[1] ? boot.rec.ai[1].toolResults.join(' ') : null,
    };
}
const CARD = /Action requires confirmation/;
const cardIn = (boot, chatId) => boot.rec.tgSends.some((x) => x.chatId === chatId && CARD.test(x.text));

/** 4a. Returns { members, final } observations. */
function groupScenario(bundle) {
    return H.runBoot({ bundle, channel: 'telegram', model: askLocation }, async (boot) => {
        boot.tgDeliver([text(OWNER, 'Where is my phone right now?')]);
        await boot.waitFor(() => cardIn(boot, GROUP.id), 'the confirmation card in the group');
        await boot.tgDeliverAndWait([
            text(MEMBER, 'NO'),
            text(MEMBER, 'YES'),
            text(MEMBER, '/approve'),
            text(MEMBER, `/approve@${H.BOT_USERNAME}`),
            anonymous('YES'),
            text(MEMBER, 'is this thing on?'),
        ]);
        await boot.sleep(500); // time for anything the batch set off (a resolved turn's next model call)
        const members = tgObservation(boot);
        boot.tgDeliver([text(OWNER, '/approve@another_bot'), text(OWNER, 'yes')]);
        await boot.waitFor(() => boot.rec.tgSends.some((x) => x.chatId === GROUP.id && x.text.includes(REPLY)), 'the final reply in the group');
        // The queued member messages reach the owner gate once the turn ends.
        const drops = () => { const o = tgObservation(boot); return o.memberGateDrops + o.anonGateDrops; };
        await boot.settle(() => drops() >= 6, 5000);
        await boot.sleep(200);
        return { members, final: tgObservation(boot) };
    });
}

function assertOwnerOnly({ members: m, final: f }) {
    assert.deepStrictEqual(m.answered, [], `a non-owner reply settled the confirmation: ${m.answered.join(' | ')}`);
    assert.strictEqual(m.aiCalls, 1, 'the turn moved on before the owner answered');
    assert.strictEqual(m.location, 0, 'the gated tool ran before the owner answered');
    assert.strictEqual(m.nags, 0, 'a non-owner message drew the "Reply YES or NO" reminder');
    assert.strictEqual(m.ignoredWarns, 1, 'expected exactly one "Ignored a reply" WARN');
    assert.strictEqual(f.nags, 1, `the owner's /approve@another_bot should draw exactly one reminder (answers: ${f.answered.join(' | ')})`);
    assert.strictEqual(f.answered.length, 1, 'expected exactly one answer');
    assert.ok(f.answered[0].includes('"yes"') && f.answered[0].includes('APPROVED'), `the owner's /approve@another_bot answered instead of their "yes": ${f.answered[0]}`);
    assert.strictEqual(f.location, 1, 'the approved tool should run exactly once');
    assert.strictEqual(f.aiCalls, 2, 'non-owner messages must not start turns');
    assert.ok(f.replied, 'the reply reached the group');
    assert.ok(f.secondCall && !f.secondCall.includes('Action canceled'), 'the tool result should not be a cancellation');
    assert.strictEqual(f.ignoredWarns, 1, 'still one WARN for the whole request');
    assert.strictEqual(f.memberGateDrops, 5, 'every member message is dropped by the owner gate');
    assert.strictEqual(f.anonGateDrops, 1, 'the anonymous-admin post is dropped by the owner gate');
}

/** 4b. A member's YES, then expiry, then a late owner YES. */
function expiryScenario(bundle) {
    return H.runBoot({ bundle, channel: 'telegram', model: askLocation, confirmTimeoutMs: 1500 }, async (boot) => {
        boot.tgDeliver([text(OWNER, 'Where is my phone right now?')]);
        await boot.waitFor(() => cardIn(boot, GROUP.id), 'the confirmation card in the group');
        await boot.tgDeliverAndWait([text(MEMBER, 'YES')]);
        await boot.waitFor(() => boot.rec.ai.length >= 2, 'the turn to continue after the request ended', 8000);
        await boot.waitFor(() => boot.rec.tgSends.some((x) => x.chatId === GROUP.id && x.text.includes(REPLY)), 'the reply after the request ended');
        const ended = tgObservation(boot);
        boot.tgDeliver([text(OWNER, 'YES')]);
        await boot.waitFor(() => boot.rec.ai.length >= 3, 'the late YES to run as an ordinary message');
        await boot.sleep(300);
        return { ended, final: tgObservation(boot) };
    });
}

function assertExpiry({ ended: e, final: f }) {
    assert.deepStrictEqual(e.answered, [], `a member's YES answered the confirmation: ${e.answered.join(' | ')}`);
    assert.strictEqual(e.timeouts, 1, 'the request should have timed out');
    assert.ok(e.secondCall && e.secondCall.includes('Action canceled'), 'the model should see a cancellation');
    assert.strictEqual(f.location, 0, 'the tool ran without the owner\'s answer');
    assert.deepStrictEqual(f.answered, [], 'the late YES answered an expired request');
}

/** 4c. Discord DM: the owner's reminder and answer. */
function discordScenario(bundle) {
    return H.runBoot({ bundle, channel: 'discord', model: askLocation }, async (boot) => {
        let n = 0;
        const dm = (content) => boot.gwDispatch('MESSAGE_CREATE', {
            id: '9100000000000000' + (++n), channel_id: H.DC_OWNER_DM, type: 0, content, attachments: [], embeds: [], mentions: [],
            author: { id: H.DC_OWNER, username: 'harness_owner', global_name: 'Owner', discriminator: '0' },
            timestamp: new Date().toISOString(), tts: false, pinned: false, mention_everyone: false, flags: 0,
        });
        const sends = () => boot.rec.dcSends.filter((x) => x.channelId === H.DC_OWNER_DM);
        dm('Where is my phone right now?');
        await boot.waitFor(() => sends().some((x) => CARD.test(x.content)), 'the confirmation card in the DM');
        dm('maybe later');
        await boot.waitFor(() => sends().some((x) => NAG.test(x.content)), 'the reminder');
        dm('YES');
        await boot.waitFor(() => sends().some((x) => x.content.includes(REPLY)), 'the final reply');
        const log = boot.log();
        return {
            nags: sends().filter((x) => NAG.test(x.content)).length,
            location: boot.rec.bridge.filter((b) => b.url === '/location').length,
            answered: H.logLines(log, '[Confirm] User replied'),
        };
    });
}

async function endToEnd(bundle, tag) {
    await check(`${tag}: Telegram group — only the owner's "yes" answers; members and anonymous admins are ignored`, async () => {
        assertOwnerOnly(await groupScenario(bundle));
    });
    await check(`${tag}: Telegram group — a member's YES does not answer; expiry cancels; a late owner YES runs nothing`, async () => {
        assertExpiry(await expiryScenario(bundle));
    });
    await check(`${tag}: Discord DM — the owner's reminder and YES still work`, async () => {
        const o = await discordScenario(bundle);
        assert.strictEqual(o.nags, 1);
        assert.strictEqual(o.location, 1);
        assert.strictEqual(o.answered.length, 1);
        assert.ok(o.answered[0].includes('"YES"') && o.answered[0].includes('APPROVED'), o.answered[0]);
    });
}

// ============================================================================
// 5. Built-in negative controls
// ============================================================================
async function negativeControls() {
    const controls = [
        {
            name: 'owner check removed from confirmation/reply.js',
            mutation: { file: 'confirmation/reply.js', from: 'if (!isChatUserId(ownerId) || !isChatUserId(senderId) || senderId !== ownerId) {', to: 'if (false) {' },
            expect: /a non-owner reply settled the confirmation/,
        },
        {
            name: '/cmd@bot binding removed from confirmation/reply.js',
            mutation: { file: 'confirmation/reply.js', from: 'if (m[2] !== undefined) {', to: 'if (false) {' },
            expect: /should draw exactly one reminder/,
        },
    ];
    for (const c of controls) {
        await check(`negative control: 4a fails with the ${c.name}`, async () => {
            const copy = H.copyBundle([c.mutation]);
            try {
                const obs = await groupScenario(copy.dir);
                assert.throws(() => assertOwnerOnly(obs), c.expect);
            } finally {
                copy.cleanup();
            }
        });
    }
}

(async () => {
    if (OTHER_BUNDLE) {
        console.log(`End-to-end scenarios against ${OTHER_BUNDLE}`);
        await endToEnd(OTHER_BUNDLE, 'other bundle');
    } else {
        await decisionTable();
        await ingressCases();
        await commandCases();
        await endToEnd(BUNDLE, 'e2e');
        await negativeControls();
    }
    if (failures) {
        console.log(`\n${failures} check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll owner-only confirmation checks passed.');
    process.exit(0);
})();
