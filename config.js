const env = (key, fallback) =>
  process.env[key] !== undefined && process.env[key] !== ""
    ? process.env[key]
    : fallback;

const num = (key, fallback) => {
  const n = Number(env(key, fallback));
  return Number.isFinite(n) ? n : fallback;
};

const bold = (s) =>
  Array.from(String(s))
    .map((ch) => {
      const c = ch.codePointAt(0);
      if (c >= 65 && c <= 90)
        return String.fromCodePoint(0x1d400 + c - 65);
      if (c >= 97 && c <= 122)
        return String.fromCodePoint(0x1d41a + c - 97);
      if (c >= 48 && c <= 57)
        return String.fromCodePoint(0x1d7ce + c - 48);
      return ch;
    })
    .join("");

const SMALL = {
  a: "ᴀ", b: "ʙ", c: "ᴄ", d: "ᴅ", e: "ᴇ",
  f: "ғ", g: "ɢ", h: "ʜ", i: "ɪ", j: "ᴊ",
  k: "ᴋ", l: "ʟ", m: "ᴍ", n: "ɴ", o: "ᴏ",
  p: "ᴘ", q: "ǫ", r: "ʀ", s: "s", t: "ᴛ",
  u: "ᴜ", v: "ᴠ", w: "ᴡ", x: "x", y: "ʏ", z: "ᴢ",
};

const sc = (s) =>
  Array.from(String(s).toLowerCase())
    .map((ch) => SMALL[ch] || ch)
    .join("");

