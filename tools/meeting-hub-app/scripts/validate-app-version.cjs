const fs = require('node:fs');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const appManifest = JSON.parse(fs.readFileSync(path.join(appRoot, 'app.json'), 'utf8'));
const indexHtml = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
const expectedName = `Even Brain ${packageJson.version}`;

const errors = [];
if (appManifest.version !== packageJson.version) {
  errors.push(`app.json version ${appManifest.version} differs from package.json ${packageJson.version}`);
}
if (appManifest.name !== expectedName) {
  errors.push(`app.json name must be "${expectedName}"`);
}
if (!indexHtml.includes(`<title>${expectedName}</title>`)) {
  errors.push(`index.html title must be "${expectedName}"`);
}

if (errors.length > 0) {
  console.error(`Even Brain version validation failed:\n- ${errors.join('\n- ')}`);
  process.exit(1);
}

// The HTTP provider reports the app version in its G2 context. Nothing branches
// on it, so a mismatch is not a build failure — but it silently drifted to
// 0.9.9 across a dozen releases because nothing ever mentioned it. The provider
// is a frozen file: this reports, it does not edit.
const providerFile = path.resolve(appRoot, '..', 'g2_static_provider.js');
try {
  const providerVersion = (fs.readFileSync(providerFile, 'utf8').match(/appVersion:\s*"([^"]+)"/) || [])[1];
  if (providerVersion && providerVersion !== packageJson.version) {
    console.warn(`WARNING: tools/g2_static_provider.js reports appVersion "${providerVersion}" but this build is ${packageJson.version}. Sync it (the field is display-only) or accept the drift deliberately.`);
  }
} catch {
  // The provider is optional for a mobile-only build.
}

console.log(`${expectedName}: manifest, package and title are synchronized.`);
