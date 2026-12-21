// SeekerClaw — discord.js
// Discord Gateway v10 client + REST message sending.
// Channel interface: start(callback), stop(), sendMessage(chatId, text, replyTo?), sendTyping(chatId)
// Depends on: config.js, http.js, bridge.js

const { DISCORD_TOKEN, DISCORD_OWNER_ID, log } = require('./config');
const { httpRequest } = require('./http');
const { redactSecrets } = require('./security');

let WebSocket;
try {
    WebSocket = require('ws');
} catch (_) {
    log('[Discord] ws package not found — Discord channel unavailable. Vendor ws into node_modules/', 'ERROR');
}

// ── Gateway Constants ───────────────────────────────────────────────────────

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
// DIRECT_MESSAGES (1<<12) | DIRECT_MESSAGE_REACTIONS (1<<13) | MESSAGE_CONTENT (1<<15)
const INTENTS = (1 << 12) | (1 << 13) | (1 << 15);

// ── Gateway State ───────────────────────────────────────────────────────────

let ws = null;
let heartbeatInterval = null;
let heartbeatAck = true;
let seq = null;
let sessionId = null;
let resumeGatewayUrl = null;
let onMessageCallback = null;
let reconnectAttempts = 0;
let stopped = false; // True after stop() — prevents reconnect
let reconnectTimer = null; // Track reconnect timer for cleanup (S-NEW-4)
// The owner's DM channel, for proactive messages (heartbeat, scheduled tasks, back-online).
// BAT-1784: it has exactly two writers — a successful open for DISCORD_OWNER_ID (openOwnerDm)
// and noteOwnerChat(), which handleMessage() calls only after the owner gate. A DM from anyone
// else never sets it, and while it is unknown proactive senders skip rather than guess.
let ownerDmChannelId = null;
let ownerDmOpenInFlight = false; // one open request at a time
let ownerDmOpenStartedAt = 0;    // when that request was sent
let ownerDmFollowUp = false;     // a READY/RESUMED arrived while that request was in flight
let ownerDmGeneration = 0;       // bumped by start()/stop(): a completion from before is stale
const SNOWFLAKE = /^\d{1,25}$/;
// The open request times out after 10 s, but a connection that drops mid-response can leave its
// promise unsettled (http.js has no response 'aborted' handler). A request still in flight after
// this long is treated as lost the next time a READY/RESUMED asks for an open.
const OWNER_DM_OPEN_STALE_MS = 15000;
const MAX_RECONNECT_DELAY = 30000;

// ── Gateway Connection ──────────────────────────────────────────────────────

function connect() {
    if (!WebSocket) {
        log('[Discord] Cannot connect — ws package not available', 'ERROR');
        return;
    }
    if (stopped) return;

    const url = resumeGatewayUrl || GATEWAY_URL;
    log('[Discord] Connecting to gateway...', 'INFO');

    try {
        ws = new WebSocket(url);
    } catch (e) {
        log(`[Discord] WebSocket constructor failed: ${e.message}`, 'ERROR');
        scheduleReconnect();
        return;
    }

    ws.on('open', () => {
        log('[Discord] WebSocket connected', 'DEBUG');
        reconnectAttempts = 0;
    });

    ws.on('message', (data) => {
        try {
            const payload = JSON.parse(data.toString());
            handleGatewayEvent(payload);
        } catch (e) {
            log(`[Discord] Failed to parse gateway message: ${e.message}`, 'WARN');
        }
    });

    ws.on('close', (code, reason) => {
        log(`[Discord] WebSocket closed: ${code} ${reason || ''}`, 'WARN');
        stopHeartbeat();
        if (stopped) return;
        // 4004 = invalid token, 4014 = disallowed intents — don't reconnect
        if (code === 4004 || code === 4014) {
            const msg = code === 4004 ? 'Invalid bot token' : 'Disallowed intents (enable MESSAGE_CONTENT in Bot settings)';
            log(`[Discord] ${msg} — not reconnecting`, 'ERROR');
            return;
        }
        // 4007 = invalid seq, 4009 = session timed out — clear session before reconnect
        if (code === 4007 || code === 4009) {
            sessionId = null;
            seq = null;
        }
        scheduleReconnect();
    });

    ws.on('error', (err) => {
        log(`[Discord] WebSocket error: ${err.message}`, 'ERROR');
    });
}

