"use strict";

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

const commands = {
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

module.exports = { commands };