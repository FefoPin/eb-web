"use strict";

/**
 * Who the copilot is working for — read ONLY from the user's own settings.
 *
 * Until 2026-09-29 the prompts hardcoded the maintainer's job: the meeting
 * copilot was "a silent Business Analyst/Product Owner meeting copilot", the
 * summariser "um assistente de Business Analyst", the interview
 * copilot defaulted to "Business Analyst / Product Owner". The public EB-Web
 * release scrubs NAMES ("ExampleCompany" -> "ExampleCompany") but a role is not a
 * name, so a stranger's fresh install on macOS answered as if its user were a
 * BA/PO in payments. A persona is personal data; it belongs in
 * `profile.role` / `profile.workContext` of the per-user settings file, and a
 * fresh install has none.
 */

const MAX_ROLE = 120;
const MAX_CONTEXT = 600;

function clean(value, max) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function readProfile(configService) {
  try {
    const service = configService || require("./config/config_service").getDefaultConfigService();
    return {
      role: clean(service.get("profile.role", ""), MAX_ROLE),
      workContext: clean(service.get("profile.workContext", ""), MAX_CONTEXT),
    };
  } catch {
    // A missing or invalid settings file must never break a copilot answer;
    // the generic persona is always a correct fallback.
    return { role: "", workContext: "" };
  }
}

/** " for a <role>" or "" — to finish "You are a silent meeting copilot". */
function roleSuffixEn(profile = readProfile()) {
  return profile.role ? ` for a ${profile.role}` : "";
}

/** " para um(a) <role>" or "". */
function roleSuffixPt(profile = readProfile()) {
  return profile.role ? ` para um(a) ${profile.role}` : "";
}

/** A sentence the model may rely on, or "". Never invented. */
function contextSentenceEn(profile = readProfile()) {
  return profile.workContext ? ` The user's own description of their work: ${profile.workContext}` : "";
}

function contextSentencePt(profile = readProfile()) {
  return profile.workContext ? ` Contexto de trabalho descrito pelo próprio usuário: ${profile.workContext}` : "";
}

module.exports = { readProfile, roleSuffixEn, roleSuffixPt, contextSentenceEn, contextSentencePt };
