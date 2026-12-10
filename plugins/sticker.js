"use strict";

// sticker.js - sticker toolkit
//
// Commands: sticker (s), take (wm), toimg, tovid (tomp4), togif, round (circle),
//           crop, addaudio
//
// Dependencies (install once):
//   npm install ffmpeg-static node-webpmux sharp
//   - ffmpeg-static : bundled ffmpeg (Render has none)
//   - node-webpmux  : writes pack name / author into stickers (.take, .sticker)
//   - sharp         : reads ANIMATED stickers (needed for tovid/togif/round on
//                     animated stickers, and toimg on animated stickers).
//                     Everything else works without it.

const C = require("../config");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");

let FFMPEG = "ffmpeg";
try { FFMPEG = require("ffmpeg-static") || "ffmpeg"; } catch (_) {}

let sharp = null;
try { sharp = require("sharp"); } catch (_) {}

const run = promisify(execFile);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function unwrap(msg) {
  let q = msg;
  for (let i = 0; i < 6 && q && typeof q === "object"; i++) {
    const inner =
      q.ephemeralMessage?.message ||
      q.viewOnceMessageV2?.message ||
      q.viewOnceMessageV2Extension?.message ||
      q.viewOnceMessage?.message ||
      q.documentWithCaptionMessage?.message ||
      q.associatedChildMessage?.message;
    if (!inner) break;
    q = inner;
  }
  return q;
}

