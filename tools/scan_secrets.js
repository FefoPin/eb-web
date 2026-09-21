"use strict";

// Secret and personal-data scanner.
//
// Even Brain's repository is also an Obsidian vault. It holds meeting and
// interview transcripts, Prep Notes, imported ChatGPT and Claude conversations,
// calendar entries, family notes and work-confidential product knowledge, and
// the app directory holds live relay tokens. Anything leaving this tree has to
// be checked by something that does not get tired, because a single missed line
// is not a bug that can be fixed after the fact -- a published secret is
// published.
//
// Two jobs:
//   node tools/scan_secrets.js                 scan the working tree (a gate)
//   node tools/scan_secrets.js --path DIR      scan a candidate release
//
// Exit codes: 0 clean, 1 findings, 2 the scan itself failed. A findings exit is
// a refusal to publish, not a warning.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

// Directories that are never scanned: build output, dependencies, and the
// vault itself (which is expected to be full of personal data -- it is the
// point of the vault, and scanning it would report thousands of true positives
// that mean nothing).
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".venv", "dist", "__pycache__", ".obsidian", ".tmp", "tmp",
  "10_Pessoal", "20_Trabalho", "30_Projetos", "40_Pessoas", "50_Conhecimento",
  "60_Diario", "70_Treinos", "80_Acoes", "90_Imports", "00_Inbox", "raw",
  "PersonalCommandCenter", "scratch", "assets", "artifacts",
]);

const SKIP_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".pdf", ".ehpk", ".ico", ".woff", ".woff2", ".zip", ".mp3", ".wav", ".webm"]);

