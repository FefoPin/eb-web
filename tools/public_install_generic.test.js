/**
 * PUBLIC_INSTALL_GENERIC — a fresh install must not assume anything about its
 * user.
 *
 * 2026-09-29: a clean EB-Web install from GitHub on a stranger's Mac answered
 * as though its user were a Business Analyst / Product Owner in payments. The
 * cause was not data — no vault, index or cache shipped — but the PROMPTS: the
 * meeting copilot, the summariser and the interview copilot hardcoded the
 * maintainer's job, and the release scrubber only replaces names
 * ("ExampleCompany" -> "ExampleCompany"), never a role. The persona now comes from
 * `profile.role` / `profile.workContext` in the per-user settings file.
 *
 * Every check here runs against an EMPTY, isolated data directory with legacy
 * migration off — exactly what a stranger's first launch sees.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "even-public-install-"));
const VAULT = fs.mkdtempSync(path.join(os.tmpdir(), "even-public-vault-"));
process.env.EVEN_BRAIN_DATA_DIR = DATA;
process.env.EVEN_BRAIN_NO_LEGACY = "1";
process.env.G2_KNOWLEDGE_VAULT = VAULT;
process.on("exit", () => {
  for (const dir of [DATA, VAULT]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

const { ConfigService, resetDefaultConfigService } = require("./config/config_service");
const userPersona = require("./user_persona");

// Words that only a specific person's instance may know. A fresh install that
// emits any of them in a prompt has leaked someone's persona or employer.
const PRIVATE_TERMS = /business analyst|product owner|\bBA\/PO\b|examplecompany|examplepayments|klanik|atlas|voucher|\bcheckout\b|payments?\b/i;

function isolatedService(profile) {
  const service = new ConfigService({ dataDirectory: DATA, projectRoot: DATA, env: { EVEN_BRAIN_NO_LEGACY: "1" } });
  service.loadSync({ autoMigrate: false });
  if (profile) service.config.profile = { ...service.config.profile, ...profile };
  return service;
}

test("PUBLIC_INSTALL_GENERIC: a fresh profile has no role and no work context", () => {
  const profile = userPersona.readProfile(isolatedService());
  assert.deepEqual(profile, { role: "", workContext: "", names: [], glossary: [] });
  assert.equal(userPersona.roleSuffixEn(profile), "");
  assert.equal(userPersona.contextSentencePt(profile), "");
});

test("PERSONAL_INSTANCE_KEEPS_ITS_PERSONA: a configured role reaches the prompt", () => {
  const profile = userPersona.readProfile(isolatedService({ role: "Nurse", workContext: "Night shifts in a paediatric ward." }));
  assert.equal(userPersona.roleSuffixEn(profile), " for a Nurse");
  assert.match(userPersona.contextSentenceEn(profile), /paediatric ward/);
});

test("PUBLIC_INSTALL_GENERIC: the meeting summary prompt assumes no job", async () => {
  resetDefaultConfigService();
  const vault = require("./knowledge_vault");
  const captured = [];
  const originals = { generateText: vault.generateText, getApiKey: vault.getApiKey };
  vault.generateText = async (system) => { captured.push(system); return null; };
  vault.getApiKey = (name) => (name === "anthropic" ? "synthetic" : null);
  try {
    delete require.cache[require.resolve("./meeting_postprocess")];
    const post = require("./meeting_postprocess");
    await post.generateAiSummary("Hoje revisamos o cronograma do projeto e combinamos os próximos passos com a equipe toda.");
    assert.ok(captured.length >= 1, "the summariser must have been asked");
    assert.doesNotMatch(captured[0], PRIVATE_TERMS);
    assert.match(captured[0], /^Você é um assistente que resume reuniões\. /);
  } finally {
    Object.assign(vault, originals);
    delete require.cache[require.resolve("./meeting_postprocess")];
  }
});

test("PUBLIC_INSTALL_GENERIC: the interview copilot does not default to anyone's role", () => {
  resetDefaultConfigService();
  const InterviewCopilot = require("./interview_copilot");
  const copilot = new InterviewCopilot({ root: VAULT, stateFile: path.join(DATA, "ic-state.json") });
  const prompt = copilot.buildPrompt({ questionType: "BEHAVIORAL", questionText: "Tell me about yourself" }, "", {}, "en");
  assert.doesNotMatch(prompt.system.split("\n")[0], PRIVATE_TERMS);
  assert.match(prompt.system, /^You are a silent live interview copilot for a candidate in an interview\. /);
});

test("NO_PRIVATE_CONTEXT_PUBLIC: runtime prompts carry no hardcoded persona or domain", () => {
  // Static guard for prompts too deep to reach in a unit test. It checks only
  // prompt-shaped strings, so domain words used as classifier keywords (e.g.
  // the interview question-type regex) are not flagged.
  const files = ["meeting_qa_engine.js", "meeting_postprocess.js", "interview_copilot.js", "knowledge_vault.js", "g2_static_provider.js"];
  const promptLike = /(You are|Você é|Vous êtes)[^\n]{0,260}/g;
  const offenders = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    for (const match of source.matchAll(promptLike)) {
      if (/business analyst|product owner|BA\/PO|examplecompany|examplepayments|atlas|'checkout', 'voucher'/i.test(match[0])) {
        offenders.push(`${file}: ${match[0].slice(0, 120)}`);
      }
    }
    if (/target_role \|\| "Business Analyst/.test(source)) offenders.push(`${file}: default interview role`);
  }
  assert.deepEqual(offenders, []);
});
