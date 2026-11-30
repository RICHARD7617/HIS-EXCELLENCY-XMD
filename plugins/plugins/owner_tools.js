"use strict";

// plugins/misc.js
const os = require("os");

async function reply(sock, message, from, text) {
  return sock.sendMessage(from, { text }, { quoted: message });
}

const commands = {
  // .server — system stats
  async server(sock, message, args, ctx) {
    const total = Math.round(os.totalmem() / 1024 / 1024);
    const free = Math.round(os.freemem() / 1024 / 1024);
    const used = total - free;
    const text =
      `🖥 *SERVER STATS*\n\n` +
      `▸ Platform: ${os.platform()} (${os.arch()})\n` +
      `▸ CPU cores: ${os.cpus().length}\n` +
      `▸ RAM: ${used}MB / ${total}MB used\n` +
      `▸ Uptime: ${ctx.runtime()}\n` +
      `▸ Node: ${process.version}`;
    await reply(sock, message, ctx.from, text);
  },

  // .calc 2+2
  async calc(sock, message, args, ctx) {
    const expr = args.join(" ");
    if (!expr) return reply(sock, message, ctx.from, "Usage: .calc 2+2");
    try {
      if (!/^[\d+\-*/().\s%]+$/.test(expr)) {
        return reply(sock, message, ctx.from, "❌ Only numbers and + - * / ( ) allowed.");
      }
      const result = Function(`"use strict"; return (${expr})`)();
      await reply(sock, message, ctx.from, `🧮 ${expr} = *${result}*`);
    } catch {
      await reply(sock, message, ctx.from, "❌ Invalid expression.");
    }
  },

  // .whoami
  async whoami(sock, message, args, ctx) {
    await reply(
      sock,
      message,
      ctx.from,
      `👤 You are: ${ctx.sender.split("@")[0]}\n` +
        `📱 Chat: ${ctx.from.split("@")[0]}\n` +
        `👥 Group: ${ctx.isGroup ? "Yes" : "No"}`
    );
  },

  // .afk
  async afk(sock, message, args, ctx) {
    await reply(sock, message, ctx.from, "😴 You are now AFK.");
  }
};

module.exports = { commands };
