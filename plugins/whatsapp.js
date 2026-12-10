"use strict";

const commands = {
  read: async (sock, message, args, ctx) => {
    try {
      await sock.readMessages([message.key]);
      ctx.reply("✅ Chat marked as read.");
    } catch (e) {
      ctx.reply(`❌ Failed to mark as read: ${e.message}`);
    }
  },

  react: async (sock, message, args, ctx) => {
    // Look for quoted message in ANY message type, not just extendedTextMessage
    const ci =
      message.message?.extendedTextMessage?.contextInfo ||
      message.message?.imageMessage?.contextInfo ||
      message.message?.videoMessage?.contextInfo ||
      message.message?.audioMessage?.contextInfo ||
      message.message?.documentMessage?.contextInfo ||
      message.message?.stickerMessage?.contextInfo;

    if (!ci?.quotedMessage) return ctx.reply("❌ Reply to a message with .react ❤️");

    const emoji = args[0] || "❤️";
    const targetKey = {
      remoteJid: ctx.from,
      id: ci.stanzaId,
      participant: ci.participant,
      fromMe: false
    };

    try {
      await sock.sendMessage(ctx.from, { react: { text: emoji, key: targetKey } });
    } catch (e) {
      ctx.reply(`❌ ${e.message}`);
    }
  },

  clear: async (sock, message, args, ctx) => {
    // "Clear" now means: delete the user's own .clear command message.
    try {
      await sock.sendMessage(ctx.from, { delete: message.key });
    } catch (e) {
      ctx.reply(`❌ Failed to delete message: ${e.message}`);
    }
  },

  setstatus: async (sock, message, args, ctx) => {
    if (!ctx.isOwner) return;
    const text = args.join(" ");
    if (!text) return ctx.reply("Usage: .setstatus Hello World");
    try {
      // Plain-text statuses are unreliable on modern WhatsApp. Send as image-less
      // status to all contacts (statusJidList is required).
      const jids = Object.keys(sock.store?.contacts || {}).filter(
        (j) => j.endsWith("@s.whatsapp.net")
      );
      await sock.sendMessage("status@broadcast", {
        text,
        statusJidList: jids.length ? jids : undefined
      });
      ctx.reply("✅ Status uploaded!");
    } catch (e) {
      ctx.reply(`❌ ${e.message}`);
    }
  }
};

module.exports = { commands };
