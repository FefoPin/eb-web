// Refuses a package whose built code names a network origin the manifest does
// not whitelist (the Sandevistan app's `release:check` does the same).
//
// The Even App blocks undeclared origins at runtime, so a build that calls one
// works in the simulator and fails silently on the phone — the worst kind of
// release bug. Catching it here turns it into a pack error with the origin's
// name. Loopback is allowed: it is the simulator's provider and never leaves
// the device. XML namespace URIs are identifiers, not requests.

const fs = require('node:fs');
const path = require('node:path');

const NON_NETWORK = new Set(['http://www.w3.org', 'https://www.w3.org']);
const LOOPBACK = /^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function originsIn(text) {
  const found = new Set();
  for (const match of String(text).matchAll(/\b(?:https?|wss?):\/\/[A-Za-z0-9.-]+(?::\d+)?/g)) {
    // A trailing dot belongs to the sentence, not the host ("see https://x.dev.").
    found.add(match[0].replace(/\.+$/, ''));
  }
  return found;
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(js|mjs|html|css|json)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

function checkNetworkOrigins({ distDir, manifest }) {
  const whitelist = new Set();
  for (const permission of manifest.permissions || []) {
    if (permission.name === 'network') for (const origin of permission.whitelist || []) whitelist.add(String(origin).replace(/\/+$/, ''));
  }
  const undeclared = new Map();
  for (const file of walk(distDir)) {
    for (const origin of originsIn(fs.readFileSync(file, 'utf8'))) {
      if (whitelist.has(origin) || LOOPBACK.test(origin) || NON_NETWORK.has(origin)) continue;
      if (!undeclared.has(origin)) undeclared.set(origin, path.relative(distDir, file));
    }
  }
  return { ok: undeclared.size === 0, undeclared: [...undeclared].map(([origin, file]) => ({ origin, file })) };
}

module.exports = { checkNetworkOrigins, originsIn };

if (require.main === module) {
  const appRoot = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(appRoot, 'app.json'), 'utf8'));
  const result = checkNetworkOrigins({ distDir: path.join(appRoot, 'dist'), manifest });
  if (!result.ok) {
    for (const item of result.undeclared) console.error(`Undeclared network origin ${item.origin} (in dist/${item.file})`);
    console.error('Add it to app.json permissions[network].whitelist, or remove it from the code.');
    process.exit(1);
  }
  console.log('Network origins: every origin in dist/ is whitelisted in app.json.');
}
