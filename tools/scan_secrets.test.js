"use strict";

// A scanner that only ever reports "clean" is indistinguishable from a scanner
// that does nothing, and it is trusted to gate publication. These tests prove
// both halves: that it catches a real credential, and that it does not drown
// the signal in the fixtures the suite legitimately contains.
//
// Every "real" value below is high-entropy and invented for this file. None of
// them is or was a working credential.
//
// They are also ASSEMBLED AT RUNTIME rather than written as literals. If they
// were literals this file would trip the scanner it is testing, and the obvious
// escape -- exempting the file by its path -- is exactly the location-based
// reasoning the scanner refuses to use elsewhere ("it is under tests/" must
// never be why something passes). Concatenation keeps the corpus realistic and
// the tree honestly clean, with no special case anywhere.
const A = "7Qn4vZx2LmR9tKdW8sYbHjP3cFgN6aTuEoIzXwQ1";
const B = "9Zq2WvN7kRm4XbTgH5sLpJ8dFcYoAuEi";
// The identity fixtures are assembled for the same reason: written as literals
// they would be personal data sitting in a published repository, which is the
// exact thing the release-mode rules exist to stop.
// Wholly invented. These used to be the real handle and username, split across
// concatenations so a grep would not find them — but a human reading
// `"lipe" + "replay"` reads it as easily as a literal, and this file is
// published. The rules they exercise are generic (any *.workers.dev, any
// C:\Users\<name>), so synthetic values test them exactly as well.
const IDENT = {
  host: "demo-relay.synthetic-account" + ".workers.dev",
  email: "some" + "one@" + "gmail" + ".com",
  userPath: "C:\\Users\\" + "synthetic-user" + "\\vault",
  account: "synthetic-account",
};
const REAL = {
  openai: "sk-" + "proj-" + A,
  anthropic: "sk-" + "ant-api03-" + B + "3QwZx1",
  google: "AIza" + "SyD9Kq2WvN7kRm4XbTgH5sLpJ8dFcYoAuEi",
  aws: "AKIA" + "7QN4VZX2LMR9TKDW",
  github: "ghp_" + B + "3QwZ",
  groq: "gsk_" + B + "3QwZx1",
  slack: "xoxb-" + "9Zq2WvN7kRm4-XbTgH5sLpJ8dFcYoAuEi",
  bare: B,
};

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { scanFile, isPlaceholder } = require("./scan_secrets.js");
const scanner = require("./scan_secrets.js");

function scan(contents, { name = "sample.js", releaseMode = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-scan-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents, "utf8");
  return scanFile(file, dir, { releaseMode });
}

// --- it catches things -------------------------------------------------------

test("a high-entropy provider key is caught", () => {
  for (const [label, value] of Object.entries(REAL)) {
    if (label === "bare") continue;
    const findings = scan(`const k = "${value}";`);
    assert.ok(findings.length > 0, `${label}: a real-shaped key must be caught, got none`);
    assert.equal(findings[0].severity, "critical");
  }
});

test("a private key block is caught", () => {
  // Assembled, for the same reason as REAL above: a literal header here would
  // make this file trip its own scanner.
  const header = `-----BEGIN RSA ${"PRIVATE"} KEY-----`;
  const findings = scan(`${header}\nMIIEowIBAAKCAQEA\n-----END RSA ${"PRIVATE"} KEY-----`);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "private-key");
});

test("a secret assigned to a literal is caught", () => {
  const findings = scan(`const config = { token: "${REAL.bare}" };`);
  assert.ok(findings.some((f) => f.rule === "assigned-secret"));
});

test("the finding never contains the secret itself", () => {
  // This output is read in a terminal and pasted into chats and issues. A
  // scanner that prints the credential it found has leaked it a second time.
  const secret = REAL.openai;
  const findings = scan(`const k = "${secret}";`);
  assert.ok(findings.length > 0);
  for (const finding of findings) {
    const rendered = JSON.stringify(finding);
    assert.ok(!rendered.includes(secret), "the full secret appeared in the finding");
    assert.ok(!rendered.includes(secret.slice(8)), "the secret's tail appeared in the finding");
  }
});