function handleGatewayEvent(payload) {
    const { op, t, s, d } = payload;
    if (s != null) seq = s;

    switch (op) {
        case 10: // Hello
            startHeartbeat(d.heartbeat_interval);
            if (sessionId && seq != null) {
                // Resume existing session
                send({ op: 6, d: { token: DISCORD_TOKEN, session_id: sessionId, seq } });
                log('[Discord] Sent Resume', 'DEBUG');
            } else {
                // Identify
                send({
                    op: 2,
                    d: {
                        token: DISCORD_TOKEN,
                        intents: INTENTS,
                        properties: { os: 'android', browser: 'seekerclaw', device: 'seekerclaw' },
                    },
                });
                log('[Discord] Sent Identify', 'DEBUG');
            }
            break;

        case 11: // Heartbeat ACK
            heartbeatAck = true;
            break;

        case 7: // Reconnect request
            log('[Discord] Server requested reconnect', 'INFO');
            ws.close(4000, 'Reconnect requested');
            break;

        case 9: // Invalid Session
            log(`[Discord] Invalid session (resumable: ${d})`, 'WARN');
            if (!d) { sessionId = null; seq = null; }
            stopHeartbeat();
            // Close the current WebSocket before reconnecting to avoid ghost connections
            if (ws) { ws.removeAllListeners(); ws.close(); ws = null; }
            // Wait 1-5s before re-identifying (Discord recommendation)
            setTimeout(() => connect(), 1000 + Math.random() * 4000);
            break;

        case 0: // Dispatch
            handleDispatch(t, d);
            break;
    }
}

function handleDispatch(event, data) {
    switch (event) {
        case 'READY':
            sessionId = data.session_id;
            resumeGatewayUrl = data.resume_gateway_url;
            log(`[Discord] Ready — session ${sessionId}, user ${data.user?.username}`, 'INFO');
            // The gateway is reachable again: retry the owner's DM if a startup open failed.
            openOwnerDm('ready');
            break;

        case 'RESUMED':
            log('[Discord] Session resumed successfully', 'INFO');
            openOwnerDm('resumed');
            break;

        case 'MESSAGE_CREATE':
            handleMessageCreate(data);
            break;
    }
}

// ── Message Handling ────────────────────────────────────────────────────────

function handleMessageCreate(msg) {
    // Ignore bot messages (including our own)
    if (msg.author?.bot) return;

    // DMs only — guild_id is absent for DMs
    if (msg.guild_id) return;

    const senderId = msg.author?.id;
    if (!senderId) return;

    // Owner gating is handled in message-handler.js (I-NEW-2: removed duplicate gate). The owner's
    // DM channel is learned there too, after the gate (noteOwnerChat), never from an inbound DM
    // here: this runs for anyone who can DM the bot (BAT-1784).

    // Normalize to channel-agnostic shape (PR 1 contract)
    const attachment = msg.attachments?.[0];
    let media = null;
    if (attachment) {
        media = {
            type: detectMediaType(attachment.content_type),
            file_id: null,
            url: attachment.url,
            downloadMethod: 'url',
            file_size: attachment.size || 0,
            mime_type: attachment.content_type || 'application/octet-stream',
            file_name: attachment.filename || `file_${Date.now()}`,
        };
    }

    let replyTo = null;
    if (msg.message_reference?.message_id && msg.referenced_message) {
        replyTo = {
            text: (msg.referenced_message.content || '').trim(),
            authorName: msg.referenced_message.author?.username || 'Someone',
        };
    }

    const normalized = {
        chatId: msg.channel_id,
        senderId,
        text: (msg.content || '').trim(),
        caption: '',
        messageId: msg.id,
        media,
        replyTo,
        quoteText: null,
        raw: msg,
    };

    if (onMessageCallback) {
        onMessageCallback(normalized);
    }
}

function detectMediaType(contentType) {
    if (!contentType) return 'document';
    if (contentType.startsWith('image/')) return 'photo';
    if (contentType.startsWith('video/')) return 'video';
    if (contentType.startsWith('audio/')) return 'audio';
    return 'document';
}

// ── Heartbeat ───────────────────────────────────────────────────────────────

function startHeartbeat(intervalMs) {
    stopHeartbeat();
    heartbeatAck = true;
    heartbeatInterval = setInterval(() => {
        if (!heartbeatAck) {
            log('[Discord] Heartbeat ACK missed — reconnecting', 'WARN');
            ws?.close(4000, 'Heartbeat timeout');
            return;
        }
        heartbeatAck = false;
        send({ op: 1, d: seq });
    }, intervalMs);
    // First heartbeat with jitter per Discord spec
    setTimeout(() => send({ op: 1, d: seq }), Math.random() * intervalMs);
}

function stopHeartbeat() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
}

// ── Reconnect ───────────────────────────────────────────────────────────────

