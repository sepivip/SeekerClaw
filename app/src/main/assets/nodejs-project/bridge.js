// SeekerClaw — bridge.js
// Android Bridge HTTP client. Calls the local Android bridge on port 8765.
// Depends on: config.js

const http = require('http');

// BAT-1001 PR-B: per-call getBridgeToken (not the startup-frozen
// BRIDGE_TOKEN constant) so a Kotlin-side token rotation
// (SeekerClawService writes a fresh UUID on every service start)
// is picked up on the very next request without a Node restart.
// Pre-fix, a long-lived `:node` process that survived a service
// toggle held the stale token forever and every bridge call 403'd.
const { getBridgeToken, log } = require('./config');
const { APP_BRIDGE_CONNECT } = require('./net-guard');

// ============================================================================
// ANDROID BRIDGE HTTP CLIENT
// ============================================================================

// Helper for Android Bridge HTTP calls.
// timeoutMs: default 10s for quick calls, use longer for interactive flows
// (wallet approval).
//
// BAT-1001: implements a single-shot retry on HTTP 403. AndroidBridge.kt
// returns 403 (NOT 401 — verified at AndroidBridge.kt:163) when the
// bridge-token mismatches. On 403 we re-read the token from disk
// (covers the race where Kotlin rotated mid-request) and retry once.
// Cap at exactly one retry (per Codex BAT-1001 v1.1 sign-off #3) — a
// second 403 surfaces cleanly so persistent auth failures aren't
// masked as latency. No exponential backoff: this is auth refresh,
// not transport-failure backoff.
async function androidBridgeCall(endpoint, data = {}, timeoutMs = 10000) {
    const postData = JSON.stringify(data);
    const startedMs = Date.now();
    const r = await _sendRaw(endpoint, postData, timeoutMs, /* allowRetry */ true);
    _logBurnerTiming(endpoint, startedMs, timeoutMs, r);
    if (r.transportError) return { error: r.transportError };
    if (r.body === null) return { error: 'Invalid response from Android Bridge' };
    return r.body;
}

// BAT-1735 §5 (Codex D5, review 8d294b14): the device lock-budget gate needs the CLIENT-observed time
// of each burner ledger mutation and how many hit their timeout (reserve / commit / release: 5 s,
// sign: 15 s). DEBUG, node_debug.log only; read on the device with `grep burner-timing`.
// A pattern, not the endpoint literals: ReservationTtlTest scans for files that call the reserve
// endpoint, and this file only times the call.
const _TIMED_BURNER_ENDPOINT = /^\/burner\/(reserve|sign-transaction|commit|release)$/;
function _logBurnerTiming(endpoint, startedMs, timeoutMs, r) {
    if (typeof endpoint !== 'string' || !_TIMED_BURNER_ENDPOINT.test(endpoint)) return;
    try {
        const outcome = r.transportError
            ? `transport_error=${r.transportError}`
            : (r.body && r.body.error ? `error=${r.body.error}` : `http=${r.status}`);
        log(`[burner-timing] ${endpoint} ${Date.now() - startedMs}ms (timeout ${timeoutMs}ms) ${outcome}`, 'DEBUG');
    } catch (_) { /* diagnostic only */ }
}

// BAT-1157 (Codex C2): the same call, but the caller sees the HTTP status as well as the body.
// Opt-in: existing callers keep androidBridgeCall's body-only shape. Used where a SUCCESS-SHAPED
// body on a non-200 reply must not be taken for success (the OpenAI token save and
// confirm-family): `{ status, body, transportError }`, where status is null and transportError
// set when no HTTP reply arrived (connection error, timeout), and body is null when the reply
// did not parse.
async function androidBridgeCallWithStatus(endpoint, data = {}, timeoutMs = 10000) {
    return _sendRaw(endpoint, JSON.stringify(data), timeoutMs, /* allowRetry */ true);
}

function _sendRaw(endpoint, postData, timeoutMs, allowRetry) {
    return new Promise((resolve) => {
        // Read the token at request-build time, not at module-load
        // time. The file read is cheap (36-byte UUID, hot OS cache)
        // and the auth-refresh semantics REQUIRE the live value.
        const token = getBridgeToken();
        const req = http.request({
            // BAT-1409 P1-L: the one caller allowed to connect to the bridge port (net-guard.js).
            [APP_BRIDGE_CONNECT]: true,
            hostname: '127.0.0.1',
            port: 8765,
            path: endpoint,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData),
                'X-Bridge-Token': token,
            },
            timeout: timeoutMs,
        }, (res) => {
            // BAT-1001: capture status BEFORE consuming body so the
            // 403-retry path can short-circuit without parsing.
            const status = res.statusCode;
            res.setEncoding('utf8');
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                if (status === 403 && allowRetry) {
                    // Single-shot retry: the next call to
                    // getBridgeToken() re-reads the disk file, so the
                    // retry uses whatever value Kotlin currently has.
                    // Persistent 403 (e.g. AndroidBridge genuinely
                    // rejected this caller, or the bridge process is
                    // gone) falls through to the second attempt
                    // returning its body — which the caller surfaces
                    // as a hard error.
                    _sendRaw(endpoint, postData, timeoutMs, /* allowRetry */ false).then(resolve);
                    return;
                }
                let parsed = null;
                try {
                    parsed = JSON.parse(body);
                } catch (e) {
                    parsed = null;
                }
                resolve({ status, body: parsed, transportError: null });
            });
        });

        req.on('error', (e) => {
            log(`Android Bridge error: ${e.message}`, 'ERROR');
            resolve({ status: null, body: null, transportError: `Android Bridge unavailable: ${e.message}` });
        });

        req.on('timeout', () => {
            req.destroy();
            resolve({ status: null, body: null, transportError: 'Android Bridge timeout' });
        });

        req.write(postData);
        req.end();
    });
}

// BAT-514: fetch the per-server MCP auth token via the Kotlin bridge,
// which reads it from the encrypted file at `filesDir/mcp_tokens/<id>`
// through `McpTokenStore`. Mirrors the bridge's other "config
// presence" endpoints, but returns the actual decrypted value —
// necessary because Node has to attach the bearer header to MCP
// requests itself. Returns the empty string on any failure (bridge
// down, unauthorized, unknown id, decrypt failure) so callers don't
// have to distinguish — the connect attempt will fail loudly if the
// token was actually required.
async function fetchMcpToken(id) {
    if (typeof id !== 'string' || !id) return '';
    const result = await androidBridgeCall('/config/mcp-token', { id }, 5000);
    if (result && typeof result.token === 'string') return result.token;
    return '';
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    androidBridgeCall,
    androidBridgeCallWithStatus,
    fetchMcpToken,
};
