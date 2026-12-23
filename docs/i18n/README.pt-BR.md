<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantenha cada agente de código alinhado ao plano aprovado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantenha cada agente de código alinhado ao plano aprovado.</strong><br>
  Mude o plano uma vez. O Align o entrega às sessões de Claude Code, Codex, Cursor, Gemini CLI e Antigravity que seu time compartilha, e pode parar um agente antes da próxima edição.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status do CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrelas no GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <b>Português (Brasil)</b> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Início rápido</a> · <a href="#why-align">Por que Align</a> · <a href="#how-it-works">Como funciona</a> · <a href="#what-align-does-not-do-yet">Limites</a> · <a href="../user/getting-started.md">Documentação</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Uma mudança de plano é aprovada, lançada para uma sessão ativa do Claude Code e depois a meta é pausada, o que bloqueia a próxima edição do agente. Em seguida, a edição de um colega chega a um branch de rascunho." width="100%">
</p>

<p align="center"><sub>A prévia interativa, com dados de exemplo: aprove uma mudança de plano, lance-a para uma sessão ativa e pause a meta. A próxima edição do agente é negada.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Experimente primeiro nas suas próprias sessões

`align audit` lê os logs do Claude Code e do Codex que já estão no seu computador e mostra quais instruções você repete. Não precisa de conta, servidor nem chave de API. Não envia nada e não grava nada.

```sh
# macOS com Homebrew
brew install liminalworksinc/tap/align

# ou macOS / Linux com Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Parte da saída, de cinco sessões inventadas:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

Ele procura padrões no que você digitou, então trate as contagens como um convite para olhar, não como uma medição. [Como a auditoria funciona](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Por que o Align?

Se você se repete para um agente, um time se repete para todos eles. Os planos mudam no Slack ou em um documento, e as sessões que já estão rodando continuam construindo o plano antigo.

| Sem Align | Com Align |
| --- | --- |
| **Os agentes se desviam.** Sessões ativas continuam trabalhando com a especificação de ontem. | As metas têm versões, responsáveis e limites. Quando um aprovador lança uma nova versão, as sessões compartilhadas com aquela meta a recebem no próximo prompt (no Cursor, depois da próxima chamada de ferramenta). |
| **Parar um agente exige encontrar o terminal dele.** | Pause uma meta ou pare uma sessão compartilhada pelo app web. Depois que o computador do agente sincroniza, o hook local bloqueia a próxima chamada de ferramenta. |
| **As edições dos agentes são difíceis de rastrear e desfazer.** | Edições em sandbox precisam da sua aprovação, deixam um recibo do que foi enviado exatamente e são revertidas com `align undo`. |
| **Colegas colam diffs no chat.** | Envie um pedido de revisão ou edição para a caixa de entrada de um colega. As edições recebidas podem ir para um branch de rascunho, longe dos arquivos de trabalho dele. |
| **O gasto com tokens só aparece na fatura.** | Veja o uso por meta, estimado a preço de tabela, e defina orçamentos mensais do time, com avisos em 80% e 100%. |

<a id="quick-start"></a>
## Início rápido

Requer **Node.js 24 ou superior** e git. Tudo roda na sua máquina e não precisa de nenhuma conta externa. A primeira execução baixa pacotes e leva alguns minutos. O instalador obtém a última versão publicada, verificada pelo id do commit; execute-o de novo para atualizar.

**1. Instale a CLI e o app web.**

```sh
# macOS ou Linux: a CLI align e o app web local, em ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Ou no macOS: a CLI pelo Homebrew e depois só o app web
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