function scheduleReconnect() {
    if (stopped) return;
    reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, reconnectAttempts - 1), MAX_RECONNECT_DELAY);
    log(`[Discord] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})`, 'INFO');
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
}

// ── Gateway Send ────────────────────────────────────────────────────────────

function send(payload) {
    if (ws?.readyState === 1) { // WebSocket.OPEN = 1
        ws.send(JSON.stringify(payload));
    }
}

// ── REST API (sending messages) ─────────────────────────────────────────────

const DISCORD_API_HOST = 'discord.com';
const API_BASE = '/api/v10';

function restHeaders(contentType) {
    const h = {
        'Authorization': `Bot ${DISCORD_TOKEN}`,
        'User-Agent': 'SeekerClaw (https://seekerclaw.xyz, 1.0)',
    };
    if (contentType) h['Content-Type'] = contentType;
    return h;
}

/**
 * Send a message to a Discord channel. Signature matches Telegram sendMessage(chatId, text, replyTo).
 * Discord max message length is 2000 chars — automatically chunks longer text.
 * The optional `buttons` parameter is accepted for interface parity but currently ignored.
 */
async function sendMessage(channelId, text, replyToId = null, _buttons = null) {
    if (!text) return;
    // Redact secrets before sending (same as Telegram path)
    text = redactSecrets(text);
    if (!text) return;

    // Discord max message length is 2000 chars
    const chunks = [];
    let remaining = text;
    while (remaining.length > 0) {
        if (remaining.length <= 2000) {
            chunks.push(remaining);
            break;
        }
        // Try to break at a newline boundary within the limit
        let cutoff = remaining.lastIndexOf('\n', 2000);
        if (cutoff < 200) cutoff = 2000; // No good break point — hard cut
        chunks.push(remaining.slice(0, cutoff));
        // Skip the newline at the break point (I-7 fix) — hard cuts don't skip
        remaining = remaining.slice(cutoff === 2000 ? cutoff : cutoff + 1);
    }

    let lastMessageId = null;

    for (let i = 0; i < chunks.length; i++) {
        const body = { content: chunks[i] };
        if (replyToId && i === 0) {
            body.message_reference = { message_id: String(replyToId) };
        }
        try {
            const reqOpts = {
                hostname: DISCORD_API_HOST,
                path: `${API_BASE}/channels/${channelId}/messages`,
                method: 'POST',
                headers: restHeaders('application/json'),
                timeout: 15000,
            };
            const res = await httpRequest(reqOpts, JSON.stringify(body));

            if (res.status === 429) {
                // Rate limited — wait and retry once
                const retryAfter = (typeof res.data?.retry_after === 'number' ? res.data.retry_after : 1);
                log(`[Discord] Rate limited — waiting ${retryAfter}s`, 'WARN');
                await new Promise(r => setTimeout(r, retryAfter * 1000));
                const retryRes = await httpRequest(reqOpts, JSON.stringify(body));
                if (retryRes.status >= 400) {
                    log(`[Discord] Send retry failed: ${retryRes.status}`, 'ERROR');
                } else if (retryRes.data?.id) {
                    lastMessageId = retryRes.data.id;
                }
            } else if (res.status >= 400) {
                log(`[Discord] Send failed: ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`, 'ERROR');
            } else if (res.data?.id) {
                lastMessageId = res.data.id;
            }
        } catch (e) {
            log(`[Discord] Send error: ${e.message}`, 'ERROR');
        }
    }

    // Return { messageId } of the last successfully sent chunk (channel interface contract)
    if (lastMessageId != null) return { messageId: lastMessageId };
}

/**
 * Trigger typing indicator in a Discord channel.
 * Discord typing indicator lasts ~10s — the caller is expected to call this periodically.
 */
async function sendTyping(channelId) {
    try {
        await httpRequest({
            hostname: DISCORD_API_HOST,
            path: `${API_BASE}/channels/${channelId}/typing`,
            method: 'POST',
            headers: restHeaders('application/json'),
            timeout: 5000,
        });
    } catch (_) {
        // Non-fatal — typing indicator is cosmetic
    }
}

// ── Public Interface ────────────────────────────────────────────────────────

function start(onMessage, onReaction) {
    if (!DISCORD_TOKEN) {
        log('[Discord] No bot token configured — Discord disabled', 'WARN');
        return;
    }
    if (!WebSocket) {
        log('[Discord] FATAL — ws package not installed, cannot start Discord channel', 'ERROR');
        throw new Error('Discord channel requires the ws package but it is not installed');
    }
    stopped = false;
    resetOwnerDmOpen();
    onMessageCallback = onMessage;
    connect();

    // Proactive DM channel open — needed for heartbeat/cron to send before first user message
    openOwnerDm('start');

    log('[Discord] Channel started', 'INFO');
}