// --- it does not cry wolf ----------------------------------------------------

test("the suite's own synthetic fixtures are not findings", () => {
  // Every one of these is real, current test data from this repository.
  const fixtures = [
    'service.setSecret("ai.openai.api_key", "sk-proj-synthetic-key-for-tests");',
    'fs.writeFileSync(file, "sk-ant-synthetic-anthropic-key");',
    'ANTHROPC_API_KEY: "sk-ant-legacy-misspelled-env",',
    'ANTHROPIC_API_KEY: "sk-ant-corrected-key-value",',
    'OPENAI_API_KEY: "sk-openai-testkey-value-here",',
    'ANTHROPC_API_KEY: "sk-ant-wrong2222222222222222",',
    '{ role: "user", text: "here is my key sk-abcdefghijklmnopqrstuvwxyz use it" },',
    "token: '0123456789abcdef0123456789abcdef',",
  ];
  for (const fixture of fixtures) {
    assert.equal(scan(fixture).length, 0, `false positive on: ${fixture}`);
  }
});

test("reading a secret from the environment is the correct pattern, not a leak", () => {
  const sources = [
    'const token = process.env.EVEN_RELAY_TOKEN;',
    'const apiKey = getenv("OPENAI_API_KEY");',
    'headers: { authorization: `Bearer ${token}` },',
    '$env:EVEN_TOKEN = "..."',
  ];
  for (const source of sources) assert.equal(scan(source).length, 0, `false positive on: ${source}`);
});

test("prose in a note is not an assignment", () => {
  const findings = scan("O token fica guardado no SecretStore, nunca no repositorio.", { name: "note.md" });
  assert.equal(findings.length, 0);
});

// --- release mode is stricter -----------------------------------------------

test("personal hosts and identifiers pass in the working tree and fail in a release", () => {
  const source = `const url = 'wss://${IDENT.host}/v1/meeting/stream';`;
  assert.equal(scan(source).length, 0, "correct in the repository it belongs to");
  const release = scan(source, { releaseMode: true });
  assert.ok(release.some((f) => f.rule === "personal-worker-host"), "must block a release");
});

test("a personal email and a user profile path only fail a release", () => {
  for (const [source, rule] of [
    [`contact: '${IDENT.email}'`, "personal-email"],
    [`const root = "${IDENT.userPath}";`, "windows-user-path"],
  ]) {
    assert.equal(scan(source).length, 0, `working tree should allow: ${source}`);
    assert.ok(scan(source, { releaseMode: true }).some((f) => f.rule === rule), `release should block: ${source}`);
  }
});

test("the documentation placeholder hosts are not findings", () => {
  // The release pipeline rewrites a real worker host to example.workers.dev.
  // A rule that then flags its own sanitised output refuses to publish a tree
  // that is in fact clean — which is how this was found: 17 such findings.
  for (const host of ["example.workers.dev", "demo.workers.dev", "your-account.workers.dev"]) {
    assert.equal(scan(`const url = "https://${host}/v1";`, { releaseMode: true }).length, 0, host);
  }
});

test("a real-looking worker host is still a finding", () => {
  // Assembled, like every other fixture here: written as a literal it would be
  // a real-shaped worker host sitting in a published file, and this suite would
  // fail the very release scan it exists to protect.
  const host = "eb-relay." + "some-account" + ".workers.dev";
  const findings = scan(`const url = "https://${host}/v1";`, { releaseMode: true });
  assert.ok(findings.some((f) => f.rule === "personal-worker-host"));
});

