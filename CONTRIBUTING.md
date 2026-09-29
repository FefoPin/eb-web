# Contribuir para o EB-Web

Somos duas pessoas a mexer no mesmo código, em computadores diferentes
(Windows e Mac). Estas regras existem para ninguém apagar sem querer o
trabalho do outro. São poucas de propósito.

## A regra principal

```
ANTES DE TRABALHAR:  git fetch   e compara
ANTES DE JUNTAR:     testa
ANTES DE FAZER PUSH: git fetch   outra vez, compara outra vez, testa outra vez
```

Uma sessão de trabalho pode durar horas. A outra pessoa pode ter feito push
entretanto. O teu computador **não** é automaticamente a versão mais recente, e
o GitHub **também não** é automaticamente a melhor versão.

## `main` e branches

- `main` = a última versão **validada e partilhada**. Não se trabalha
  diretamente nela.
- Cada trabalho vive num branch curto, com nome que diga o que é:
  `fix/meetings-transcript`, `fix/macos-install`, `feat/stt-provider-selection`.
- Para juntar a `main`, abre um **Pull Request**, mesmo que sejas tu a aprová-lo.
  É o sítio onde a outra pessoa vê o que mudou antes de chegar à versão dela.

```bash
git fetch origin
git switch -c fix/o-meu-trabalho origin/main
# ... trabalhar, testar ...
git fetch origin
git rebase origin/main        # ou merge, se preferires
npm test && npm run gates
git push -u origin fix/o-meu-trabalho
gh pr create
```

### O que um Pull Request deve dizer

- **Problema** — o que estava errado, e como sabes (log, teste, captura).
- **Mudança** — o que fizeste, em poucas linhas.
- **Ficheiros** tocados.
- **Testes** — o que correste e o resultado.
- **Antes / depois**, se for visível.
- **Riscos** — o que pode partir, e em que sistema (Windows, Mac).

## Proteção do `main`

O repositório é privado numa conta GitHub gratuita, onde as regras de proteção
de branch **não estão disponíveis** (a API responde 403). Por isso a proteção é
um acordo entre nós:

- nunca `git push --force` para `main`;
- nunca `git reset --hard` sobre trabalho que ainda não está no GitHub;
- mudanças com significado entram por Pull Request.

Se um dia o repositório passar a público ou a conta a Pro, ativar em
**Settings → Branches**: bloquear force-push e exigir Pull Request no `main`.

## Quando os dois mexemos no mesmo sítio

Não resolvas um conflito importante escolhendo "o meu" ou "o dela" às cegas.

1. Lê as duas versões e percebe **porque** cada uma existe.
2. Decide explicitamente: manter a remota, manter a local, juntar as duas,
   reimplementar combinando as ideias, ou adiar e perguntar.
3. Escreve a decisão no Pull Request.

Exemplo real: o suporte de áudio do Mac (`tools/browser_audio_*.js`,
`tools/meeting_audio_platform.js`) só existe no GitHub. Quem trabalha no Windows
não o tem localmente e **não o deve apagar** ao copiar ficheiros.

## Configuração pessoal nunca entra no Git

O mesmo código serve instalações diferentes. O que é de cada pessoa fica fora
do repositório:

| O quê | Onde fica |
| --- | --- |
| Chaves de API e tokens | armazenamento local de segredos (menu Configuração) |
| Vault, reuniões, notas | a pasta do teu vault |
| Perfil (nome, fuso, *role*, *work context*), fornecedor de transcrição preferido | ficheiro de definições local: Windows `%LOCALAPPDATA%\EvenBrain\config\settings.json`, Mac `~/Library/Application Support/EvenBrain/config/settings.json` |

Se um ficheiro teu aparecer em `git status` e for pessoal, acrescenta-o ao
`.gitignore` em vez de o enviar. Nunca escrevas nomes de empresas, pessoas ou
projetos reais em prompts, valores por omissão ou fixtures: uma instalação nova
tem de ser genérica (há um teste que o verifica, `public_install_generic`).

## Testes

```bash
npm test          # tudo
npm run gates     # o subconjunto que tem de estar sempre verde (~20 s)
npm run scan      # procura segredos e identificadores pessoais
```

Os testes não devem tocar no teu vault real. Se correres num computador que
também é a tua instalação, isola primeiro:

```bash
export EVEN_BRAIN_DATA_DIR=/tmp/eb-test-data G2_KNOWLEDGE_VAULT=/tmp/eb-test-vault EVEN_BRAIN_NO_LEGACY=1
```

## Documentação

Se mudares o comportamento, atualiza a documentação na mesma mudança
(`README.md`, `docs/MACOS.md`, `SECURITY.md`). Documentação que descreve uma
versão antiga é pior do que nenhuma.

## Segredos

- Nunca faças commit de `.env`, chaves, tokens ou ficheiros de credenciais.
- Se um segredo chegar a um commit, **roda a chave** no fornecedor. Apagar o
  commit não chega: o GitHub mantém objetos antigos acessíveis durante algum
  tempo.
- Confirma a tua identidade antes do primeiro commit num clone novo:
  `git config user.email`.
