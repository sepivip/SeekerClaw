#!/usr/bin/env node
// tests/live/anthropic/small-budget.probe.js
// ─────────────────────────────────────────────────────────────────────────────
// BAT-1786 (D6): do the agent's three small-budget Claude calls still return text on
// models that always think?
//
// Thinking tokens count toward `max_tokens`, and Opus 5.5 / Opus 5.6 / Sonnet 5.6 / Fable
// think even when the request does not ask for it. Three calls in ai.js use a small budget:
//
//   vision   visionAnalyzeImage, 400 by default plus 1024 for thinking → the REAL function
//   session  generateSessionSummary, 500          → the REAL saveSessionSummary
//   context  summarizeOldMessages, 256            → not exported and only reached at 85% of the
//            context window, so its body is rebuilt here from the same literals. The probe refuses
//            to run if those literals change in ai.js (pinContextSource).
//
// Every response is classified from the wire, BEFORE ai.js substitutes a placeholder:
//   text       200 with nonblank parsed text
//   exhausted  200, no text, stop_reason "max_tokens"  → a budget failure
//   refusal    stop_reason "refusal"                   → not a budget failure
//   empty      200, no text, any other stop_reason     → not a budget failure, look at it
//   error      no response, or any status but 200      → not a budget failure
//
// USAGE
//   op run --env-file=tests/live/anthropic/.env.op -- node tests/live/anthropic/small-budget.probe.js
//   node tests/live/anthropic/small-budget.probe.js --self-check      # offline, no credentials
//   … --mode setup_token --runs 1 --models claude-opus-5-6 --calls vision,session
//
// Credentials: ANTHROPIC_API_KEY / SETUP_TOKEN from the environment, or .env.test. Never printed.
// The seeded config.json holds the credential, so each worker's fixture lives in a temp directory
// that is removed when the run ends.
//
// Exit: 0 = every call returned text; 2 = at least one did not; 1 = setup error.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const { loadEnvTest, redact, redactIn } = require('../_shared/env');
const { seedFixture } = require('../_shared/fixture');

const BUNDLE = path.resolve(__dirname, '..', '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');
const IMAGE = path.join(__dirname, 'small-budget-image.jpg');
const CALLS = ['vision', 'session', 'context'];
const AUTH = {
    apikey: { type: 'api_key', field: 'anthropicApiKey', env: 'ANTHROPIC_API_KEY' },
    setup_token: { type: 'setup_token', field: 'setupToken', env: 'SETUP_TOKEN' },
};

// ── classification (pure) ───────────────────────────────────────────────────
function classify({ status, text, stopReason }) {
    if (status !== 200) return 'error';
    if (stopReason === 'refusal') return 'refusal';
    if (typeof text === 'string' && text.trim()) return 'text';
    return stopReason === 'max_tokens' ? 'exhausted' : 'empty';
}

// ── the context summarizer's literals, pinned to ai.js ──────────────────────
const CONTEXT = {
    budget: 256,
    system: 'You are a conversation summarizer. Output only the summary, nothing else.',
    prompt: 'Summarize this conversation segment in 2-3 sentences. Focus on: what the user asked for, what was decided, what information was gathered. Be concise.\\n\\n',
};
function pinContextSource() {
    const src = fs.readFileSync(path.join(BUNDLE, 'ai.js'), 'utf8');
    const missing = [
        `adapter.formatRequest(summarizeModel, ${CONTEXT.budget}, summarySystem, apiMessages, [])`,
        `const summaryInstruction = '${CONTEXT.system}';`,
        `content: \`${CONTEXT.prompt}\${summaryInput}\``,
        `[{ type: 'text', text: summaryInstruction }]`,
    ].filter((s) => !src.includes(s));
    if (missing.length) throw new Error(`ai.js summarizeOldMessages changed; update CONTEXT in this probe. Not found: ${missing.join(' | ')}`);
}