/** Forgets any open request in flight; its completion is then stale and ignored. */
function resetOwnerDmOpen() {
    ownerDmGeneration++;
    ownerDmOpenInFlight = false;
    ownerDmFollowUp = false;
}

/**
 * Opens (or fetches) the DM channel with DISCORD_OWNER_ID. Runs at start() and again on each
 * gateway READY / RESUMED while the channel is still unknown. One request at a time: a
 * READY/RESUMED that arrives meanwhile is coalesced into ONE follow-up, sent only if the request
 * fails and the channel is still unknown (not after success, an owner-DM repair, or stop()).
 * No timers. A late or stale completion never replaces a channel already known.
 */
function openOwnerDm(trigger) {
    if (stopped || !DISCORD_OWNER_ID || ownerDmChannelId) return;
    if (ownerDmOpenInFlight) {
        if (Date.now() - ownerDmOpenStartedAt < OWNER_DM_OPEN_STALE_MS) {
            ownerDmFollowUp = true;
            return;
        }
        // That request never settled: forget it (its completion is now stale) and send a new one.
        log(`[Discord] DM channel open never finished; sending a new one (${trigger})`, 'DEBUG');
        resetOwnerDmOpen();
    }
    ownerDmOpenInFlight = true;
    ownerDmOpenStartedAt = Date.now();
    ownerDmFollowUp = false;
    const generation = ownerDmGeneration;
    const body = JSON.stringify({ recipient_id: DISCORD_OWNER_ID });
    httpRequest({
        hostname: DISCORD_API_HOST,
        path: `${API_BASE}/users/@me/channels`,
        method: 'POST',
        headers: restHeaders('application/json'),
        timeout: 10000,
    }, body).then((res) => {
        if (generation !== ownerDmGeneration) return;
        const status = res && res.status;
        const id = res && res.data && res.data.id;
        if (status >= 200 && status < 300 && typeof id === 'string' && SNOWFLAKE.test(id)) {
            if (!ownerDmChannelId) {
                ownerDmChannelId = id;
                log(`[Discord] DM channel opened: ${ownerDmChannelId}`, 'DEBUG');
            }
            return;
        }
        if (ownerDmChannelId) return; // the owner's DM was learned meanwhile: nothing failed
        const detail = status >= 200 && status < 300 ? `HTTP ${status} without a channel id` : `HTTP ${status}`;
        log(`[Discord] DM channel open failed: ${detail} (${trigger})`, 'WARN');
    }, (e) => {
        if (generation !== ownerDmGeneration || ownerDmChannelId) return;
        log(`[Discord] DM channel open failed: ${e && e.message} (${trigger})`, 'WARN');
    }).catch(() => {
        // Reached only if a handler above threw (e.g. log itself); nothing to add, but the
        // in-flight state must still be released below or later opens would be blocked.
    }).then(() => {
        if (generation !== ownerDmGeneration) return;
        ownerDmOpenInFlight = false;
        const again = ownerDmFollowUp;
        ownerDmFollowUp = false;
        if (again) openOwnerDm(`${trigger}, then a reconnect`);
    });
}

/**
 * Records the owner's DM channel. handleMessage() calls this (through channel.js) only after a
 * message has passed the owner gate, so the channel is the owner's, including right after a
 * fresh owner claim. Ignores anything that is not a channel id.
 */
function noteOwnerChat(chatId) {
    if (typeof chatId !== 'string' || !SNOWFLAKE.test(chatId)) return;
    ownerDmChannelId = chatId;
    ownerDmFollowUp = false;
}

function stop() {
    stopped = true;
    resetOwnerDmOpen();
    stopHeartbeat();
    // Clear reconnect timer to prevent ghost reconnects (S-NEW-4)
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (ws) {
        ws.close(1000, 'Shutdown');
        ws = null;
    }
    log('[Discord] Channel stopped', 'INFO');
}

// ── Channel Interface Stubs (BAT-483) ──────────────────────────────────────

/**
 * Send a file to a Discord channel via multipart/form-data upload.
 * Discord API: POST /channels/{id}/messages with file attachment.
 */
