# Segurança

O EB-Web corre **na tua máquina** e lê **as tuas notas**. Vale a pena perceber o
modelo antes de o pores a correr, sobretudo se partilhares a máquina ou se
trabalhares em Wi-Fi público.

## O que corre, e onde

O provider é um servidor HTTP local. Por omissão liga-se a `127.0.0.1`, e quase
tudo o que serve — reuniões, transcrições, notas, pesquisa — vem do teu vault.

**A API local não tem autenticação.** Qualquer programa que corra na tua conta de
utilizador e consiga falar com `127.0.0.1:4011` consegue ler o vault. Isto é uma
decisão consciente para uma ferramenta de uma só pessoa, mas tem duas
consequências que foram tratadas explicitamente:

### Que páginas web podem ler a API

Um servidor local não está protegido do teu browser: uma página que visites pode
tentar `fetch("http://127.0.0.1:4011/...")`. Ligar a `127.0.0.1` não ajuda,
porque o pedido parte do teu próprio browser.

A resposta só devolve `access-control-allow-origin` — ou seja, só deixa a página
**ler** o corpo — quando a origem é:

- `localhost`, `127.0.0.1` ou `::1`, em qualquer porta (a Hub app, um dev server);
- um endereço de rede privada (`10.x`, `192.168.x`, `172.16–31.x`), que é o
  telemóvel a chegar por Wi-Fi;
- alguma coisa listada em `server.trustedOrigins` na configuração.

Qualquer outro site não recebe cabeçalho nenhum e o browser recusa a leitura.

### DNS rebinding

Um atacante pode apontar um domínio dele para `127.0.0.1`; o browser passa a
tratar a página dele como *same-origin* e o CORS deixa de se aplicar. A defesa é
o cabeçalho `Host`: um cliente local legítimo pede um IP ou `localhost`, nunca o
nome de domínio de outra pessoa. Um `Host` que seja um **nome** é recusado com
`403`. IPs e `localhost` não são afetados, por isso o telemóvel continua a
funcionar.

Se expuseres o provider para lá da tua máquina — um túnel, uma porta aberta no
router — **perdes estas duas proteções**. Não o faças sem pôres autenticação à
frente.

## Chaves de API

Ficam num *secret store* encriptado ou em variáveis de ambiente, nunca no
repositório. `config/app.json` e `config/settings.json` estão em `.gitignore`;
apenas os `*.example.json` são versionados, e vêm vazios.

Para veres o estado sem imprimir valores:

```bash
node tools/check_llm_keys.js --live
```

Diz-te, por fornecedor, se a chave está configurada e se ainda é aceite. Nunca
imprime a chave.

## Se fizeres fork e publicares

O `npm run scan` recusa publicar uma árvore que contenha segredos ou
identificadores pessoais. A lista de nomes a proteger — o teu utilizador, o teu
empregador, contrapartes — **não vive no código**, porque um ficheiro publicado
que contenha a lista do que é sensível entrega essa lista a quem a lê.

Cria `.scan-identifiers.local` na raiz (um termo por linha, `#` para comentários)
ou define `EVEN_SCAN_IDENTIFIERS`. Sem lista, a regra não corre e o `--release`
avisa-te em voz alta em vez de dizer "clean".

```bash
npm run scan
```

## Correr os testes

`npm test` escreve no vault **configurado**. As suites que terminam uma reunião a
sério isolam-se num vault temporário, e as que precisam de ler o vault real
desligam os efeitos secundários. Mesmo assim, se quiseres garantias, aponta o
vault para um sítio descartável:

```bash
G2_KNOWLEDGE_VAULT=/tmp/vault-de-teste npm test
```

## Reportar um problema

Abre uma issue. Se achares que é sensível, não ponhas detalhes na issue — diz só
que encontraste algo e combina-se por outra via.