async function download(media, kind) {
  const stream = await downloadContentFromMessage(media, kind);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// Find the image / video / sticker the command refers to:
// attached to the command message itself, or the message being replied to.
function getSource(m) {
  const pick = (x) =>
    x?.imageMessage ? ["image", x.imageMessage]
    : x?.videoMessage ? ["video", x.videoMessage]
    : x?.stickerMessage ? ["sticker", x.stickerMessage]
    : null;

  const msg = unwrap(m.message) || {};
  const own = pick(msg);
  if (own) return own;

  const ci =
    msg.extendedTextMessage?.contextInfo ||
    msg.imageMessage?.contextInfo ||
    msg.videoMessage?.contextInfo ||
    msg.stickerMessage?.contextInfo;
  return pick(unwrap(ci?.quotedMessage));
}

// Download the source and normalise it to something ffmpeg can read.
async function load(src) {
  const [type, media] = src;
  const buf = await download(media, type);

  if (type === "image") return { buf, animated: false, ext: "jpg" };
  if (type === "video") return { buf, animated: true, ext: "mp4" };

  // sticker
  if (media.isAnimated) {
    if (!sharp) throw new Error("Animated stickers need sharp. Run: npm install sharp");
    const gif = await sharp(buf, { animated: true }).gif().toBuffer();
    return { buf: gif, animated: true, ext: "gif" };
  }
  return { buf, animated: false, ext: "webp" };
}

// Run ffmpeg on a buffer, return the output buffer.
async function ff(inBuf, inExt, outExt, makeArgs) {
  const id = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const inP = path.join(os.tmpdir(), `stk_${id}.${inExt}`);
  const outP = path.join(os.tmpdir(), `stk_${id}_out.${outExt}`);
  try {
    await fs.promises.writeFile(inP, inBuf);
    await run(FFMPEG, makeArgs(inP, outP), { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 });
    return await fs.promises.readFile(outP);
  } finally {
    fs.promises.unlink(inP).catch(() => {});
    fs.promises.unlink(outP).catch(() => {});
  }
}

// Short readable error text (ffmpeg errors are huge)
function errText(e) {
  let t = e.stderr ? String(e.stderr).trim().split("\n").slice(-2).join(" ") : String(e.message || e);
  t = t.replace(/\s+/g, " ").slice(0, 200);
  if (/ENOENT/.test(String(e.message))) t += " (ffmpeg not found: npm install ffmpeg-static)";
  return t;
}

const guard = (fn) => async (s, m, a, c) => {
  try {
    await fn(s, m, a, c);
  } catch (e) {
    return c.reply(`❌ Failed: ${errText(e)}`);
  }
};

// ---------------------------------------------------------------------------
// Sticker metadata (pack name / author) via EXIF
// ---------------------------------------------------------------------------
function buildExif(pack, author) {
  const json = {
    "sticker-pack-id": crypto.randomBytes(16).toString("hex"),
    "sticker-pack-name": EXELLENCY-XMD,
    "sticker-pack-publisher": His-Excellency,
    emojis: ["😀"],
  };
  const head = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const body = Buffer.from(JSON.stringify(json), "utf8");
  const exif = Buffer.concat([head, body]);
  exif.writeUIntLE(body.length, 14, 4);
  return exif;
}

async function withExif(webp, pack, author) {
  try {
    const WebP = require("node-webpmux");
    const img = new WebP.Image();
    await img.load(webp);
    img.exif = buildExif(pack, author);
    return await img.save(null);
  } catch (_) {
    return webp; // node-webpmux missing or failed: send without metadata
  }
}

function getMeta(m, a) {
  const text = a.join(" ").trim();
  if (text) {
    const [p, au] = text.split("|").map((x) => x.trim());
    return [p || C.BOT_NAME || "Bot", au || ""];
  }
  return [C.STICKER_PACK || C.BOT_NAME || "Bot", C.STICKER_AUTHOR || m.pushName || ""];
}

// ---------------------------------------------------------------------------
// Image/video -> WebP sticker
// ---------------------------------------------------------------------------
const FILTERS = {
  // whole picture, transparent padding
  fit: "format=rgba,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0",
  // fill the square, crop the overflow
  crop: "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba",
  // fill the square, then mask to a circle
  round:
    "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=yuva420p," +
    "geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='if(lte(hypot(X-256,Y-256),256),255,0)'",
};

async function makeSticker({ buf, animated, ext }, mode) {
  const vf = (animated ? "fps=12," : "") + FILTERS[mode];
  const qualities = animated ? [45, 30, 20, 10] : [75, 50];
  const limit = animated ? 600_000 : 150_000;

  let out;
  for (const q of qualities) {
    out = await ff(buf, ext, "webp", (i, o) =>
      animated
        ? ["-y", "-i", i, "-t", "8", "-vf", vf, "-c:v", "libwebp", "-loop", "0", "-an",
           "-lossless", "0", "-q:v", String(q), "-compression_level", "6", o]
        : ["-y", "-i", i, "-vf", vf, "-c:v", "libwebp", "-frames:v", "1",
           "-lossless", "0", "-q:v", String(q), "-compression_level", "6", o]
    );
    if (out.length <= limit) break;
  }
  return out;
}

const USAGE_SRC = "❌ Reply to (or send with the command) an *image*, *video* or *sticker*.";

async function stickerCmd(s, m, a, c, mode) {
  const src = getSource(m);
  if (!src) return c.reply(USAGE_SRC);

  // A sticker given to .sticker just gets new pack/author info
  if (src[0] === "sticker" && mode === "fit") {
    const [pack, author] = getMeta(m, a);
    const raw = await download(src[1], "sticker");
    const out = await withExif(raw, pack, author);
    return s.sendMessage(c.from, { sticker: out }, { quoted: m });
  }

  const [pack, author] = getMeta(m, a);
  const input = await load(src);
  const webp = await makeSticker(input, mode);
  const out = await withExif(webp, pack, author);
  await s.sendMessage(c.from, { sticker: out }, { quoted: m });
}

// ---------------------------------------------------------------------------
// Sticker -> image / video
// ---------------------------------------------------------------------------
async function toImage(s, m, a, c) {
  const src = getSource(m);
  if (!src || src[0] !== "sticker") return c.reply("❌ Reply to a *sticker* with .toimg");

  const raw = await download(src[1], "sticker");
  let png;
  if (sharp) {
    png = await sharp(raw).png().toBuffer(); // first frame for animated stickers
  } else {
    if (src[1].isAnimated) throw new Error("Animated stickers need sharp. Run: npm install sharp");
    png = await ff(raw, "webp", "png", (i, o) => ["-y", "-i", i, "-frames:v", "1", o]);
  }
  await s.sendMessage(c.from, { image: png, caption: "✅ Converted" }, { quoted: m });
}

async function toVideo(s, m, a, c, asGif) {
  const src = getSource(m);
  if (!src || src[0] !== "sticker") {
    return c.reply(`❌ Reply to an *animated sticker* with .${asGif ? "togif" : "tovid"}`);
  }
  if (!src[1].isAnimated) return c.reply("❌ That sticker isn't animated. Use .toimg instead.");

  const input = await load(src); // animated sticker -> gif (needs sharp)
  const mp4 = await ff(input.buf, input.ext, "mp4", (i, o) => [
    "-y", "-i", i,
    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-movflags", "+faststart", "-an", o,
  ]);
  await s.sendMessage(
    c.from,
    { video: mp4, mimetype: "video/mp4", gifPlayback: Boolean(asGif), caption: "✅ Converted" },
    { quoted: m }
  );
}

// ---------------------------------------------------------------------------
// addaudio (makes a VIDEO: WhatsApp stickers cannot carry sound)
// ---------------------------------------------------------------------------
async function makeVideoWithAudio(visualBuf, visualKind, audioBuf) {
  const id = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const tmp = os.tmpdir();
  const aIn = path.join(tmp, `aa_${id}.audio`);
  const vIn = path.join(tmp, `aa_${id}.${visualKind === "video" ? "mp4" : "jpg"}`);
  const out = path.join(tmp, `aa_${id}.mp4`);

  const scale = "scale='min(1280,iw)':-2,format=yuv420p";
  const tail = ["-c:a", "aac", "-b:a", "128k", "-shortest", "-movflags", "+faststart", out];

  let args;
  if (visualKind === "image") {
    args = ["-y", "-loop", "1", "-i", vIn, "-i", aIn, "-vf", scale,
      "-c:v", "libx264", "-tune", "stillimage", "-preset", "veryfast", ...tail];
  } else if (visualKind === "video") {
    args = ["-y", "-i", vIn, "-i", aIn, "-map", "0:v:0", "-map", "1:a:0", "-vf", scale,
      "-c:v", "libx264", "-preset", "veryfast", ...tail];
  } else {
    args = ["-y", "-f", "lavfi", "-i", "color=c=black:s=640x640:r=15", "-i", aIn,
      "-c:v", "libx264", "-tune", "stillimage", "-preset", "veryfast", "-pix_fmt", "yuv420p", ...tail];
  }

  try {
    await fs.promises.writeFile(aIn, audioBuf);
    if (visualBuf) await fs.promises.writeFile(vIn, visualBuf);
    await run(FFMPEG, args, { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 });
    return await fs.promises.readFile(out);
  } finally {
    for (const f of [aIn, vIn, out]) fs.promises.unlink(f).catch(() => {});
  }
}

const ADDAUDIO_USAGE =
  "❌ *How to use .addaudio*\n\n" +
  "WhatsApp stickers cannot carry sound, so this makes a short *video* instead.\n\n" +
  "1) Send an *image or video* with the caption *.addaudio* while *replying to an audio message*.\n" +
  "2) Or reply to an audio message with *.addaudio* for a black-screen video with that sound.";

async function addAudio(s, m, a, c) {
  const msg = unwrap(m.message) || {};
  const own = msg.imageMessage ? ["image", msg.imageMessage]
    : msg.videoMessage ? ["video", msg.videoMessage] : null;

  const ci =
    msg.extendedTextMessage?.contextInfo ||
    msg.imageMessage?.contextInfo ||
    msg.videoMessage?.contextInfo;
  const audioMedia = unwrap(ci?.quotedMessage)?.audioMessage;
  if (!audioMedia) return c.reply(ADDAUDIO_USAGE);
  if ((audioMedia.seconds || 0) > 300) return c.reply("❌ Audio is too long (max 5 minutes).");

  await c.reply("⏳ Working on it...");
  const audioBuf = await download(audioMedia, "audio");
  const visualBuf = own ? await download(own[1], own[0]) : null;
  const video = await makeVideoWithAudio(visualBuf, own ? own[0] : null, audioBuf);
  await s.sendMessage(c.from, { video, mimetype: "video/mp4", caption: "✅ Audio added" }, { quoted: m });
}

// ---------------------------------------------------------------------------
// Command table
// ---------------------------------------------------------------------------
const commands = {
  sticker: guard((s, m, a, c) => stickerCmd(s, m, a, c, "fit")),
  take: guard(async (s, m, a, c) => {
    const src = getSource(m);
    if (!src || src[0] !== "sticker") {
      return c.reply("❌ Reply to a *sticker* with *.take pack | author*\nExample: .take My Pack | Me");
    }
    return stickerCmd(s, m, a, c, "fit");
  }),
  crop: guard((s, m, a, c) => stickerCmd(s, m, a, c, "crop")),
  round: guard((s, m, a, c) => stickerCmd(s, m, a, c, "round")),
  toimg: guard(toImage),
  tovid: guard((s, m, a, c) => toVideo(s, m, a, c, false)),
  togif: guard((s, m, a, c) => toVideo(s, m, a, c, true)),
  addaudio: guard(addAudio),
};

// aliases
commands.s = commands.sticker;
commands.wm = commands.take;
commands.circle = commands.round;
commands.tomp4 = commands.tovid;

module.exports = { commands };
