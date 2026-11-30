"use strict";

// plugins/stubs.js
// Placeholder handlers for unimplemented commands that remain in active categories.

function makeStub(label) {
  return async (sock, message, args, ctx) => {
    await sock.sendMessage(
      ctx.from,
      { text: `⚠️ *${label}* is not configured yet.` },
      { quoted: message }
    );
  };
}

const miscStub = makeStub("Misc");
const waStub = makeStub("WhatsApp");

module.exports = {
  // ---- Misc ----
  delcmd: miscStub,
  fancy: miscStub,
  forward: miscStub,
  getcmd: miscStub,
  mention: miscStub,
  mforward: miscStub,
  reboot: miscStub,
  setcmd: miscStub,

  // ---- WhatsApp ----
  caption: waStub,
  cinfo: waStub,
  delete: waStub,
  dlt: waStub,
  poll: waStub,
  scstatus: waStub,
  status: waStub
};
