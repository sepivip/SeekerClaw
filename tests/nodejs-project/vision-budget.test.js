#!/usr/bin/env node
// vision-budget.test.js — BAT-1786: the output budget android_camera_check sends.
//
// On Claude, thinking counts toward max_tokens and current models think without being asked, so
// the plain 400-token budget could be used up before any answer. visionAnalyzeImage adds 1024 on
// Claude only. This drives the REAL function per provider and reads max_tokens off the wire body.
//
// Run:  node tests/nodejs-project/vision-budget.test.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const BUNDLE = path.resolve(__dirname, '..', '..', 'app', 'src', 'main', 'assets', 'nodejs-project');

// ── worker: argv[2] = work folder, one provider per process (config.js freezes it) ──
async function worker() {
    const http = require(path.join(BUNDLE, 'http.js'));
    const bodies = [];
    // Captured before ai.js loads. The answer does not matter here, only what was sent.
    for (const fn of ['httpStreamingRequest', 'httpOpenAIStreamingRequest', 'httpChatCompletionsStreamingRequest']) {
        http[fn] = async (options, body) => { bodies.push(JSON.parse(body)); return { status: 400, headers: {}, data: { error: { message: 'test' } } }; };
    }
    require(path.join(BUNDLE, 'config.js'));
    require(path.join(BUNDLE, 'channel.js')).sendTyping = () => {};
    const ai = require(path.join(BUNDLE, 'ai.js'));
    for (const cap of [undefined, 1, 600, 5000, 'junk']) await ai.visionAnalyzeImage('aW1n', 'What is this?', cap);
    process.send(bodies.map((b) => b.max_tokens ?? b.max_output_tokens ?? null), () => process.exit(0));
}

const CASES = [
    // default, below the floor, in range, above the ceiling, not a number
    ['claude', 'claude-opus-5-6', { authType: 'api_key', anthropicApiKey: 'k' }, [1424, 1152, 1624, 2048, 1424]],
    ['claude', 'claude-opus-5-6', { authType: 'setup_token', setupToken: 'k' }, [1424, 1152, 1624, 2048, 1424]],
    ['openai', 'gpt-6.2-sol', { authType: 'api_key', openaiApiKey: 'k' }, [400, 128, 600, 1024, 400]],
    ['openrouter', 'anthropic/claude-sonnet-4-6', { authType: 'api_key', openrouterApiKey: 'k' }, [400, 128, 600, 1024, 400]],
];

function run([provider, model, auth]) {
    return new Promise((resolve) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-budget-'));
        const work = path.join(dir, 'workspace'); // runtime_state.json is read from its parent
        fs.mkdirSync(work);
        fs.writeFileSync(path.join(work, 'config.json'), JSON.stringify({
            provider, model, channel: 'telegram', botToken: '1:TEST', ownerId: '1', agentName: 'Test',
            bridgeToken: '11111111-2222-4333-8444-555555555555', ...auth,
        }));
        const child = fork(__filename, [work], { env: { ...process.env, VISION_BUDGET_WORKER: '1' }, silent: true });
        let sent = null, err = '';
        child.stdout.resume();
        child.stderr.on('data', (d) => { err += d; });
        child.on('message', (m) => { sent = m; });
        child.on('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ sent, err }); });
    });
}

async function main() {
    let failed = 0;
    for (const c of CASES) {
        const [provider, , auth, expected] = c;
        const { sent, err } = await run(c);
        const ok = JSON.stringify(sent) === JSON.stringify(expected);
        if (!ok) failed++;
        console.log(`${ok ? '✓' : '✗'} ${provider}/${auth.authType}: expected ${JSON.stringify(expected)}, sent ${JSON.stringify(sent)}${ok ? '' : ` ${err.slice(0, 300)}`}`);
    }
    console.log(failed ? `\n${failed} FAILED` : '\nAll passed');
    process.exit(failed ? 1 : 0);
}

if (process.env.VISION_BUDGET_WORKER) worker(); else main();