const config = {
  BOT_NAME: env("BOT_NAME", "🔥𝐇𝐈𝐒 𝐄𝐗𝐂𝐄𝐋𝐋𝐄𝐍𝐂𝐘 𝐗𝐌𝐃 𝟎𝟎𝟏🔥"),

  OWNER_NAME: env("OWNER_NAME", "it's His Excellency ⚡"),

  OWNER_NUMBER: env("OWNER_NUMBER", "254738993575"),

  PAIR_NUMBER: env("PAIR_NUMBER", "254738993575"),

  PREFIX: env("PREFIX", "."),

  // PUBLIC allows everyone to use commands.
  // PRIVATE allows only authorized owners.
  MODE: String(env("MODE", "PUBLIC")).toUpperCase(),

  VERSION: "1.1.7",

  TIMEZONE: env("TIMEZONE", "Africa/Nairobi"),

  BOT_IMAGE: env(
    "BOT_IMAGE",
    "https://i.ibb.co/PZymJjXN/upload-1795157206525-4cfed1df-jpg.jpg"
  ),

  CHANNEL_JID: env(
    "CHANNEL_JID",
    "0029VbBo6eD89inaLb2rjY2A"
  ),

  GROUP_INVITE: env(
    "GROUP_INVITE",
    "E4mMwAURevxGDkwwyCtOHc"
  ),

  AUTO_FOLLOW_CHANNEL:
    env("AUTO_FOLLOW_CHANNEL", "true") === "true",

  AUTO_JOIN_GROUP:
    env("AUTO_JOIN_GROUP", "true") === "true",
// API KEYS (optional tokens / secrets) //
  API_KEYS: {
    OPENAI: env("OPENAI_API_KEY", ""),
    GEMINI: env("GEMINI_API_KEY", ""),
    GROQ: env("GROQ_API_KEY", ""),
    BING: env("BING_API_KEY", ""),
    REPLICATE: env("REPLICATE_API_KEY", ""),
    WEATHER: env("WEATHER_API_KEY", ""),
    NEWS: env("NEWS_API_KEY", ""),
    TMDB: env("TMDB_API_KEY", ""),
    SPOTIFY: env("SPOTIFY_API_KEY", ""),
    YT: env("YT_API_KEY", ""),
    INSTAGRAM: env("INSTAGRAM_API_KEY", ""),
    MONGODB_URI: env("MONGODB_URI", ""),
    POSTGRES_URL: env("POSTGRES_URL", ""),
    APIX: env("APIX_API_KEY", ""),
  },

  // API ENDPOINT URLS //
  API_URLS: {
    // AI & Chat
    CHATBOT: env("CHATBOT_API_URL", "https://prexzyapis.com/ai/chatbot"),
    DEEPSEEK: env("DEEPSEEK_API_URL", "https://prexzyapis.com/ai/deepseek-v4-1-flash-1017"),
    GPT: env("GPT_API_URL", "https://apiss.vinniedigitalhub.co.ke/ai/gpt"),
    GEMINI_PROXY: env("GEMINI_PROXY_URL", "https://apis.emmyhenztech.name.ng/api/gemini-proxy"),

    // Media Downloaders
    TIKTOK: env("TIKTOK_API_URL", "https://obitotechapis.devs.surf/downloader/tiktok?url="),
    SPOTIFY_DL: env("SPOTIFY_DL_API_URL", "https://prexzyapis.com/download/spotify?url="),
    INSTAGRAM: env("INSTAGRAM_API_URL", "https://apis.nyxtechs.net/api/downloader/instagram?apikey=nyxapis&url=https%3A%2F%2Fwww.instagram.com%2Freel%2FDXNPMgZCXik%2F%3Figsh%3DMWt4cG9oenI4ajdlcg%3D%3D"),
    FACEBOOK: env("FACEBOOK_API_URL", "https://apis.nyxtechs.net/api/downloader/facebook?apikey=nyxapis&url=https%3A%2F%2Fwww.facebook.com%2Fshare%2Fr%2F1KQ5GLGAtQ%2F"),
    
    // --- NEW MEDIA DOWNLOADERS ---
    YOUTUBE_DL: env("YOUTUBE_DL_API_URL", "https://prexzyapis.com/download/ytdlv2?url="),
    TWITTER_DL: env("TWITTER_DL_API_URL", "https://apis.nyxtechs.net/api/downloader/twitter?apikey=nyxapis&url=https%3A%2F%2Fx.com%2Fusername%2Fstatus%2FTWEET_ID_HERE"),
    THREADS_DL: env("THREADS_DL_API_URL", "https://prexzyapis.com/download/threads?url="),
    PINTEREST_DL: env("PINTEREST_DL_API_URL", "https://prexzyapis.com/download/pinterestV2?url="),
    CAPCUT_DL: env("CAPCUT_DL_API_URL", "https://prexzyapis.com/download/capcut?url="),
    XVIDEOS_DL: env("XVIDEOS_DL_API_URL", "https://prexzyapis.com/nsfw/xvideos-search?query="),
    XNXX_DL: env("XNXX_DL_API_URL", "https://prexzyapis.com/nsfw/xnxx-search?query="),
    SONG_API: env("SONG_API_URL", "https://apis.emmyhenztech.name.ng/api/aplmate-search"),
    // ------------------------------

    // Music & Search
    YT_SEARCH: env("YT_SEARCH_API_URL", "https://prexzyapis.com/search/youtube"),
    SONG_SEARCH: env("SONG_SEARCH_API_URL", "https://prexzyapis.com/search/applemusic?q=&region?="),
    SHAZAM: env("SHAZAM_API_URL", "https://prexzyapis.com/search/shazam"),
    LYRICS: env("LYRICS_API_URL", "https://apiss.vinniedigitalhub.co.ke/search/lyrics"),
    LRCLIB: env("LRCLIB_API_URL", "https://apis.emmyhenztech.name.ng/api/lrclib"),

    // Sports & GitHub
    BASKETBALL: env("BASKETBALL_API_URL", "https://prexzyapis.com/sports/football?detail?=&category?=&id?=&lang?="),
    FOOTBALL: env("FOOTBALL_API_URL", "https://prexzyapis.com/sports/football?detail?=&category?=&id?=&lang?="),
    GITHUB_ISSUES: env("GITHUB_ISSUES_API_URL", "https://prexzyapis.com/search/issues"),

    // Anime, Images, Games & Utilities
    BLUEARCHIVE: env("BLUEARCHIVE_API_URL", "https://prexzyapis.com/random/bluearchive"),
    ANIME_TMDB: env("ANIME_TMDB_API_URL", "https://prexzyapis.com/anime/tmdb"),
    FREETOGAME: env("FREETOGAME_API_URL", "https://apiss.vinniedigitalhub.co.ke/api/v1/gaming/freetogame"),
    ANIME_SEARCH: env("ANIME_SEARCH_API_URL", "https://apis.emmyhenztech.name.ng/api/animeheaven-search"),
    ANIME_QUOTE: env("ANIME_QUOTE_API_URL", "https://apis.emmyhenztech.name.ng/api/anime-quote"),
    IMAGE_CONVERTER: env("IMAGE_CONVERTER_API_URL", "https://apis.emmyhenztech.name.ng/api/image-converter"),
    WEATHER: env("WEATHER_API_URL", "https://apis.emmyhenztech.name.ng/api/accuweather"),
  },

  SESSION_DIR: env("SESSION_DIR", "session"),

  DATABASE_URL: env("DATABASE_URL", ""),

  PORT: env(
    "PORT",
    env("PAIR_SITE", "false") === "true" ? "3000" : ""
  ),

  KEEP_ALIVE_URL: env(
    "KEEP_ALIVE_URL",
    env("RENDER_EXTERNAL_URL", "")
  ),

  SEND_STARTUP_MSG:
    env("SEND_STARTUP_MSG", "true") === "true",

  PAIR_SITE: env("PAIR_SITE", "false") === "true",

  SITE_ONLY: env("SITE_ONLY", "false") === "true",

  SESSION_ID: env("SESSION_ID", ""),

  SESSION_PREFIX: env("SESSION_PREFIX", "XMD~"),

  PAIR_MAX_ACTIVE: num("PAIR_MAX_ACTIVE", 3),

  PAIR_PER_IP: num("PAIR_PER_IP", 3),

  PAIR_TTL_MS: num("PAIR_TTL_MS", 120000),

  COOLDOWN_MS: num("COOLDOWN_MS", 2000),

  MAX_PER_MIN: num("MAX_PER_MIN", 15),

  bold,
  sc,
};

module.exports = config;
