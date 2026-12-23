// channel.js — Thin router for channel abstraction
// Picks telegram or discord at init(), forwards all calls.
// Adding a new channel = implement the interface in a new file, add to init().

const { CHANNEL, log } = require('./config');

let impl = null;

function assertInit() {
    if (!impl) throw new Error('channel.js: init() must be called before use');
}

function init() {
    if (CHANNEL === 'discord') {
        impl = require('./discord');
    } else {
        impl = require('./telegram');
    }
    log(`[Channel] Initialized: ${CHANNEL}`, 'INFO');
}

module.exports = {
    init,
    start(onMessage, onReaction) { assertInit(); return impl.start(onMessage, onReaction); },
    stop() { assertInit(); return impl.stop(); },
    sendMessage(chatId, text, replyTo) { assertInit(); return impl.sendMessage(chatId, text, replyTo); },
    // BAT-1050 P1A: channel-agnostic plain/system send — for synthetic/system
    // notices (heartbeat, back-online, status) that must NEVER render Rich.
    // Telegram implements systemPlain (raw, no parse_mode); Discord (no
    // sendMessageSystem) falls back to its existing normal send (its plain behavior).
    sendMessageSystem(chatId, text) { assertInit(); return (impl.sendMessageSystem || impl.sendMessage)(chatId, text); },
    sendTyping(chatId) { assertInit(); return impl.sendTyping(chatId); },
    sendFile(chatId, filePath, caption) { assertInit(); return impl.sendFile(chatId, filePath, caption); },
    editMessage(chatId, messageId, text, replyMarkup) { assertInit(); return impl.editMessage(chatId, messageId, text, replyMarkup); },
    deleteMessage(chatId, messageId) { assertInit(); return impl.deleteMessage(chatId, messageId); },
    getOwnerChatId() { assertInit(); return impl.getOwnerChatId(); },
    // BAT-1784: called by handleMessage() once a message has passed the owner gate. Discord uses it
    // to learn the owner's DM channel; Telegram has nothing to learn (its owner chat is the owner id).
    noteOwnerChat(chatId) {
        assertInit();
        if (typeof impl.noteOwnerChat === 'function') impl.noteOwnerChat(chatId);
    },
    createStatusReactionController(chatId, messageId) {
        assertInit();
        return impl.createStatusReactionController(chatId, messageId);
    },
};
