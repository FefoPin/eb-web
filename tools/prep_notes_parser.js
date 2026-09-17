const pdfParse = require("pdf-parse");
const mammoth = require("mammoth");

async function extractTextFromBuffer(buffer, filename) {
  const ext = String(filename || "").toLowerCase().split(".").pop();
  if (ext === "txt") {
    return buffer.toString("utf8");
  } else if (ext === "pdf") {
    try {
      const data = await pdfParse(buffer);
      return data.text || "";
    } catch (e) {
      throw new Error(`Erro ao processar PDF: ${e.message}`);
    }
  } else if (ext === "docx" || ext === "doc") {
    try {
      const data = await mammoth.extractRawText({ buffer });
      return data.value || "";
    } catch (e) {
      throw new Error(`Erro ao processar arquivo Word: ${e.message}`);
    }
  } else {
    throw new Error(`Formato de arquivo não suportado: .${ext}`);
  }
}

module.exports = {
  extractTextFromBuffer,
};
