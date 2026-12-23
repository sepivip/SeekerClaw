#!/usr/bin/env node
// shutdown-flush.test.js - drift guards for BAT-525 user-Stop durability.

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DATABASE_JS = path.join(ROOT, 'app', 'src', 'main', 'assets', 'nodejs-project', 'database.js');
const CONTROL_JS = path.join(ROOT, 'app', 'src', 'main', 'assets', 'nodejs-project', 'internal-control-server.js');
const MAIN_JS = path.join(ROOT, 'app', 'src', 'main', 'assets', 'nodejs-project', 'main.js');
const SERVICE_KT = path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'seekerclaw', 'app', 'service', 'SeekerClawService.kt');

let pass = 0;
let fail = 0;

function test(name, fn) {
    try {
        fn();
        pass++;
        console.log(`PASS  ${name}`);
    } catch (e) {
        fail++;
        console.log(`FAIL  ${name}`);
        console.log(`  ${e.message}`);
        if (e.stack) console.log(e.stack.split('\n').slice(1, 4).join('\n'));
    }
}

// ── Kotlin source helpers (BAT-1750) ─────────────────────────────────────────
// The Kotlin invariants below can only be checked from source text (this is a Node test;
// the runtime behaviour of the lease renewer is covered by the Kotlin LeaseRenewalTest).
// The first versions used raw indexOf/lastIndexOf over the file and matched PROSE (a
// comment saying "the terminal killProcess below" sits above the flush call) and the
// wrong nested `else ->`, so both guards were red from the commit that wrote them
// (4aef088f) while CI never ran this file. These helpers mask comments and string-literal
// contents (same length, so offsets still line up) and locate code by brace matching, so
// the assertions pin the code — not its comments, line endings or indentation.

/** `src` with comments, string-literal contents and `${}` templates blanked to spaces (newlines kept). */
function maskKotlin(src) {
    const out = src.split('');
    const blank = (from, to) => {
        for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
    };
    let i = 0;
    // Scan code until EOF, or (inside a `${...}` template) until its closing brace.
    function scanCode(inTemplate) {
        let depth = 0;
        while (i < src.length) {
            const c = src[i];
            const n = src[i + 1];
            if (c === '/' && n === '/') {
                const s = i;
                while (i < src.length && src[i] !== '\n') i++;
                blank(s, i);
                continue;
            }
            if (c === '/' && n === '*') { // Kotlin block comments nest
                const s = i;
                let d = 0;
                while (i < src.length) {
                    if (src[i] === '/' && src[i + 1] === '*') { d++; i += 2; continue; }
                    if (src[i] === '*' && src[i + 1] === '/') { d--; i += 2; if (d === 0) break; continue; }
                    i++;
                }
                blank(s, i);
                continue;
            }
            if (c === '"') { scanString(); continue; }
            if (c === '\'') { // char literal
                const s = i++;
                while (i < src.length && src[i] !== '\'') { if (src[i] === '\\') i++; i++; }
                i++;
                blank(s + 1, i - 1);
                continue;
            }
            if (c === '{') depth++;
            if (c === '}') {
                if (inTemplate && depth === 0) { i++; return; }
                depth--;
            }
            i++;
        }
    }
    function scanString() {
        const raw = src.startsWith('"""', i);
        const q = raw ? 3 : 1;
        i += q;
        let s = i;
        while (i < src.length) {
            if (raw ? src.startsWith('"""', i) : src[i] === '"') { blank(s, i); i += q; return; }
            if (!raw && src[i] === '\\') { i += 2; continue; }
            if (src[i] === '$' && src[i + 1] === '{') {
                blank(s, i);
                const t = i;
                i += 2;
                scanCode(true);
                blank(t, i);
                s = i;
                continue;
            }
            i++;
        }
        blank(s, i);
    }
    scanCode(false);
    return out.join('');
}

/** Index of the `}` matching the `{` at `open` in masked code, or -1. */
function matchBrace(code, open) {
    let d = 0;
    for (let k = open; k < code.length; k++) {
        if (code[k] === '{') d++;
        else if (code[k] === '}') { d--; if (d === 0) return k; }
    }
    return -1;
}

/** Masked block body (between its braces) of the first `fun <name>(...)` in masked code. */
function kotlinFunctionBody(code, name) {
    const m = new RegExp(`\\bfun\\s+${name}\\s*\\(`).exec(code);
    assert.ok(m, `fun ${name} must exist`);
    let k = m.index + m[0].length;
    for (let p = 1; p > 0 && k < code.length; k++) {
        if (code[k] === '(') p++;
        else if (code[k] === ')') p--;
    }
    const open = code.indexOf('{', k);
    assert.ok(open > 0 && /^\s*(:\s*[\w.<>?, ]+)?\s*$/.test(code.slice(k, open)),
        `fun ${name} must have a block body`);
    const close = matchBrace(code, open);
    assert.ok(close > open, `fun ${name} body must be brace-balanced`);
    return code.slice(open + 1, close);
}