// A realistic exchange: 20 messages, the most generateSessionSummary reads.
const TURNS = [
    ['Can you track SOL for me and warn me if it drops under 120?', 'Done. I check the price every 30 minutes and message you once if SOL falls below $120.'],
    ['Also remind me about the dentist on Thursday.', 'Added: dentist, Thursday 14:30. I will remind you one hour before.'],
    ['What did we decide about the Batumi trip?', 'You chose 12 to 15 June, by train, and you still need to book the hotel near the old town.'],
    ['Find two hotels under 80 dollars a night.', 'Two options: Old Batumi Rooms at $62 and Piazza Inn at $78. Both have free cancellation until 5 June.'],
    ['Book nothing yet, I need to ask Nino first.', 'Understood. I saved both links to memory and will not book anything until you confirm.'],
    ['How much did I spend on the burner wallet this week?', 'Four transactions, 0.31 SOL in total. The largest was 0.18 SOL on Tuesday for a USDC swap.'],
    ['That is too much. Lower the daily limit to 0.1.', 'The daily limit is set in the app, under Settings and then Burner Wallet. I cannot change it from here.'],
    ['Fine, I changed it. Check that it worked.', 'Confirmed: the daily limit now reads 0.1 SOL, and 0 SOL is used today.'],
    ['Write a short note for my team about the Friday release.', 'Drafted and saved as release-note.md: scope, the two open bugs, and who to call if something breaks.'],
    ['Shorten it to three lines and keep the bug numbers.', 'Shortened to three lines. Both bug numbers are still in, and the old version is kept as release-note-long.md.'],
];

// ── worker: one process = one auth mode + one model ─────────────────────────
async function worker() {
    const { model, runs, fake, calls } = JSON.parse(process.env.SB_JOB);
    let secrets = [];
    try {
        pinContextSource();
        const seen = [];
        // Wrap the transport before ai.js destructures it, so the response is read off the wire.
        const http = require(path.join(BUNDLE, 'http.js'));
        const real = http.httpStreamingRequest;
        http.httpStreamingRequest = async (options, body) => {
            const sent = JSON.parse(body);
            let res;
            try {
                res = fake ? fakeResponse(fake, sent) : await real(options, body);
            } catch (e) {
                seen.push({ status: -1, model: sent.model, budget: sent.max_tokens, error: redactIn(e.message, secrets).slice(0, 200) });
                throw e;
            }
            seen.push({ status: res.status, model: sent.model, budget: sent.max_tokens, data: res.data });
            return res;
        };
        const cfg = require(path.join(BUNDLE, 'config.js'));
        // No channel is started here, so give ai.js inert ones: claudeApiCall sends a typing
        // indicator before each foreground call, and an auth failure messages the owner.
        const channel = require(path.join(BUNDLE, 'channel.js'));
        channel.sendTyping = () => {};
        channel.sendMessage = async () => {};
        channel.getOwnerChatId = () => 'small-budget';
        secrets = [cfg.ANTHROPIC_KEY, cfg.BOT_TOKEN].filter(Boolean);
        const adapter = require(path.join(BUNDLE, 'providers')).getAdapter('claude');
        const ai = require(path.join(BUNDLE, 'ai.js'));
        const image = fs.readFileSync(IMAGE).toString('base64');

        const send = {
            // android_camera_check's default prompt, and one that asks for more reading.
            vision: (i) => ai.visionAnalyzeImage(image, i % 2
                ? 'Read all the text in this image and tell me what I should do next.'
                : 'What is happening in this image? Keep the answer concise and practical.'),
            session: async (i) => {
                const chatId = `small-budget-${i}`;
                for (const [user, assistant] of TURNS) {
                    ai.addToConversation(chatId, 'user', user);
                    ai.addToConversation(chatId, 'assistant', assistant);
                }
                await ai.saveSessionSummary(chatId, 'manual', { force: true, skipIndex: true });
            },
            context: async () => {
                const input = TURNS.slice(0, 5).map(([u, a]) => `User: ${u}\nAssistant: ${a}`).join('\n');
                const messages = adapter.toApiMessages([{ role: 'user', content: CONTEXT.prompt.replace(/\\n/g, '\n') + input }], model);
                const ep = adapter.endpoint;
                await http.httpStreamingRequest({
                    protocol: ep.protocol, hostname: ep.hostname, port: ep.port, path: ep.path, method: 'POST',
                    headers: adapter.buildHeaders(cfg.ANTHROPIC_KEY, cfg.AUTH_TYPE),
                }, adapter.formatRequest(model, CONTEXT.budget, [{ type: 'text', text: CONTEXT.system }], messages, []));
            },
        };

        const rows = [];
        for (const call of calls) {
            for (let i = 0; i < runs; i++) {
                seen.length = 0;
                let thrown = null;
                try { await send[call](i); } catch (e) { thrown = redactIn(e.message, secrets).slice(0, 200); }
                const last = seen[seen.length - 1];
                if (!last) { rows.push({ call, outcome: 'error', note: thrown || 'no request was sent' }); continue; }
                const d = last.data || {};
                const parsed = last.status === 200 ? adapter.fromApiResponse(d) : {};
                const content = Array.isArray(d.content) ? d.content : [];
                const err = last.error || (last.status !== 200 && ((d.error && d.error.message) || JSON.stringify(d))) || '';
                rows.push({
                    call,
                    outcome: classify({ status: last.status, text: parsed.text, stopReason: d.stop_reason }),
                    status: last.status,
                    model: last.model,
                    budget: last.budget,
                    stopReason: d.stop_reason || null,
                    outputTokens: (d.usage && d.usage.output_tokens) || null,
                    thinking: content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'),
                    requests: seen.length,
                    errorType: (d.error && d.error.type) || null,
                    note: redactIn(err, secrets).slice(0, 200),
                });
            }
        }
        process.send({ rows }, () => process.exit(0));
    } catch (e) {
        process.send({ error: redactIn((e && e.stack) || String(e), secrets).split('\n').slice(0, 4).join(' | ') }, () => process.exit(3));
    }
}

