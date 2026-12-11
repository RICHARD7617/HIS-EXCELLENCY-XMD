"use strict";

const C = require("../config");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");

// FIX #1: viewonce was referenced but never imported.
// Adjust the path to match your project structure.
const viewonce = require("../lib/viewonce");

// UNIVERSAL TOGGLE HELPER
async function handleToggle(ctx, key, label) {
  // FIX #4: owner check was missing — any user could toggle automations.
  if (!ctx.isOwner) return;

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
    const db = c.db();
    db.bot.prefix = a[0];
    c.saveDB(db);
    C.PREFIX = a[0];
    c.reply(`✅ Prefix set to: *${a[0]}*`);
  },
  prefix: async (s, m, a, c) => c.reply(`Current prefix: *${c.prefix}*`),
  mode: async (s, m, a, c) => c.reply(`Current mode: *${C.MODE}*`),

  public: async (s, m, a, c) => {
    if (!c.isOwner) return;
    const db = c.db();
    db.bot.mode = "PUBLIC";
    c.saveDB(db);
    C.MODE = "PUBLIC";
    c.reply("✅ Bot is now in *PUBLIC* mode.");
  },
  private: async (s, m, a, c) => {
    if (!c.isOwner) return;
    const db = c.db();
    db.bot.mode = "PRIVATE";
    c.saveDB(db);
    C.MODE = "PRIVATE";
    c.reply("🔒 Bot is now in *PRIVATE* mode.");
  },
  pair: async (s, m, a, c) => {
    if (!c.isOwner) return;
    if (!a[0]) return c.reply("Usage: .pair 254712345678");
    try {
      const code = await s.requestPairingCode(a[0].replace(/\D/g, ""));
      c.reply(`🔑 Pairing Code: *${code}*`);
    } catch (e) {
      c.reply(`❌ Failed: ${e.message}`);
    }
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
    // FIX #6: `??` has lower precedence than `?:`, so `bot[k] ?? true ? "✅" : "❌"`
    // was parsed as `bot[k] ?? (true ? "✅" : "❌")` — wrong. Wrapped in parens.
    const automations = ["autoread", "autotyping", "autorecording", "autorecordtyping", "autoreact", "autoreactstatus", "autoviewstatus", "antidelete"]
      .map(k => `${(bot[k] ?? true) ? "✅" : "❌"} ${k}`).join("\n");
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

  // ================= CONTACT TOOLS (VV, VV2 & SAVE) =================

  // FIX: unwrap helpers were duplicated inline in save; centralised so both
  // vv, vv2, and save see the same wrappers (viewOnce, ephemeral, documentWithCaption,
  // associatedChildMessage, etc.) instead of only a partial list.
  vv: async (s, m, a, c) => {
    // .vv  -> opens the replied View Once right here in the chat
    try {
      await viewonce.react(s, m, "⏳");
      const res = await viewonce.openFromReply(m, s);

      if (res && res.found && res.buffer) {
        const caption = res.found.media?.caption
          ? `📸 *View Once Opened*\n\n${res.found.media.caption}`
          : "📸 *View Once Opened*";

        await viewonce.sendOpened(s, c.from, res.found, res.buffer, caption, { quoted: m });
        await viewonce.react(s, m, "✅");
        return;
      }

      await viewonce.react(s, m, "❌");
      if (res?.error) return c.reply(viewonce.errorText(res));
      return c.reply("❌ Please reply to a View Once message.");
    } catch (err) {
      console.error("[vv]", err);
      await viewonce.react(s, m, "❌");
      return c.reply(`❌ Failed to open View Once: ${err.message}`);
    }
  },

  vv2: async (s, m, a, c) => {
    // .vv2 -> opens the replied View Once and sends it to the owner's private chat
    try {
      await viewonce.react(s, m, "⏳");
      const res = await viewonce.openFromReply(m, s);

      if (res && res.found && res.buffer) {
        const ownerJid = viewonce.resolveOwnerPrivateJid(s, c.config || global.config || {});
        if (!ownerJid) {
          await viewonce.react(s, m, "❌");
          return c.reply("❌ Owner private chat JID could not be resolved. Please check your OWNER_NUMBER in config.");
        }

        const caption = res.found.media?.caption
          ? `📸 *View Once Opened*\n\nFrom chat: ${c.from}\n\n${res.found.media.caption}`
          : `📸 *View Once Opened*\n\nFrom chat: ${c.from}`;

        await viewonce.sendOpened(s, ownerJid, res.found, res.buffer, caption);
        await viewonce.react(s, m, "✅");
        if (c.from !== ownerJid) {
          await c.reply("✅ Sent View Once to your private chat.");
        }
        return;
      }

      await viewonce.react(s, m, "❌");
      if (res?.error) return c.reply(viewonce.errorText(res));
      return c.reply("❌ Please reply to a View Once message.");
    } catch (err) {
      console.error("[vv2]", err);
      await viewonce.react(s, m, "❌");
      return c.reply(`❌ Failed to open View Once: ${err.message}`);
    }
  },

  // Diagnostics: shows whether the bot is catching View Once media
  vvstatus: async (s, m, a, c) => {
    if (!c.isOwner) return;
    const st = viewonce.stats();
    return c.reply(
      "👁️ *View Once Status*\n" +
      "Instant download: *" + (st.prefetch ? "ON" : "OFF") + "*\n" +
      "View Once seen: *" + st.viewOnceSeen + "*\n" +
      "Copies saved: *" + st.copiesOnDisk + "* (" + st.diskKB + " KB)\n" +
      "Downloading now: *" + st.downloading + "*\n" +
      "Media indexed for .save: *" + st.mediaIndexed + "*\n" +
      "Copies kept for: *" + st.ttlMinutes + " min*" +
      (st.lastSeen.length
        ? "\n\n*Last View Once received:*\n" +
          st.lastSeen.map((x) => "• " + x.type + " " + x.agoSec + "s ago | from me: " + (x.fromMe ? "yes" : "no") +
            " | media key: " + (x.key ? "yes" : "NO")).join("\n")
        : "\n\nNo View Once received since the bot started.") +
      (st.recent.length
        ? "\n\n*Last non-text messages the bot received:*\n" +
          st.recent.map((x) => "• " + x.agoSec + "s ago" + (x.fromMe ? " (me)" : "") + ": " + x.struct).join("\n")
        : "")
    );
  },

  save: async (s, m, a, c) => {
    try {
      // Your new custom caption design
      const customCaption = `╭━━〔 🆕 *𝐒𝐓𝐀𝐓𝐔𝐒 𝐒𝐀𝐕𝐄𝐃✅* 〕━━╮
┃ 👑𝐇𝐄𝐗 𝟎𝟎𝟏 𝐢𝐬 𝐨𝐧 𝐅𝐢𝐫𝐞🔥
╰━━━━——━━━━━━━–—━━━━━━━╯`;

      // 1. Check View Once first via cached/unwrapped handler
      const voRes = await viewonce.openFromReply(m, s);
      if (voRes && voRes.found && voRes.buffer) {
        const caption = voRes.found.media?.caption
          ? `${customCaption}\n\n${voRes.found.media.caption}`
          : customCaption;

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
      const quotedId = ci?.stanzaId;
      if (!quoted && !quotedId) return c.reply("❌ Reply to an image, video, audio, or View Once.");
      quoted = quoted || {};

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

      const validTypes = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"];
      // NOTE: unset protobuf fields are `null`, and typeof null === "object",
      // so a plain typeof check wrongly matches "imageMessage" for every message.
      let type = validTypes.find((k) => quoted && quoted[k] && typeof quoted[k] === "object");
      let media = type ? quoted[type] : null;

      // WhatsApp sometimes strips the media from the quoted message (and statuses):
      // use the copy the bot indexed when the message arrived.
      const cachedMedia = viewonce.getCachedMedia(quotedId);
      if (cachedMedia && (!type || !viewonce.hasValidMediaKey(media))) {
        type = cachedMedia.type;
        media = cachedMedia.media;
      }

      if (!type) {
        const quotedText =
          quoted?.conversation ||
          quoted?.extendedTextMessage?.text ||
          "";
        if (quotedText) {
          return c.reply(`${customCaption}\n\n${quotedText}`);
        }
        return c.reply("❌ Not a savable media file.");
      }

      const kind = type.replace("Message", "");
      const buffer = await viewonce.downloadMedia(media, type, s, quotedId);

      if (kind === "sticker") {
        await s.sendMessage(c.from, { sticker: buffer }, { quoted: m });
        return;
      }

      if (kind === "audio") {
        await s.sendMessage(
          c.from,
          {
            audio: buffer,
            mimetype: media.mimetype || "audio/mpeg",
            ptt: Boolean(media.ptt),
            ...(media.seconds ? { seconds: media.seconds } : {})
          },
          { quoted: m }
        );
        return;
      }

      if (kind === "document") {
        const name =
          media.fileName ||
          `saved_${Date.now()}.${
            media.mimetype?.split("/")[1]?.split(";")[0] || "bin"
          }`;
        await s.sendMessage(
          c.from,
          {
            document: buffer,
            fileName: name,
            mimetype: media.mimetype || "application/octet-stream",
            caption: media.caption ? `${customCaption}\n\n${media.caption}` : customCaption
          },
          { quoted: m }
        );
        return;
      }

      const caption = media.caption ? `${customCaption}\n\n${media.caption}` : customCaption;
      const payload = {
        [kind]: buffer,
        mimetype: media.mimetype || (kind === "video" ? "video/mp4" : "image/jpeg"),
        caption
      };
      if (kind === "video") payload.gifPlayback = Boolean(media.gifPlayback);

      await s.sendMessage(c.from, payload, { quoted: m });
    } catch (err) {
      return c.reply(`❌ Failed to save: ${err.message}`);
    }
  }
};

module.exports = { commands };
