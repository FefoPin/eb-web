"use strict";

// Reads the token from stdin (set_notion_token.ps1), checks it with Notion and
// stores it. Never prints it.
const { createNotionClient } = require("./notion_sync");
const { getDefaultConfigService } = require("./config/config_service");

(async () => {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const token = input.replace(/^\uFEFF/, "").trim();
  if (!/^(ntn_|secret_)[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new Error("Isso nao parece um token do Notion (comeca com ntn_ ou secret_). Nada foi salvo.");
  }
  const client = createNotionClient(token);
  const me = await client.request("GET", "/users/me");
  getDefaultConfigService().setSecret("integrations.notion.api_token", token);
  console.log(`\nToken salvo. Conta: ${me.bot?.workspace_name || "?"} | integracao: ${me.name || "?"}`);
  const found = await client.request("POST", "/search", { filter: { property: "object", value: "page" }, page_size: 20 });
  const title = (page) => Object.values(page.properties || {}).find((p) => p.type === "title")?.title?.map((t) => t.plain_text).join("") || "(sem titulo)";
  console.log(found.results.length ? "Paginas que a integracao enxerga:" : "A integracao ainda nao enxerga nenhuma pagina: no Notion, abra a pagina > ... > Conexoes > escolha a integracao.");
  for (const page of found.results) console.log(`- ${title(page)}`);
  console.log("\nPronto. Pode voltar ao chat.");
})().catch((error) => {
  console.error(`\nNao deu certo: ${error.message}`);
  process.exitCode = 1;
});