// ── offline stand-in for the API (self-check only) ──────────────────────────
function fakeResponse(kind, sent) {
    const message = (content, stop) => ({ status: 200, headers: {}, data: {
        id: 'msg_fake', type: 'message', role: 'assistant', model: sent.model, content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 20 },
    } });
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
    if (kind === 'text') return message([thinking, { type: 'text', text: 'A short answer.' }], 'end_turn');
    if (kind === 'exhausted') return message([thinking], 'max_tokens');
    if (kind === 'refusal') return message([], 'refusal');
    if (kind === 'empty') return message([thinking, { type: 'text', text: ' \n' }], 'end_turn');
    return { status: 400, headers: {}, data: { type: 'error', error: { type: 'invalid_request_error', message: 'fake 400' } } };
}

// ── parent ──────────────────────────────────────────────────────────────────
function runJob({ mode, model, runs, credential, fake, calls = CALLS }) {
    return new Promise((resolve) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-small-budget-'));
        // The agent reads runtime_state.json from the PARENT of its work folder, so nest one level.
        const work = path.join(dir, 'workspace');
        let child = null;
        // The retries cover Windows, where the files stay locked until the worker has exited.
        const remove = () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (_) { /* reported below */ } };
        // The folder holds the credential in plain text, so an interrupted run removes it too.
        const onSignal = () => {
            if (child) child.kill('SIGKILL');
            remove();
            console.log(fs.existsSync(dir) ? `\nStopped. Delete this folder, it holds the credential: ${dir}` : '\nStopped. The temporary folder was removed.');
            process.exit(1);
        };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        const done = (r) => {
            process.removeListener('SIGINT', onSignal);
            process.removeListener('SIGTERM', onSignal);
            remove();
            resolve({ mode, model, ...r, cleaned: !fs.existsSync(dir) });
        };
        try {
            fs.mkdirSync(work);
            seedFixture(work, { provider: 'claude', model, authConfig: { authType: AUTH[mode].type, [AUTH[mode].field]: credential } });
        } catch (e) { return done({ error: `[seed] ${e.message}` }); }
        const env = { ...process.env, SB_JOB: JSON.stringify({ model, runs, fake, calls }) };
        child = fork(__filename, [work], { env, silent: true });
        let msg = null, tail = '';
        child.stdout.resume();
        child.stderr.on('data', (d) => { tail = (tail + d).slice(-400); });
        child.on('message', (m) => { msg = m; });
        child.on('error', (e) => done({ error: `[fork] ${e.message}` }));
        child.on('exit', (code) => done(msg || { error: `worker exited (code ${code}) without a result${tail ? `: ${redactIn(tail, [credential])}` : ''}` }));
    });
}

