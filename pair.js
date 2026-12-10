const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  DisconnectReason,
  Browsers,
} = require("@whiskeysockets/baileys");

const C = require("./config");

const logger = pino({ level: "silent" });
const log = (...a) => console.log(`[${new Date().toISOString()}] [pair]`, ...a);
const digits = (s) => String(s || "").replace(/\D/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const jobs = new Map();
const ipHits = new Map();

// Both "code" and "alt" request a phone-number pairing code
const isCodeType = (t) => t === "code" || t === "alt";

const encodeSession = (json) => C.SESSION_PREFIX + Buffer.from(json).toString("base64");

function decodeSession(id) {
  let raw = String(id || "").trim();
  if (raw.startsWith(C.SESSION_PREFIX)) raw = raw.slice(C.SESSION_PREFIX.length);
  const json = Buffer.from(raw, "base64").toString("utf8");
  JSON.parse(json);
  return json;
}

// Turn a WhatsApp disconnect code into a message the user can act on
function closeMessage(code) {
  switch (code) {
    case 405:
      return "WhatsApp rejected this client version (405). The server's Baileys library needs updating.";
    case 401:
      return "WhatsApp rejected the pairing (401). Request a fresh code and enter it right away.";
    case 408:
    case 428:
      return `WhatsApp closed the connection (${code}). Wait a few minutes and try again.`;
    case 440:
      return "This session is open somewhere else (440). Stop other running copies of the bot.";
    case 403:
      return "WhatsApp refused the connection (403). The number or server IP may be restricted.";
    default:
      return `Connection closed${code ? " (code " + code + ")" : ""}. Please try again.`;
  }
}

function finish(job, state, message) {
  if (job.done) return;
  job.done = true;
  job.state = state;
  job.message = message || "";
  clearTimeout(job.timer);
  try { job.sock && job.sock.end(new Error("pairing finished")); } catch (_) {}
  setTimeout(() => { try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (_) {} }, 1500);
  setTimeout(() => jobs.delete(job.id), 5 * 60 * 1000).unref();
}

async function onLinked(job, sock) {
  if (job.done || job.linking) return;
  job.linking = true;
  try {
    await sleep(3000);
    const json = fs.readFileSync(path.join(job.dir, "creds.json"), "utf8");
    const session = encodeSession(json);
    const jid = `${job.number}@s.whatsapp.net`;
    try {
      await sock.sendMessage(jid, {
        text: `✅ *${C.BOT_NAME}* linked!\n\nCopy the next message and set it as your *SESSION_ID* when you deploy.\n⚠️ Never share it: whoever has it controls your WhatsApp.`,
      });
      await sock.sendMessage(jid, { text: session });
      await sleep(2000);
      finish(job, "linked", "Session ID sent to your WhatsApp.");
    } catch (e) {
      log("send failed:", e.message);
      job.session = session;
      finish(job, "linked", "Linked, but the message could not be sent. Copy the Session ID below.");
    }
  } catch (e) {
    log("onLinked failed:", e.message);
    finish(job, "failed", "Linked, but the session could not be read. Please try again.");
  }
}

async function connect(job, useQR = false) {
  const { state, saveCreds } = await useMultiFileAuthState(job.dir);

  let version;
  try {
    ({ version } = await fetchLatestWaWebVersion());
  } catch (error) {
    log("Version fetch failed:", error.message);
  }

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: true,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    getMessage: async () => undefined,
  });

  job.sock = sock;

  // Resolves once the socket is actually talking to WhatsApp
  let markReady;
  job.ready = new Promise((r) => { markReady = r; });

  sock.ev.process(async (events) => {
    if (job.sock !== sock || job.done) return;

    if (events["creds.update"]) {
      try {
        await saveCreds();
      } catch (error) {
        finish(job, "failed", "Could not save pairing credentials.");
        return;
      }
    }

    if (events["connection.update"]) {
      const { connection, lastDisconnect, isNewLogin, qr } = events["connection.update"];

      if (qr || connection === "connecting") markReady();

      if (qr && useQR) {
        job.qr = qr; // Store QR code for the frontend to fetch
      }

      if (isNewLogin) {
        log("WhatsApp accepted pairing. Preparing reconnection...");
        // Pairing succeeded: give the restart + linking its own window
        // so the original 60s code timer can't kill a successful link.
        clearTimeout(job.timer);
        job.timer = setTimeout(
          () => finish(job, "failed", "Linking timed out. Please try again."),
          90000
        );
      }

      if (connection === "open" && sock.authState.creds.registered) {
        log("Pairing completed successfully.");
        onLinked(job, sock);
      }

      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        log("closed:", code, lastDisconnect?.error?.message);

        if (code === DisconnectReason.restartRequired) {
          connect(job, useQR).catch((error) => {
            log("reconnect failed:", error.message);
            finish(job, "failed", "Reconnect failed. Please request a new code.");
          });
        } else if (!job.done) {
          finish(job, "failed", closeMessage(code));
        }
      }
    }
  });

  return sock;
}

