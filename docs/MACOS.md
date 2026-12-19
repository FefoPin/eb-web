# EB-Web no Mac

O macOS utiliza **Browser audio**, selecionado automaticamente por `npm start`.
O Windows mantém o auxiliar WASAPI. Os dois caminhos alimentam a mesma
transcrição, tradução, histórico e os quatro modos do Copilot.

![Opções de captura pelo navegador](screenshots/browser-audio.png)

*Interface do caminho usado no Mac, demonstrada num navegador de teste sem
contas ou fontes de áudio pessoais; não é uma captura de um Mac físico.*

## Instalação

1. Instala Node.js 24 ou superior.
2. Obtém este repositório privado com a tua conta autorizada.
3. No Terminal, dentro da pasta do código, executa:

```bash
npm install
npm start
```

4. Abre o endereço local apresentado, normalmente
   <http://127.0.0.1:4011/v1/dashboard>, em Chrome ou Edge atualizado.
5. Em **System → Guided Setup**, escolhe o teu vault; em **Secrets**, configura
   os provedores de transcrição e IA.

**Não é necessário instalar Python nem `requirements-audio.txt` no Mac.**
Óculos, SDK, iPhone e companion continuam opcionais e desligados inicialmente.

Por padrão, os dados da instalação ficam em
`~/Library/Application Support/EvenBrain`, com o vault numa subpasta. Para
escolher outra localização, fora do código:

```bash
G2_KNOWLEDGE_VAULT="$HOME/Documents/My-EB-Vault" npm start
```

Esta versão guarda segredos num ficheiro local com permissões `0600` no Mac;
ainda não usa o Keychain. Não sincronizes a pasta de segredos com o Git.

## Escolher a origem do áudio

| Opção | Uso | O que entra na transcrição |
| --- | --- | --- |
| **Microphone + shared meeting tab** | Chamada numa aba do Chrome/Edge | O teu microfone + áudio da aba escolhida |
| **Microphone only** | Conversa presencial ou ditado | Apenas o microfone; não inclui automaticamente a outra pessoa numa chamada |
| **Microphone + virtual audio input** | Zoom, Teams ou outra aplicação desktop | Microfone + saída da chamada encaminhada para um dispositivo virtual |

### Chamada numa aba — configuração mais simples

1. Abre a chamada no navegador.
2. No EB-Web, abre **Meetings** e a janela de gravação, ou usa **Gravar** num
   evento da agenda. O evento acompanha a preparação da sessão.
3. Seleciona **Microphone + shared meeting tab**.
4. Clica **Start recording**. No seletor do navegador, escolhe a **aba da
   chamada** e ativa **Share tab audio**. Autoriza o microfone quando solicitado.
5. Mantém a janela de gravação aberta; podes continuar a usar o cockpit noutra
   janela. Escolhe um dos quatro modos e configura tradução/contexto conforme necessário.
6. Usa **Pause** para interromper ou **Save & finish** para guardar a sessão.

Escolher uma janela ou um ecrã inteiro pode não fornecer áudio. Se faltar a
faixa de áudio partilhado, o EB-Web recusa iniciar e explica como corrigir.
Não muda silenciosamente para microfone apenas. O seletor pede partilha de
vídeo porque a API do navegador o exige, mas **nenhum frame de vídeo é enviado
ou guardado pelo EB-Web**. [Controles de partilha do Chrome](https://developer.chrome.com/docs/web-platform/screen-sharing-controls),
[API getDisplayMedia](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia).

### Aplicações desktop — entrada virtual

Uma opção é instalar separadamente o [BlackHole](https://github.com/ExistentialAudio/BlackHole),
um dispositivo virtual de áudio para macOS. O EB-Web não instala drivers nem
altera automaticamente as saídas do sistema.

1. Segue a instalação oficial do BlackHole 2ch.
2. Em **Audio MIDI Setup / Configuração de Áudio MIDI**, cria um dispositivo
   de saída múltipla com os teus auscultadores e BlackHole, seguindo o
   [guia oficial de saída múltipla](https://github.com/ExistentialAudio/BlackHole/wiki/Multi-Output-Device).
3. Seleciona essa saída na aplicação da chamada; se a aplicação usar a saída
   padrão, seleciona-a nas configurações de som do macOS. Assim continuas a
   ouvir a chamada e uma cópia chega ao BlackHole.
4. No EB-Web, escolhe **Microphone + virtual audio input** e clica em
   **Choose audio devices**. A autorização temporária permite listar os dispositivos.
5. Em **Microphone**, seleciona explicitamente o microfone físico. Em
   **Call input**, seleciona BlackHole. Não seleciones o mesmo dispositivo nos dois campos.
6. Faz uma gravação curta, confirmando que tanto a tua voz como a outra pessoa
   aparecem na transcrição, antes de utilizar numa reunião importante.

Mantém o microfone da própria aplicação de chamada no dispositivo físico,
para evitar reenviar o áudio recebido. Ao terminar, podes restaurar a saída
habitual nas configurações de som.

## Permissões e comportamento

- Usa `localhost`/`127.0.0.1` ou HTTPS. O acesso remoto por HTTP comum pode
  impedir as APIs de áudio do navegador.
- O navegador/macOS pode pedir acesso ao microfone e à gravação de ecrã/áudio.
  Permite apenas os dispositivos e a aba pretendidos.
- **Resume** pode voltar a pedir a seleção de áudio. As permissões de partilha
  não são guardadas pela aplicação.
- Fechar/recarregar a janela de gravação, terminar a partilha ou perder a
  ligação pausa a sessão. A transcrição já recebida permanece disponível.
- Se a ligação parecer aberta mas deixarem de chegar frames durante cerca de
  15 segundos, o servidor pausa a captura do navegador. Usa **Resume** para retomar.
- Suspender o Mac ou o navegador pode interromper a captura. Mantém o computador
  acordado durante a reunião.
- Não há gravação automática da chamada ao abrir a agenda: o início depende
  de um clique e da autorização no navegador.
- Usa auscultadores para reduzir eco e duplicação da voz remota pelo microfone.
- Tradução, Copilot e resumos precisam dos provedores configurados. A captura
  de áudio não fornece créditos de API.

## Se algo não funcionar

| Sintoma | Verificação |
| --- | --- |
| Só aparece a minha voz | Confirma a aba e **Share tab audio**, ou a saída da aplicação para o dispositivo virtual |
| “No call audio was shared” | Escolhe uma aba com áudio; uma janela/ecrã pode não disponibilizar a faixa |
| Dispositivo virtual não aparece | Instala/configura o driver, reabre o navegador e usa **Choose audio devices** |
| Não abre a janela de gravação | Permite pop-ups para o endereço local do EB-Web |
| Acesso negado | Revê as permissões do site e do navegador nas configurações do macOS |
| A reunião ficou pausada | Mantém a janela aberta e clica **Resume**; seleciona novamente as fontes |
| Áudio ligado, mas sem transcrição | Confirma chaves, créditos e diagnóstico STT; testa se existe som nas fontes escolhidas |

## Validação desta implementação

Os testes cobrem seleção de plataforma, mistura/conversão para PCM 16 kHz,
permissões canceladas, ausência de áudio partilhado, encerramento de fontes,
controlo de sessão, perda de ligação, retomada e exportação de transcrição.
Também foi exercitado o AudioWorklet e o WebSocket num navegador real com
duas fontes sintéticas, sem usar microfone nem reuniões pessoais.

Essa validação não substitui um teste com os teus dispositivos e permissões
num Mac físico. Captura nativa via ScreenCaptureKit e armazenamento no
Keychain não fazem parte desta versão.
