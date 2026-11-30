"use strict";

const axios = require("axios");
const C = require("../secrets/config");

function getEndpoint(key, fallback) {
  return C?.API_URLS?.[key] || process.env[`${key}_API_URL`] || fallback;
}

function formatApiPayload(data, fallbackText) {
  if (!data) return fallbackText;
  if (typeof data === "string") return data.trim() || fallbackText;

  const summary =
    data.summary ||
    data.message ||
    data.text ||
    data.info ||
    (typeof data.result === "string" ? data.result : "") ||
    (typeof data.data === "string" ? data.data : "");

  if (summary) return String(summary).trim();

  const items = Array.isArray(data)
    ? data
    : Array.isArray(data.result)
    ? data.result
    : Array.isArray(data.data)
    ? data.data
    : Array.isArray(data.events)
    ? data.events
    : Array.isArray(data.matches)
    ? data.matches
    : null;

  if (items && items.length) {
    return items
      .slice(0, 5)
      .map((item, idx) => {
        if (typeof item === "string") return `${idx + 1}. ${item}`;
        const title =
          item.strEvent ||
          item.title ||
          item.name ||
          item.match ||
          item.fixture ||
          `${item.homeTeam || item.strHomeTeam || ""} vs ${item.awayTeam || item.strAwayTeam || ""}`.trim();
        const extra =
          item.status ||
          item.date ||
          item.strTimestamp ||
          item.score ||
          item.league ||
          "";
        return `${idx + 1}. *${title || `Item ${idx + 1}`}*${extra ? ` — ${extra}` : ""}`;
      })
      .join("\n");
  }

  return JSON.stringify(data, null, 2).slice(0, 1200) || fallbackText;
}

async function queryFootballApi(query) {
  const endpoint = getEndpoint("FOOTBALL", "https://prexzyapis.com/sports/football");
  const { data } = await axios.get(endpoint, {
    params: { detail: "team", category: query, id: "", lang: "en" },
    timeout: 15000,
    headers: { "User-Agent": "Mozilla/5.0" }
  });
  return formatApiPayload(data, "");
}

const commands = {
  sportsmenu: async (s, m, a, c) => {
    return c.reply(`⚽ *Sports Commands:*\n${c.prefix}football`);
  },

  football: async (s, m, a, c) => {
    const q = a.join(" ").trim() || "Premier League";
    try {
      const apiText = await queryFootballApi(q).catch(() => "");
      if (apiText) {
        return c.reply(`⚽ *Football (${q}):*\n\n${apiText}`);
      }

      const res = await fetch(
        "https://www.thesportsdb.com/api/v1/json/3/searchteams.php?t=" + encodeURIComponent(q)
      );
      const data = await res.json().catch(() => ({}));
      const team = data && data.teams && data.teams[0];
      if (!team) {
        return c.reply(`⚽ *Football (${q}):* No team record found; try another club or league name.`);
      }
      return c.reply(
        `⚽ *${team.strTeam}* (${team.strLeague || "League"})\n🏟️ Stadium: *${team.strStadium || "N/A"}*\n🌍 Country: *${team.strCountry || "N/A"}*`
      );
    } catch (e) {
      return c.reply(`❌ football lookup error: ${e.message}`);
    }
  }
};

module.exports = { commands };
