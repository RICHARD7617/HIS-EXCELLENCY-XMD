"use strict";

const axios = require("axios");
const C = require("../secrets/config");

function getEndpoint(key, fallback) {
  return C?.API_URLS?.[key] || process.env[`${key}_API_URL`] || fallback;
}

function getApiKey(key) {
  return C?.API_KEYS?.[key] || process.env[`${key}_API_KEY`] || "";
}

function extractReply(data) {
  if (!data) return "";
  if (typeof data === "string") return data.trim();
  return String(
    data.result ??
      data.response ??
      data.answer ??
      data.reply ??
      data.message ??
      data.text ??
      data.data?.result ??
      data.data?.response ??
      data.data?.message ??
      (typeof data.data === "string" ? data.data : "") ??
      ""
  ).trim();
}

async function callEndpoint(url, params = {}, headers = {}) {
  const res = await axios.get(url, {
    params,
    headers: {
      "User-Agent": "Mozilla/5.0 HIS-EXCELLENCY-XMD/1.0",
      ...headers
    },
    timeout: 30000
  });
  const text = extractReply(res.data);
  if (!text) throw new Error("Empty response from AI endpoint.");
  return text;
}

// ============================================================
// AI TEXT PROVIDERS (WIRED TO YOUR ENDPOINTS & CONFIG)
// ============================================================
async function askChatAPI(prompt) {
  const endpoint = getEndpoint("CHATBOT", "https://prexzyapis.com/ai/chatbot");
  try {
    return await callEndpoint(endpoint, { text: prompt, search: "" });
  } catch (_) {
    const fallback = getEndpoint("GPT", "https://apis.emmyhenztech.name.ng/api/ch-at");
    if (fallback.includes("/api/ch-at")) {
      return await callEndpoint(fallback, { question: prompt });
    }
    return await callEndpoint(fallback, { prompt });
  }
}

async function askGPT(prompt) {
  const endpoint = getEndpoint("GPT", "https://apiss.vinniedigitalhub.co.ke/ai/gpt");
  try {
    return await callEndpoint(endpoint, { prompt });
  } catch (_) {
    return await askChatAPI(prompt);
  }
}

async function askDeepSeek(prompt) {
  const endpoint = getEndpoint("DEEPSEEK", "https://prexzyapis.com/ai/deepseek-v4-1-flash-1017");
  try {
    return await callEndpoint(endpoint, { text: prompt });
  } catch (_) {
    return await askChatAPI(prompt);
  }
}

async function askGemini(prompt) {
  const endpoint = getEndpoint("GEMINI_PROXY", "https://apis.emmyhenztech.name.ng/api/gemini-proxy");
  const key = getApiKey("GEMINI");
  try {
    return await callEndpoint(
      endpoint,
      { prompt, question: prompt, text: prompt },
      key ? { Authorization: `Bearer ${key}`, "x-api-key": key } : {}
    );
  } catch (_) {
    return await askChatAPI(prompt);
  }
}

// ============================================================
// PROVIDER WRAPPER
// ============================================================
function withProvider(name, fn) {
  return async (sock, message, args, ctx) => {
    const quotedText =
      message?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.conversation ||
      message?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.text ||
      "";
    const prompt = (args.join(" ").trim() || quotedText).trim();
    if (!prompt) {
      return ctx.reply(`Usage: ${ctx.prefix}${ctx.command} <your question>`);
    }

    if (typeof sock.sendPresenceUpdate === "function") {
      sock.sendPresenceUpdate("composing", ctx.from).catch(() => {});
    }

    try {
      const answer = await fn(prompt);
      return ctx.reply(`🤖 *${name}*\n\n${answer}`);
    } catch (err) {
      return ctx.reply(`❌ ${name} error: ${err.message}`);
    }
  };
}

// ============================================================
// COMMANDS
// ============================================================
const commands = {
  gpt: withProvider("GPT", askGPT),
  chatgpt: withProvider("ChatGPT", askGPT),
  gemini: withProvider("Gemini", askGemini),
  copilot: withProvider("Copilot", (p) => askChatAPI(`Answer as Microsoft Copilot: ${p}`)),
  deepseek: withProvider("DeepSeek", askDeepSeek),
  chatbot: withProvider("Chatbot", askChatAPI)
};

module.exports = { commands };