// Ordered most-severe first. `allow` marks a pattern that is only a finding
// outside the main repository -- a personal worker hostname is correct in the
// working tree and unacceptable in a release.
const RULES = [
  {
    id: "private-key",
    severity: "critical",
    description: "PEM private key block",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    id: "openai-key",
    severity: "critical",
    description: "OpenAI-style API key",
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: "anthropic-key",
    severity: "critical",
    description: "Anthropic API key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: "google-key",
    severity: "critical",
    description: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: "aws-key",
    severity: "critical",
    description: "AWS access key id",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "slack-token",
    severity: "critical",
    description: "Slack token",
    pattern: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    id: "github-token",
    severity: "critical",
    description: "GitHub token",
    pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  },
  {
    id: "groq-key",
    severity: "critical",
    description: "Groq API key",
    pattern: /\bgsk_[A-Za-z0-9]{20,}\b/g,
  },
  {
    id: "bearer-literal",
    severity: "high",
    description: "hardcoded bearer token",
    // A literal Bearer followed by something long enough to be real. Template
    // interpolation and env reads are the correct form and are not findings.
    pattern: /Bearer\s+(?!\$\{|\$\(|["'`]?\s*\+)[A-Za-z0-9_\-.=]{24,}/g,
  },
  {
    id: "assigned-secret",
    severity: "high",
    description: "secret assigned to a literal",
    // token = "...."  with a value long enough to matter. Anything reading from
    // process.env, a placeholder, or an obvious example is excluded below.
    pattern: /\b(?:token|secret|password|passwd|api[_-]?key|apikey|auth)\s*[:=]\s*["'`]([^"'`\n]{16,})["'`]/gi,
  },
  {
    id: "personal-worker-host",
    severity: "high",
    releaseOnly: true,
    description: "Cloudflare Worker hostname",
    // Deliberately generic. Naming one account here would publish that account
    // to every reader of this file, and matching the whole of workers.dev
    // catches more, not less.
    //
    // The documentation subdomains have to be excluded explicitly: releaseOnly
    // rules skip isPlaceholder() on purpose (a real account is not excused by
    // the word "example" next to it), so without this the rule fires on the
    // very placeholders the release pipeline writes in place of a real host —
    // 17 findings across the published tree, all of them "example.workers.dev".
    //
    // The lookbehind matters as much as the lookahead: with a plain \b the
    // engine simply restarts inside the label, so "your-account.workers.dev"
    // was excluded at "your-" and then matched again at "-account.workers.dev".
    // Matched from the true start of the hostname, and across every label, so
    // that "worker.account.workers.dev" is one match rather than a second bite
    // at ".account.workers.dev".
    // A worker host is <worker>.<account>.workers.dev and only the ACCOUNT is
    // sensitive — the release rewrites that label and keeps the worker name, so
    // the exclusion sits immediately before .workers.dev rather than at the
    // start of the hostname.
    pattern: /(?<![a-z0-9.-])(?:[a-z0-9-]+\.)*(?!(?:example|examples|demo|sample|test|placeholder|your-[a-z0-9-]+|my-[a-z0-9-]+)\.workers\.dev\b)[a-z0-9-]+\.workers\.dev\b/g,
  },
  {
    id: "windows-user-path",
    severity: "medium",
    releaseOnly: true,
    description: "absolute path containing a user profile",
    // One or two backslashes. A path written inside JS or JSON source carries
    // them escaped ("C:\\Users\\name"), and matching only the single-backslash
    // form let every hardcoded path in a source file through.
    pattern: /[A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+/g,
  },
  {
    id: "personal-email",
    severity: "high",
    releaseOnly: true,
    description: "personal email address",
    pattern: /\b[A-Za-z0-9._%+-]+@(?:gmail|outlook|hotmail|yahoo|icloud)\.com\b/gi,
  },
];

// The names to keep out of a release -- a handle, a username, an employer, a
// counterparty -- are specific to whoever owns the tree, so they are NOT stored
// here.
//
// They used to be, as a literal `/\b(?:name|name|name)\b/` in this file. That
// made the one file guaranteed to contain every sensitive identifier a file
// this scanner publishes, and the self-exemption below meant it was also the
// one file never checked. A denylist that discloses its own contents is not a
// denylist; a reader of the published source got the roster for free, and a
// comment explaining WHY each name mattered gave them the context too.
//
// So the terms live outside the code, in a file that is never committed:
//
//   .scan-identifiers.local   one term per line, # for comments
//   EVEN_SCAN_IDENTIFIERS     comma-separated, wins over the file
//
// With no terms configured the rule is simply absent. That is correct for
// anyone else's checkout, which has no reason to care about these names -- but
// it is NOT correct when building a release from a tree that does, so release
// mode says out loud that the rule is missing rather than reporting a quiet
// clean.
const IDENTIFIERS_FILE = path.join(ROOT, ".scan-identifiers.local");

function loadIdentifierTerms(options = {}) {
  const env = options.env || process.env;
  const fromEnv = String(env.EVEN_SCAN_IDENTIFIERS || "").trim();
  const raw = fromEnv
    ? fromEnv.split(",")
    : (() => {
        try { return fs.readFileSync(options.file || IDENTIFIERS_FILE, "utf8").split(/\r?\n/); }
        catch { return []; }
      })();
  return raw
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean);
}

function escapeForRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The identifier rule for a given term list, or null when there are none. */
function identifierRule(terms) {
  if (!terms.length) return null;
  return {
    id: "personal-identifier",
    severity: "medium",
    releaseOnly: true,
    description: "personal, employer or counterparty identifier",
    pattern: new RegExp(`\\b(?:${terms.map(escapeForRegex).join("|")})\\b`, "gi"),
  };
}

/** RULES plus the identifier rule, when one is configured. */
function rulesFor(options = {}) {
  const rule = identifierRule(options.identifiers || loadIdentifierTerms(options));
  return rule ? [...RULES, rule] : RULES;
}

// Values that look like secrets and are not.
//
// Applied to EVERY rule, not just assignments. The suite legitimately contains
// strings shaped exactly like real provider keys -- "sk-proj-synthetic-...",
// "sk-ant-corrected-..." -- because that is what the code under test parses. A
// scanner that cannot tell those apart reports 35 findings on a clean tree,
// and a scanner nobody believes is worse than no scanner.
//
// Deliberately matched on the VALUE, never on the file's location: a real key
// pasted into a test file is still a real key, and "it is under tests/" must
// never be the reason something passes.
const PLACEHOLDER_WORDS = /(?:synthet|fake|dummy|sample|fixture|placeholder|example|redact|changeme|notreal|not[_-]?a[_-]?real|mock|stub|legacy|whitespace|testkey|test[_-]?(?:key|token|secret|value)|correct(?:ed)?|wrong|expired|rotated|invalid|deadbeef|foobar|lorem)/i;
const PLACEHOLDER_SHAPE = /^(?:x{3,}|\.{3,}|<[^>]+>|\{\{.*\}\}|\$\{.*\}|__[A-Z_]+__|your[_-]|0+|null|undefined|true|false)$/i;

// A real credential is high-entropy by construction. A hand-typed stand-in is
// not: "0123456789abcdef0123456789abcdef" and "sk-abcdefghijklmnop" are both
// obviously invented, and no word list will ever enumerate every way somebody
// writes one. Measuring the value itself generalises to the next fixture nobody
// thought to add a keyword to.
function looksLowEntropy(value) {
  const body = value.replace(/^(?:sk|gsk|xox[abprs]|gh[pousr])[-_]?(?:proj|ant|openai)?[-_]?/i, "");
  if (body.length < 8) return true;
  // Long ascending run: abcdef…, 012345…
  for (let index = 0; index + 5 < body.length; index += 1) {
    let run = 1;
    while (index + run < body.length && body.charCodeAt(index + run) === body.charCodeAt(index + run - 1) + 1) run += 1;
    if (run >= 6) return true;
  }
  // A short alphabet repeated: hex fixtures, "abababab".
  const unique = new Set(body.toLowerCase()).size;
  if (unique <= Math.max(4, body.length / 6)) return true;
  return false;
}

function isPlaceholder(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed || trimmed.length < 12) return true;
  if (PLACEHOLDER_SHAPE.test(trimmed)) return true;
  if (PLACEHOLDER_WORDS.test(trimmed)) return true;
  if (/^(.)\1+$/.test(trimmed)) return true;
  if (looksLowEntropy(trimmed)) return true;
  return false;
}

function walk(dir, files = [], base = dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".env.example" && entry.name !== ".github") {
      // Dotfiles are skipped except the ones a release is expected to carry.
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) { /* fall through for .github */ }
      else if (entry.name !== ".github") continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, files, base);
    } else if (entry.isFile()) {
      if (SKIP_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      try { if (fs.statSync(full).size > 2 * 1024 * 1024) continue; } catch { continue; }
      files.push(full);
    }
  }
  return files;
}

function scanFile(file, base, { releaseMode, rules }) {
  const activeRules = rules || rulesFor();
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  // A file that is mostly not text is a binary we failed to filter by extension.
  if (text.includes("\u0000")) return [];
  const relative = path.relative(base, file).replace(/\\/g, "/");
  const findings = [];
  const lines = text.split(/\r?\n/);

  for (const rule of activeRules) {
    if (rule.releaseOnly && !releaseMode) continue;
    // This file defines the patterns; matching itself is not a finding.
    if (relative.endsWith("tools/scan_secrets.js") || relative.endsWith("scan_secrets.js")) continue;
    lines.forEach((line, index) => {
      rule.pattern.lastIndex = 0;
      let match;
      while ((match = rule.pattern.exec(line)) !== null) {
        const captured = match[1] !== undefined ? match[1] : match[0];
        // Placeholder detection applies to every rule. Identifier rules are
        // exempt: an account name is not made safe by sitting next to the word
        // "example".
        if (!rule.releaseOnly && isPlaceholder(captured)) continue;
        if (rule.id === "assigned-secret") {
          // Reading from the environment is the correct pattern, not a leak.
          if (/process\.env|getenv|env\[|\$env:|SecretStore/i.test(line)) continue;
          // Prose is not an assignment. "the secret is stored in the vault"
          // in a Markdown note matched a rule written for `token = "..."`.
          if (/\.(?:md|markdown|txt)$/i.test(relative)) continue;
        }
        findings.push({
          file: relative,
          line: index + 1,
          rule: rule.id,
          severity: rule.severity,
          description: rule.description,
          // Never print the value itself: this output is read in a terminal and
          // may be pasted into a chat. Location and shape are enough to act on.
          preview: `${match[0].slice(0, 6)}…${match[0].length > 6 ? `(${match[0].length} chars)` : ""}`,
        });
      }
    });
  }
  return findings;
}

function main() {
  const args = process.argv.slice(2);
  const pathIndex = args.indexOf("--path");
  const target = pathIndex >= 0 ? path.resolve(args[pathIndex + 1]) : ROOT;
  const releaseMode = pathIndex >= 0 || args.includes("--release");
  const json = args.includes("--json");

  if (!fs.existsSync(target)) {
    console.error(`scan_secrets: ${target} does not exist`);
    process.exit(2);
  }

  // A single file is a legitimate target. Passing one used to walk it as a
  // directory, find nothing, and report "clean" -- a scanner reporting success
  // because it looked at nothing is the worst possible failure mode for a tool
  // whose whole job is to say no.
  const stat = fs.statSync(target);
  const base = stat.isDirectory() ? target : path.dirname(target);
  const files = stat.isDirectory() ? walk(target) : [target];
  if (!files.length) {
    console.error(`scan_secrets: ${target} matched no scannable files — refusing to report clean`);
    process.exit(2);
  }
  const terms = loadIdentifierTerms();
  const rules = rulesFor({ identifiers: terms });
  const findings = files.flatMap((file) => scanFile(file, base, { releaseMode, rules }));

  // A release built from a tree that HAS names to protect, with no list loaded,
  // is the one case where "clean" is misleading rather than reassuring.
  if (releaseMode && !terms.length) {
    console.warn(
      "scan_secrets: WARNING — no identifier list loaded, so the personal-identifier rule did not run.\n" +
      "             Create .scan-identifiers.local (one term per line) or set EVEN_SCAN_IDENTIFIERS\n" +
      "             before publishing a tree that contains names you do not want released.",
    );
  }

  if (json) {
    console.log(JSON.stringify({ target, releaseMode, files: files.length, findings }, null, 2));
  } else {
    console.log(`scan_secrets: ${files.length} files, mode=${releaseMode ? "release" : "working-tree"}`);
    if (!findings.length) {
      console.log("clean — no secrets or personal identifiers found");
    } else {
      const bySeverity = { critical: [], high: [], medium: [] };
      for (const finding of findings) (bySeverity[finding.severity] || bySeverity.medium).push(finding);
      for (const severity of ["critical", "high", "medium"]) {
        const group = bySeverity[severity];
        if (!group.length) continue;
        console.log(`\n${severity.toUpperCase()} (${group.length})`);
        for (const finding of group.slice(0, 40)) {
          console.log(`  ${finding.file}:${finding.line}  ${finding.rule}  ${finding.preview}`);
        }
        if (group.length > 40) console.log(`  … ${group.length - 40} more`);
      }
      console.log(`\n${findings.length} finding(s). This is a refusal to publish, not a warning.`);
    }
  }
  process.exit(findings.length ? 1 : 0);
}

if (require.main === module) main();

module.exports = {
  RULES, scanFile, walk, isPlaceholder,
  loadIdentifierTerms, identifierRule, rulesFor, IDENTIFIERS_FILE,
};