Se você já instalou a CLI [acima](#try-it-on-your-own-sessions-first), execute só a linha com `--app-only`: ela adiciona o app web. Se o seu shell não encontrar `align` depois da instalação com curl, adicione `~/.local/bin` ao `PATH`.

**2. Inicie o app web.**

```sh
cd ~/.align-app
npm run quickstart    # instala dependências, inicia o Align e abre o link de login preenchido
```

Na primeira execução, o Align exibe a prévia pública interativa em `/` (sem precisar de login), cria uma conta **Local owner** (`owner@align.localhost`) e imprime um link único de login no terminal (também salvo em `data/v2/sign-in.txt`). Abra o link para criar um workspace ou explorar o workspace de exemplo **Northstar** já incluído. Deixe o app rodando.

**3. Conecte seus agentes de código em um segundo terminal.**

```sh
align login --server http://127.0.0.1:3100   # aprove o código em /app/device
align install                                # instala hooks para os harnesses detectados (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Compartilhe as novas sessões de uma pasta com uma meta.** Só as sessões compartilhadas recebem atualizações do plano, pausas e paradas. Os nomes aqui são do workspace de exemplo; use os seus.

```sh
cd ~/your-project
align goals                                  # as metas que você pode escolher
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # mostra o que será enviado
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # ativa
```

Agora inicie uma nova sessão do Claude Code ou do Codex nessa pasta: ela começa com a meta, suas medidas e seus limites. No Codex, abra antes `/hooks` e confie nos hooks do Align. Para compartilhar só a sessão em que você está, digite `::align share` nela. `align unshare --dir` remove a regra da pasta.

Para ver todos os agentes deste computador e o que eles precisam de você, execute `align open` (em versões posteriores à 0.5.0): ele abre o **Mission Control** no navegador e inicia o serviço em segundo plano do Align se ele não estiver em execução. Se ele o iniciou, pule o `align supervise up` no passo 5.

**5. Opcional: ative revisões, edições em sandbox e pedidos de colegas.**

```sh
align on --provider anthropic                # ou openai (padrão), ou openai-compatible com --base-url e --model
                                             # no Linux, adicione --allow-software-key
align supervise install
align supervise up                           # o serviço usado por essas revisões e pela inbox; deixe rodando
```

Pare o serviço com Ctrl+C ou, em versões posteriores à 0.5.0, com `align supervise stop` em qualquer terminal.

Para o passo a passo completo (passkeys, convite de colegas, configuração do MCP e uso no dia a dia), veja [docs/user/getting-started.md](../user/getting-started.md). Para variáveis de ambiente, retenção, orçamentos do time, testes e self-hosting (`HOSTED=1`), veja [docs/OPERATIONS.md](../OPERATIONS.md).

<a id="how-it-works"></a>
## Como funciona

```mermaid
flowchart LR
    Team["Seu time"] -- "propor e aprovar" --> Goals["Metas versionadas"]
    Goals -- "lançar, pausar, parar" --> CLI["CLI align e hooks<br/>em cada computador"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "MCP somente leitura" .-> Apps["Outros apps de IA"]
```

1. **As pessoas decidem.** Qualquer um pode propor uma mudança em uma meta. Só os aprovadores dela podem aceitar. **Aprovar não é lançar:** as sessões compartilhadas ficam na versão atual até que um aprovador lance a nova. O responsável por uma meta também pode salvar uma nova versão diretamente, sem proposta, e as sessões a recebem no próximo turno.
2. **Os hooks locais entregam.** Os hooks leem apenas arquivos locais, nunca a rede, e têm um prazo de 300 ms. Uma sincronização curta em segundo plano busca as atualizações, e um prompt em uma sessão compartilhada espera no máximo 1,5 segundo pelo plano mais recente. Pausas e paradas bloqueiam chamadas de ferramenta até serem retiradas. Elas passam a valer depois que uma sincronização as traz para o computador, então uma chamada logo antes disso ainda é executada.
3. **Você aprova o que sai do seu computador.** Revisões, edições em sandbox e pedidos a colegas precisam da sua confirmação com Touch ID no macOS ou com uma chave local no Linux e via SSH. Você pode salvar permissões para pessoas e repositórios em que confia.

**Seus prompts e o tráfego com os modelos nunca passam pelo Align.** As sessões ficam privadas até você compartilhar uma, e o compartilhamento envia só metadados por padrão. O Next.js, framework do app web, envia relatórios de uso ao fabricante se não forem desligados: versões posteriores à 0.5.0 os desligam, e na 0.5.0 e anteriores você define `NEXT_TELEMETRY_DISABLED=1`. Veja a [visão geral de segurança](../trust/security-overview.md) e a [política de privacidade](../trust/privacy-policy.md).

<a id="what-align-does-not-do-yet"></a>
## O que o Align ainda não faz

- **Ele não confere o trabalho.** O Align registra quais metas foram entregues e lidas, não se o agente as cumpriu. Links de evidência indicam quem os adicionou e não são verificados.
- **Ele só pode atualizar ou parar sessões que você compartilha pela CLI `align`.** Um app de IA conectado só por MCP pode ler metas, mas o Align não consegue pará-lo nem saber em qual versão ele se baseou.
- **A cobertura varia por agente.** Por exemplo, o `WebSearch` hospedado do Codex ignora o hook. O Cursor não mostra pedidos de colegas, e o uso de tokens dele não pode ser medido localmente. Veja [o que cada agente suporta](../../packages/align-agent/README.md#coding-apps).
- **Os limites das metas e as regras de bloqueio não são uma barreira de segurança.** Os limites de uma meta chegam ao agente como contexto e não bloqueiam nada. As regras de bloqueio locais que você pode adicionar leem o comando que o agente escreveu, não o que um script, alias ou outro programa faz depois. Para um branch que não pode receber push, use a proteção de branch do seu host Git.
- **Os registros de decisão de metas não são assinados criptograficamente.** Eles ficam no banco de dados do Align. Isso é separado das assinaturas locais usadas para aprovar transferências.
- **Nenhum time externo o avaliou de forma independente ainda.** Veja o [roadmap](../roadmap/active-work.md).

## Resumo da CLI

<details>
<summary>Comandos comuns</summary>

| Comando | O que faz |
| --- | --- |
| `align status` | Resumo unificado somente leitura de workspaces pareados, hooks ativos, revisões, Teammate Inbox e serviço local (compatível com `--json`) |
| `align doctor` | Verifica armazenamentos locais de estado, sondas dos hooks dos harnesses, status da chave de aprovação e conectividade online opcional (`--fix`, `--online`) |
| `align audit` | Lê suas sessões de código recentes nesta máquina e mostra o que você repete e onde pode ter corrigido o agente, com uma mudança para testar (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` compara os dias antes e depois de uma mudança que você fez. Nada é enviado nem gravado |
| `align on` | Configura aprovação multiplataforma (macOS Touch ID ou Linux/SSH Ed25519 TTY), provedor BYOK (Anthropic / OpenAI / local), sandbox sem Docker ou em contêiner selado e Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Cria um link de handoff para um colega: uma revisão por padrão, ou `--change` ou `--message` (`--files` escolhe o que incluir). Você aprova cada um antes na janela do Align |
| `align sent` | Lista as revisões, edições e solicitações a colegas enviadas para fora da sua máquina (`align sent --show <sha256>` exibe os bytes exatos; `align sent --share-card` imprime um recibo de segurança Markdown sem código pronto para PR). Dados de sessões compartilhadas não aparecem nesta lista: `align sessions` mostra quais são compartilhadas |
| `align undo` | Desfaz a edição em sandbox mais recente aplicada no repositório atual |
| `align inbox` | Exibe revisões de código e pedidos de edição recebidos e enviados entre colegas (espelha `/app/inbox`) |
| `align approve [<id>]` | Responde a um pedido de colega (`ho_...`) ou, em versões posteriores à 0.5.0, assina no seu próprio terminal uma aprovação que um app de código aguarda no Linux ou via SSH (`ap_...`); sem id, lista as que estão aguardando (veja também `align decline`, `align withdraw`) |
| `align drafts <person> on` | Aplica pedidos de edição recebidos de um colega em uma nova branch de rascunho sem mexer nos seus arquivos locais |
| `align permissions` | Lista ou revoga permissões salvas para um repositório ou colega |
| `align limit <dollars>` | Define seu limite diário de gasto em USD |
| `align budget` | Inspeciona o orçamento mensal UTC do time na sua pasta (`align budget request` envia um pedido para aprovação) |
| `align data-sharing` | Revisa e controla quais metadados, `--signals`, achados derivados ou trechos podem sair da sua máquina |

</details>

Execute `align advanced` para ver comandos de nível mais baixo, ou consulte a [referência completa da CLI](../../packages/align-agent/README.md).

## Documentação e arquitetura

| Tópico | Referência |
| --- | --- |
| Guia inicial e fluxo diário | [Primeiros passos](../user/getting-started.md) · [Guia do projeto](../README.md) |
| CLI, hooks, sandbox e supervisão | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Contrato de protocolo (Wire)](../v2/WIRE.md) |
| Configuração, orçamentos, admin e testes | [Operações e configuração](../OPERATIONS.md) |
| Self-hosting e deploy em Docker / Fly.io | [Guia de hospedagem](../HOSTING.md) · [Política de retenção](../RETENTION.md) |
| Conectando apps de IA via OAuth MCP | [Configuração do MCP](../MCP.md) |
| Especificações de comportamento | [`specs/align/spec.md`](../../specs/align/spec.md) · [Experimento de alocação](../ALLOCATION_EXPERIMENT.md) |
| Segurança, privacidade e relato de vulnerabilidades | [Visão geral de segurança](../trust/security-overview.md) · [Política de privacidade](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Contribuições e traduções | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Código de conduta](../../CODE_OF_CONDUCT.md) |

## Comunidade e contribuições

Se o Align ajuda a manter seus agentes de código nos trilhos, deixe uma estrela no repositório, abra uma [issue](https://github.com/liminalworksinc/align/issues) com bugs ou atritos no fluxo, ou mande um [pull request](https://github.com/liminalworksinc/align/pulls). Contribuições em código, documentação e traduções do README em `docs/i18n/` são muito bem-vindas; veja [CONTRIBUTING.md](../../CONTRIBUTING.md) para começar e [SECURITY.md](../../SECURITY.md) para divulgação responsável.

<p align="center">
  Distribuído sob a <a href="../../LICENSE">Licença MIT</a>.<br>
  Construído por <strong>Sean Nejad</strong> e <strong>Shruti Rajagopal Nejad</strong> na Liminal.
</p>
