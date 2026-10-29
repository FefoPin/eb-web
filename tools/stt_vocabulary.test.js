const assert = require("node:assert/strict");
const test = require("node:test");

const vocab = require("./stt_vocabulary");

test("only name-shaped owners seen twice become terms; extractor fragments never do", () => {
  const owners = [
    "Manoj", "Manoj", "Florian", "Florian", "Zachary",
    "So we", "So we", "We", "We", "**[02:21]** I", "**[02:21]** I", "vazio", "vazio",
    "Responsável não mencionado", "Responsável não mencionado", "Equipe Gecko", "Equipe Gecko",
    "Pessoa 2", "Pessoa 2", "Ana Souza", "Ana Souza", "McDonald", "McDonald", "O'Connor", "O'Connor",
  ];
  assert.deepEqual(vocab.frequentOwners(owners), ["Manoj", "Florian", "Ana Souza", "McDonald", "O'Connor"]);
});

test("glossary first, then profile names, then people; deduplicated without case", () => {
  const terms = vocab.vocabularyTerms({
    profile: { glossary: ["DataHub", "ABC", "TDCC GQ"], names: ["Ana", "Manoj"] },
    owners: ["Manoj", "Manoj", "Florian", "Florian", "datahub", "datahub"],
  });
  assert.deepEqual(terms, ["DataHub", "ABC", "TDCC GQ", "Ana", "Manoj", "Florian"]);
});

test("the Soniox context carries the terms and the domain, and stays far under Soniox's limit", () => {
  const context = vocab.sonioxContext(["DataHub", "ABC"], { workContext: "Payments platform" });
  assert.deepEqual(context, { general: [{ key: "domain", value: "Payments platform" }], terms: ["DataHub", "ABC"] });
  const many = Array.from({ length: 1000 }, (_, i) => `Term${i}xxxxxxxxxxxxxxxx`);
  assert.ok(JSON.stringify(vocab.sonioxContext(many, {})).length <= vocab.MAX_CONTEXT_CHARS);
  // A fresh install with an empty profile sends no context at all.
  assert.equal(vocab.sonioxContext([], {}), null);
});
