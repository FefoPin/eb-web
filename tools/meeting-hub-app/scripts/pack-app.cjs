// Packs the Even Hub app under its version number, then refreshes the
// canonical even-brain.ehpk from it.
//
// The versioned copy is required by CLAUDE.md and used to be produced by hand
// after `npm run pack`, which meant an unversioned artifact could reach the
// Even Hub console and nobody could tell which build it was. Doing it here
// makes the name follow package.json automatically.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const version = String(packageJson.version || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`Even Brain pack failed: package.json version "${version}" is not a x.y.z release number.`);
  process.exit(1);
}

// The phone blocks origins the manifest does not declare; fail here instead.
const { checkNetworkOrigins } = require('./check-network-origins.cjs');
const origins = checkNetworkOrigins({ distDir: path.join(appRoot, 'dist'), manifest: JSON.parse(fs.readFileSync(path.join(appRoot, 'app.json'), 'utf8')) });
if (!origins.ok) {
  for (const item of origins.undeclared) console.error(`Even Brain pack failed: undeclared network origin ${item.origin} (dist/${item.file}).`);
  console.error('Add it to app.json permissions[network].whitelist, or remove it from the code.');
  process.exit(1);
}

const versionedName = `even-brain-${version}.ehpk`;
// Resolved to the CLI's own entry point and run with this Node binary: the
// repository path contains spaces, so a shell shim would need quoting.
const cliEntry = require.resolve('@evenrealities/evenhub-cli/main.js', { paths: [appRoot] });
const result = spawnSync(process.execPath, [cliEntry, 'pack', 'app.json', 'dist', '-o', versionedName], { cwd: appRoot, stdio: 'inherit' });
if (result.error) {
  console.error(`Even Brain pack failed: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);

const versionedPath = path.join(appRoot, versionedName);
if (!fs.existsSync(versionedPath)) {
  console.error(`Even Brain pack failed: ${versionedName} was not produced.`);
  process.exit(1);
}
fs.copyFileSync(versionedPath, path.join(appRoot, 'even-brain.ehpk'));
console.log(`Packed ${versionedName} (${fs.statSync(versionedPath).size} bytes); even-brain.ehpk now matches it.`);
