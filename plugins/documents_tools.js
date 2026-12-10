"use strict";

const commands = {
  pdf: async (s, m, a, c) => {
    const text = a.join(" ").trim();
    if (!text) return c.reply(`Usage: ${c.prefix}pdf <text to put in a PDF>`);
    if (Buffer.byteLength(text, "utf8") > 12000) return c.reply("❌ Text is too long (maximum 12 KB).");

    try {
      const PDFDocument = require("pdfkit");
      const chunks = [];
      const doc = new PDFDocument({
        margin: 50,
        size: "A4",
        info: { Title: "HIS EXCELLENCY XMD document", Author: "HIS EXCELLENCY XMD" }
      });

      doc.on("data", x => chunks.push(x));
      const done = new Promise((resolve, reject) => {
        doc.on("end", resolve);
        doc.on("error", reject);
      });

      doc.fontSize(12).text(text, { width: 495, align: "left", lineGap: 4 });
      doc.end();
      
      await done;
      
      await s.sendMessage(
        c.from, 
        { 
          document: Buffer.concat(chunks), 
          mimetype: "application/pdf", 
          fileName: "xmd-document.pdf" 
        }, 
        { quoted: m }
      );
    } catch (e) {
      return c.reply(`❌ PDF generation failed: ${e.message}`);
    }
  },

  page: async (s, m, a, c) => {
    const q = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const doc = q?.documentMessage;
    if (!doc) return c.reply(`Reply to a PDF document with ${c.prefix}page.`);
    if (doc.mimetype !== "application/pdf") return c.reply("❌ The quoted document is not a PDF.");

    try {
      const { downloadContentFromMessage } = require("@whiskeysockets/baileys");
      const stream = await downloadContentFromMessage(doc, "document");
      const parts = [];
      let size = 0;
      
      for await (const b of stream) {
        size += b.length;
        if (size > 15 * 1024 * 1024) throw new Error("PDF exceeds 15 MB.");
        parts.push(b);
      }
      
      const raw = Buffer.concat(parts);
      const source = raw.toString("latin1");
      const pages = (source.match(/\/Type\s*\/Page(?!s)\b/g) || []).length;
      if (!pages) throw new Error("Could not determine the page count from this PDF.");
      
      return c.reply(`📄 *PDF DETAILS*\nPages: ${pages}\nFile size: ${(raw.length / 1024).toFixed(1)} KB`);
    } catch (e) {
      return c.reply(`❌ Could not read PDF: ${e.message}`);
    }
  }
};

module.exports = { commands };