function summarize(result) {
    return CALLS.filter((call) => result.rows.some((r) => r.call === call)).map((call) => {
        const rows = result.rows.filter((r) => r.call === call);
        const count = {};
        for (const r of rows) count[r.outcome] = (count[r.outcome] || 0) + 1;
        const tokens = rows.map((r) => r.outputTokens).filter(Number.isFinite);
        return {
            call, runs: rows.length, count,
            budget: rows.length ? rows[0].budget : null,
            maxOutput: tokens.length ? Math.max(...tokens) : null,
            thought: rows.filter((r) => r.thinking).length,
            cutOff: rows.filter((r) => r.outcome === 'text' && r.stopReason === 'max_tokens').length,
            notes: [...new Set(rows.filter((r) => r.note).map((r) => `status=${r.status ?? '-'} type=${r.errorType || '-'} ${r.note}`))],
        };
    });
}

function print(result) {
    console.log(`\n${result.model} · ${result.mode}`);
    if (result.error) { console.log(`  SETUP ERROR ${result.error}`); return; }
    for (const s of summarize(result)) {
        console.log(`  ${s.call.padEnd(8)} budget=${String(s.budget).padEnd(5)} text=${s.count.text || 0}/${s.runs}`
            + ` exhausted=${s.count.exhausted || 0} refusal=${s.count.refusal || 0} empty=${s.count.empty || 0} error=${s.count.error || 0}`
            + ` | thought=${s.thought} max_output=${s.maxOutput} text_cut_off=${s.cutOff}`);
        for (const n of s.notes) console.log(`           ${n}`);
    }
    if (!result.cleaned) console.log('  WARNING: the temp fixture was not removed');
}

async function selfCheck() {
    let failed = 0;
    const ok = (name, cond) => { console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failed++; };
    for (const kind of ['text', 'exhausted', 'refusal', 'empty', 'error']) {
        const r = await runJob({ mode: 'apikey', model: 'claude-opus-5-5', runs: 1, credential: 'sk-ant-api03-PLACEHOLDER', fake: kind });
        if (r.error) { ok(`${kind}: worker ran (${r.error})`, false); continue; }
        for (const call of CALLS) {
            const row = r.rows.find((x) => x.call === call);
            ok(`${kind}: the ${call} call is classified "${kind}"`, row && row.outcome === kind);
        }
        if (kind === 'text') {
            ok('the budgets are the production ones (1424 / 500 / 256)', JSON.stringify(r.rows.map((x) => x.budget)) === '[1424,500,256]');
            ok('the requests name the model under test', r.rows.every((x) => x.model === 'claude-opus-5-5'));
        }
        ok(`${kind}: the temp fixture was removed`, r.cleaned);
    }
    console.log(failed ? `\nSELF-CHECK: ${failed} FAILED` : '\nSELF-CHECK: PASS');
    process.exit(failed ? 1 : 0);
}

async function main() {
    const args = process.argv.slice(2);
    const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
    if (args.includes('--self-check')) return selfCheck();
    loadEnvTest(path.join(__dirname, '.env.test'));
    const mode = opt('--mode', 'apikey');
    const runs = Number(opt('--runs', '10'));
    const calls = opt('--calls', CALLS.join(',')).split(',').map((s) => s.trim());
    if (calls.some((c) => !CALLS.includes(c))) { console.log(`Use --calls with any of ${CALLS.join(',')}.`); process.exit(1); }
    const models = opt('--models', 'claude-opus-5-5,claude-opus-5-6').split(',').map((s) => s.trim()).filter(Boolean);
    if (!models.length) { console.log('Use --models with at least one model id.'); process.exit(1); }
    if (!AUTH[mode] || !Number.isInteger(runs) || runs < 1) { console.log('Use --mode apikey|setup_token and --runs <n>.'); process.exit(1); }
    const credential = (process.env[AUTH[mode].env] || '').trim();
    console.log(`Small-budget Claude calls (BAT-1786) · ${AUTH[mode].env}=${redact(credential)} · runs=${runs}`);
    if (!credential) { console.log(`${AUTH[mode].env} is missing.`); process.exit(1); }
    let setupError = false, allText = true;
    for (const model of models) {
        const result = await runJob({ mode, model, runs, credential, calls });
        print(result);
        if (result.error) setupError = true;
        else if (result.rows.some((r) => r.outcome !== 'text')) allText = false;
    }
    process.exit(setupError ? 1 : allText ? 0 : 2);
}

if (process.env.SB_JOB) worker(); else main();