/** Top-level arms `{cond, body}` of the first `when {` in masked code, in source order. */
function whenArms(code) {
    const m = /\bwhen\s*\{/.exec(code);
    assert.ok(m, 'a `when {` block must exist');
    const open = m.index + m[0].length - 1;
    const close = matchBrace(code, open);
    assert.ok(close > open, '`when` block must be brace-balanced');
    const arms = [];
    let k = open + 1;
    let condStart = k;
    let depth = 0;
    while (k < close) {
        const c = code[k];
        if (c === '{' || c === '(') depth++;
        else if (c === '}' || c === ')') depth--;
        else if (depth === 0 && c === '-' && code[k + 1] === '>') {
            const cond = code.slice(condStart, k).replace(/\s+/g, ' ').trim();
            k += 2;
            while (k < close && /\s/.test(code[k])) k++;
            let end;
            if (code[k] === '{') end = matchBrace(code, k) + 1;
            else { end = code.indexOf('\n', k); if (end < 0 || end > close) end = close; }
            arms.push({ cond, body: code.slice(k, end) });
            k = end;
            condStart = k;
            continue;
        }
        k++;
    }
    return arms;
}

test('database.js exposes a non-exiting shutdown flush helper', () => {
    const src = fs.readFileSync(DATABASE_JS, 'utf8');
    const helper = src.match(/async function flushForShutdown\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(helper, 'flushForShutdown helper must exist');
    assert.ok(/saveDatabase\s*\(\s*\{\s*force:\s*true\s*,\s*scheduleRetry:\s*false\s*\}\s*\)/.test(helper[1]),
        'flushForShutdown must force-flush the DB without scheduling dead retries');
    assert.ok(!/process\.exit\s*\(/.test(helper[1]),
        'flushForShutdown must not exit before the HTTP caller receives an ack');
});

test('R5 Copilot: saveDatabase returns Boolean so flush can detect I/O failures', () => {
    // Pre-fix saveDatabase returned undefined and caught I/O errors
    // internally — flushForShutdown couldn't tell whether the DB
    // actually persisted. Now saveDatabase returns true on
    // success/no-op and false on caught error.
    const src = fs.readFileSync(DATABASE_JS, 'utf8');
    const fnMatch = src.match(/function saveDatabase\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(fnMatch, 'saveDatabase function body not found');
    const body = fnMatch[1];
    // Three return paths: db-not-init, idle-no-op, success → all true.
    // The catch must end with `return false`.
    assert.ok(/if\s*\(!db\)\s*return\s+true/.test(body),
        'saveDatabase must return true on no-op (db not initialized)');
    assert.ok(/if\s*\(!dirty\s*&&\s*!force\)\s*return\s+true/.test(body),
        'saveDatabase must return true on idle no-op');
    assert.ok(/return\s+true\s*;\s*\}\s*catch/.test(body),
        'saveDatabase must return true after a successful write');
    assert.ok(/return\s+false\s*;\s*\}\s*\}/.test(body) || /return\s+false\s*;\s*\}\s*$/.test(body.trim()),
        'saveDatabase must return false when the catch block runs (caught I/O error)');
});

