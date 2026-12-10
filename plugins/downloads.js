"use strict";

const axios = require("axios");
const yts = require("yt-search");
const ytdl = require("ytdl-core");
const { URL } = require("url");

const MAX_BYTES = 48 * 1024 * 1024;

function getCfg(ctx) {
  return ctx?.config || ctx?.C || global.config || global.C || {};
}

function getApiUrl(ctx, key, fallback) {
  const C = getCfg(ctx);
  return C?.API_URLS?.[key] || process.env[`${key}_API_URL`] || fallback;
}

function safeUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new Error("Provide a valid URL.");
  }
  if (!["http:", "https:"].includes(u.protocol)) {
    throw new Error("Only HTTP/HTTPS URLs are accepted.");
  }
  const host = u.hostname.toLowerCase();
  if (
    ["localhost", "127.0.0.1", "0.0.0.0", "::1"].includes(host) ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  ) {
    throw new Error("Private network URLs are not allowed.");
  }
  return u.toString();
}

function buildEndpoint(baseUrl, params = {}) {
  const cleanBase = String(baseUrl || "").split("?")[0];
  const url = new URL(cleanBase);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

function extractMediaUrls(payload, found = new Set()) {
  if (!payload) return [];
  if (typeof payload === "string") {
    if (
      /^https?:\/\//i.test(payload) &&
      /\.(mp4|mp3|m4a|webm|mov|jpg|jpeg|png|webp)(\?.*)?$/i.test(payload)
    ) {
      found.add(payload);
    }
    return Array.from(found);
  }
  if (Array.isArray(payload)) {
    for (const item of payload) extractMediaUrls(item, found);
    return Array.from(found);
  }
  if (typeof payload === "object") {
    for (const [k, v] of Object.entries(payload)) {
      if (
        typeof v === "string" &&
        /^https?:\/\//i.test(v) &&
        /url|link|video|audio|image|media|download|hd|sd|stream|mp4|mp3/i.test(k)
      ) {
        found.add(v);
      } else {
        extractMediaUrls(v, found);
      }
    }
  }
  return Array.from(found);
}

async function sendBuffer(sock, ctx, m, buffer, filename, mimetype, caption) {
  if (!buffer?.length || buffer.length > MAX_BYTES) {
    throw new Error("File is empty or exceeds the 48 MB WhatsApp upload limit.");
  }
  const video = /^video\//.test(mimetype);
  const audio = /^audio\//.test(mimetype);
  const image = /^image\//.test(mimetype);

  const content = video
    ? { video: buffer, mimetype, caption }
    : audio
    ? { audio: buffer, mimetype, fileName: filename }
    : image
    ? { image: buffer, mimetype, caption }
    : { document: buffer, mimetype, fileName: filename, caption };

  await sock.sendMessage(ctx.from, content, m ? { quoted: m } : {});
}

async function directDownload(sock, ctx, raw, m = null) {
  const url = safeUrl(raw);
  const response = await axios.get(url, {
    responseType: "arraybuffer",
    timeout: 30000,
    maxContentLength: MAX_BYTES,
    maxBodyLength: MAX_BYTES,
    headers: { "User-Agent": "Mozilla/5.0 HIS-EXCELLENCY-XMD/1.0" }
  });
  const type = String(response.headers["content-type"] || "application/octet-stream").split(";")[0];
  const ext =
    {
      "video/mp4": "mp4",
      "audio/mpeg": "mp3",
      "audio/mp4": "m4a",
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "application/pdf": "pdf"
    }[type] || "bin";

  await sendBuffer(
    sock,
    ctx,
    m,
    Buffer.from(response.data),
    `download.${ext}`,
    type,
    "Downloaded by HIS EXCELLENCY XMD"
  );
}

async function downloadFromApiEndpoint(sock, m, c, platform, targetUrl, endpointUrl) {
  const apiUrl = buildEndpoint(endpointUrl, { url: targetUrl });
  const { data } = await axios.get(apiUrl, {
    timeout: 25000,
    headers: { "User-Agent": "Mozilla/5.0" }
  });

  const urls = extractMediaUrls(data);
  if (!urls.length) {
    const summary =
      typeof data === "string"
        ? data.slice(0, 500)
        : JSON.stringify(data?.result || data?.data || data, null, 2).slice(0, 500);
    return c.reply(`📥 *${platform.toUpperCase()} Response:*\n${summary || "No direct media link returned."}`);
  }

  const chosen = urls[0];
  try {
    await directDownload(sock, c, chosen, m);
  } catch (_) {
    return c.reply(`📥 *${platform.toUpperCase()} Media Link:*\n${chosen}`);
  }
}

async function searchYouTube(query, ctx) {
  const apiBase = getApiUrl(ctx, "YT_SEARCH", "https://prexzyapis.com/search/youtube");
  try {
    const endpoint = buildEndpoint(apiBase, { q: query });
    const { data } = await axios.get(endpoint, { timeout: 15000 });
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data?.result)
      ? data.result
      : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.videos)
      ? data.videos
      : [];

    const mapped = rawList
      .map((item, idx) => {
        const url = item?.url || item?.link || (item?.videoId ? `https://youtu.be/${item.videoId}` : "");
        const title = item?.title || item?.name || `YouTube Result ${idx + 1}`;
        return url ? { title, url } : null;
      })
      .filter(Boolean);

    if (mapped.length) return mapped.slice(0, 6);
  } catch (_) {
    // Fallback to yt-search below
  }

  const res = await yts(query);
  return (res.videos || []).slice(0, 6).map((v) => ({
    title: v.title,
    url: v.url
  }));
}

