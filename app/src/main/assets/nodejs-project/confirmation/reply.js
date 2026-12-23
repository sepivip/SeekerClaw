// SeekerClaw — confirmation/reply.js
// Decides what an inbound chat message means for a pending confirmation (BAT-1784).
//
// A pending confirmation is stored per chat (tools/index.js requestConfirmation), and in a
// Telegram group every member shares that chat. So the decision is keyed on WHO sent the
// message, never on the chat: only the current owner's plain-text YES / NO / /approve / /deny
// can answer. Anyone else's message is ignored here: it cannot resolve, cancel, extend or
// nudge the request, and it continues to the normal owner gate in handleMessage().
//
// Pure: no I/O, no config.js. chat-ingress.js is the only caller.

'use strict';

// Telegram user ids and Discord user snowflakes are both plain decimal strings. Anything else
// (missing, 'undefined', a number, an empty string) is not an identity and cannot authorize.
const CHAT_USER_ID = /^\d{1,25}$/;

// Exactly YES or NO, ASCII letters in any case. (A regex rather than toUpperCase(): /i without
// the u flag never folds a non-ASCII letter into ASCII, so 'yeſ' is not 'YES'.)
const YES = /^yes$/i;
const NO = /^no$/i;

// /approve or /deny, optionally addressed to a bot (/approve@SomeBot). Telegram usernames are
// 5-32 characters of [A-Za-z0-9_]; the wider bound only keeps the match total.
const CONFIRM_COMMAND = /^\/(approve|deny)(?:@([A-Za-z0-9_]{1,64}))?$/i;

function isChatUserId(value) {
    return typeof value === 'string' && CHAT_USER_ID.test(value);
}

/**
 * Reads a message body as a confirmation answer.
 * @param {string} text  the message text (not a caption)
 * @param {string|null} botUsername  this bot's Telegram username; a command addressed to a bot
 *   (/approve@name) counts only when name is this bot, and never when the username is unknown
 *   (Discord passes null: it has no such suffix)
 * @returns {'approve'|'deny'|null}
 */
function parseConfirmationAnswer(text, botUsername) {
    if (typeof text !== 'string') return null;
    const body = text.trim();
    if (!body) return null;
    if (YES.test(body)) return 'approve';
    if (NO.test(body)) return 'deny';
    const m = CONFIRM_COMMAND.exec(body);
    if (!m) return null;
    if (m[2] !== undefined) {
        if (typeof botUsername !== 'string' || !botUsername) return null;
        if (m[2].toLowerCase() !== botUsername.toLowerCase()) return null;
    }
    return m[1].toLowerCase() === 'approve' ? 'approve' : 'deny';
}

/**
 * @param {object} p
 * @param {object|undefined} p.pending  the chat's pending confirmation entry, if any
 * @param {string|null} p.senderId  the sender's user id as the adapter verified it
 * @param {string} p.ownerId  the current owner for this channel (getOwnerId())
 * @param {string} p.text  the message text; '' when the message has none
 * @param {'text'|'other'|'synthetic'} p.kind  'text' = a real plain-text message;
 *   'other' = media, a caption, or anything else that is not plain text;
 *   'synthetic' = text the app built itself (an inline-button tap)
 * @param {string|null} p.botUsername  see parseConfirmationAnswer
 * @returns {{ action: 'none'|'ignore'|'pass'|'nag'|'approve'|'deny', toolName?: string, looksLikeAnswer?: boolean }}
 *   none    no confirmation is pending in this chat
 *   ignore  not the owner (or no valid identity): leave the request alone, queue the message
 *   pass    the owner, but not plain text: queue the message as before (it cannot answer)
 *   nag     the owner sent something else: remind them, drop the message
 *   approve / deny  the owner answered
 */
function decideConfirmationReply({ pending, senderId, ownerId, text, kind, botUsername }) {
    if (!pending) return { action: 'none' };
    const toolName = pending.toolName;
    const answer = kind === 'text' ? parseConfirmationAnswer(text, botUsername) : null;
    if (!isChatUserId(ownerId) || !isChatUserId(senderId) || senderId !== ownerId) {
        return { action: 'ignore', toolName, looksLikeAnswer: answer !== null };
    }
    if (answer) return { action: answer, toolName };
    if (kind === 'other') return { action: 'pass', toolName };
    return { action: 'nag', toolName };
}

module.exports = { decideConfirmationReply, parseConfirmationAnswer, isChatUserId };
