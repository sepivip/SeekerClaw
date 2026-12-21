// SeekerClaw — chat-ingress.js
// The step every inbound chat message takes before handleMessage(): settle a pending
// confirmation if the message answers it, otherwise queue the message for its chat.
//
// Confirmation answers are taken here, before queuing, because the agent turn that asked for
// the confirmation holds its chat's queue while it waits: a queued YES would wait behind it and
// deadlock. This is the only place a chat message resolves a confirmation (handleCommand's
// /approve and /deny no longer do). Who may answer is decided in confirmation/reply.js (BAT-1784).
//
// Entry points (main.js wires all three):
//   handleTelegramMessage(message)  a raw Telegram Bot API message from getUpdates
//   enqueueMessage(msg)             a normalized message from another adapter (Discord)
//   enqueueSyntheticMessage(msg)    text the app built itself (inline-button taps); it can
//                                   never answer a confirmation
// Each message is evaluated once; whatever is not consumed is queued unchanged (the queue itself
// is internal, so nothing reaches handleMessage() without passing this step).
//
// No config.js dependency: everything comes in through createChatIngress(deps).

'use strict';

const { decideConfirmationReply } = require('./confirmation/reply');

/**
 * The sender of a Telegram message as a user-id string, or null when the message carries no
 * user identity we can trust: no `from`, a bot, or a message sent on behalf of a chat
 * (anonymous group admins and linked channels post with `sender_chat` and a placeholder `from`).
 */
function telegramSenderId(message) {
    if (!message || message.sender_chat) return null;
    const from = message.from;
    if (!from || from.is_bot) return null;
    return Number.isSafeInteger(from.id) && from.id > 0 ? String(from.id) : null;
}

/**
 * True only for text the sender typed in this chat: not media, and not a forward (forward_origin,
 * or forward_date on older payloads, or a channel's automatic forward) or an inline-bot result
 * (via_bot). A forwarded "YES" is someone else's words, so it cannot answer a confirmation.
 */
function isPlainTelegramText(message) {
    return typeof message.text === 'string' && message.text.trim() !== ''
        && !message.photo && !message.video && !message.document && !message.sticker && !message.voice
        && !message.forward_origin && !message.forward_date && !message.is_automatic_forward
        && !message.via_bot;
}

function nagText(toolName) {
    return `⏳ Reply YES or NO (or /approve / /deny) to confirm ${toolName} first.`;
}

/**
 * @param {object} deps
 * @param {Map} deps.pendingConfirmations  chatId -> { resolve, timer, toolName } (tools/index.js)
 * @param {Map} deps.chatQueues  chatId -> Promise chain (shared with the heartbeat)
 * @param {Function} deps.handleMessage  message-handler.js handleMessage(normalized)
 * @param {Function} deps.sendSystemMessage  (chatId, text) => Promise
 * @param {Function} deps.getOwnerId  () => current owner id for this channel
 * @param {Function} deps.getBotUsername  () => this bot's Telegram username, or null
 * @param {Function} deps.normalizeTelegramMessage  raw Telegram message -> normalized shape
 * @param {Function} deps.log  (message, level)
 */
function createChatIngress(deps) {
    const {
        pendingConfirmations, chatQueues, handleMessage, sendSystemMessage,
        getOwnerId, getBotUsername, normalizeTelegramMessage, log,
    } = deps;

    // One WARN per pending request at most, however many non-owner answers arrive for it.
    const warnedFor = new WeakSet();

    function queueMessage(msg) {
        const chatId = msg.chatId ?? msg.chat?.id;
        const prev = chatQueues.get(chatId) || Promise.resolve();
        const next = prev.then(() => handleMessage(msg)).catch(e =>
            log(`Message handler error: ${e.message}`, 'ERROR')
        );
        chatQueues.set(chatId, next);
        // Cleanup finished queues to prevent memory leak
        next.then(() => {
            if (chatQueues.get(chatId) === next) chatQueues.delete(chatId);
        });
    }

    /** @returns {boolean} true when the message was consumed (answered, or the owner was reminded) */
    function settleConfirmation(chatId, { senderId, text, kind, botUsername }) {
        const pending = pendingConfirmations.get(chatId);
        const decision = decideConfirmationReply({
            pending, senderId, ownerId: getOwnerId(), text, kind, botUsername,
        });
        switch (decision.action) {
            case 'approve':
            case 'deny': {
                const approved = decision.action === 'approve';
                log(`[Confirm] User replied "${text.trim()}" for ${decision.toolName} → ${approved ? 'APPROVED' : 'REJECTED'}`, 'INFO');
                pendingConfirmations.delete(chatId);
                pending.resolve(approved);
                return true;
            }
            case 'nag':
                sendSystemMessage(chatId, nagText(decision.toolName)).catch(() => {});
                return true;
            case 'ignore':
                if (decision.looksLikeAnswer && !warnedFor.has(pending)) {
                    warnedFor.add(pending);
                    log(`[Confirm] Ignored a reply from someone other than the owner for ${decision.toolName}`, 'WARN');
                }
                return false;
            default: // 'none', 'pass'
                return false;
        }
    }

    function handleTelegramMessage(message) {
        const chatId = message.chat.id;
        const plain = isPlainTelegramText(message);
        const consumed = settleConfirmation(chatId, {
            senderId: telegramSenderId(message),
            text: plain ? message.text : '',
            kind: plain ? 'text' : 'other',
            botUsername: getBotUsername(),
        });
        if (!consumed) queueMessage(normalizeTelegramMessage(message));
    }

    function enqueueMessage(msg) {
        const chatId = msg.chatId ?? msg.chat?.id;
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        const consumed = settleConfirmation(chatId, {
            senderId: typeof msg.senderId === 'string' ? msg.senderId : null,
            text,
            kind: text && !msg.media ? 'text' : 'other',
            botUsername: null,
        });
        if (!consumed) queueMessage(msg);
    }

    function enqueueSyntheticMessage(msg) {
        const chatId = msg.chatId ?? msg.chat?.id;
        const consumed = settleConfirmation(chatId, {
            senderId: typeof msg.senderId === 'string' ? msg.senderId : null,
            text: '',
            kind: 'synthetic',
            botUsername: null,
        });
        if (!consumed) queueMessage(msg);
    }

    return { handleTelegramMessage, enqueueMessage, enqueueSyntheticMessage };
}

module.exports = { createChatIngress, telegramSenderId };
