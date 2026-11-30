"use strict";

const C = require("../secrets/config");

const commands = {
  setschedule: async (s, m, a, c) => {
    if (!a[0] || !a[1]) return c.reply(`Usage: ${c.prefix}setschedule <YYYY-MM-DDTHH:mm> <reminder text>`);
    const when = new Date(a[0]);
    if (!Number.isFinite(when.getTime())) return c.reply("❌ Invalid date/time. Use ISO local time, e.g. 2026-12-01T09:30.");
    if (when.getTime() < Date.now()) return c.reply("❌ Choose a future date/time.");
    
    const db = c.db();
    if (!db.schedules) db.schedules = {};
    if (!db.schedules[c.sender]) db.schedules[c.sender] = [];
    
    const id = `${Date.now()}`;
    db.schedules[c.sender].push({
      id,
      when: when.toISOString(),
      text: a.slice(1).join(" ").slice(0, 500),
      chat: c.from,
      createdAt: new Date().toISOString()
    });
    c.saveDB(db);
    
    return c.reply(`✅ Reminder saved (ID ${id}).\n${when.toLocaleString("en-GB", { timeZone: C.TIMEZONE || "Africa/Nairobi" })}\n\nNote: this stage stores reminders; automatic delivery is not enabled yet.`);
  },

  getschedule: async (s, m, a, c) => {
    const items = c.db().schedules?.[c.sender] || [];
    return c.reply(items.length 
      ? `📅 *SAVED REMINDERS*\n${items.map((x, i) => `${i + 1}. ${x.when}\n   ${x.text}\n   ID: ${x.id}`).join("\n")}` 
      : "No saved reminders.");
  },

  delschedule: async (s, m, a, c) => {
    const db = c.db();
    if (!db.schedules) db.schedules = {};
    const items = db.schedules[c.sender] || [];
    
    if (!a[0]) return c.reply(`Usage: ${c.prefix}delschedule <ID|all>`);
    if (a[0] === "all") {
      db.schedules[c.sender] = [];
    } else {
      const next = items.filter(x => x.id !== a[0]);
      if (next.length === items.length) return c.reply("Reminder ID not found.");
      db.schedules[c.sender] = next;
    }
    c.saveDB(db);
    return c.reply("✅ Reminder record(s) deleted.");
  }
};

module.exports = { commands };