async function requestCode(job, sock) {
  // Wait for the socket to be ready (max 10s), then a short settle delay
  await Promise.race([job.ready, sleep(10000)]);
  await sleep(1500);
  const raw = await sock.requestPairingCode(job.number);
  return (raw.match(/.{1,4}/g) || [raw]).join("-");
}

async function createJob(number, type) {
  const id = crypto.randomBytes(12).toString("hex");
  const job = { id, number, type, dir: path.join(os.tmpdir(), "pair-" + id), state: "waiting", done: false, sock: null, timer: null };
  jobs.set(id, job);

  // Code/QR validity window (extended once WhatsApp accepts the pairing)
  job.timer = setTimeout(() => finish(job, "failed", "Code expired after 1 minute. Please try again."), 60000);

  try {
    const sock = await connect(job, type === "qr");
    if (isCodeType(type)) {
      job.code = await requestCode(job, sock);
    }
    return job;
  } catch (e) {
    finish(job, "failed", "Could not generate. Please try again.");
    throw e;
  }
}

function send(res, status, body, type) {
  res.writeHead(status, {
    "Content-Type": type || "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; img-src 'self' data: https:;",
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 2048) req.destroy(); });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",");
  return (xff[xff.length - 1] || req.socket.remoteAddress || "unknown").trim();
}

