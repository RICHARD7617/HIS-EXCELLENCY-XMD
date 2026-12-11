"use strict";

/**
 * lib/viewonce.js  —  View-Once + media-save engine
 *
 * WHY THE OLD VERSION KEPT DYING
 *  1. It only remembered the message KEY in RAM and downloaded when you replied.
 *     WhatsApp deletes a view-once from its servers the moment it is opened (on
 *     your phone, by you, or by the sender) so the late download failed.
 *  2. Nothing survived a restart/redeploy.
 *  3. A download could hang forever, so the command looked "dead".
 *
 * WHAT THIS VERSION DOES
 *  - Downloads every incoming view-once IMMEDIATELY and keeps a temporary copy
 *    on disk (auto-deleted after VO_TTL_MIN minutes). .vv / .vv2 / auto-open
 *    then read that copy and never depend on WhatsApp's servers again.
 *  - Keeps metadata for ordinary media too, so .save works even when WhatsApp
 *    strips the media key from the quoted message (and for statuses).
 *  - Every network step has a timeout, retries and a re-upload request.
 *  - Clear error messages that say WHY it failed.
 *
 * Optional env vars (all have safe defaults):
 *   VO_PREFETCH=false      turn the instant-download off (not recommended)
 *   VO_TTL_MIN=360         minutes a saved copy is kept
 *   VO_MAX_FILE_MB=40      biggest file that is kept
 *   VO_MAX_TOTAL_MB=300    disk budget for all saved copies
 *   VO_CACHE_DIR=/path     where copies are kept (default: OS temp dir)
 *   VO_DL_TIMEOUT_S=90     give up on a stuck download after this many seconds
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");

// ------------------------------------------------------------
// Settings
// ------------------------------------------------------------
const envNum = (key, fallback) => {
  const n = Number(process.env[key]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const MEDIA_TYPES = ["imageMessage", "videoMessage", "audioMessage"];
const SAVE_TYPES = [...MEDIA_TYPES, "documentMessage", "stickerMessage"];

const CACHE_LIMIT = 1500;
const TTL_MS = envNum("VO_TTL_MIN", 360) * 60 * 1000;
const MAX_FILE = envNum("VO_MAX_FILE_MB", 40) * 1048576;
const MAX_TOTAL = envNum("VO_MAX_TOTAL_MB", 300) * 1048576;
const MAX_DOWNLOAD = 120 * 1048576; // hard stop for on-demand downloads
const DL_TIMEOUT = envNum("VO_DL_TIMEOUT_S", 90) * 1000;
const PREFETCH = String(process.env.VO_PREFETCH ?? "true").toLowerCase() !== "false";
const PREFETCH_MAX_AGE_S = 30 * 60; // don't bulk-download old history
const CACHE_DIR = process.env.VO_CACHE_DIR || path.join(os.tmpdir(), "his-excellency-vo-cache");
const INDEX_FILE = path.join(CACHE_DIR, "index.json");

const MSG_NO_KEY =
  "The bot never received this media with its key (it arrived while the bot was offline or restarting). " +
  "Ask for it to be sent again while the bot is online, then reply to it.";

// ------------------------------------------------------------
// State
// ------------------------------------------------------------
const cache = new Map(); // view-once id  -> entry (metadata + key)
const mediaCache = new Map(); // any other media id -> { type, media, rawMsg, remoteJid, ts }
const recentByChat = new Map(); // chat jid -> [view-once ids]
const disk = new Map(); // id -> { file, bytes, savedAt, meta }
const pendingFetch = new Map(); // id -> Promise (download in progress)

let activeSock = null;
let logFn = () => {};
const lastSeen = []; // newest view-once arrivals, for .vvstatus

// ------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------
function norm(value) {
  return String(value || "").split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(label || "timed out");
        err.isTimeout = true;
        reject(err);
      }, ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function toTimestamp(t) {
  if (!t) return 0;
  if (typeof t === "object") {
    if (typeof t.toNumber === "function") return t.toNumber();
    if (typeof t.low === "number") return t.low;
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
}

function normalizeMediaKey(mediaKey) {
  if (!mediaKey) return null;
  if (Buffer.isBuffer(mediaKey)) return mediaKey.length > 0 ? mediaKey : null;
  if (mediaKey instanceof Uint8Array) return mediaKey.length > 0 ? Buffer.from(mediaKey) : null;
  if (typeof mediaKey === "string") {
    const trimmed = mediaKey.trim();
    if (!trimmed) return null;
    try {
      const buf = Buffer.from(trimmed, "base64");
      return buf.length > 0 ? buf : null;
    } catch {
      return null;
    }
  }
  if (typeof mediaKey === "object") {
    const keys = Object.keys(mediaKey)
      .filter((k) => /^\d+$/.test(k))
      .sort((a, b) => Number(a) - Number(b));
    if (keys.length > 0) {
      const buf = Buffer.from(keys.map((k) => Number(mediaKey[k]) & 0xff));
      return buf.length > 0 ? buf : null;
    }
    if (mediaKey.type === "Buffer" && Array.isArray(mediaKey.data) && mediaKey.data.length > 0) {
      return Buffer.from(mediaKey.data);
    }
  }
  return null;
}

function sanitizeMedia(media) {
  if (!media || typeof media !== "object") return null;
  const keyBuf = normalizeMediaKey(media.mediaKey);
  return {
    ...media,
    ...(keyBuf ? { mediaKey: keyBuf } : {})
  };
}

function hasValidMediaKey(media) {
  return Boolean(normalizeMediaKey(media?.mediaKey));
}

// ------------------------------------------------------------
// Message unwrapping
// ------------------------------------------------------------
const VO_WRAPPERS = [
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "viewOnceMessageV3",
  "viewOnceMessageV4"
];

// Peel off EVERY wrapper (view-once, ephemeral, edited, ...) and return the content
function unwrapAll(message) {
  let m = message;
  for (let i = 0; i < 12 && m && typeof m === "object"; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.viewOnceMessageV3?.message ||
      m.viewOnceMessageV4?.message ||
      m.documentWithCaptionMessage?.message ||
      m.editedMessage?.message ||
      m.associatedChildMessage?.message ||
      m.futureProofMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

// Safety net: walk the whole message tree and find image/video/audio that sits under ANY
// wrapper whose name contains "viewonce" (or has viewOnce=true), however WhatsApp nests it.
function deepFindViewOnce(message) {
  const stack = [{ node: message, vo: false, depth: 0 }];
  while (stack.length) {
    const { node, vo, depth } = stack.pop();
    if (!node || typeof node !== "object" || depth > 8) continue;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (!v || typeof v !== "object" || v instanceof Uint8Array) continue;
      if (k === "contextInfo" || k === "quotedMessage") continue; // never mistake a QUOTE for the message
      const wrapped = vo || /viewonce/i.test(k);
      if (MEDIA_TYPES.includes(k)) {
        if (wrapped || v.viewOnce === true) return { type: k, media: sanitizeMedia(v) };
        continue;
      }
      stack.push({ node: v, vo: wrapped, depth: depth + 1 });
    }
  }
  return null;
}

// Compact, content-free description of a message's shape (for diagnostics only)
function describe(node, depth = 0) {
  if (!node || typeof node !== "object") return "";
  const parts = [];
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (v === null || v === undefined || typeof v !== "object" || v instanceof Uint8Array) continue;
    if (k === "messageContextInfo" || k === "senderKeyDistributionMessage" || k === "contextInfo") continue;
    if (MEDIA_TYPES.includes(k) || k === "documentMessage" || k === "stickerMessage") {
      const flags = [
        v.viewOnce ? "viewOnce" : "",
        hasValidMediaKey(v) ? "key" : "noKey",
        v.url || v.directPath ? "link" : "noLink"
      ].filter(Boolean);
      parts.push(`${k}{${flags.join(",")}}`);
      continue;
    }
    const inner = depth < 6 ? describe(v, depth + 1) : "";
    parts.push(inner ? `${k}>${inner}` : k);
  }
  return parts.join(" + ");
}

const arrivals = new Map(); // id -> { at, fromMe, jid, struct }  (non-text messages only)
function noteArrival(msg) {
  const id = msg?.key?.id;
  if (!id || arrivals.has(id)) return;
  const struct = describe(msg.message);
  if (!struct || struct === "extendedTextMessage" || struct === "reactionMessage" || struct === "protocolMessage") return;
  arrivals.set(id, { at: Date.now(), fromMe: Boolean(msg.key.fromMe), jid: msg.key.remoteJid || "", struct });
  while (arrivals.size > 60) arrivals.delete(arrivals.keys().next().value);
}

function debugLine(id, quoted) {
  const a = id ? arrivals.get(id) : null;
  return (
    "\n\n🔧 Debug → id: " + (id || "none") +
    " | bot saw it: " + (a ? `yes (${a.struct}${a.fromMe ? ", from me" : ""})` : "NO record of it") +
    " | quote shows: " + ((quoted && describe(quoted)) || "(empty)")
  );
}

// Does the message carry a view-once wrapper (even if the media inside was stripped)?
function hasViewOnceWrapper(message) {
  let m = message;
  for (let i = 0; i < 12 && m && typeof m === "object"; i++) {
    if (VO_WRAPPERS.some((w) => m[w])) return true;
    const inner =
      m.ephemeralMessage?.message ||
      m.documentWithCaptionMessage?.message ||
      m.editedMessage?.message ||
      m.futureProofMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return false;
}

function findViewOnce(message) {
  let m = message;
  let wrapped = false;

  for (let i = 0; i < 12 && m && typeof m === "object"; i++) {
    const vo =
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.viewOnceMessageV3?.message ||
      m.viewOnceMessageV4?.message ||
      m.associatedChildMessage?.message ||
      m.botInvokeMessage?.message?.viewOnceMessage?.message ||
      m.botInvokeMessage?.message?.viewOnceMessageV2?.message ||
      m.botInvokeMessage?.message?.viewOnceMessageV2Extension?.message;

    if (vo) {
      wrapped = true;
      m = vo;
      continue;
    }

    const inner =
      m.ephemeralMessage?.message ||
      m.documentWithCaptionMessage?.message ||
      m.editedMessage?.message ||
      m.futureProofMessage?.message;

    if (!inner) break;
    m = inner;
  }

  if (!m || typeof m !== "object") return null;

  for (const type of MEDIA_TYPES) {
    const rawMedia = m[type];
    if (rawMedia && typeof rawMedia === "object" && (wrapped || rawMedia.viewOnce === true)) {
      return { type, media: sanitizeMedia(rawMedia) };
    }
  }
  return deepFindViewOnce(message);
}

function getContextInfo(message) {
  let m = message;
  for (let i = 0; i < 10 && m && typeof m === "object"; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.editedMessage?.message ||
      m.documentWithCaptionMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.viewOnceMessageV3?.message ||
      m.futureProofMessage?.message;
    if (!inner) break;
    m = inner;
  }
  if (!m || typeof m !== "object") return null;

  for (const key of Object.keys(m)) {
    const ci = m[key]?.contextInfo;
    if (ci && typeof ci === "object") return ci;
  }
  return null;
}

function getText(message) {
  const m = unwrapAll(message);
  return String(
    m?.conversation ||
      m?.extendedTextMessage?.text ||
      m?.imageMessage?.caption ||
      m?.videoMessage?.caption ||
      ""
  ).trim();
}

// ------------------------------------------------------------
// Disk copy of view-once media (survives restarts, auto-expires)
// ------------------------------------------------------------
function ensureDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
}

function metaFrom(entry) {
  const m = entry.media || {};
  return {
    type: entry.type,
    mimetype: m.mimetype || "",
    caption: m.caption || "",
    seconds: Number(m.seconds) || 0,
    ptt: Boolean(m.ptt),
    gifPlayback: Boolean(m.gifPlayback),
    remoteJid: entry.remoteJid || "",
    senderNum: entry.senderNum || "",
    ts: entry.ts || 0
  };
}

function metaToMedia(meta) {
  return {
    mimetype: meta.mimetype || undefined,
    caption: meta.caption || "",
    seconds: meta.seconds || undefined,
    ptt: Boolean(meta.ptt),
    gifPlayback: Boolean(meta.gifPlayback)
  };
}

let saveTimer = null;
function saveIndexSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDir();
      const obj = {};
      for (const [id, d] of disk) {
        obj[id] = { file: path.basename(d.file), bytes: d.bytes, savedAt: d.savedAt, meta: d.meta };
      }
      fs.writeFileSync(INDEX_FILE + ".tmp", JSON.stringify(obj));
      fs.renameSync(INDEX_FILE + ".tmp", INDEX_FILE);
    } catch (_) {}
  }, 1500);
  if (typeof saveTimer.unref === "function") saveTimer.unref();
}

function dropDisk(id) {
  const d = disk.get(id);
  if (!d) return;
  disk.delete(id);
  try {
    fs.unlinkSync(d.file);
  } catch (_) {}
  saveIndexSoon();
}

function enforceLimits() {
  let total = 0;
  for (const d of disk.values()) total += d.bytes;
  for (const [id, d] of disk) {
    if (total <= MAX_TOTAL) break;
    total -= d.bytes;
    dropDisk(id);
  }
}

function storeToDisk(id, entry, buffer) {
  if (!id || !buffer || !buffer.length || buffer.length > MAX_FILE) return false;
  try {
    ensureDir();
    const file = path.join(CACHE_DIR, safeName(id) + ".bin");
    fs.writeFileSync(file, buffer);
    disk.set(id, { file, bytes: buffer.length, savedAt: Date.now(), meta: metaFrom(entry) });
    enforceLimits();
    saveIndexSoon();
    return true;
  } catch (err) {
    logFn("[viewonce] could not write copy to disk:", err.message);
    return false;
  }
}

function readDisk(id) {
  const d = disk.get(id);
  if (!d) return null;
  if (Date.now() - d.savedAt > TTL_MS) {
    dropDisk(id);
    return null;
  }
  try {
    return fs.readFileSync(d.file);
  } catch (_) {
    disk.delete(id);
    saveIndexSoon();
    return null;
  }
}

function purgeExpired() {
  const now = Date.now();
  for (const [id, d] of disk) {
    if (now - d.savedAt > TTL_MS) dropDisk(id);
  }
}

// Load the copies saved by the previous run; delete orphan files
function loadIndex() {
  try {
    ensureDir();
    let obj = {};
    try {
      obj = JSON.parse(fs.readFileSync(INDEX_FILE, "utf8"));
    } catch (_) {}

    const known = new Set();
    for (const [id, d] of Object.entries(obj || {})) {
      if (!d || !d.file) continue;
      const file = path.join(CACHE_DIR, path.basename(String(d.file)));
      if (Date.now() - Number(d.savedAt || 0) > TTL_MS) continue;
      if (!fs.existsSync(file)) continue;
      disk.set(id, { file, bytes: Number(d.bytes) || 0, savedAt: Number(d.savedAt), meta: d.meta || {} });
      known.add(path.basename(file));
      if (d.meta?.remoteJid) indexByChat(d.meta.remoteJid, id);
    }
    for (const f of fs.readdirSync(CACHE_DIR)) {
      if (f === "index.json" || f === "index.json.tmp") continue;
      if (!known.has(f)) {
        try {
          fs.unlinkSync(path.join(CACHE_DIR, f));
        } catch (_) {}
      }
    }
  } catch (_) {}
}

// ------------------------------------------------------------
// Caches
// ------------------------------------------------------------
function indexByChat(remoteJid, id) {
  if (!remoteJid || !id) return;
  const list = recentByChat.get(remoteJid) || [];
  const filtered = list.filter((x) => x !== id);
  filtered.push(id);
  while (filtered.length > 100) filtered.shift();
  recentByChat.set(remoteJid, filtered);
}

function setCacheEntry(id, entry) {
  if (!id || !entry) return;
  const existing = cache.get(id);
  if (existing && hasValidMediaKey(existing.media) && !hasValidMediaKey(entry.media)) {
    return; // never replace a good entry with a stripped one
  }
  if (existing && hasValidMediaKey(existing.media) && hasValidMediaKey(entry.media)) {
    entry = {
      ...existing,
      ...entry,
      media: {
        ...existing.media,
        ...entry.media,
        mediaKey: normalizeMediaKey(entry.media.mediaKey) || normalizeMediaKey(existing.media.mediaKey)
      }
    };
  }
  cache.delete(id);
  cache.set(id, entry);
  if (entry.remoteJid) indexByChat(entry.remoteJid, id);
  while (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

// Remember ordinary media (images, videos, audio, documents, stickers, statuses)
function rememberMedia(msg) {
  const id = msg?.key?.id;
  if (!id || mediaCache.has(id) && hasValidMediaKey(mediaCache.get(id).media)) return;
  const m = unwrapAll(msg.message);
  if (!m || typeof m !== "object") return;

  for (const type of SAVE_TYPES) {
    const raw = m[type];
    if (!raw || typeof raw !== "object") continue;
    const media = sanitizeMedia(raw);
    if (!hasValidMediaKey(media)) return;
    delete media.jpegThumbnail; // keep memory small
    mediaCache.delete(id);
    mediaCache.set(id, {
      type,
      media,
      rawMsg: { key: msg.key, message: msg.message },
      remoteJid: msg.key.remoteJid || "",
      ts: toTimestamp(msg.messageTimestamp) || Math.floor(Date.now() / 1000)
    });
    while (mediaCache.size > CACHE_LIMIT) {
      mediaCache.delete(mediaCache.keys().next().value);
    }
    return;
  }
}

function getCachedMedia(id) {
  const c = id ? mediaCache.get(id) : null;
  return c ? { type: c.type, media: c.media } : null;
}

// ------------------------------------------------------------
// Downloading
// ------------------------------------------------------------
async function readStream(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_DOWNLOAD) {
      if (typeof stream.destroy === "function") stream.destroy();
      throw new Error("file is too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function downloadOnce(media, kind) {
  const run = async () => readStream(await downloadContentFromMessage(media, kind));
  return withTimeout(run(), DL_TIMEOUT, "the download timed out");
}

function friendlyError(err) {
  const msg = String(err?.message || err || "unknown error");
  if (/status code (404|410|403)|\b(404|410)\b|not found|gone/i.test(msg)) {
    return (
      "WhatsApp has already removed this media from its servers (a View Once is deleted once it is opened). " +
      "It can only be opened if the bot was online when it arrived."
    );
  }
  if (/empty media key|mediakey/i.test(msg)) return MSG_NO_KEY;
  return msg;
}

async function download(found, sock) {
  const kind = found.type.replace("Message", "");
  let media = sanitizeMedia(found.media);
  sock = sock || activeSock;

  if (!media) throw new Error("Missing media payload");

  // Ask WhatsApp for a fresh link when we have the original message
  const refreshed = async () => {
    if (!found.rawMsg || typeof sock?.updateMediaMessage !== "function") return null;
    const updated = await withTimeout(sock.updateMediaMessage(found.rawMsg), 30000, "re-upload request timed out");
    const inner = unwrapAll(updated?.message)?.[found.type];
    if (!inner) return null;
    const merged = sanitizeMedia({ ...media, ...inner });
    found.media = merged;
    return merged;
  };

  if (!media.url && !media.directPath) {
    try {
      media = (await refreshed()) || media;
    } catch (_) {}
  }

  if (!hasValidMediaKey(media)) throw new Error(MSG_NO_KEY);

  try {
    return await downloadOnce(media, kind);
  } catch (firstErr) {
    if (firstErr?.isTimeout) throw firstErr; // a timeout is not an expiry: do not wait again
    try {
      const fresh = await refreshed();
      if (fresh) return await downloadOnce(fresh, kind);
    } catch (_) {}
    throw firstErr;
  }
}

// Get the bytes for a candidate: disk copy -> in-flight prefetch -> live download
async function getBuffer(candidate, sock) {
  const id = candidate.id;
  if (id) {
    let buf = readDisk(id);
    if (buf) return buf;
    const pending = pendingFetch.get(id);
    if (pending) {
      await pending.catch(() => {});
      buf = readDisk(id);
      if (buf) return buf;
    }
  }
  const buffer = await download(candidate, sock);
  if (id && candidate.type) storeToDisk(id, candidate, buffer); // keep a copy for next time
  return buffer;
}

// ------------------------------------------------------------
// Instant download of every incoming view-once
// ------------------------------------------------------------
let running = 0;
const waiters = [];
function acquire() {
  return new Promise((resolve) => {
    if (running < 2) {
      running++;
      resolve();
    } else waiters.push(resolve);
  });
}
function release() {
  const next = waiters.shift();
  if (next) next();
  else running--;
}

function prefetch(id) {
  if (!PREFETCH || disk.has(id) || pendingFetch.has(id)) return;

  const job = (async () => {
    await acquire();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const entry = cache.get(id);
        if (!entry) return;
        try {
          const buf = await download(entry, activeSock);
          if (storeToDisk(id, entry, buf)) {
            logFn(`[viewonce] saved ${entry.type.replace("Message", "")} ${id} (${Math.max(1, Math.round(buf.length / 1024))} KB)`);
          } else {
            logFn(`[viewonce] ${id} downloaded but not kept (over size limit?)`);
          }
          return;
        } catch (err) {
          if (attempt === 1) logFn(`[viewonce] instant download failed for ${id}: ${friendlyError(err)}`);
          else await sleep(1500);
        }
      }
    } finally {
      release();
    }
  })()
    .catch(() => {})
    .finally(() => pendingFetch.delete(id));

  pendingFetch.set(id, job);
}

function remember(msg, sock) {
  if (sock) activeSock = sock;
  if (!msg?.key?.id || !msg?.message) return;

  try {
    noteArrival(msg);
  } catch (_) {}

  const found = findViewOnce(msg.message);
  if (!found) {
    try {
      rememberMedia(msg);
    } catch (_) {}
    return;
  }

  const ts = toTimestamp(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
  const firstTime = !cache.has(msg.key.id);
  if (firstTime) {
    const info = {
      id: msg.key.id,
      type: found.type.replace("Message", ""),
      fromMe: Boolean(msg.key.fromMe),
      key: hasValidMediaKey(found.media),
      url: Boolean(found.media?.url || found.media?.directPath),
      at: Date.now()
    };
    lastSeen.unshift(info);
    if (lastSeen.length > 5) lastSeen.pop();
    logFn(
      `[viewonce] arrived ${info.type} id=${info.id} fromMe=${info.fromMe} mediaKey=${info.key ? "YES" : "NO"} link=${info.url ? "YES" : "NO"}`
    );
  }
  setCacheEntry(msg.key.id, {
    id: msg.key.id,
    type: found.type,
    media: found.media,
    rawMsg: msg,
    fromMe: Boolean(msg.key.fromMe),
    remoteJid: msg.key.remoteJid || "",
    senderNum: norm(msg.key.participant || msg.key.participantAlt || msg.key.remoteJid),
    ts
  });

  if (hasValidMediaKey(found.media) && Math.floor(Date.now() / 1000) - ts < PREFETCH_MAX_AGE_S) {
    prefetch(msg.key.id);
  }
}

// ------------------------------------------------------------
// Resolving what the owner replied to
// ------------------------------------------------------------
function resolveEntry(id) {
  const e = cache.get(id);
  const d = disk.get(id);
  if (!e && !d) return null;
  return {
    id,
    type: e?.type || d.meta.type,
    media: e?.media || metaToMedia(d.meta),
    rawMsg: e?.rawMsg || null,
    fromMe: Boolean(e?.fromMe),
    remoteJid: e?.remoteJid || d?.meta?.remoteJid || "",
    senderNum: e?.senderNum || d?.meta?.senderNum || "",
    ts: e?.ts || d?.meta?.ts || 0
  };
}

function isUsable(c) {
  if (!c) return false;
  return Boolean((c.id && (disk.has(c.id) || pendingFetch.has(c.id))) || hasValidMediaKey(c.media));
}

function findFallbackCandidate(ci, replyMessage) {
  const jids = [ci?.remoteJid, replyMessage?.key?.remoteJid, replyMessage?.key?.remoteJidAlt].filter(Boolean);
  const participantNum = norm(ci?.participant || ci?.participantAlt);
  const replyTs = toTimestamp(replyMessage?.messageTimestamp) || Math.floor(Date.now() / 1000);

  for (const jid of new Set(jids)) {
    const ids = recentByChat.get(jid);
    if (!ids) continue;
    for (const id of [...ids].reverse()) {
      const entry = resolveEntry(id);
      if (!isUsable(entry)) continue;
      if (participantNum && entry.senderNum && entry.senderNum !== participantNum) continue;
      if (replyTs && entry.ts && Math.abs(replyTs - entry.ts) > 900) continue;
      return entry;
    }
  }
  return null;
}

async function openFromReply(message, sock) {
  if (sock) activeSock = sock;
  const ci = getContextInfo(message?.message);
  if (!ci) return { error: "no-reply" };

  const id = ci.stanzaId;
  const candidates = [];
  const seen = new Set();
  let sawViewOnce = false;
  let knownNormal = false; // we KNOW the replied message is not a view-once
  let strippedMedia = false; // a media placeholder with no key (could be a view-once)

  // 1) Exact match by message id (cache or saved copy)
  if (id && (cache.has(id) || disk.has(id) || pendingFetch.has(id))) {
    const c = resolveEntry(id);
    if (c) {
      sawViewOnce = true;
      seen.add(id);
      candidates.push(c);
    }
  } else if (id && mediaCache.has(id)) {
    knownNormal = true;
  }

  // 2) Whatever WhatsApp put inside the quoted message
  const q = ci.quotedMessage;
  if (q) {
    const f = findViewOnce(q);
    if (f) {
      sawViewOnce = true;
      knownNormal = false;
      if (!(id && seen.has(id))) {
        candidates.push({
          id,
          type: f.type,
          media: f.media,
          rawMsg: null,
          remoteJid: ci.remoteJid || message?.key?.remoteJid || "",
          senderNum: norm(ci.participant || ci.participantAlt),
          ts: 0
        });
      }
    } else if (!sawViewOnce) {
      const inner = unwrapAll(q);
      const keys = Object.keys(inner || {}).filter((k) => k !== "messageContextInfo");
      const mediaObj = MEDIA_TYPES.map((t) => inner?.[t]).find(Boolean);

      if (hasViewOnceWrapper(q) || keys.length === 0) {
        strippedMedia = true; // empty or wrapper-only placeholder: probably a view-once
      } else if (mediaObj) {
        if (hasValidMediaKey(sanitizeMedia(mediaObj))) knownNormal = true;
        else strippedMedia = true;
      } else {
        knownNormal = true; // text, sticker, contact... definitely not a view-once photo/video/voice
      }
    }
  }

  // 3) Last resort: the newest view-once in that chat from that sender
  if (!sawViewOnce && !knownNormal) {
    const fallback = findFallbackCandidate(ci, message);
    if (fallback) {
      sawViewOnce = true;
      candidates.push(fallback);
    }
  }

  if (!sawViewOnce) {
    if (strippedMedia) return { error: "download", detail: MSG_NO_KEY + debugLine(id, q) };
    return { error: "not-viewonce" };
  }

  const usable = candidates.filter(isUsable);
  if (!usable.length) {
    const seenEntry = id ? cache.get(id) : null;
    if (seenEntry && seenEntry.fromMe) {
      return {
        error: "download",
        detail:
          "this View Once was sent from your OWN account. WhatsApp does not give linked devices the media of " +
          "view-once messages you send yourself, so it cannot be opened. Test with one sent by another person." +
          debugLine(id, q)
      };
    }
    if (seenEntry) {
      return {
        error: "download",
        detail:
          "the bot received this View Once, but WhatsApp delivered it WITHOUT the media key, so it cannot be " +
          "decrypted." +
          debugLine(id, q)
      };
    }
    return { error: "download", detail: MSG_NO_KEY + debugLine(id, q) };
  }

  let lastError;
  for (const found of usable) {
    try {
      const buffer = await getBuffer(found, sock);
      return { found, buffer };
    } catch (err) {
      lastError = err;
    }
  }
  return { error: "download", detail: friendlyError(lastError) };
}

// Any media (used by .save): view-once first, then normal media / statuses
async function openMediaFromReply(message, sock) {
  if (sock) activeSock = sock;
  const vo = await openFromReply(message, sock);
  if (vo.found || vo.error === "no-reply" || vo.error === "download") return vo;

  const ci = getContextInfo(message?.message);
  const id = ci?.stanzaId;
  const candidates = [];

  const inner = unwrapAll(ci?.quotedMessage);
  if (inner) {
    for (const type of SAVE_TYPES) {
      if (inner[type] && typeof inner[type] === "object") {
        candidates.push({ id, type, media: sanitizeMedia(inner[type]), rawMsg: null });
        break;
      }
    }
  }
  const cached = id ? mediaCache.get(id) : null;
  if (cached) candidates.push({ id, ...cached });

  if (!candidates.length) return { error: "not-media" };
  const usable = candidates.filter((c) => hasValidMediaKey(c.media));
  if (!usable.length) return { error: "download", detail: MSG_NO_KEY };

  let lastError;
  for (const found of usable) {
    try {
      return { found, buffer: await download(found, sock) };
    } catch (err) {
      lastError = err;
    }
  }
  return { error: "download", detail: friendlyError(lastError) };
}

// Download a media object from a quoted message, falling back to the media cache
async function downloadMedia(media, type, sock, id) {
  if (sock) activeSock = sock;
  const tries = [];
  const direct = sanitizeMedia(media);
  if (hasValidMediaKey(direct)) tries.push({ id, type, media: direct, rawMsg: null });
  const cached = id ? mediaCache.get(id) : null;
  if (cached && cached.type === type && hasValidMediaKey(cached.media)) {
    const sameKey =
      tries.length > 0 &&
      normalizeMediaKey(tries[0].media.mediaKey).equals(normalizeMediaKey(cached.media.mediaKey));
    if (sameKey) tries[0].rawMsg = cached.rawMsg; // same media: keep ONE attempt, but allow re-upload
    else tries.push({ id, type, media: cached.media, rawMsg: cached.rawMsg });
  }
  if (!tries.length) throw new Error(MSG_NO_KEY);

  let lastError;
  for (const t of tries) {
    try {
      return await download(t, sock);
    } catch (err) {
      lastError = err;
      if (err?.isTimeout) break;
    }
  }
  throw new Error(friendlyError(lastError));
}

// ------------------------------------------------------------
// Sending
// ------------------------------------------------------------
async function sendOpened(sock, jid, found, buffer, caption, options = {}) {
  const kind = found.type.replace("Message", "");
  const media = found.media || {};

  if (kind === "audio") {
    return sock.sendMessage(
      jid,
      {
        audio: buffer,
        mimetype: media.mimetype || "audio/mpeg",
        ptt: Boolean(media.ptt),
        ...(media.seconds ? { seconds: media.seconds } : {})
      },
      options
    );
  }

  const payload = {
    [kind]: buffer,
    caption,
    mimetype: media.mimetype || (kind === "video" ? "video/mp4" : "image/jpeg")
  };
  if (kind === "video") payload.gifPlayback = Boolean(media.gifPlayback);

  return sock.sendMessage(jid, payload, options);
}

// Quick reaction so you can SEE the bot is working (never throws)
async function react(sock, message, emoji) {
  try {
    if (message?.key?.remoteJid) {
      await sock.sendMessage(message.key.remoteJid, { react: { text: emoji, key: message.key } });
    }
  } catch (_) {}
}

function errorText(result) {
  if (result.error === "no-reply") return "❌ Reply to a View Once message with this command.";
  if (result.error === "not-viewonce") return "❌ The message you replied to is not a View Once image, video or voice note.";
  return `❌ Could not open it: ${result.detail || "it may have expired"}`;
}

// ------------------------------------------------------------
// Owner helpers
// ------------------------------------------------------------
let dbModule;
function dbSafe() {
  if (dbModule === undefined) {
    try {
      dbModule = require("./db");
    } catch (_) {
      dbModule = null;
    }
  }
  return dbModule;
}

function ownerNumber(C) {
  let fromDb = "";
  try {
    fromDb = dbSafe()?.getDB?.()?.bot?.ownerNumber || "";
  } catch (_) {}
  return norm(fromDb || process.env.OWNER_NUMBER || C?.OWNER_NUMBER);
}

function resolveOwnerPrivateJid(sock, C) {
  const botNumber = norm(sock?.user?.id || sock?.user?.lid);
  const targetNum = ownerNumber(C) || botNumber;
  return targetNum ? `${targetNum}@s.whatsapp.net` : "";
}

function isExplicitVvCommand(text, C) {
  const raw = String(text || "").trim().toLowerCase();
  if (!raw) return false;
  const configuredPrefix = String(C?.PREFIX || ".").toLowerCase();
  const cmdName = raw.startsWith(configuredPrefix)
    ? raw.slice(configuredPrefix.length).trim().split(/\s+/)[0]
    : raw.replace(/^[.+/!#\\-]+/, "").trim().split(/\s+/)[0];
  return cmdName === "vv" || cmdName === "vv2";
}

// Is the text some bot command? (then the command system handles it, not auto-open)
function looksLikeCommand(text, C) {
  const raw = String(text || "").trim();
  const prefix = String(C?.PREFIX || ".");
  return Boolean(raw) && raw.startsWith(prefix) && raw.length > prefix.length;
}

function stats() {
  let bytes = 0;
  for (const d of disk.values()) bytes += d.bytes;
  return {
    prefetch: PREFETCH,
    viewOnceSeen: cache.size,
    copiesOnDisk: disk.size,
    diskKB: Math.round(bytes / 1024),
    downloading: pendingFetch.size,
    mediaIndexed: mediaCache.size,
    ttlMinutes: Math.round(TTL_MS / 60000),
    recent: [...arrivals.values()].slice(-6).reverse().map((x) => ({
      agoSec: Math.round((Date.now() - x.at) / 1000),
      fromMe: x.fromMe,
      struct: x.struct.slice(0, 110)
    })),
    lastSeen: lastSeen.map((x) => ({ ...x, agoSec: Math.round((Date.now() - x.at) / 1000) }))
  };
}

// ------------------------------------------------------------
// Socket hook: caches everything + auto-opens when the OWNER replies
// ------------------------------------------------------------
function attach(sock, log, C) {
  if (!sock || !sock.ev) return;
  if (sock.__viewonceAttached) return;
  sock.__viewonceAttached = true;

  activeSock = sock;
  if (typeof log === "function") logFn = log;

  const done = new Set();

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;

    for (const msg of messages || []) {
      try {
        if (!msg?.message || !msg.key?.id) continue;

        // Cache the view-once (and start the instant download)
        remember(msg, sock);

        if (msg.key.remoteJid === "status@broadcast") continue;

        const ownerNum = ownerNumber(C);
        const botNumber = norm(sock.user?.id || sock.user?.lid);
        const sender = msg.key.participant || msg.key.participantAlt || msg.key.remoteJid;
        const senderNum = norm(sender);
        const isOwner =
          Boolean(msg.key.fromMe) ||
          (ownerNum && senderNum === ownerNum) ||
          (botNumber && senderNum === botNumber);

        if (!isOwner) continue;

        const ts = toTimestamp(msg.messageTimestamp);
        if (ts && Date.now() / 1000 - ts > 120) continue;

        // If the owner typed a command (.vv, .vv2, .save or any other), the
        // command system handles it. Auto-open is only for plain replies.
        const text = getText(msg.message);
        if (isExplicitVvCommand(text, C) || looksLikeCommand(text, C)) continue;

        const ci = getContextInfo(msg.message);
        if (!ci?.stanzaId && !ci?.quotedMessage) continue;

        if (done.has(msg.key.id)) continue;
        done.add(msg.key.id);
        while (done.size > 500) done.delete(done.values().next().value);

        const result = await openFromReply(msg, sock);
        if (!result.found) continue;

        const ownerJid = resolveOwnerPrivateJid(sock, C);
        if (!ownerJid) continue;

        const caption = result.found.media?.caption
          ? `📸 *View Once Opened (auto)*\n\nFrom chat: ${msg.key.remoteJid}\n\n${result.found.media.caption}`
          : `📸 *View Once Opened (auto)*\n\nFrom chat: ${msg.key.remoteJid}`;

        await sendOpened(sock, ownerJid, result.found, result.buffer, caption);
        logFn(`[viewonce] auto-opened ${result.found.type.replace("Message", "")} to owner DM`);
      } catch (err) {
        logFn("[viewonce] auto-open error:", err?.message || err);
      }
    }
  });

  sock.ev.on("messages.update", (updates) => {
    for (const u of updates || []) {
      try {
        if (u?.key?.id && u?.update?.message) {
          remember({
            key: u.key,
            message: u.update.message,
            messageTimestamp: u.update.messageTimestamp
          });
        }
      } catch (_) {}
    }
  });

  sock.ev.on("messaging-history.set", ({ messages }) => {
    for (const msg of messages || []) {
      try {
        remember(msg);
      } catch (_) {}
    }
  });
}

// ------------------------------------------------------------
// Boot
// ------------------------------------------------------------
loadIndex();
const purgeTimer = setInterval(purgeExpired, 10 * 60 * 1000);
if (typeof purgeTimer.unref === "function") purgeTimer.unref();

module.exports = {
  norm,
  findViewOnce,
  remember,
  openFromReply,
  openMediaFromReply,
  downloadMedia,
  getCachedMedia,
  hasValidMediaKey,
  sendOpened,
  react,
  errorText,
  resolveOwnerPrivateJid,
  stats,
  attach
};
