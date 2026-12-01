"use strict";

const C = require("../config");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");

// UNIVERSAL TOGGLE HELPER
async function handleToggle(ctx, key, label) {
  const db = ctx.db();
  if (!db.bot) db.bot = {};
  
  const targetObj = db.bot;
  const requested = ctx.args?.[0]?.toLowerCase();
  let currentState = targetObj[key] ?? true;
  
  if (requested === "on") {
    targetObj[key] = true;
  } else if (requested === "off") {
    targetObj[key] = false;
  } else {
    targetObj[key] = !currentState;
  }

  ctx.saveDB(db);
  ctx.reply(`${targetObj[key] ? "✅ Enabled" : "❌ Disabled"} *${label || key}*`);
}

const commands = {
  // ================= OWNER CONTROLS =================
  setprefix: async (s, m, a, c) => {
    if (!c.isOwner) return;
    if (!a[0]) return c.reply("Provide a prefix.");
    const db = c.db(); db.bot.prefix = a[0]; c.saveDB(db); C.PREFIX = a[0];
    c.reply(`✅ Prefix set to: *${a[0]}*`);
  },
  prefix: async (s, m, a, c) => c.reply(`Current prefix: *${c.prefix}*`),
  mode: async (s, m, a, c) => c.reply(`Current mode: *${C.MODE}*`),
  
  public: async (s, m, a, c) => {
    if (!c.isOwner) return;
    const db = c.db(); db.bot.mode = "PUBLIC"; c.saveDB(db); C.MODE = "PUBLIC";
    c.reply("✅ Bot is now in *PUBLIC* mode.");
  },
  private: async (s, m, a, c) => {
    if (!c.isOwner) return;
    const db = c.db(); db.bot.mode = "PRIVATE"; c.saveDB(db); C.MODE = "PRIVATE";
    c.reply("🔒 Bot is now in *PRIVATE* mode.");
  },
  pair: async (s, m, a, c) => {
    if (!c.isOwner) return;
    if (!a[0]) return c.reply("Usage: .pair 254712345678");
    try {
      const code = await s.requestPairingCode(a[0].replace(/\D/g, ""));
      c.reply(`🔑 Pairing Code: *${code}*`);
    } catch (e) { c.reply(`❌ Failed: ${e.message}`); }
  },

  // ================= SYSTEM =================
  restart: async (s, m, a, c) => {
    if (!c.isOwner) return;
    await c.reply("🔄 Restarting...");
    setTimeout(() => process.exit(0), 1000); 
  },
  getsettings: async (s, m, a, c) => {
    if (!c.isOwner) return;
    const bot = c.db().bot || {};
    const automations = ["autoread", "autotyping", "autorecording", "autorecordtyping", "autoreact", "autoreactstatus", "autoviewstatus", "antidelete"]
      .map(k => `${bot[k] ?? true ? "✅" : "❌"} ${k}`).join("\n");
    c.reply(`⚙️ *Settings*\nMode: *${C.MODE}*\nPrefix: *${C.PREFIX}*\n\n*Automations:*\n${automations}`);
  },
  test: async (s, m, a, c) => c.reply("✅ Bot is responding perfectly!"),

  // ================= AUTOMATION =================
  autoread: async (s, m, a, c) => handleToggle(c, "autoread", "Auto Read"),
  autotyping: async (s, m, a, c) => handleToggle(c, "autotyping", "Auto Typing"),
  autorecording: async (s, m, a, c) => handleToggle(c, "autorecording", "Auto Recording"),
  autorecordtyping: async (s, m, a, c) => handleToggle(c, "autorecordtyping", "Auto Record & Typing"),
  autoreact: async (s, m, a, c) => handleToggle(c, "autoreact", "Auto React"),
  autoreactstatus: async (s, m, a, c) => handleToggle(c, "autoreactstatus", "Auto React Status"),
  autoviewstatus: async (s, m, a, c) => handleToggle(c, "autoviewstatus", "Auto View Status"),
  antidelete: async (s, m, a, c) => handleToggle(c, "antidelete", "Anti-Delete"),

  // ================= CONTACT TOOLS (VV & SAVE) =================
  vv: async (s, m, a, c) => {
    try {
      const res = await viewonce.openFromReply(m, s);

      if (res && res.found && res.buffer) {
        const caption = res.found.media?.caption
          ? `📸 *View Once Opened*\n\n${res.found.media.caption}`
          : "📸 *View Once Opened*";

        await viewonce.sendOpened(s, c.from, res.found, res.buffer, caption, { quoted: m });
        return;
      }

      if (res?.error) {
        return c.reply(viewonce.errorText(res));
      }

      return c.reply("❌ Please reply to a View Once message.");
    } catch (err) {
      return c.reply(`❌ Failed to open View Once: ${err.message}`);
    }
  },

  save: async (s, m, a, c) => {
    try {
      // 1. Check View Once first via cached/unwrapped handler
      const voRes = await viewonce.openFromReply(m, s);
      if (voRes && voRes.found && voRes.buffer) {
        const caption = voRes.found.media?.caption
          ? `📥 *Media Saved*\n\n${voRes.found.media.caption}`
          : "📥 *Media Saved*";

        await viewonce.sendOpened(s, c.from, voRes.found, voRes.buffer, caption, { quoted: m });
        return;
      }

      // 2. Unwrap quoted message (including ephemeral / viewOnce wrappers)
      const ci =
        m.message?.extendedTextMessage?.contextInfo ||
        m.message?.imageMessage?.contextInfo ||
        m.message?.videoMessage?.contextInfo ||
        m.message?.audioMessage?.contextInfo ||
        m.message?.documentMessage?.contextInfo;

      let quoted = ci?.quotedMessage;
      if (!quoted) return c.reply("❌ Reply to an image, video, audio, or View Once.");

      for (let i = 0; i < 6 && quoted && typeof quoted === "object"; i++) {
        const inner =
          quoted.ephemeralMessage?.message ||
          quoted.viewOnceMessageV2?.message ||
          quoted.viewOnceMessageV2Extension?.message ||
          quoted.viewOnceMessage?.message ||
          quoted.documentWithCaptionMessage?.message ||
          quoted.associatedChildMessage?.message;
        if (!inner) break;
        quoted = inner;
      }

      const validTypes = ["imageMessage", "videoMessage", "audioMessage", "documentMessage"];
      const type = validTypes.find((k) => quoted && typeof quoted[k] === "object");

      if (!type) {
        const quotedText =
          quoted?.conversation ||
          quoted?.extendedTextMessage?.text ||
          "";
        if (quotedText) {
          return c.reply(`📥 *Text Saved*\n\n${quotedText}`);
        }
        return c.reply("❌ Not a savable media file.");
      }

      const media = quoted[type];
      const kind = type.replace("Message", "");
      const stream = await downloadContentFromMessage(media, kind);

      let buffer = Buffer.from([]);
      for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
      }

      if (kind === "audio") {
        await s.sendMessage(
          c.from,
          {
            audio: buffer,
            mimetype: media.mimetype || "audio/mpeg",
            ptt: Boolean(media.ptt)
          },
          { quoted: m }
        );
        return;
      }

      if (kind === "document") {
        await s.sendMessage(
          c.from,
          {
            document: buffer,
            fileName: media.fileName || `saved_${Date.now()}`,
            mimetype: media.mimetype || "application/octet-stream",
            ...(media.caption ? { caption: `📥 *Media Saved*\n\n${media.caption}` } : {})
          },
          { quoted: m }
        );
        return;
      }

      const caption = media.caption ? `📥 *Media Saved*\n\n${media.caption}` : "📥 *Media Saved*";
      await s.sendMessage(
        c.from,
        {
          [kind]: buffer,
          mimetype: media.mimetype || (kind === "video" ? "video/mp4" : "image/jpeg"),
          caption
        },
        { quoted: m }
      );
    } catch (err) {
      return c.reply(`❌ Failed to save: ${err.message}`);
    }
  }
};

commands.vv2 = commands.vv;
module.exports = { commands };