test('R5 Copilot: flushForShutdown returns {ok, summaryFailed?, dbFailed?} result', () => {
    // Pre-fix flushForShutdown caught both summary and saveDatabase
    // errors and resolved unconditionally, so the HTTP endpoint
    // always returned 200/{ok:true} even when the flush failed.
    const src = fs.readFileSync(DATABASE_JS, 'utf8');
    const fnMatch = src.match(/async\s+function\s+flushForShutdown\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(fnMatch, 'flushForShutdown function body not found');
    const body = fnMatch[1];
    // Must capture summary error (string), then return result with ok flag.
    assert.ok(/summaryFailed\s*=\s*err\.message/.test(body),
        'flushForShutdown must capture the summary error message into summaryFailed');
    assert.ok(/const\s+dbOk\s*=\s*saveDatabase\s*\(/.test(body),
        'flushForShutdown must capture saveDatabase return value');
    assert.ok(/result\.summaryFailed\s*=\s*summaryFailed/.test(body),
        'flushForShutdown result must include summaryFailed when present');
    assert.ok(/result\.dbFailed\s*=\s*true/.test(body),
        'flushForShutdown result must set dbFailed when saveDatabase returns false');
    assert.ok(/return\s+result\s*;?\s*$/.test(body.trim()),
        'flushForShutdown must return the result object');
});

test('R5 Copilot: /shutdown/flush returns 500 when flushForShutdown reports failure', () => {
    // Pre-fix the endpoint always returned 200/{ok:true} unless
    // flushForShutdown threw — but it never throws, since it catches
    // both summary and DB errors internally. R5 makes the endpoint
    // inspect the returned result and surface 500 + details when
    // ok=false.
    const src = fs.readFileSync(CONTROL_JS, 'utf8');
    const startIdx = src.indexOf("url === '/shutdown/flush'");
    const tail = src.slice(startIdx);
    const endIdx = tail.search(/(?:^|\n)\s{4}(?:if \(url ===|return _json\(res, 404)/);
    const flushBlock = endIdx >= 0 ? tail.slice(0, endIdx) : tail;
    // Must capture the result and gate the 200 response on result.ok.
    assert.ok(/const\s+result\s*=\s*await\s+_flushShutdown\s*\(/.test(flushBlock),
        '/shutdown/flush must capture the flushForShutdown result');
    assert.ok(/result\s*&&\s*result\.ok/.test(flushBlock) || /result\.ok\s*===\s*true/.test(flushBlock),
        '/shutdown/flush 200 response must be gated on result.ok');
    // Failure response must surface the per-step details in the
    // body so a user-Stop log triage can identify which path
    // failed (summary vs db).
    assert.ok(/summaryFailed\s*:\s*detail\.summaryFailed/.test(flushBlock),
        '/shutdown/flush 500 body must include summaryFailed detail');
    assert.ok(/dbFailed\s*:\s*!!detail\.dbFailed/.test(flushBlock),
        '/shutdown/flush 500 body must include dbFailed detail');
});

test('database.js keeps signal shutdown as flush then process exit', () => {
    const src = fs.readFileSync(DATABASE_JS, 'utf8');
    // Match the gracefulShutdown function body and assert it awaits
    // flushForShutdown AND exits via process.exit(0). R5 added a
    // result-inspection block between them to log partial failures
    // (summary/db); the SEMANTIC ordering "await flush, then exit"
    // is preserved — just allow text between the two anchors.
    const fnMatch = src.match(/async\s+function\s+gracefulShutdown\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(fnMatch, 'gracefulShutdown function body not found');
    const body = fnMatch[1];
    assert.ok(/await\s+flushForShutdown\s*\(/.test(body),
        'gracefulShutdown must await the shared flushForShutdown helper');
    assert.ok(/process\.exit\s*\(\s*0\s*\)/.test(body),
        'gracefulShutdown must call process.exit(0)');
    const flushIdx = body.search(/await\s+flushForShutdown/);
    const exitIdx = body.search(/process\.exit\s*\(\s*0\s*\)/);
    assert.ok(flushIdx < exitIdx,
        'flushForShutdown must be awaited BEFORE process.exit so persistence completes pre-termination');
});

test('internal-control-server.js exposes POST /shutdown/flush', () => {
    // BAT-525 originally lived in database.js's startStatsServer.
    // BAT-514 moved that server to internal-control-server.js, so the
    // BAT-525 endpoint had to follow.
    const src = fs.readFileSync(CONTROL_JS, 'utf8');
    assert.ok(/url\s*===\s*'\/shutdown\/flush'/.test(src),
        'internal-control-server must expose /shutdown/flush');
    assert.ok(/await\s+_flushShutdown\s*\(\s*'USER_STOP'\s*,\s*\{\s*summaryTimeoutMs:\s*1200\s*\}\s*\)/.test(src),
        'POST /shutdown/flush must await flushShutdown with summaryTimeoutMs=1200 — the R4-tightened budget that fits within Kotlin\'s 1750ms worst-case wall time (CONNECT 250 + READ 1500), which itself fits within the 2000ms outer withTimeoutOrNull. HttpURLConnection isn\'t cooperatively cancellable so the bound MUST come from the underlying timeouts, not the outer coroutine timeout.');
});

test('R1 Copilot: /shutdown/flush drains the request body', () => {
    // Without draining, the keep-alive socket can't recycle and the
    // listener buffers an unread body. Slice the file from the
    // /shutdown/flush block start to the next route or end-of-route
    // function so we don't accidentally match _readBody usage in
    // other endpoints.
    const src = fs.readFileSync(CONTROL_JS, 'utf8');
    const startIdx = src.indexOf("url === '/shutdown/flush'");
    assert.ok(startIdx >= 0, '/shutdown/flush block must exist');
    // End of block: next `if (url ===` OR `return _json(res, 404` (fallthrough).
    const tail = src.slice(startIdx);
    const endIdx = tail.search(/(?:^|\n)\s{4}(?:if \(url ===|return _json\(res, 404)/);
    const flushBlock = endIdx >= 0 ? tail.slice(0, endIdx) : tail;
    assert.ok(/_readBody\s*\(\s*req\s*,/.test(flushBlock),
        '/shutdown/flush must drain request body via _readBody');
});

test('R2 Copilot: /shutdown/flush surfaces flush failures as 500', () => {
    // The original PR caught the throw and returned 200 + {ok:true},
    // making Kotlin's "flush acknowledged" log lie in exactly the
    // failure mode this endpoint exists to handle.
    const src = fs.readFileSync(CONTROL_JS, 'utf8');
    const startIdx = src.indexOf("url === '/shutdown/flush'");
    const tail = src.slice(startIdx);
    const endIdx = tail.search(/(?:^|\n)\s{4}(?:if \(url ===|return _json\(res, 404)/);
    const flushBlock = endIdx >= 0 ? tail.slice(0, endIdx) : tail;
    // BAT-1155 D6: the success body now also carries `pendingPersist` (the xAI
    // token-drain signal the Kotlin durability gate reads), so match `ok:true`
    // followed by more fields rather than an exact `{ok:true}`.
    assert.ok(/_json\(res,\s*200,\s*\{[^}]*ok:\s*true/.test(flushBlock),
        '/shutdown/flush must return 200 with ok:true on success');
    assert.ok(/_json\(res,\s*500,\s*\{[^}]*ok:\s*false/.test(flushBlock),
        '/shutdown/flush must return 500/{ok:false} on flush failure (not 200/{ok:true})');
    // The success + failure bodies must both surface pendingPersist so the Kotlin
    // durability gate can decide whether a rotated xAI token is still stranded.
    assert.ok(/_json\(res,\s*200,\s*\{[^}]*pendingPersist/.test(flushBlock),
        '/shutdown/flush 200 body must include pendingPersist (BAT-1155 durability signal)');
    assert.ok(/_json\(res,\s*500,[\s\S]{0,260}?pendingPersist/.test(flushBlock),
        '/shutdown/flush 500 body must ALSO include pendingPersist (a flush that fails still reports whether a token is stranded)');
    // Codex re-review blocker-2: the AUTHORITATIVE diskUnsafe signal (superset of
    // pendingPersist — also covers convergence-exhausted + failed dead-mark) must be
    // emitted on BOTH the success and failure bodies so the Kotlin gate keys on it.
    assert.ok(/_json\(res,\s*200,\s*\{[^}]*diskUnsafe/.test(flushBlock),
        '/shutdown/flush 200 body must include diskUnsafe (Codex re-review blocker-2 authoritative signal)');
    assert.ok(/_json\(res,\s*500,[\s\S]{0,260}?diskUnsafe/.test(flushBlock),
        '/shutdown/flush 500 body must ALSO include diskUnsafe (a failed flush still reports whether the on-disk token is unsafe)');
});

test('R3 Copilot: _readBody handles aborted/close events', () => {
    // If Kotlin times out and closes the socket before sending `end`,
    // neither `end` nor `error` fires on the request stream — without
    // an aborted/close listener the body-drain promise hangs forever.
    const src = fs.readFileSync(CONTROL_JS, 'utf8');
    assert.ok(/req\.on\s*\(\s*['"]aborted['"]/.test(src),
        '_readBody must listen for aborted to handle client timeout');
    assert.ok(/req\.on\s*\(\s*['"]close['"]/.test(src),
        '_readBody must listen for close to handle abrupt disconnects');
});

test('BAT-1155 blocker (quiesce): /shutdown/flush quiesces first; /unquiesce resumes', () => {
    // Codex re-review blocker: a controlled Stop must QUIESCE (refuse new turns/heartbeats/
    // rotations) BEFORE draining, so nothing strands a fresh token between the durability ack
    // and the kill; an abandoned Stop must be able to /unquiesce.
    const ctrl = fs.readFileSync(CONTROL_JS, 'utf8');
    // quiesce() must be called inside the /shutdown/flush handler, BEFORE the drain (which
    // starts at the _xaiFlush call). Pin the ordering, not just presence.
    const flushIdx = ctrl.indexOf("url === '/shutdown/flush'");
    const quiesceIdx = ctrl.indexOf('quiesce()', flushIdx);
    const drainIdx = ctrl.indexOf('_xaiFlush()', flushIdx);
    assert.ok(quiesceIdx > flushIdx && drainIdx > flushIdx && quiesceIdx < drainIdx,
        '/shutdown/flush must call quiesce() before draining the xAI token state');
    assert.ok(/url === '\/unquiesce'/.test(ctrl) && /require\(['"]\.\/quiesce['"]\)\.unquiesce\(\)/.test(ctrl),
        'an /unquiesce endpoint must exist and call unquiesce()');
    assert.ok(/_json\(res,\s*200,\s*\{[^}]*notifyPending/.test(ctrl),
        '/shutdown/flush 200 body must include notifyPending (major-2 metadata)');
    // The rotation-refusal gate lives at the rotation root.
    const xai = fs.readFileSync(path.join(ROOT, 'app', 'src', 'main', 'assets', 'nodejs-project', 'providers', 'xai.js'), 'utf8');
    assert.ok(/function refreshOAuthToken\(\)\s*\{[\s\S]{0,900}?isQuiesced\(\)/.test(xai),
        'refreshOAuthToken must refuse to rotate while quiesced');
    const nccKt = fs.readFileSync(path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'seekerclaw', 'app', 'bridge', 'NodeControlClient.kt'), 'utf8');
    assert.ok(/suspend\s+fun\s+unquiesce\s*\(/.test(nccKt),
        'NodeControlClient must expose suspend fun unquiesce() for the abandon path');
    // Codex re-review major-2: quiesce must be a time-based LEASE (auto-expire), not a sticky
    // flag, so an abandoned kept-alive agent self-resumes even if every unquiesce is lost.
    const q = fs.readFileSync(path.join(ROOT, 'app', 'src', 'main', 'assets', 'nodejs-project', 'quiesce.js'), 'utf8');
    assert.ok(/LEASE_MS/.test(q) && /hrtime/.test(q) && /_quiescedUntilMs/.test(q),
        'quiesce.js must be a monotonic-clock lease that auto-expires, not a sticky boolean');
    // And the abandoned Stop must RETRY unquiesce, not fire one ignored call.
    const svc = fs.readFileSync(SERVICE_KT, 'utf8');
    assert.ok(/unquiesceUntilConfirmed/.test(svc),
        'an abandoned Stop must retry unquiesce (bounded), not a single ignored call');
    // Codex re-review blocker: a SUCCESSFUL Stop must RENEW the lease from an independent thread
    // until kill (via /quiesce). CodeRabbit: scope the check to the DURABLE arm of stopWithDurability
    // (not a whole-file grep). The lifecycle-bound renewal BEHAVIOR itself is covered by the runtime
    // regression LeaseRenewalTest (survives failures, runs past the old cap, stops only on cancel).
    const stopWithDur = svc.slice(svc.indexOf('private fun stopWithDurability'), svc.indexOf('private fun finishStop'));
    const durableArm = stopWithDur.slice(stopWithDur.indexOf('durable ->'), stopWithDur.indexOf('attempt < MAX_KEEPALIVE_STOP_ATTEMPTS'));
    assert.ok(/startLeaseRenewal\s*\(\s*\)/.test(durableArm),
        'the DURABLE arm of stopWithDurability must start lease renewal');
    assert.ok(/stopLeaseRenewal/.test(svc),
        'stopLeaseRenewal must exist (abandon path + lifecycle entries)');
    assert.ok(/url === '\/quiesce'/.test(ctrl) && /require\(['"]\.\/quiesce['"]\)\.quiesce\(\)/.test(ctrl),
        'a /quiesce endpoint must exist to re-arm the lease');
    assert.ok(/suspend\s+fun\s+quiesce\s*\(/.test(nccKt),
        'NodeControlClient must expose suspend fun quiesce() for the lease renewer');
});

test('BAT-1155 blocker-1: controlled Stop calls finishStop ONLY on positive durability', () => {
    // Codex re-review blocker-1: a controlled Stop must NEVER call stopService()/finishStop()
    // without positive durability. Pin that stopWithDurability invokes finishStop exactly once
    // — inside the `durable ->` arm — and that the exhausted (else) arm keeps the service ALIVE
    // (no finishStop, no blind "OS fallback" kill).
    //
    // The stuck notice is managed PER-BRANCH inside the exhausted arm (CodeRabbit round-3, same
    // commit 4aef088f): the arm that stays stopped and retries keeps the notice UP; the arms that
    // resume :node CLEAR it (a blanket re-post would strand a "stuck" notice on an agent that has
    // already recovered). The first version of this guard read the notice off
    // `lastIndexOf('else ->')`, which is the NESTED last-resort resume arm, so it could never pass
    // (BAT-1750). The arms are now located structurally.
    const code = maskKotlin(fs.readFileSync(SERVICE_KT, 'utf8'));
    const fn = kotlinFunctionBody(code, 'stopWithDurability');
    const count = (re, s) => (s.match(new RegExp(re.source, 'g')) || []).length;
    const FINISH = /\bfinishStop\s*\(/;
    const finishCalls = count(FINISH, fn);
    assert.strictEqual(finishCalls, 1,
        `stopWithDurability must call finishStop EXACTLY once (the durable arm); found ${finishCalls}`);

    const arms = whenArms(fn);
    const durable = arms.find((a) => a.cond === 'durable');
    const keepAlive = arms.find((a) => /^attempt < MAX_KEEPALIVE_STOP_ATTEMPTS$/.test(a.cond));
    const exhausted = arms[arms.length - 1];
    assert.ok(durable, 'stopWithDurability must have a `durable ->` arm');
    assert.ok(keepAlive, 'stopWithDurability must have an `attempt < MAX_KEEPALIVE_STOP_ATTEMPTS ->` keep-alive arm');
    assert.strictEqual(exhausted.cond, 'else', 'the exhausted arm must be the final `else ->` of the outer when');
    assert.strictEqual(arms.length, 3,
        `stopWithDurability's outer when must be exactly durable / keep-alive / exhausted; found [${arms.map((a) => a.cond).join(' | ')}]`);
    assert.strictEqual(count(FINISH, durable.body), 1, 'the durable branch must be the one that calls finishStop');

    // Nothing but the durable arm may end the service or tell the caller the stop happened.
    const TERMINAL = /\b(finishStop|stopService|stopSelf|killProcess)\s*\(|\bonStopped\s*(\?\.\s*invoke\s*)?\(/;
    for (const arm of [keepAlive, exhausted]) {
        assert.ok(!TERMINAL.test(arm.body),
            `the "${arm.cond}" arm must keep the service ALIVE: no finishStop / stopService / stopSelf / killProcess / onStopped (never kill without durability)`);
    }

    const RETRY = /\bstopWithDurability\s*\(\s*appCtx\s*,\s*attempt\s*\+\s*1\b/;
    // Every re-entry must forward the CALLER's onStopped (a Restart's continuation): dropping it
    // (null / {}) would make a retry that later turns durable stop without ever restarting.
    const retryCalls = fn.match(/\bstopWithDurability\s*\([^)]*\)/g) || [];
    assert.ok(retryCalls.length >= 2,
        `both durability retry sites (keep-alive + exhausted) must re-enter stopWithDurability; found ${retryCalls.length}`);
    for (const call of retryCalls) {
        assert.ok(/^stopWithDurability\s*\(\s*appCtx\s*,\s*attempt\s*\+\s*1\s*,\s*onStopped\s*\)$/.test(call),
            `every durability retry must forward the caller's onStopped unchanged; found "${call.replace(/\s+/g, ' ')}"`);
    }
    const POST = /\bpostDurabilityStuckNotice\s*\(/;
    const CLEAR = /\bclearDurabilityStuckNotice\s*\(/;
    const RESUME = /\bunquiesceUntilConfirmed\s*\(/;
    assert.ok(POST.test(keepAlive.body) && RETRY.test(keepAlive.body),
        'the keep-alive arm must surface the stuck notice and schedule a retry');

    // Exhausted arm: resolve the abandoned stop, then either stay stopped (notice up, retry) or
    // resume :node (notice cleared) — the service stays alive either way.
    assert.ok(/\bresolveAbandonedStop\s*\(/.test(exhausted.body),
        'the exhausted arm must resolve the abandoned stop (durably clear the fence) before resuming');
    const inner = whenArms(exhausted.body);
    assert.ok(inner.length >= 2, 'the exhausted arm must branch on the abandoned-stop outcome');
    for (const arm of inner) {
        const stays = RETRY.test(arm.body);
        const resumes = RESUME.test(arm.body);
        assert.ok(stays !== resumes,
            `exhausted sub-arm "${arm.cond}" must EITHER stay stopped and retry OR resume :node (unquiesce)`);
        if (stays) {
            assert.ok(POST.test(arm.body) && !CLEAR.test(arm.body),
                `exhausted sub-arm "${arm.cond}" stays stopped, so it must keep the service alive and surface the stuck notice`);
        } else {
            assert.ok(CLEAR.test(arm.body) && !POST.test(arm.body),
                `exhausted sub-arm "${arm.cond}" resumes :node, so it must clear the stuck notice (a re-post strands it — CodeRabbit round-3)`);
        }
    }
    assert.ok(inner.some((a) => RETRY.test(a.body)),
        'the exhausted arm must keep the service alive and surface the stuck notice while the fence is uncleared and retries remain');
    // Identify the sub-arms by their GUARDS, not only by what their bodies do: the retry must be
    // gated on the remaining attempt budget, and the only resume paths are the durably-cleared
    // fence (checked first) and the budget-exhausted last resort (the final else).
    assert.deepStrictEqual(inner.map((a) => a.cond).map((c) => c.replace(/\s+/g, '')),
        ['fenceCleared', 'attempt<MAX_STOP_ATTEMPTS', 'else'],
        `the exhausted arm must branch fenceCleared -> resume, attempt < MAX_STOP_ATTEMPTS -> retry, else -> last-resort resume; found [${inner.map((a) => a.cond).join(' | ')}]`);
    const [fenceArm, budgetArm, lastResortArm] = inner;
    assert.ok(RETRY.test(budgetArm.body) && !RESUME.test(budgetArm.body),
        'the attempt-budget arm (attempt < MAX_STOP_ATTEMPTS) must be the one that stays stopped and retries');
    for (const arm of [fenceArm, lastResortArm]) {
        assert.ok(RESUME.test(arm.body) && !RETRY.test(arm.body),
            `"${arm.cond}" must resume :node, not retry — only the attempt-budget arm retries`);
    }
});

test('main.js wires flushForShutdown into internal-control-server.start', () => {
    // Without this wire-up the new endpoint's _flushShutdown stays
    // null and the route returns 503. Both Telegram and Discord
    // startup paths must wire the callback.
    const src = fs.readFileSync(MAIN_JS, 'utf8');
    const wireCount = (src.match(/flushShutdown:\s*flushForShutdown/g) || []).length;
    assert.ok(wireCount >= 2,
        `main.js must wire flushShutdown in BOTH start() call sites (Telegram + Discord); found ${wireCount}`);
});

test('SeekerClawService calls Node flush before stopping NodeBridge', () => {
    // BAT-1750: the first version took the FIRST `killProcess` text in onDestroy, which since
    // 4aef088f is prose in the comment above the flush ("the terminal killProcess below"), and
    // since BAT-1409 (2d547379) also the link-hygiene early return. Pin the real invariant on
    // code only: the flush is AWAITED before NodeBridge.stop() and before the terminal kill; the
    // only kill allowed before it is the BootHygiene.unsafe early return, where Node never
    // started (BAT-1409 P1-C: failLinkHygiene stops before Node is launched).
    const code = maskKotlin(fs.readFileSync(SERVICE_KT, 'utf8'));
    const body = kotlinFunctionBody(code, 'onDestroy');
    const flush = /(\.submit\s*\{\s*)?\bflushNodeBeforeProcessKill\s*\(\s*\)(\s*\}\s*\.get\s*\()?/.exec(body);
    assert.ok(flush, 'onDestroy must call flushNodeBeforeProcessKill()');
    // The flush runs off the main thread; it only precedes the kill if onDestroy WAITS for it.
    if (flush[1]) {
        assert.ok(flush[2], 'the off-thread flush must be awaited (submit { … }.get(timeout)) before teardown continues');
    } else {
        assert.ok(!/\b(launch|async|thread|execute|post|postDelayed|submit|run)\s*(\([^)]*\))?\s*\{\s*$/.test(body.slice(0, flush.index)),
            'flushNodeBeforeProcessKill() must not be fire-and-forget (it must complete before the kill)');
    }
    const indicesOf = (re) => {
        const r = new RegExp(re.source, 'g');
        const out = [];
        for (let m = r.exec(body); m; m = r.exec(body)) out.push(m.index);
        return out;
    };
    // Masking turns comments into spaces, so `\s*` also tolerates `NodeBridge /* x */ .stop()`.
    const stops = indicesOf(/\bNodeBridge\s*\.\s*stop\s*\(/);
    const kills = indicesOf(/\bkillProcess\s*\(/);
    assert.ok(stops.length >= 1, 'onDestroy must still call NodeBridge.stop()');
    assert.ok(kills.length >= 1, 'onDestroy must still kill the :node process');
    for (const s of stops) assert.ok(flush.index < s, 'Node flush must happen before NodeBridge.stop()');
    assert.ok(flush.index < kills[kills.length - 1], 'Node flush must happen before killProcess()');
    const early = kills.filter((k) => k < flush.index);
    if (early.length > 0) {
        const guard = /\bif\s*\(\s*BootHygiene\.unsafe\.isNotEmpty\s*\(\s*\)\s*\)\s*\{/.exec(body);
        const open = guard ? guard.index + guard[0].length - 1 : -1;
        const close = guard ? matchBrace(body, open) : -1;
        for (const k of early) {
            assert.ok(guard && k > open && k < close && /\breturn\b/.test(body.slice(k, close)),
                'Node flush must happen before killProcess() — the only earlier kill allowed is the BootHygiene.unsafe early return (Node never started), and it must return');
        }
    }
});

test('SeekerClawService posts to Node flush endpoint with a bounded timeout', () => {
    // R3 Copilot: SeekerClawService used to roll its own
    // HttpURLConnection POST without setting `X-Bridge-Token`, which
    // meant /shutdown/flush would 401 every user-Stop in production.
    // The fix delegates to NodeControlClient.flushShutdown(), which
    // already handles auth, JSON body, response drain, and timeouts —
    // assert that both the bounded outer timeout AND the shared
    // client are used.
    const src = fs.readFileSync(SERVICE_KT, 'utf8');
    assert.ok(/withTimeoutOrNull\s*\(\s*timeoutMs\s*\)/.test(src),
        'flush wait must be bounded by withTimeoutOrNull');
    assert.ok(/NodeControlClient\.flushShutdown\s*\(\s*\)/.test(src),
        'Kotlin must delegate to NodeControlClient.flushShutdown() so the bridge-token header is set (otherwise /shutdown/flush 401s in production)');
    // Match actual usage patterns (variable type, cast, instantiation) — not
    // KDoc prose. The pre-fix code had `var conn: HttpURLConnection?` and
    // `URL("http://127.0.0.1:8766/shutdown/flush").openConnection()`; the
    // post-fix code shouldn't have either form.
    assert.ok(!/:\s*HttpURLConnection\??|as\s+HttpURLConnection|URL\s*\(\s*"http:\/\/127\.0\.0\.1:8766/.test(src),
        'Kotlin must NOT roll its own HTTP client for the flush — the rolled-own version omitted the X-Bridge-Token header and 401\'d the endpoint');
});

test('R4 Copilot: timeout budget chain stays within outer 2000ms (HttpURLConnection isn\'t cancellable)', () => {
    // R4 Copilot: HttpURLConnection's blocking connect/read can't be
    // interrupted by withTimeoutOrNull on the outer coroutine. The
    // hard upper bound MUST therefore come from the underlying
    // connect+read timeouts, summed against the Node-side
    // summaryTimeoutMs. Pin both ends so a future "let's bump the
    // read timeout to 5000" change immediately fails this guard
    // instead of silently breaking the 2s service-teardown SLA.
    const NCC_KT = path.join(ROOT, 'app', 'src', 'main', 'java', 'com',
        'seekerclaw', 'app', 'bridge', 'NodeControlClient.kt');
    const ncc = fs.readFileSync(NCC_KT, 'utf8');
    const connect = parseInt((ncc.match(/CONNECT_TIMEOUT_MS\s*=\s*(\d+)/) || [])[1], 10);
    const read = parseInt((ncc.match(/READ_TIMEOUT_MS\s*=\s*(\d+)/) || [])[1], 10);
    assert.ok(Number.isFinite(connect) && Number.isFinite(read),
        'NodeControlClient must declare numeric CONNECT_TIMEOUT_MS + READ_TIMEOUT_MS');
    const ktWorstCase = connect + read;
    // Derive the outer teardown budget from the service itself (BAT-1155 D6 raised it
    // to 2500ms to cover the xAI token-drain 300ms + summary 1200ms) rather than
    // hardcoding it, so this guard tracks the real code instead of drifting stale.
    const svc = fs.readFileSync(SERVICE_KT, 'utf8');
    const outer = parseInt(((svc.match(/flushNodeBeforeProcessKill\(timeoutMs:\s*Long\s*=\s*([\d_]+)L/) || [])[1] || '').replace(/_/g, ''), 10);
    assert.ok(Number.isFinite(outer),
        'SeekerClawService.flushNodeBeforeProcessKill must declare a numeric timeoutMs default (the outer teardown budget)');
    assert.ok(ktWorstCase <= outer,
        `NodeControlClient timeout budget (CONNECT=${connect} + READ=${read} = ${ktWorstCase}ms) must fit within SeekerClawService flush outer withTimeoutOrNull(${outer})`);

    const ctrl = fs.readFileSync(CONTROL_JS, 'utf8');
    const summary = parseInt((ctrl.match(/summaryTimeoutMs:\s*(\d+)/) || [])[1], 10);
    assert.ok(Number.isFinite(summary),
        'internal-control-server.js /shutdown/flush must set summaryTimeoutMs');
    // Node-side flush must finish AND respond before Kotlin's read
    // timeout fires; need a small buffer for response stream + JSON
    // encode + socket write back to Kotlin.
    assert.ok(summary < read,
        `Node summaryTimeoutMs (${summary}) must be less than Kotlin READ_TIMEOUT_MS (${read}) so the flush response actually lands`);
    assert.ok(read - summary >= 200,
        `Node summaryTimeoutMs (${summary}) needs ≥200ms buffer below Kotlin READ_TIMEOUT_MS (${read}) for response encode + socket write — current buffer is ${read - summary}ms`);
});

test('NodeControlClient exposes flushShutdown that hits POST /shutdown/flush with auth', () => {
    // R3.1 Copilot: pin the auth-header behavior of the shared client
    // so a future refactor can't silently drop it. The endpoint
    // requires X-Bridge-Token (every POST does, per BAT-514's
    // internal-control-server contract).
    const NCC_KT = path.join(ROOT, 'app', 'src', 'main', 'java', 'com',
        'seekerclaw', 'app', 'bridge', 'NodeControlClient.kt');
    const src = fs.readFileSync(NCC_KT, 'utf8');
    assert.ok(/suspend\s+fun\s+flushShutdown\s*\(/.test(src),
        'NodeControlClient must expose suspend fun flushShutdown(...)');
    // BAT-1155 D6: flushShutdown reads the response body (for `pendingPersist`) so it
    // routes through the body-returning postForBody() helper — which sets the same
    // X-Bridge-Token header — instead of the boolean-only post().
    assert.ok(/postForBody\s*\(\s*"\/shutdown\/flush"/.test(src),
        'flushShutdown must POST to /shutdown/flush via the shared postForBody() helper (returns body for pendingPersist)');
    // The shared post() helper sets the X-Bridge-Token header from
    // ServiceState.bridgeToken — these are pre-existing invariants
    // (since BAT-514) but pinning them here as well makes the
    // BAT-525 contract robust against drift in either layer.
    assert.ok(/AUTH_HEADER\s*=\s*"X-Bridge-Token"/.test(src),
        'NodeControlClient must declare the X-Bridge-Token auth header');
    assert.ok(/setRequestProperty\s*\(\s*AUTH_HEADER\s*,\s*token\s*\)/.test(src),
        'NodeControlClient.post() must set the X-Bridge-Token header on every request');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