async function sendFile(chatId, filePath, caption) {
    const fs = require('fs');
    const path = require('path');
    const https = require('https');

    if (!fs.existsSync(filePath)) {
        return { error: 'File not found: ' + filePath };
    }

    const fileName = path.basename(filePath);
    const fileData = fs.readFileSync(filePath);
    const boundary = '----SeekerClaw' + Date.now();

    // Build multipart body
    const parts = [];

    // JSON payload with caption
    if (caption) {
        parts.push(
            `--${boundary}\r\n`,
            `Content-Disposition: form-data; name="payload_json"\r\n`,
            `Content-Type: application/json\r\n\r\n`,
            JSON.stringify({ content: caption }),
            `\r\n`
        );
    }

    // File attachment
    parts.push(
        `--${boundary}\r\n`,
        `Content-Disposition: form-data; name="files[0]"; filename="${fileName}"\r\n`,
        `Content-Type: application/octet-stream\r\n\r\n`
    );

    const header = Buffer.from(parts.join(''));
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([header, fileData, footer]);

    return new Promise((resolve) => {
        const req = https.request({
            hostname: DISCORD_API_HOST,
            path: `${API_BASE}/channels/${chatId}/messages`,
            method: 'POST',
            headers: {
                ...restHeaders(`multipart/form-data; boundary=${boundary}`),
                'Content-Length': body.length,
            },
            timeout: 30000,
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    if (res.statusCode >= 400) {
                        log(`[Discord] sendFile failed: ${res.statusCode} ${data.slice(0, 200)}`, 'ERROR');
                        resolve({ error: `Discord API error: ${res.statusCode}` });
                    } else {
                        log(`[Discord] File sent: ${fileName} (${fileData.length} bytes)`, 'INFO');
                        resolve({ messageId: parsed.id });
                    }
                } catch (_) {
                    resolve({ error: 'Failed to parse Discord response' });
                }
            });
        });
        req.on('error', (e) => {
            log(`[Discord] sendFile error: ${e.message}`, 'ERROR');
            resolve({ error: e.message });
        });
        req.on('timeout', () => {
            req.destroy();
            resolve({ error: 'File upload timed out' });
        });
        req.write(body);
        req.end();
    });
}

/**
 * Edit a message in a Discord channel.
 */
async function editMessage(chatId, messageId, text, _replyMarkup) {
    const body = {};
    if (text !== undefined && text !== null) body.content = text;
    try {
        const res = await httpRequest({
            hostname: DISCORD_API_HOST,
            path: `${API_BASE}/channels/${chatId}/messages/${messageId}`,
            method: 'PATCH',
            headers: restHeaders('application/json'),
            timeout: 10000,
        }, JSON.stringify(body));
        if (res.status >= 400) {
            log(`[Discord] Edit failed: ${res.status}`, 'ERROR');
        }
        return res.data;
    } catch (e) {
        log(`[Discord] Edit error: ${e.message}`, 'ERROR');
        return null;
    }
}

/**
 * Delete a message in a Discord channel.
 */
async function deleteMsg(chatId, messageId) {
    try {
        const res = await httpRequest({
            hostname: DISCORD_API_HOST,
            path: `${API_BASE}/channels/${chatId}/messages/${messageId}`,
            method: 'DELETE',
            headers: restHeaders(),
            timeout: 10000,
        });
        if (res.status >= 400) {
            log(`[Discord] Delete failed: ${res.status}`, 'ERROR');
        }
    } catch (e) {
        log(`[Discord] Delete error: ${e.message}`, 'ERROR');
    }
}

/**
 * Get the DM channel ID for proactive messaging (heartbeat, cron).
 * Returns the owner's DM channel: opened for DISCORD_OWNER_ID, or learned from a message that
 * passed the owner gate. null while unknown — callers skip the send.
 */
function getOwnerChatId() {
    return ownerDmChannelId;
}

/** Test-only: feed a gateway dispatch, and reset the owner-DM state between cases. */
function _handleDispatchForTest(event, data) {
    handleDispatch(event, data);
}
function _resetForTests() {
    stopped = false;
    ownerDmChannelId = null;
    resetOwnerDmOpen();
}

/**
 * Create a no-op status reaction controller for Discord (v1).
 * Discord doesn't support message reactions via the same UX pattern.
 */
function createStatusReactionController(_chatId, _messageId) {
    return {
        setQueued: () => {},
        setThinking: () => {},
        setTool: () => {},
        setDone: async () => {},
        setError: async () => {},
        clear: async () => {},
    };
}

module.exports = {
    start,
    stop,
    sendMessage,
    sendTyping,
    // Channel interface (BAT-483)
    sendFile,
    editMessage,
    deleteMessage: deleteMsg,
    getOwnerChatId,
    noteOwnerChat,
    createStatusReactionController,
    _handleDispatchForTest,
    _resetForTests,
};
