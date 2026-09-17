"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const PROJECT_ROOT = path.resolve(__dirname, "..");

// Code belongs in the checkout; personal notes and generated state belong in
// the user's vault. Keep an existing combined checkout/vault working, while a
// clean code-only install defaults to a directory outside its source tree.
function resolveVaultRoot(options = {}) {
  const env = options.env || process.env;
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
  const homeDirectory = options.homeDirectory || os.homedir();
  const explicit = String(env.G2_KNOWLEDGE_VAULT || "").trim();
  if (explicit) return path.resolve(explicit);

  const configured = String(options.configuredVault || "").trim();
  if (configured) return path.resolve(configured);

  if (fs.existsSync(path.join(projectRoot, "10_Pessoal"))
      && fs.existsSync(path.join(projectRoot, "99_Config"))) return projectRoot;

  // Explicit data-directory isolation must not import a legacy vault pointer
  // from another installation on the same machine.
  if (!env.EVEN_BRAIN_DATA_DIR && env.EVEN_BRAIN_NO_LEGACY !== "1") {
    const pointer = path.join(homeDirectory, ".openclaw", "even-knowledge-vault-path.txt");
    try {
      const legacy = fs.readFileSync(pointer, "utf8").replace(/^\uFEFF/, "").trim();
      if (legacy) return path.resolve(legacy);
    } catch {}
  }
  if (options.dataDirectory || env.EVEN_BRAIN_DATA_DIR) {
    return path.join(path.resolve(options.dataDirectory || env.EVEN_BRAIN_DATA_DIR), "vault");
  }
  return path.join(homeDirectory, "Documents", "EvenKnowledgeVault");
}

function vaultRoot() {
  let service;
  let configuredVault = "";
  try {
    service = require("./config/config_service").getDefaultConfigService();
    configuredVault = service.get("storage.vaultPath", "");
  } catch {}
  return resolveVaultRoot({ configuredVault, dataDirectory: service && service.dataDirectory });
}

function vaultPath(...segments) {
  return path.join(vaultRoot(), ...segments);
}

module.exports = { PROJECT_ROOT, resolveVaultRoot, vaultRoot, vaultPath, dataRoot: vaultRoot };