async function youtube(sock, ctx, query, mode, m = null) {
  if (!query) return ctx.reply(`Usage: ${ctx.prefix}${ctx.command} <YouTube URL or search terms>`);
  let url = query;
  if (!ytdl.validateURL(url)) {
    const list = await searchYouTube(query, ctx);
    const first = list[0];
    if (!first) throw new Error("No YouTube result found.");
    url = first.url;
  }

  const info = await ytdl.getInfo(url);
  const title = info.videoDetails.title || "YouTube media";
  const format = ytdl.chooseFormat(
    info.formats,
    mode === "audio"
      ? { quality: "highestaudio", filter: "audioonly" }
      : { quality: "18", filter: "audioandvideo" }
  );
  if (!format || Number(format.contentLength || 0) > MAX_BYTES) {
    throw new Error("Selected YouTube file exceeds the 48 MB upload limit or has no supported format.");
  }

  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    const stream = ytdl.downloadFromInfo(info, { format, highWaterMark: 1 << 20 });
    stream.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        stream.destroy(new Error("Download exceeded 48 MB."));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", resolve);
    stream.on("error", reject);
  });

  const buffer = Buffer.concat(chunks);
  await sendBuffer(
    sock,
    ctx,
    m,
    buffer,
    `${title}.${mode === "audio" ? "mp3" : "mp4"}`,
    mode === "audio" ? "audio/mpeg" : "video/mp4",
    title
  );
}

