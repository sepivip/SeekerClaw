// main-boot-harness.js — shared helper for end-to-end chat-ingress tests (not a test itself).
//
// Boots the REAL main.js in a child process against local stubs and lets a test script drive it:
//   - every outbound https request is redirected to a stub HTTP server in this process
//     (Telegram Bot API, Anthropic Messages, Discord REST); DNS for any other host fails;
//   - the Discord gateway (wss://gateway.discord.gg) is served by a local WebSocket server;
//   - the Android bridge is a stub on 127.0.0.1:8765 that records every call;
//   - the control server's 127.0.0.1:8766 listen is moved to an ephemeral port.
// The workspace is seeded by tests/live/_shared/fixture.js (provider claude/api_key, owner set).
//
// A scenario gets a `boot` handle:
//   boot.tgDeliver([message, ...])  Telegram: queue raw Bot API messages for the next getUpdates
//   boot.tgDeliverAndWait([...])    the same, then wait until main.js has taken the batch and
//                                   polled again (so every message in it went through ingress)
//   boot.gwDispatch(type, data)     Discord: send a gateway dispatch (op 0)
//   boot.waitFor(pred, what, ms)    poll until pred() is truthy (throws with `what` on timeout)
//   boot.settle(pred, ms)           poll until pred() is truthy or ms pass; never throws
//   boot.sleep(ms)
//   boot.log()                      the child's node_debug.log so far
//   boot.rec                        everything the stubs saw (see newRecord below)
// The model stub is the scenario's `model(call)`: return { tool: { name, input } } or { text }.
//
// Also exported: copyBundle(mutations) for built-in negative controls (a temp copy of the bundle
// with exact-once string replacements that match LF or CRLF), and the fixture identities the
// scenarios use.

'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const BUNDLE = fs.realpathSync(path.join(ROOT, 'app', 'src', 'main', 'assets', 'nodejs-project'));
const { seedFixture, CANON_BRIDGE_TOKEN } = require(path.join(ROOT, 'tests', 'live', '_shared', 'fixture.js'));

const TG_OWNER = 100000001;           // the fixture's ownerId, as Telegram sends it (a number)
const DC_OWNER = '200000001';
const DC_OWNER_DM = '300000001';      // the owner's DM channel with the bot
const BOT_USERNAME = 'owner_gate_harness_bot';
const CLAUDE_MODEL = (() => {
    const reg = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'model-registry.json'), 'utf8'));
    return reg.providers.find((p) => p.id === 'claude').defaultModel;
})();