function ipLimited(ip) {
  const now = Date.now();
  let h = ipHits.get(ip);
  if (!h || now - h.start > 10 * 60 * 1000) { h = { start: now, count: 0 }; ipHits.set(ip, h); }
  h.count++;
  return h.count > C.PAIR_PER_IP;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of ipHits) if (now - v.start > 10 * 60 * 1000) ipHits.delete(k);
}, 60000).unref();

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function handle(req, res) {
  const url = (req.url || "").split("?")[0];

  if (req.method === "GET" && url === "/avatar") {
    getAvatar()
      .then((a) => {
        res.writeHead(200, {
          "Content-Type": a.type,
          "Cache-Control": "public, max-age=21600",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(a.buf);
      })
      .catch((e) => {
        log("avatar failed:", e.message);
        res.writeHead(404);
        res.end();
      });
    return true;
  }

  if (req.method === "GET" && (url === "/" || url === "/pair")) {
    send(res, 200, page(), "text/html; charset=utf-8");
    return true;
  }

  if (req.method === "POST" && url === "/api/pair") {
    (async () => {
      let data = {};
      try { data = JSON.parse((await readBody(req)) || "{}"); } catch (_) {}

      let number = digits(data.number);
      const type = ["code", "alt", "qr"].includes(data.type) ? data.type : "code";

      if (number.startsWith("0")) number = number.substring(1);
      if (number.length === 9) number = "254" + number;

      if (isCodeType(type) && (number.length < 8 || number.length > 15))
        return send(res, 400, { error: "Enter a valid number with country code." });

      if (ipLimited(clientIp(req)))
        return send(res, 429, { error: "Too many attempts. Wait a few minutes." });

      const active = [...jobs.values()].filter((j) => !j.done);
      if (active.length >= C.PAIR_MAX_ACTIVE)
        return send(res, 503, { error: "Server is busy. Try again in a minute." });

      try {
        const job = await createJob(number, type);
        send(res, 200, { id: job.id, code: job.code || null });
      } catch (e) {
        log("create failed:", e.message);
        send(res, 500, { error: "Could not generate code. Try again." });
      }
    })();
    return true;
  }

  if (req.method === "GET" && url === "/api/status") {
    const id = new URL(req.url, "http://x").searchParams.get("id") || "";
    const job = jobs.get(id);
    if (!job) return send(res, 404, { state: "failed", message: "Unknown or expired request." }), true;
    send(res, 200, { state: job.state, message: job.message, session: job.session || undefined, qr: job.qr || undefined });
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Profile picture. Served from this server at /avatar so the browser never
// hotlinks the image host (hotlink rules and the page CSP can't break it).
// Set C.PROFILE_IMG in config.js to change the picture.
// ---------------------------------------------------------------------------
const DEFAULT_AVATAR = "https://u.pone.rs/hjbllvpk.jpeg";
const DEFAULT_REPO = "https://github.com/RICHARD7617/HIS-EXCELLENCY-XMD";
let avatarCache = null;

async function getAvatar() {
  if (avatarCache && Date.now() - avatarCache.at < 6 * 60 * 60 * 1000) return avatarCache;
  const r = await fetch(C.PROFILE_IMG || DEFAULT_AVATAR, { redirect: "follow", signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error("avatar http " + r.status);
  const type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) throw new Error("avatar is not a supported image");
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new Error("avatar too large");
  avatarCache = { buf, type, at: Date.now() };
  return avatarCache;
}

function page() {
  const name = esc(C.BOT_NAME || "Bot");
  const initials = esc(
    String(C.BOT_NAME || "B").split(/\s+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase()
  );
  const repo = String(C.REPO_URL || DEFAULT_REPO).replace(/\/+$/, "");
  const repoE = esc(repo);
  const zipE = esc(C.REPO_ZIP || repo + "/archive/refs/heads/main.zip");
  const channel = C.CHANNEL_URL ? `<a class="btn ghost" href="${esc(C.CHANNEL_URL)}" target="_blank" rel="noopener">Join channel</a>` : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#141a3d">
<title>${name} · Link your WhatsApp</title>
<link rel="icon" href="/avatar">
<style>
  :root{
    --bg:#141a3d;--bg2:#0f1330;--ink:#f1f3ff;--mute:#a7addb;
    --acc:#8b7bff;--acc2:#4de3c1;--ok:#4de3c1;--warn:#ffc46b;--bad:#ff7a8a;
    --line:rgba(255,255,255,.14);--glass:rgba(255,255,255,.07);
    --sans:"Avenir Next","Segoe UI Variable Display","Segoe UI",system-ui,-apple-system,Roboto,sans-serif;
    --mono:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace;
  }
  *{box-sizing:border-box}
  html{scroll-behavior:smooth}
  body{
    margin:0;color:var(--ink);font-family:var(--sans);line-height:1.5;overflow-x:hidden;
    background:
      radial-gradient(900px 520px at 12% 8%,rgba(139,123,255,.38),transparent 60%),
      radial-gradient(760px 520px at 92% 78%,rgba(77,227,193,.16),transparent 60%),
      linear-gradient(180deg,var(--bg),var(--bg2));
    background-attachment:fixed;
    --dur:5.5s;--ringc:var(--acc);
  }
  body[data-state=waiting]{--dur:1.9s;--ringc:var(--acc2)}
  body[data-state=linked]{--ringc:var(--ok)}
  body[data-state=failed]{--ringc:var(--bad)}
  a{color:inherit}
  :focus-visible{outline:3px solid var(--warn);outline-offset:2px;border-radius:8px}

  .wrap{max-width:1080px;margin:0 auto;padding:48px 20px 24px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,440px);gap:56px;align-items:center;min-height:100vh}
  @media(max-width:860px){.wrap{grid-template-columns:1fr;gap:28px;padding-top:32px;min-height:0}}

  /* ---------- identity: the avatar is the focal point ---------- */
  .hero{animation:rise .8s cubic-bezier(.2,.8,.2,1) both}
  @keyframes rise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
  .avatar-wrap{position:relative;width:176px;height:176px;display:grid;place-items:center;margin-bottom:22px}
  .avatar{position:relative;z-index:2;width:128px;height:128px;border-radius:50%;overflow:hidden;display:grid;place-items:center;
    font-size:2.4rem;font-weight:800;background:linear-gradient(135deg,var(--acc),#5b6cff);border:3px solid rgba(255,255,255,.9);
    box-shadow:0 14px 40px rgba(0,0,0,.45)}
  .avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
  .ring{position:absolute;inset:24px;border-radius:50%;border:2px solid var(--ringc);opacity:0;animation:radiate var(--dur) ease-out infinite;transition:border-color .4s}
  .r2{animation-delay:calc(var(--dur) / 3)}
  .r3{animation-delay:calc(var(--dur) * 2 / 3)}
  @keyframes radiate{0%{transform:scale(.92);opacity:.65}100%{transform:scale(1.75);opacity:0}}
  body[data-state=linked] .ring{animation:none;opacity:0}
  body[data-state=linked] .r1{opacity:1;transform:scale(1.14);border-width:4px;animation:lock .6s cubic-bezier(.2,1.6,.4,1) both}
  @keyframes lock{from{transform:scale(1.9);opacity:0}to{transform:scale(1.14);opacity:1}}
  body[data-state=failed] .ring{animation:none}
  body[data-state=failed] .r1{opacity:.9;transform:scale(1.14);animation:shake .45s both}
  @keyframes shake{20%,60%{transform:scale(1.14) translateX(-6px)}40%,80%{transform:scale(1.14) translateX(6px)}}
  .badge{position:absolute;z-index:3;right:20px;bottom:20px;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;
    background:var(--ok);color:#06241b;font-weight:900;transform:scale(0);transition:transform .35s cubic-bezier(.2,1.8,.4,1)}
  body[data-state=linked] .badge{transform:scale(1)}

  h1{margin:0 0 10px;font-size:clamp(2.1rem,5.4vw,3.5rem);line-height:1.04;letter-spacing:-.035em;font-weight:800}
  .lede{margin:0 0 20px;color:var(--mute);font-size:1.1rem;max-width:34ch}
  .live{display:inline-flex;align-items:center;gap:9px;margin-bottom:22px;color:var(--mute);font-size:.92rem}
  .live i{width:9px;height:9px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 0 rgba(77,227,193,.6);animation:ping 2.2s infinite}
  @keyframes ping{70%{box-shadow:0 0 0 10px rgba(77,227,193,0)}100%{box-shadow:0 0 0 0 rgba(77,227,193,0)}}
  .actions{display:flex;flex-wrap:wrap;gap:10px}

  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:13px 20px;border-radius:12px;border:1px solid transparent;
    font-family:inherit;font-size:1rem;font-weight:700;text-decoration:none;cursor:pointer;color:#fff;transition:transform .15s,filter .15s,background .2s}
  .btn:hover{transform:translateY(-2px);filter:brightness(1.1)}
  .btn:active{transform:translateY(0) scale(.98)}
  .primary{background:linear-gradient(135deg,var(--acc),#6b7bff);box-shadow:0 10px 28px rgba(107,123,255,.4)}
  .ghost{background:var(--glass);border-color:var(--line)}
  .btn:disabled{opacity:.55;cursor:not-allowed;transform:none;filter:none}
  .btn.loading{pointer-events:none;color:transparent;position:relative}
  .btn.loading::after{content:'';position:absolute;width:20px;height:20px;border-radius:50%;border:3px solid rgba(255,255,255,.35);border-top-color:#fff;animation:spin .7s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}
  .block{width:100%}

  /* ---------- pairing panel ---------- */
  .panel{animation:rise .8s .15s cubic-bezier(.2,.8,.2,1) both;background:var(--glass);border:1px solid var(--line);border-radius:24px;padding:26px 22px;
    backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:0 30px 70px rgba(5,8,30,.5)}
  .panel h2{margin:0 0 16px;font-size:1.35rem;letter-spacing:-.02em}

  .steps{list-style:none;display:flex;margin:0 0 18px;padding:0;gap:6px}
  .steps li{flex:1;display:flex;flex-direction:column;gap:6px;font-size:.8rem;color:var(--mute)}
  .steps li::before{content:'';height:4px;border-radius:4px;background:rgba(255,255,255,.14);transition:background .4s}
  .steps li.on{color:var(--ink)} .steps li.on::before{background:linear-gradient(90deg,var(--acc),var(--acc2))}
  .steps li.done{color:var(--ink)} .steps li.done::before{background:var(--ok)}

  .tabs{position:relative;display:grid;grid-template-columns:repeat(3,1fr);padding:5px;border:1px solid var(--line);border-radius:14px;background:rgba(0,0,0,.2);margin-bottom:18px;--i:0}
  .tabs button{position:relative;z-index:1;background:none;border:0;color:var(--mute);padding:11px 6px;font-family:inherit;font-weight:700;font-size:.92rem;cursor:pointer;border-radius:10px;transition:color .2s}
  .tabs button[aria-selected=true]{color:#fff}
  .thumb{position:absolute;top:5px;bottom:5px;left:5px;width:calc((100% - 10px) / 3);border-radius:10px;background:linear-gradient(135deg,var(--acc),#6b7bff);
    transform:translateX(calc(var(--i) * 100%));transition:transform .3s cubic-bezier(.3,1.4,.5,1)}

  label{display:block;margin-bottom:7px;color:var(--mute);font-size:.9rem}
  input{width:100%;margin:0 0 6px;padding:15px 16px;border-radius:12px;border:1px solid var(--line);background:rgba(0,0,0,.25);color:var(--ink);
    font-family:var(--mono);font-size:1.1rem;letter-spacing:.04em;transition:border-color .2s,box-shadow .2s}
  input::placeholder{color:rgba(167,173,219,.55)}
  input:focus{outline:0;border-color:var(--acc);box-shadow:0 0 0 4px rgba(139,123,255,.25)}
  .hint{margin:0 0 16px;color:var(--mute);font-size:.82rem}
  .qr-note{margin:0 0 16px;color:var(--mute)}

  #msg{min-height:22px;margin-top:14px;font-size:.95rem;font-weight:600}
  .ok{color:var(--ok)} .bad{color:var(--bad)}

  #box{display:none;margin-top:18px;padding-top:18px;border-top:1px solid var(--line)}
  .code{display:flex;justify-content:center;gap:6px;padding:18px 10px;border-radius:16px;background:rgba(0,0,0,.28);border:2px dashed var(--acc2);
    font-family:var(--mono);font-weight:800;font-size:clamp(1.7rem,7.5vw,2.5rem);color:var(--acc2);cursor:pointer;user-select:all}
  .code .ch{display:inline-block;animation:pop .45s cubic-bezier(.2,1.6,.4,1) both}
  .code .sep{opacity:.5;padding:0 4px}
  @keyframes pop{from{opacity:0;transform:translateY(14px) scale(.6)}to{opacity:1;transform:none}}
  .qrframe{position:relative;width:min(260px,100%);margin:0 auto;padding:10px;border-radius:18px;background:#fff;overflow:hidden;min-height:260px;display:grid;place-items:center;color:#333}
  .qrframe img{display:block;width:100%;height:auto;border-radius:8px}
  .scan{position:absolute;left:0;right:0;top:0;height:3px;background:linear-gradient(90deg,transparent,var(--acc),transparent);box-shadow:0 0 16px var(--acc);animation:scan 2.4s ease-in-out infinite alternate}
  @keyframes scan{from{top:4%}to{top:94%}}

  .timer{display:flex;align-items:center;justify-content:center;gap:10px;margin:16px 0 4px;color:var(--mute);font-size:.9rem}
  .timer svg{width:34px;height:34px;transform:rotate(-90deg)}
  .timer circle{fill:none;stroke-width:3.5}
  .timer .track{stroke:rgba(255,255,255,.16)}
  .timer .prog{stroke:var(--acc2);stroke-linecap:round;stroke-dasharray:106.81;stroke-dashoffset:0;transition:stroke .4s}
  .timer .prog.low{stroke:var(--warn)}

  ol.how{margin:14px 0 0;padding:14px 16px 14px 36px;border-radius:14px;background:rgba(0,0,0,.2);color:var(--mute);font-size:.9rem;line-height:1.8}
  ol.how b{color:var(--ink)}
  .copyrow{display:flex;gap:10px;margin-top:12px}
  .copyrow .btn{flex:1;padding:11px 14px;font-size:.92rem}

  #done{display:none;text-align:center;padding:6px 0 0}
  #done h3{margin:0 0 6px;font-size:1.3rem}
  #done p{margin:0;color:var(--mute)}
  textarea{display:none;width:100%;height:100px;margin-top:14px;background:rgba(0,0,0,.28);color:var(--ink);border:1px solid var(--line);border-radius:12px;padding:12px;font-family:var(--mono);font-size:.78rem;resize:vertical}
  #sessbtns{display:none}
  .fine{margin:16px 0 0;color:var(--mute);font-size:.8rem}

  /* ---------- deploy + faq ---------- */
  .more{max-width:1080px;margin:0 auto;padding:40px 20px 24px}
  .more h2{margin:0 0 8px;font-size:clamp(1.6rem,3.6vw,2.3rem);letter-spacing:-.03em}
  .more>p{margin:0 0 22px;color:var(--mute);max-width:60ch}
  .where{list-style:none;margin:0 0 18px;padding:0;border-top:1px solid var(--line)}
  .where a{display:grid;grid-template-columns:150px 1fr auto;gap:16px;align-items:center;padding:18px 6px;border-bottom:1px solid var(--line);text-decoration:none;transition:background .2s,padding .2s}
  .where a:hover{background:var(--glass);padding-left:16px}
  .where strong{font-size:1.1rem}
  .where span{color:var(--mute);font-size:.94rem}
  .where em{font-style:normal;color:var(--acc2);font-weight:700}
  @media(max-width:640px){.where a{grid-template-columns:1fr auto}.where span{grid-column:1/-1;grid-row:2}}
  details{border-bottom:1px solid var(--line);padding:16px 4px}
  summary{cursor:pointer;font-weight:700;font-size:1.02rem;list-style:none;display:flex;justify-content:space-between;gap:12px}
  summary::-webkit-details-marker{display:none}
  summary::after{content:'+';font-size:1.4rem;line-height:1;color:var(--acc2);transition:transform .25s}
  details[open] summary::after{transform:rotate(45deg)}
  details p,details ol{margin:12px 0 0;color:var(--mute);max-width:68ch}
  details ol{padding-left:22px;line-height:1.8}
  code{font-family:var(--mono);background:rgba(0,0,0,.3);padding:2px 6px;border-radius:6px;font-size:.88em;color:var(--ink)}
  footer{max-width:1080px;margin:0 auto;padding:28px 20px 48px;color:var(--mute);font-size:.85rem}

  /* ---------- toasts + confetti ---------- */
  #toasts{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;z-index:50;width:max-content;max-width:92vw}
  .toast{padding:12px 18px;border-radius:12px;background:#222a5c;border:1px solid var(--line);font-weight:600;box-shadow:0 12px 30px rgba(0,0,0,.4);animation:toastin .3s cubic-bezier(.2,1.4,.4,1) both}
  .toast.bad{background:#5c2233}
  .toast.out{opacity:0;transform:translateY(8px);transition:.3s}
  @keyframes toastin{from{opacity:0;transform:translateY(14px) scale(.95)}}
  .confetti{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:60}

  @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}html{scroll-behavior:auto}}
</style>
</head>
<body data-state="idle">

<main class="wrap">
  <section class="hero">
    <div class="avatar-wrap">
      <span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>
      <div class="avatar">${initials}<img src="/avatar" alt="${name} profile picture" onerror="this.remove()"></div>
      <span class="badge" aria-hidden="true">✓</span>
    </div>
    <h1>${name}</h1>
    <p class="lede">Link your WhatsApp and get the Session ID you need to deploy this bot.</p>
    <div class="live"><i></i>Pairing server online</div>
    <div class="actions">
      <a class="btn primary" href="${zipE}" download>Download ZIP</a>
      <a class="btn ghost" href="#deploy">Where to deploy</a>
      <a class="btn ghost" href="${repoE}" target="_blank" rel="noopener">GitHub</a>
      ${channel}
    </div>
  </section>

  <section class="panel" aria-labelledby="ptitle">
    <h2 id="ptitle">Link your WhatsApp</h2>

    <ol class="steps" id="steps">
      <li class="on">Enter number</li>
      <li>Enter code on phone</li>
      <li>Get Session ID</li>
    </ol>

    <div class="tabs" id="tabs" role="tablist">
      <span class="thumb"></span>
      <button role="tab" aria-selected="true" data-t="code" type="button">Pairing code</button>
      <button role="tab" aria-selected="false" data-t="alt" type="button">Alt code</button>
      <button role="tab" aria-selected="false" data-t="qr" type="button">QR code</button>
    </div>

    <div id="form-code">
      <label for="num">WhatsApp number with country code</label>
      <input id="num" type="tel" inputmode="numeric" placeholder="254712345678" autocomplete="off">
      <p class="hint">Digits only, no + or spaces.</p>
      <button class="btn primary block" id="go-code" type="button">Get pairing code</button>
    </div>

    <div id="form-alt" style="display:none">
      <label for="num-alt">WhatsApp number with country code</label>
      <input id="num-alt" type="tel" inputmode="numeric" placeholder="254712345678" autocomplete="off">
      <p class="hint">Use this if the first code did not work. It makes a fresh code.</p>
      <button class="btn primary block" id="go-alt" type="button">Get alt code</button>
    </div>

    <div id="form-qr" style="display:none">
      <p class="qr-note">Show a QR code, then scan it from WhatsApp on your phone.</p>
      <button class="btn primary block" id="go-qr" type="button">Show QR code</button>
    </div>

    <div id="msg" role="status" aria-live="polite"></div>

    <div id="box">
      <div id="codeWrap">
        <div id="code-display" class="code" title="Tap to copy"></div>
        <div class="copyrow"><button class="btn ghost" id="copy-code" type="button">Copy code</button></div>
      </div>
      <div id="qr-display" style="display:none">
        <div class="qrframe"><span id="qr-wait">Preparing QR code...</span><img id="qr-img" alt="WhatsApp link QR code" style="display:none"><i class="scan"></i></div>
      </div>
      <div class="timer" id="timerbox">
        <svg viewBox="0 0 40 40" aria-hidden="true"><circle class="track" cx="20" cy="20" r="17"/><circle class="prog" id="ring" cx="20" cy="20" r="17"/></svg>
        <span id="timer-text">1:00</span>
      </div>
      <ol class="how" id="how">
        <li>Open <b>WhatsApp</b> on your phone</li>
        <li>Go to <b>Settings &gt; Linked devices &gt; Link a device</b></li>
        <li id="how-3">Tap <b>Link with phone number instead</b></li>
        <li id="how-4">Type the code above</li>
      </ol>
    </div>

    <div id="done">
      <h3>You're linked</h3>
      <p id="done-text">Your Session ID was sent to your WhatsApp.</p>
      <textarea id="sess" readonly></textarea>
      <div class="copyrow" id="sessbtns">
        <button class="btn ghost" id="copy-sess" type="button">Copy Session ID</button>
        <button class="btn ghost" id="dl-sess" type="button">Save as file</button>
      </div>
      <p class="fine">Next: deploy the bot and set this as <code>SESSION_ID</code>.</p>
    </div>

    <p class="fine">Codes last 60 seconds. Your Session ID gives full access to your WhatsApp, so keep it private.</p>
  </section>
</main>

<section class="more" id="deploy">
  <h2>Where to deploy</h2>
  <p>Get your Session ID above first. Then pick a host, add it as the <code>SESSION_ID</code> variable and start the bot.</p>
  <ul class="where">
    <li><a href="https://render.com" target="_blank" rel="noopener"><strong>Render</strong><span>Create a Web Service from your GitHub copy. Build <code>npm install</code>, start <code>npm start</code>. Free instances sleep when idle.</span><em>Open</em></a></li>
    <li><a href="https://railway.app" target="_blank" rel="noopener"><strong>Railway</strong><span>Deploy from GitHub, add variables, and it builds on its own. Easy to add a database.</span><em>Open</em></a></li>
    <li><a href="https://www.koyeb.com" target="_blank" rel="noopener"><strong>Koyeb</strong><span>Git-based deploys with a simple dashboard. Set the run command to <code>npm start</code>.</span><em>Open</em></a></li>
    <li><a href="https://www.heroku.com" target="_blank" rel="noopener"><strong>Heroku</strong><span>Connect the repo, add config vars, deploy the main branch.</span><em>Open</em></a></li>
    <li><a href="https://f-droid.org/packages/com.termux/" target="_blank" rel="noopener"><strong>Termux or a VPS</strong><span>Run it on your phone or any Ubuntu server with Node.js 18+ and keep it alive with <code>pm2</code>.</span><em>Open</em></a></li>
  </ul>

  <details>
    <summary>Deploy in five steps</summary>
    <ol>
      <li>Download the ZIP above, or fork the repo on GitHub.</li>
      <li>Upload it to your own GitHub account if your host deploys from GitHub.</li>
      <li>Create a new service on your host and connect that repo.</li>
      <li>Add <code>SESSION_ID</code> (from this page) and any other variables listed in the repo README.</li>
      <li>Deploy, then open the logs. When you see the bot connect, send <code>.test</code> from WhatsApp.</li>
    </ol>
  </details>
</section>

<section class="more">
  <h2>Questions</h2>
  <details>
    <summary>The code says invalid or expired</summary>
    <p>Type it within 60 seconds of getting it. Remove old linked devices from WhatsApp first, then try the Alt code tab for a fresh one. Wait a few minutes between tries so WhatsApp does not throttle you.</p>
  </details>
  <details>
    <summary>Where does my Session ID go?</summary>
    <p>It is sent to your own WhatsApp chat. This page does not save it permanently, and the temporary pairing files are deleted when pairing ends. Anyone who has your Session ID can control your account, so never post it.</p>
  </details>
  <details>
    <summary>Can I get banned?</summary>
    <p>Bots use an unofficial connection, so there is always some risk. Use a spare number, and keep automatic actions like status reactions to a minimum.</p>
  </details>
  <details>
    <summary>Which tab should I use?</summary>
    <p>Pairing code is the fastest on a phone. Use the QR code if you are on a computer and can scan with your phone. Alt code is the same as pairing code with a fresh request.</p>
  </details>
</section>

<footer>${name} pairing tool. Not affiliated with WhatsApp or Meta.</footer>

<div id="toasts" aria-live="polite"></div>

<script>
var poller = null, ticker = null, endAt = 0, totalSec = 60, lastQr = '';
var order = ['code', 'alt', 'qr'];
var currentTab = 'code';
var CIRC = 106.81;

function $(i) { return document.getElementById(i); }
function setMsg(t, bad) { var m = $('msg'); m.textContent = t || ''; m.className = bad ? 'bad' : 'ok'; }

function setState(s) {
  document.body.setAttribute('data-state', s);
  var idx = (s === 'waiting') ? 2 : (s === 'linked') ? 4 : 1;
  var li = document.querySelectorAll('#steps li');
  for (var i = 0; i < li.length; i++) {
    li[i].className = (i + 1 < idx) ? 'done' : (i + 1 === idx ? 'on' : '');
  }
}

function toast(t, bad) {
  var el = document.createElement('div');
  el.className = 'toast' + (bad ? ' bad' : '');
  el.textContent = t;
  $('toasts').appendChild(el);
  setTimeout(function () {
    el.classList.add('out');
    setTimeout(function () { el.remove(); }, 320);
  }, 2600);
}

function copyText(t) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t);
  return new Promise(function (res, rej) {
    var ta = document.createElement('textarea');
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    ok ? res() : rej();
  });
}

function stopAll() {
  clearInterval(poller); clearInterval(ticker);
}

function resetUI() {
  stopAll();
  $('box').style.display = 'none';
  $('done').style.display = 'none';
  $('sess').style.display = 'none';
  $('sessbtns').style.display = 'none';
  $('ring').classList.remove('low');
  $('timerbox').style.display = 'flex';
  setMsg('', false);
  setState('idle');
  ['code', 'alt', 'qr'].forEach(function (t) { $('go-' + t).classList.remove('loading'); $('go-' + t).disabled = false; });
}

function switchTab(type) {
  currentTab = type;
  resetUI();
  var btns = document.querySelectorAll('#tabs button');
  for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-selected', btns[i].getAttribute('data-t') === type ? 'true' : 'false');
  $('tabs').style.setProperty('--i', String(order.indexOf(type)));
  $('form-code').style.display = type === 'code' ? 'block' : 'none';
  $('form-alt').style.display = type === 'alt' ? 'block' : 'none';
  $('form-qr').style.display = type === 'qr' ? 'block' : 'none';
}

function renderCode(code) {
  var el = $('code-display');
  el.textContent = '';
  for (var i = 0; i < code.length; i++) {
    var ch = code.charAt(i);
    var s = document.createElement('span');
    s.className = ch === '-' ? 'sep' : 'ch';
    s.textContent = ch;
    s.style.animationDelay = (i * 60) + 'ms';
    el.appendChild(s);
  }
}

function showBox(type, code) {
  $('box').style.display = 'block';
  var isQr = type === 'qr';
  $('codeWrap').style.display = isQr ? 'none' : 'block';
  $('qr-display').style.display = isQr ? 'block' : 'none';
  $('how-3').innerHTML = isQr ? 'Tap <b>Link a device</b> and point the camera at the QR code' : 'Tap <b>Link with phone number instead</b>';
  $('how-4').style.display = isQr ? 'none' : 'list-item';
  $('qr-img').style.display = 'none';
  $('qr-wait').style.display = 'block';
  lastQr = '';
  if (!isQr && code) {
    renderCode(code);
    copyText(code).then(function () { toast('Code copied'); }).catch(function () {});
  }
}

function startCountdown(sec) {
  totalSec = sec; endAt = Date.now() + sec * 1000;
  $('ring').classList.remove('low');
  clearInterval(ticker);
  ticker = setInterval(updateTimer, 250);
  updateTimer();
}

function updateTimer() {
  var left = Math.max(0, (endAt - Date.now()) / 1000);
  $('ring').style.strokeDashoffset = String(CIRC * (1 - left / totalSec));
  var s = Math.ceil(left);
  $('timer-text').textContent = left > 0 ? 'Expires in ' + Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2) : 'Finishing up...';
  if (left <= 10) $('ring').classList.add('low');
}

function startPair(type, num) {
  var btn = $('go-' + type);
  resetUI();
  btn.disabled = true; btn.classList.add('loading');
  setMsg('Connecting to WhatsApp...', false);

  fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ number: num, type: type }) })
    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (x) {
      if (!x.ok) throw new Error(x.d.error || 'Request failed');
      btn.classList.remove('loading');
      setState('waiting');
      setMsg(type === 'qr' ? 'Scan the QR code with your phone.' : 'Enter this code in WhatsApp.', false);
      showBox(type, x.d.code);
      startCountdown(60);
      poll(x.d.id, type, btn);
    })
    .catch(function (e) {
      btn.disabled = false; btn.classList.remove('loading');
      setState('failed');
      setMsg(e.message, true);
      toast(e.message, true);
    });
}

function poll(id, type, btn) {
  clearInterval(poller);
  poller = setInterval(function () {
    fetch('/api/status?id=' + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.state === 'linked') {
          stopAll();
          btn.disabled = false;
          onLinked(d);
        } else if (d.state === 'failed') {
          stopAll();
          btn.disabled = false;
          $('box').style.display = 'none';
          setState('failed');
          setMsg(d.message || 'Failed. Try again.', true);
          toast(d.message || 'Failed. Try again.', true);
        } else if (type === 'qr' && d.qr && d.qr !== lastQr) {
          lastQr = d.qr;
          $('qr-img').src = 'https://api.qrserver.com/v1/create-qr-code/?size=260x260&margin=0&data=' + encodeURIComponent(d.qr);
          $('qr-img').style.display = 'block';
          $('qr-wait').style.display = 'none';
        }
      })
      .catch(function () {});
  }, 2000);
}

function onLinked(d) {
  setState('linked');
  setMsg('', false);
  $('box').style.display = 'none';
  $('done').style.display = 'block';
  $('done-text').textContent = d.message || 'Your Session ID was sent to your WhatsApp.';
  if (d.session) {
    $('sess').value = d.session;
    $('sess').style.display = 'block';
    $('sessbtns').style.display = 'flex';
  }
  toast('Linked');
  confetti();
}

function downloadSession() {
  var b = new Blob([$('sess').value], { type: 'text/plain' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(b);
  a.download = 'session-id.txt';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
}

function confetti() {
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var c = document.createElement('canvas');
  c.className = 'confetti';
  document.body.appendChild(c);
  var x = c.getContext('2d');
  var W = c.width = window.innerWidth, H = c.height = window.innerHeight;
  var cols = ['#8b7bff', '#4de3c1', '#ffc46b', '#ff7a8a', '#ffffff'];
  var P = [];
  for (var i = 0; i < 140; i++) {
    P.push({ x: W / 2 + (Math.random() - 0.5) * 140, y: H * 0.38, vx: (Math.random() - 0.5) * 13, vy: -Math.random() * 11 - 3,
      s: 5 + Math.random() * 5, c: cols[i % cols.length], r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4 });
  }
  var t0 = performance.now();
  function frame(t) {
    var dt = t - t0;
    x.clearRect(0, 0, W, H);
    for (var k = 0; k < P.length; k++) {
      var p = P[k];
      p.vy += 0.28; p.x += p.vx; p.y += p.vy; p.r += p.vr; p.vx *= 0.992;
      x.save(); x.translate(p.x, p.y); x.rotate(p.r);
      x.fillStyle = p.c; x.globalAlpha = Math.max(0, 1 - dt / 3200);
      x.fillRect(-p.s / 2, -p.s / 2, p.s, p.s * 0.6);
      x.restore();
    }
    if (dt < 3200) requestAnimationFrame(frame); else c.remove();
  }
  requestAnimationFrame(frame);
}

function readNum(id) {
  var n = $(id).value.replace(/\\D/g, '');
  if (n.length < 7) { setMsg('Enter a valid number with country code.', true); $(id).focus(); return null; }
  return n;
}

(function init() {
  var btns = document.querySelectorAll('#tabs button');
  for (var i = 0; i < btns.length; i++) {
    btns[i].addEventListener('click', function () { switchTab(this.getAttribute('data-t')); });
  }
  $('go-code').onclick = function () { var n = readNum('num'); if (n) startPair('code', n); };
  $('go-alt').onclick = function () { var n = readNum('num-alt'); if (n) startPair('alt', n); };
  $('go-qr').onclick = function () { startPair('qr', ''); };
  $('num').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('go-code').click(); });
  $('num-alt').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('go-alt').click(); });
  $('code-display').onclick = $('copy-code').onclick = function () {
    var t = $('code-display').textContent;
    if (!t) return;
    copyText(t).then(function () { toast('Code copied'); }).catch(function () { toast('Copy failed. Select the code and copy it.', true); });
  };
  $('copy-sess').onclick = function () {
    copyText($('sess').value).then(function () { toast('Session ID copied'); }).catch(function () { toast('Copy failed', true); });
  };
  $('dl-sess').onclick = downloadSession;
})();
</script>
</body>
</html>`;
}

log("pairing site v2 loaded (new design, 405 messages)");

module.exports = { handle, decodeSession };