const commands = {
  video: async (s, m, a, c) => youtube(s, c, a.join(" ").trim(), "video", m),
  song: async (s, m, a, c) => youtube(s, c, a.join(" ").trim(), "audio", m),
  
    play: async (s, m, a, c) => {
    const query = a.join(" ").trim();
    if (!query) return c.reply(`Usage: ${c.prefix}play <song name>`);

    await c.reply(`⏳ Searching and downloading *${query}*...`);

    try {
      // 1. Get the API URL from config
      const endpoint = getApiUrl(c, "SONG_API", "https://api.example.com/download");
      const apiUrl = buildEndpoint(endpoint, { q: query });
      
      // 2. Fetch the song data from your API
      const { data } = await axios.get(apiUrl, { timeout: 30000 });
      
      // 3. Extract the audio URL (adjust this based on your API's response)
      const audioUrl = data.url || data.audio || data.result?.url || data.data?.audio;
      if (!audioUrl) throw new Error("No audio URL found in the API response.");

      // 4. Send the audio to WhatsApp
      await s.sendMessage(c.from, {
        audio: { url: audioUrl },
        mimetype: 'audio/mp4', // or 'audio/mpeg' depending on the file
        fileName: `${query}.mp3`
      }, { quoted: m });

    } catch (e) {
      return c.reply(`❌ Failed to download song: ${e.message}`);
    }
  },

  shazam: async (s, m, a, c) => {
    const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const hasMedia = !!(quoted?.audioMessage || quoted?.videoMessage || a.length);
    if (!hasMedia) return c.reply(`Reply to an audio/video clip with ${c.prefix}shazam`);
    return c.reply("🎶 *Audio Recognition:* Audio/video received for track identification.");
  },

  spotify: async (s, m, a, c) => {
    const q = a.join(" ").trim();
    if (!q) return c.reply(`Usage: ${c.prefix}spotify <track, artist, or url>`);
    try {
      if (/^https?:\/\//i.test(q) && q.includes("spotify.com")) {
        const dlUrl = getApiUrl(c, "SPOTIFY_DL", "https://prexzyapis.com/download/spotify");
        return await downloadFromApiEndpoint(s, m, c, "spotify", q, dlUrl);
      }
      const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&limit=3`);
      const data = await res.json().catch(() => ({}));
      const track = data?.results?.[0];
      if (!track) return c.reply(`❌ No track found for *${q}*.`);
      return c.reply(
        `🟢 *Music Match:* *${track.trackName}*\n` +
          `👤 Artist: *${track.artistName}*\n` +
          `💿 Album: *${track.collectionName || "Single"}*\n` +
          (track.trackViewUrl ? `🔗 ${track.trackViewUrl}` : "")
      );
    } catch (e) {
      return c.reply(`❌ spotify search failed: ${e.message}`);
    }
  },

  tiktok: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}tiktok <url>`);
    try {
      const endpoint = getApiUrl(c, "TIKTOK", "https://prexzyapis.com/download/tiktokv2");
      return await downloadFromApiEndpoint(s, m, c, "tiktok", target, endpoint);
    } catch (e) {
      return c.reply(`❌ tiktok download failed: ${e.message}`);
    }
  },

  instagram: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}instagram <url>`);
    try {
      const endpoint = getApiUrl(c, "INSTAGRAM", "https://prexzyapis.com/download/instagram");
      return await downloadFromApiEndpoint(s, m, c, "instagram", target, endpoint);
    } catch (e) {
      return c.reply(`❌ instagram download failed: ${e.message}`);
    }
  },

  facebook: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}facebook <url>`);
    try {
      const endpoint = getApiUrl(c, "FACEBOOK", "https://prexzyapis.com/download/facebook");
      return await downloadFromApiEndpoint(s, m, c, "facebook", target, endpoint);
    } catch (e) {
      return c.reply(`❌ facebook download failed: ${e.message}`);
    }
  },

  // --- NEW ADDED COMMANDS ---

  ytdl: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}ytdl <url>`);
    try {
      const endpoint = getApiUrl(c, "YOUTUBE_DL", "https://api.example.com/ytdl"); // Update fallback if needed
      return await downloadFromApiEndpoint(s, m, c, "youtube", target, endpoint);
    } catch (e) {
      return c.reply(`❌ YouTube download failed: ${e.message}`);
    }
  },

  twitter: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}twitter <url>`);
    try {
      const endpoint = getApiUrl(c, "TWITTER_DL", "https://api.example.com/twitter"); // Update fallback
      return await downloadFromApiEndpoint(s, m, c, "twitter", target, endpoint);
    } catch (e) {
      return c.reply(`❌ Twitter download failed: ${e.message}`);
    }
  },

  threads: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}threads <url>`);
    try {
      const endpoint = getApiUrl(c, "THREADS_DL", "https://api.example.com/threads"); // Update fallback
      return await downloadFromApiEndpoint(s, m, c, "threads", target, endpoint);
    } catch (e) {
      return c.reply(`❌ Threads download failed: ${e.message}`);
    }
  },

  pinterest: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}pinterest <url>`);
    try {
      const endpoint = getApiUrl(c, "PINTEREST_DL", "https://api.example.com/pinterest"); // Update fallback
      return await downloadFromApiEndpoint(s, m, c, "pinterest", target, endpoint);
    } catch (e) {
      return c.reply(`❌ Pinterest download failed: ${e.message}`);
    }
  },

  capcut: async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}capcut <url>`);
    try {
      const endpoint = getApiUrl(c, "CAPCUT_DL", "https://api.example.com/capcut"); // Update fallback
      return await downloadFromApiEndpoint(s, m, c, "capcut", target, endpoint);
    } catch (e) {
      return c.reply(`❌ CapCut download failed: ${e.message}`);
    }
  },

  song_search: async (s, m, a, c) => {
    const query = a.join(" ").trim();
    if (!query) return c.reply(`Usage: ${c.prefix}song_search <name>`);
    try {
      const endpoint = buildEndpoint(getApiUrl(c, "SONG_SEARCH", "https://api.example.com/search"), { q: query });
      const { data } = await axios.get(endpoint, { timeout: 15000 });
      const summary = typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data, null, 2).slice(0, 300);
      return c.reply(`🎵 *Search Results for ${query}:*\n${summary}`);
    } catch (e) {
      return c.reply(`❌ Song search failed: ${e.message}`);
    }
  }
};

for (const platform of ["xvideos", "xnxx"]) {
  commands[platform] = async (s, m, a, c) => {
    const target = a.join(" ").trim();
    if (!target) return c.reply(`Usage: ${c.prefix}${platform} <url or query>`);
    if (/^https?:\/\//i.test(target)) {
      try {
        return await directDownload(s, c, target, m);
      } catch (e) {
        return c.reply(`❌ ${platform} download failed: ${e.message}`);
      }
    }
    return c.reply(`📥 *${platform.toUpperCase()} Downloader*\nTarget: ${target}\nStatus: Provide a direct URL to download.`);
  };
}

module.exports = { commands };
