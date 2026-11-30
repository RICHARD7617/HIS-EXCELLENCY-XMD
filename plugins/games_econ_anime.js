"use strict";

const axios = require("axios");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");
const C = require("../secrets/config");

const commands = {};

function getEndpoint(key, fallback) {
  return C?.API_URLS?.[key] || process.env[`${key}_API_URL`] || fallback;
}

function extractUrl(payload) {
  if (!payload) return "";
  if (typeof payload === "string" && /^https?:\/\//i.test(payload.trim())) {
    return payload.trim();
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractUrl(item);
      if (found) return found;
    }
    return "";
  }
  if (typeof payload === "object") {
    for (const [k, v] of Object.entries(payload)) {
      if (
        typeof v === "string" &&
        /^https?:\/\//i.test(v) &&
        /url|image|img|gif|link|src|media/i.test(k)
      ) {
        return v;
      }
      const nested = extractUrl(v);
      if (nested) return nested;
    }
  }
  return "";
}

async function fetchMediaBuffer(endpoint, params = {}) {
  const res = await axios.get(endpoint, {
    params,
    responseType: "arraybuffer",
    timeout: 20000,
    headers: { "User-Agent": "Mozilla/5.0" }
  });

  const type = String(res.headers["content-type"] || "").toLowerCase();
  if (type.startsWith("image/") || type.startsWith("video/")) {
    return { buffer: Buffer.from(res.data), mimetype: type.split(";")[0], url: endpoint };
  }

  let json = null;
  try {
    json = JSON.parse(Buffer.from(res.data).toString("utf8"));
  } catch (_) {}

  const mediaUrl = extractUrl(json);
  if (!mediaUrl) return { json };

  const mediaRes = await axios.get(mediaUrl, {
    responseType: "arraybuffer",
    timeout: 20000,
    headers: { "User-Agent": "Mozilla/5.0" }
  });
  const mediaType = String(mediaRes.headers["content-type"] || "image/jpeg").split(";")[0];
  return { buffer: Buffer.from(mediaRes.data), mimetype: mediaType, url: mediaUrl, json };
}

commands.imgconvert = async (s, m, a, c) => {
  const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const imgMsg = m.message?.imageMessage || quoted?.imageMessage;
  const urlArg = a.find((x) => /^https?:\/\//i.test(x)) || "";
  if (!imgMsg && !urlArg) {
    return c.reply(`Reply to an image or pass an image URL with ${c.prefix}imgconvert <png|jpg|webp>`);
  }

  try {
    const convUrl = getEndpoint(
      "IMAGE_CONVERTER",
      "https://apis.emmyhenztech.name.ng/api/image-converter"
    );
    const format = (a.find((x) => /^(png|jpg|jpeg|webp)$/i.test(x)) || "png").toLowerCase();

    if (urlArg) {
      const media = await fetchMediaBuffer(convUrl, { url: urlArg, format });
      if (media?.buffer?.length) {
        return s.sendMessage(
          c.from,
          { image: media.buffer, caption: `🔄 *Converted (${format.toUpperCase()})*` },
          { quoted: m }
        );
      }
    }

    if (imgMsg) {
      const stream = await downloadContentFromMessage(imgMsg, "image");
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      return s.sendMessage(
        c.from,
        { image: Buffer.concat(chunks), caption: `🔄 *Image Processed (${format.toUpperCase()})*` },
        { quoted: m }
      );
    }

    return c.reply("❌ Image conversion failed.");
  } catch (e) {
    return c.reply(`❌ imgconvert failed: ${e.message}`);
  }
};

module.exports = { commands };