test("an identifier is not excused by sitting next to the word example", () => {
  // Placeholder detection must not apply to identity rules: an account name is
  // still that account however it is labelled, and "example" next to it is not
  // a disguise.
  const findings = scan(`// example: ${IDENT.account}.workers.dev`, { releaseMode: true });
  assert.ok(findings.length > 0);
});

// --- the identifier list lives outside the code ------------------------------

test("no configured identifier appears in the scanner's own published source", (t) => {
  // The exact regression. The denylist used to sit in scan_secrets.js as a
  // literal, so the file published every name it existed to protect — and
  // scanFile() skips itself, so the scanner could never have caught it. This
  // test is the only thing standing in that gap.
  //
  // On a checkout with no list configured there is nothing to assert, which is
  // the honest outcome rather than a false pass.
  const terms = scanner.loadIdentifierTerms();
  if (!terms.length) return t.skip("no identifier list configured in this checkout");
  for (const file of ["scan_secrets.js", "scan_secrets.test.js"]) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    for (const term of terms) {
      assert.ok(
        !new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(source),
        `${file} contains the protected term "${term}" — it must live only in .scan-identifiers.local`,
      );
    }
  }
});

test("a configured term is caught in a release and ignored in the working tree", () => {
  const rules = scanner.rulesFor({ identifiers: ["Northwind", "acme-corp"] });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "even-scan-ident-")), "s.js");
  fs.writeFileSync(file, "// owner: Northwind\n");
  assert.equal(scanner.scanFile(file, path.dirname(file), { releaseMode: false, rules }).length, 0);
  const release = scanner.scanFile(file, path.dirname(file), { releaseMode: true, rules });
  assert.ok(release.some((f) => f.rule === "personal-identifier"), "release must block a configured term");
});

test("with no list configured the rule is absent rather than silently empty", () => {
  assert.equal(scanner.identifierRule([]), null);
  assert.ok(!scanner.rulesFor({ identifiers: [] }).some((r) => r.id === "personal-identifier"));
});

test("terms are read from the file and from the environment, comments stripped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-scan-terms-"));
  const file = path.join(dir, "terms");
  fs.writeFileSync(file, "# a comment\nNorthwind\n\n  acme-corp  # trailing\n");
  assert.deepEqual(scanner.loadIdentifierTerms({ file, env: {} }), ["Northwind", "acme-corp"]);
  assert.deepEqual(
    scanner.loadIdentifierTerms({ file, env: { EVEN_SCAN_IDENTIFIERS: "one, two" } }),
    ["one", "two"],
    "the environment wins over the file",
  );
  assert.deepEqual(scanner.loadIdentifierTerms({ file: path.join(dir, "absent"), env: {} }), []);
});

test("a term containing regex metacharacters is matched literally", () => {
  const rules = scanner.rulesFor({ identifiers: ["a.b-corp"] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-scan-meta-"));
  const hit = path.join(dir, "hit.js");
  const miss = path.join(dir, "miss.js");
  fs.writeFileSync(hit, "// a.b-corp\n");
  fs.writeFileSync(miss, "// axb-corp\n");
  assert.ok(scanner.scanFile(hit, dir, { releaseMode: true, rules }).length > 0);
  assert.equal(scanner.scanFile(miss, dir, { releaseMode: true, rules }).length, 0, ". must not match any char");
});

// --- the entropy heuristic ---------------------------------------------------

test("low-entropy stand-ins are recognised without needing a keyword", () => {
  for (const value of ["0123456789abcdef0123456789abcdef", "abcdefghijklmnopqrst", "aaaaaaaaaaaaaaaaaaaa", "ababababababababab"]) {
    assert.equal(isPlaceholder(value), true, `should be a placeholder: ${value}`);
  }
});

test("a genuine credential is not mistaken for a placeholder", () => {
  for (const value of [REAL.openai, REAL.bare, "hJ8dF-cYoA_uEi3QwZx1LmR9tKdW8sYb"]) {
    assert.equal(isPlaceholder(value), false, `should NOT be a placeholder: ${value}`);
  }
});