// ============================================================================
// The preload. Stringified into the child; it must not close over anything in this file.
// ============================================================================
function childPreload() {
    'use strict';
    const http = require('http');
    const https = require('https');
    const net = require('net');
    const dns = require('dns');
    const util = require('util');
    const H = JSON.parse(process.env.SC_BOOT_HARNESS);

    const realLookup = dns.lookup;
    dns.lookup = function lookup(hostname, options, callback) {
        const cb = typeof options === 'function' ? options : callback;
        if (hostname === 'localhost' || net.isIP(String(hostname))) return realLookup.apply(this, arguments);
        const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname} (no network in the boot harness)`), { code: 'ENOTFOUND', hostname });
        process.nextTick(cb, err);
        return {};
    };

    const realHttpRequest = http.request;
    function requestArgs(args) {
        let url = null;
        let opts = {};
        let cb;
        for (const a of args) {
            if (typeof a === 'string') url = new URL(a);
            else if (a instanceof URL) url = a;
            else if (typeof a === 'function') cb = a;
            else if (a && typeof a === 'object') opts = a;
        }
        if (url) opts = Object.assign({ protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname + url.search }, opts);
        return { opts, cb };
    }
    https.request = function request(...args) {
        const { opts, cb } = requestArgs(args);
        const host = String(opts.hostname || opts.host || 'localhost').replace(/:\d+$/, '');
        if (host === 'gateway.discord.gg') {
            const o = Object.assign({}, opts, { createConnection: () => net.connect(H.gatewayPort, '127.0.0.1') });
            delete o.agent;
            return realHttpRequest(o, cb);
        }
        const o = Object.assign({}, opts, {
            protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port: H.stubPort, agent: false,
            headers: Object.assign({}, opts.headers || {}, { 'x-sc-host': host }),
        });
        delete o.createConnection;
        return realHttpRequest(o, cb);
    };
    https.get = function get(...args) {
        const req = https.request(...args);
        req.end();
        return req;
    };

    const realListen = net.Server.prototype.listen;
    net.Server.prototype.listen = function listen(...args) {
        const a0 = args[0];
        if (a0 === 8766 || (a0 && typeof a0 === 'object' && Number(a0.port) === 8766)) {
            args[0] = typeof a0 === 'object' ? Object.assign({}, a0, { port: 0 }) : 0;
        }
        return realListen.apply(this, args);
    };

    // Optional: shorten ONLY the confirmation timeout (tools/index.js requestConfirmation arms a
    // 60 s timer whose callback deletes the pending entry), so expiry can be observed quickly.
    if (H.confirmTimeoutMs) {
        const realSetTimeout = global.setTimeout;
        const shortened = function setTimeout(fn, ms, ...rest) {
            if (ms === 60000 && typeof fn === 'function' && /pendingConfirmations\.delete/.test(String(fn))) ms = H.confirmTimeoutMs;
            return realSetTimeout.call(this, fn, ms, ...rest);
        };
        shortened[util.promisify.custom] = realSetTimeout[util.promisify.custom];
        global.setTimeout = shortened;
    }
}

// ============================================================================
// Parent side
// ============================================================================
function json(res, status, obj) {
    const s = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
    res.end(s);
}

function newRecord() {
    return {
        tgSends: [],     // { method, chatId, text } for sendMessage / sendRichMessage
        tgMethods: [],   // every Bot API method called, in order
        dcSends: [],     // { channelId, content } for POST /channels/:id/messages
        dcRest: [],      // 'METHOD /path' for every Discord REST call
        ai: [],          // { n, toolResults: [string] } per model call
        bridge: [],      // { url, body } per Android bridge call
        other: [],       // unexpected hosts
    };
}

/** Plain recursive copy (fs.cpSync is still experimental on Node 18). */
function copyDir(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, e.name);
        const d = path.join(dst, e.name);
        if (e.isDirectory()) copyDir(s, d);
        else if (e.isFile()) fs.copyFileSync(s, d);
    }
}

/**
 * Apply one { from, to } to `src`. `from` must occur exactly once, so a mutation that no longer
 * matches the code fails loudly instead of testing nothing. Each "\n" in `from` matches LF or
 * CRLF, so the anchors work on a Windows checkout (core.autocrlf=true); the "\n"s in `to` are
 * written with the line ending of the text they replace.
 */
function applyMutation(src, m) {
    const pattern = m.from.split('\n')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('\\r?\\n');
    const found = src.match(new RegExp(pattern, 'g')) || [];
    if (found.length !== 1) {
        throw new Error(`mutation anchor in ${m.file} matched ${found.length} times (want 1): ${m.from.slice(0, 80)}`);
    }
    const eol = found[0].includes('\r\n') || (!found[0].includes('\n') && src.includes('\r\n')) ? '\r\n' : '\n';
    const at = src.indexOf(found[0]);
    return src.slice(0, at) + m.to.split('\n').join(eol) + src.slice(at + found[0].length);
}

/**
 * A temp copy of the bundle with each { file, from, to } applied (see applyMutation).
 * If any step fails, the copy is removed before the error is thrown.
 * @param {{ tmpRoot?: string }} [opts] where to make the copy (default: the OS temp dir)
 * @returns {{ dir: string, cleanup: Function }}
 */
function copyBundle(mutations, opts = {}) {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(opts.tmpRoot || os.tmpdir(), 'sc-mutant-')));
    const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
    const dir = path.join(tmp, 'nodejs-project');
    try {
        copyDir(BUNDLE, dir);
        for (const m of mutations) {
            const f = path.join(dir, m.file);
            fs.writeFileSync(f, applyMutation(fs.readFileSync(f, 'utf8'), m));
        }
    } catch (err) {
        cleanup();
        throw err;
    }
    return { dir, cleanup };
}

function messageText(method, body) {
    if (!body) return '';
    if (method === 'sendMessage') return String(body.text || '');
    if (method === 'sendRichMessage') return String((body.rich_message && body.rich_message.markdown) || '');
    return '';
}

function startStub(rec, state, opts) {
    const server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let parsed = null;
            try { parsed = body ? JSON.parse(body) : null; } catch (_) { /* not JSON */ }
            const host = req.headers['x-sc-host'];
            const now = Math.floor(Date.now() / 1000);

            if (host === 'api.telegram.org') {
                const method = req.url.split('?')[0].split('/').pop();
                rec.tgMethods.push(method);
                if (method === 'getMe') return json(res, 200, { ok: true, result: { id: 999000, is_bot: true, first_name: 'Harness', username: BOT_USERNAME } });
                if (method === 'getUpdates') {
                    if (parsed && parsed.offset === -1) return json(res, 200, { ok: true, result: [] });
                    const pollNo = ++state.polls; // long polls only, in arrival order
                    const reply = () => {
                        const updates = state.tgQueue.splice(0);
                        // Remember which poll carried each update, so a waiter can require a LATER
                        // poll: main.js sends the next one only after it handled this batch.
                        for (const u of updates) state.tgTakenAt.set(u.update_id, pollNo);
                        json(res, 200, { ok: true, result: updates });
                    };
                    if (state.tgQueue.length) return reply();
                    const t = setTimeout(() => { state.tgWaiter = null; reply(); }, 400);
                    state.tgWaiter = () => { clearTimeout(t); state.tgWaiter = null; reply(); };
                    res.on('close', () => { clearTimeout(t); if (state.tgWaiter) state.tgWaiter = null; });
                    return undefined;
                }
                if (method === 'sendMessage' || method === 'sendRichMessage') {
                    rec.tgSends.push({ method, chatId: parsed && parsed.chat_id, text: messageText(method, parsed) });
                    return json(res, 200, { ok: true, result: { message_id: 5000 + rec.tgSends.length, date: now, chat: { id: parsed && parsed.chat_id } } });
                }
                return json(res, 200, { ok: true, result: true });
            }

            if (host === 'api.anthropic.com') {
                if (req.method !== 'POST' || !/\/v1\/messages$/.test(req.url.split('?')[0])) return json(res, 200, {});
                const toolResults = [];
                for (const m of (parsed && parsed.messages) || []) {
                    if (Array.isArray(m.content)) for (const b of m.content) if (b && b.type === 'tool_result') toolResults.push(JSON.stringify(b.content));
                }
                const call = { n: rec.ai.length + 1, toolResults };
                rec.ai.push(call);
                const out = opts.model(call) || { text: 'ok' };
                const base = { id: 'msg_harness_' + call.n, type: 'message', role: 'assistant', model: CLAUDE_MODEL, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
                if (out.tool) {
                    return json(res, 200, Object.assign(base, { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_harness_' + call.n, name: out.tool.name, input: out.tool.input || {} }] }));
                }
                return json(res, 200, Object.assign(base, { stop_reason: 'end_turn', content: [{ type: 'text', text: out.text }] }));
            }

            if (host === 'discord.com') {
                const route = req.method + ' ' + req.url.split('?')[0].replace(/^\/api\/v\d+/, '');
                rec.dcRest.push(route);
                const custom = opts.discordRest ? opts.discordRest(route, parsed) : null;
                if (custom) return json(res, custom.status, custom.body || {});
                if (route === 'POST /users/@me/channels') {
                    // Only the configured owner's DM exists here: an open for anyone else is refused,
                    // so a regression that opened another user's DM could not pass as the owner's.
                    if (!parsed || parsed.recipient_id !== DC_OWNER) return json(res, 400, { message: 'unexpected recipient_id', code: 50035 });
                    return json(res, 200, { id: DC_OWNER_DM, type: 1 });
                }
                const m = route.match(/^POST \/channels\/([^/]+)\/messages$/);
                if (m) {
                    rec.dcSends.push({ channelId: m[1], content: String(parsed && parsed.content) });
                    return json(res, 200, { id: 'r' + rec.dcSends.length, channel_id: m[1], content: parsed && parsed.content });
                }
                res.writeHead(204);
                return res.end();
            }

            if (host === 'public.jupiterapi.com') return json(res, 200, {}); // main.js's boot-time label refresh
            rec.other.push(String(host) + ' ' + req.method + ' ' + req.url);
            return json(res, 404, { error: 'not stubbed by the boot harness' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startGateway(state, opts) {
    // The parent may load the bundle's ws for the server side: only the child is under test.
    const WebSocket = require(path.join(BUNDLE, 'node_modules', 'ws'));
    const wss = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    wss.on('connection', (sock) => {
        state.gwSock = sock;
        sock.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }));
        sock.on('message', (data) => {
            let p;
            try { p = JSON.parse(String(data)); } catch (_) { return; }
            if (p.op === 1) sock.send(JSON.stringify({ op: 11 }));
            if (p.op === 2) {
                sock.send(JSON.stringify({ op: 0, t: 'READY', s: ++state.gwSeq, d: { session_id: 'harness-session', resume_gateway_url: 'wss://gateway.discord.gg', user: { id: '999000', username: BOT_USERNAME } } }));
                state.gwReady = true;
                if (opts.onIdentify) opts.onIdentify();
            }
        });
    });
    return new Promise((resolve) => wss.on('listening', () => resolve(wss)));
}

function startBridge(rec) {
    const server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let parsed = null;
            try { parsed = body ? JSON.parse(body) : null; } catch (_) { /* not JSON */ }
            rec.bridge.push({ url: req.url, body: parsed });
            json(res, 200, {});
        });
    });
    return new Promise((resolve, reject) => {
        server.once('error', (e) => reject(new Error(`stub bridge could not bind 127.0.0.1:8765 (${e.code || e.message})`)));
        server.listen(8765, '127.0.0.1', () => resolve(server));
    });
}

function closeServer(s) {
    if (!s) return Promise.resolve();
    if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
    return new Promise((resolve) => s.close(() => resolve()));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Boots [opts.bundle]/main.js for [opts.channel], runs `script(boot)`, tears everything down.
 * @param {object} opts
 * @param {string} [opts.bundle]       bundle dir (default: the real one)
 * @param {'telegram'|'discord'} [opts.channel]
 * @param {Function} opts.model        (call) => { tool } | { text }
 * @param {Function} [opts.discordRest] (route, body) => { status, body } | null (default handling)
 * @param {Function} [opts.onIdentify] Discord: called right after READY is sent
 * @param {number} [opts.confirmTimeoutMs] shorten the 60 s confirmation timeout
 * @param {Function} script            async (boot) => any; its result is returned
 */
async function runBoot(opts, script) {
    const channel = opts.channel || 'telegram';
    const bundle = opts.bundle || BUNDLE;
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-boot-')));
    const files = path.join(tmp, 'files');
    const ws = path.join(files, 'workspace');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home);
    seedFixture(ws, {
        provider: 'claude',
        authConfig: { authType: 'api_key', anthropicApiKey: 'sk-ant-api03-BOOT-HARNESS-PLACEHOLDER-NOT-A-KEY' },
        model: CLAUDE_MODEL,
        ownerId: String(TG_OWNER),
    });
    if (channel === 'discord') {
        const cfgPath = path.join(ws, 'config.json');
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        Object.assign(cfg, { channel: 'discord', discordBotToken: 'BOOT.HARNESS.PLACEHOLDER-NOT-A-TOKEN', discordOwnerId: DC_OWNER });
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
    }
    fs.writeFileSync(path.join(files, 'bridge_token'), CANON_BRIDGE_TOKEN);
    const preload = path.join(tmp, 'boot-preload.cjs'); // .cjs: never ESM, whatever is above tmp
    fs.writeFileSync(preload, `(${childPreload.toString()})();\n`);

    const rec = newRecord();
    const state = { tgQueue: [], tgWaiter: null, polls: 0, tgTakenAt: new Map(), nextUpdateId: 7000, nextMessageId: 70, gwSock: null, gwSeq: 1, gwReady: false };
    const logPath = path.join(ws, 'node_debug.log');
    const readLog = () => { try { return fs.readFileSync(logPath, 'utf8'); } catch (_) { return ''; } };
    let stub = null;
    let gateway = null;
    let bridge = null;
    let child = null;
    let stderr = '';
    let exited = null;

    const boot = {
        rec,
        log: readLog,
        sleep,
        tgDeliver(messages) {
            const now = Math.floor(Date.now() / 1000);
            for (const m of messages) {
                state.tgQueue.push({ update_id: ++state.nextUpdateId, message: Object.assign({ message_id: ++state.nextMessageId, date: now }, m) });
            }
            if (state.tgWaiter) state.tgWaiter();
        },
        async tgDeliverAndWait(messages, ms = 10000) {
            boot.tgDeliver(messages);
            const last = state.nextUpdateId; // the batch's final update_id
            // Some poll carries the batch (the one waiting now, or the next to arrive). main.js
            // handles every update in it synchronously and only then sends another poll, so a poll
            // numbered after the carrier proves the whole batch went through ingress.
            await boot.waitFor(() => state.tgTakenAt.has(last) && state.polls > state.tgTakenAt.get(last), 'main.js to take the batch and poll again', ms);
        },
        async settle(pred, ms) {
            const end = Date.now() + ms;
            while (!pred() && Date.now() < end && exited === null) await sleep(25);
        },
        gwDispatch(type, data) {
            if (!state.gwSock) throw new Error('no gateway connection yet');
            state.gwSock.send(JSON.stringify({ op: 0, t: type, s: ++state.gwSeq, d: data }));
        },
        async waitFor(pred, what, ms = 10000) {
            const end = Date.now() + ms;
            for (;;) {
                if (exited !== null) throw new Error(`main.js exited (${exited}) while waiting for ${what}`);
                const v = pred();
                if (v) return v;
                if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
                await sleep(25);
            }
        },
    };

    try {
        stub = await startStub(rec, state, opts);
        gateway = channel === 'discord' ? await startGateway(state, opts) : null;
        bridge = await startBridge(rec);
        const env = Object.assign({}, process.env, {
            HOME: home,
            USERPROFILE: home,
            SC_BOOT_HARNESS: JSON.stringify({
                stubPort: stub.address().port,
                gatewayPort: gateway ? gateway.address().port : 0,
                confirmTimeoutMs: opts.confirmTimeoutMs || 0,
            }),
        });
        for (const k of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_ENV']) delete env[k];
        child = spawn(process.execPath, ['-r', preload, path.join(bundle, 'main.js'), ws], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stderr.on('data', (c) => { stderr += c; });
        child.stdout.resume();
        child.on('exit', (code, signal) => { exited = signal || code; });

        if (channel === 'telegram') await boot.waitFor(() => rec.tgMethods.filter((m) => m === 'getUpdates').length >= 2, 'the first long poll');
        else await boot.waitFor(() => state.gwReady, 'the gateway READY');
        return await script(boot);
    } catch (e) {
        const tail = readLog().split('\n').slice(-30).join('\n    ');
        e.message += `\n  stderr: ${stderr.slice(-1200)}\n  log tail:\n    ${tail}`;
        throw e;
    } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await new Promise((r) => child.once('exit', r));
        }
        await closeServer(stub);
        if (gateway) {
            for (const c of gateway.clients) c.terminate();
            await new Promise((r) => gateway.close(() => r()));
        }
        await closeServer(bridge);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

/** Lines of a node_debug.log ("LEVEL|epochMs|message") whose message contains `needle`. */
function logLines(logText, needle) {
    return logText.split('\n').filter((l) => l.includes(needle));
}

module.exports = {
    runBoot, copyBundle, applyMutation, logLines, sleep,
    BUNDLE, TG_OWNER, DC_OWNER, DC_OWNER_DM, BOT_USERNAME,
};
