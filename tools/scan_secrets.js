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
    description: "personal Cloudflare Worker hostname",
    pattern: /\b[a-z0-9-]+\.lipereplay\.workers\.dev\b/g,
  },
  {
    id: "personal-identifier",
    severity: "medium",
    releaseOnly: true,
    description: "personal, employer or counterparty identifier",
    // Includes the names of companies the author has interviewed with. Those
    // reach the code as query-expansion tuning ("founder Alex <Company>") and as
    // prep-note fixtures, and publishing them would disclose a live job search.
    // A plain grep found one the rules had missed. Add a name here BEFORE it is
    // used in a routing rule or a test fixture.
    pattern: /\b(?:lipereplay|pintol|Outpayce|Grapple)\b/gi,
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

function scanFile(file, base, { releaseMode }) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  // A file that is mostly not text is a binary we failed to filter by extension.
  if (text.includes("\u0000")) return [];
  const relative = path.relative(base, file).replace(/\\/g, "/");
  const findings = [];
  const lines = text.split(/\r?\n/);

  for (const rule of RULES) {
    if (rule.releaseOnly && !releaseMode) continue;
    // This file defines the patterns; matching itself is not a finding.
    if (relative.endsWith("tools/scan_secrets.js") || relative.endsWith("scan_secrets.js")) continue;
    lines.forEach((line, index) => {
      rule.pattern.lastIndex = 0;
      let match;
      while ((match = rule.pattern.exec(line)) !== null) {
        const captured = match[1] !== undefined ? match[1] : match[0];
        // Placeholder detection applies to every rule. Identifier rules are
        // exempt: "lipereplay" is not made safe by sitting next to the word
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
  const findings = files.flatMap((file) => scanFile(file, base, { releaseMode }));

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

module.exports = { RULES, scanFile, walk, isPlaceholder };
