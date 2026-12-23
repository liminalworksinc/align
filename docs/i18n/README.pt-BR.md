<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantenha cada agente de código alinhado ao plano aprovado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantenha cada agente de código alinhado ao plano aprovado.</strong><br>
  Metas de time versionadas, revisões BYOK multiprovedor, sandboxes reversíveis sem Docker ou em contêiner selado com aprovação multiplataforma e um Teammate Inbox colaborativo para Claude Code, Codex, Antigravity, Cursor e Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status do CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrelas no GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Funciona com Claude Code, Codex, Antigravity, Cursor e Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocolo: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID e Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <b>Português (Brasil)</b> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">Veja na prática</a> · <a href="#quick-start">Início rápido</a> · <a href="#how-it-works">Como funciona</a> · <a href="#why-align">Por que Align</a> · <a href="../../packages/align-agent/README.md">CLI e comandos</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operações e self-hosting</a> · <a href="../../SECURITY.md">Segurança e confiança</a>
</p>

---

<a id="see-it-in-action"></a>
## Veja na prática

**Página pública e prévia interativa do ciclo de controle da Northstar (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Página pública do Align e prévia interativa do ciclo de controle da Northstar" width="100%">
  </picture>
</p>

**Teammate Inbox colaborativo (`/app/inbox`) com a navegação de 4 itens do fluxo diário do workspace:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Teammate Inbox do Align e navegação de 4 itens do fluxo diário do workspace" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Por que o Align?

Agentes de código evoluem rápido, e os planos mudam ainda mais rápido. Sem uma camada de controle compartilhada, as sessões continuam seguindo a spec de ontem, alterações caem no código sem revisão, o gasto com tokens fica invisível até a fatura chegar e o trabalho com agentes entre colegas vira colar diffs no Slack.

| Dor real | Sem Align | Com Align |
| --- | --- | --- |
| **Desvio dos agentes** | Mudanças de plano ficam paradas no Slack ou Notion enquanto sessões abertas seguem implementando a spec antiga. | Metas versionadas e imutáveis, conjuntos explícitos de aprovadores, recibos de entrega a cada leitura e diretivas ao vivo de replanejamento, pausa ou parada em Claude Code, Codex, Antigravity, Cursor e Gemini CLI. |
| **Edições e revisões no modo YOLO** | Comandos avulsos no shell alteram sua working tree sem trilha de auditoria nem rollback. | Revisões BYOK multiprovedor (Anthropic, OpenAI ou endpoints locais compatíveis com OpenAI), edições em sandbox `patch_worktree` sem Docker ou em contêiner selado com aprovação local multiplataforma (macOS Touch ID ou Linux/SSH Ed25519 TTY; passkeys WebAuthn para login no navegador), recibos byte a byte (`align sent --share-card`) e `align undo` instantâneo. |
| **Gasto invisível** | Nenhuma visibilidade sobre quais metas queimam tokens ou quando o time estoura o orçamento mensal. | Medição local das transcrições a preço de tabela (com rótulos honestos de não medido quando o harness é opaco na nuvem), fatias-alvo de tempo de agente por meta e orçamentos mensais do time com avisos em 80% e 100%. |
| **Code review via copia e cola no Slack** | Colegas trocam patches pelo chat e acabam sobrescrevendo arquivos uns dos outros. | **Teammate Inbox** colaborativo (`/app/inbox`) e links de convite de handoff `/app/h/<token>` com zero bytes em repouso para aprovar uma vez, salvar permissões ou aplicar edições recebidas em uma nova branch de rascunho (`align drafts`). |

---

## O que o Align entrega hoje

<table>
  <tr>
    <td><b>Metas e propostas versionadas</b></td>
    <td>Defina metas da empresa e do time com responsáveis claros, métricas e limites (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Qualquer pessoa pode propor mudanças em <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>), apenas o grupo de aprovadores decide (HTTP 403 para os demais) e <b>aprovar não significa lançar</b>: as sessões conectadas continuam na versão atual até que um aprovador faça o lançamento da atualização. Quem é responsável por uma meta também pode salvar uma nova versão diretamente, sem proposta, e as sessões da meta a recebem no próximo turno.</td>
  </tr>
  <tr>
    <td><b>Hooks em tempo real em 5 harnesses de código</b></td>
    <td>Pareie sua máquina com a CLI <code>align</code> sem dependências externas para conectar <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> e <b>Gemini CLI</b> (além do OpenCode). Hooks offline rodam sob um limite de 300 ms para medir o consumo local de tokens, reportar de forma transparente capacidades e nível de enforcement e entregar deltas de metas lançadas, pedidos de replanejamento, checkpoint ou troca de meta, paradas e travas fail-closed no próximo prompt ou chamada de ferramenta.</td>
  </tr>
  <tr>
    <td><b>BYOK multiprovedor, sandbox sem Docker e aprovação multiplataforma</b></td>
    <td>Rode <code>align on</code> com endpoints BYOK da <b>Anthropic</b>, <b>OpenAI</b> ou <b>locais / compatíveis com OpenAI</b> sobre TLS direto (os prompts nunca passam por proxy no Align). Comece imediatamente no modo Tier 1 <b>sem Docker</b> (<code>patch_worktree</code>) ou evolua para um contêiner selado Tier 2 sem rede (<code>align sandbox setup</code>). Toda transferência sensível é confirmada localmente via <b>macOS Touch ID</b> (Secure Enclave P-256) ou <b>chave de software TTY Ed25519</b> em Linux/SSH (com <b>passkeys WebAuthn</b> para login no navegador), fica registrada byte a byte em <code>align sent</code>, exporta cartões Markdown prontos para PR com <code>align sent --share-card</code>, limita o gasto via <code>align limit</code> e é desfeita com limpeza via <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox colaborativo e handoffs <code>/app/h/&lt;token&gt;</code></b></td>
    <td>Envie e receba revisões de código e pedidos de edição entre colegas usando <code>align ask</code>, <code>/app/inbox</code> ou <code>align inbox</code>. Compartilhe links de convite de handoff <code>/app/h/&lt;token&gt;</code> com zero bytes em repouso para colegas que ainda não estão no workspace (zero bytes de código-fonte sobem até ambos os lados confirmarem), aprove uma vez, salve uma permissão por repositório ou colega, recuse ou aplique edições recebidas em uma nova branch de rascunho (<code>align drafts</code>) sem encostar na sua working tree.</td>
  </tr>
  <tr>
    <td><b>Alocação de tempo de agente e orçamentos do time</b></td>
    <td>Anexe fatias-alvo versionadas de tempo de agente às metas, acompanhe o realizado nos últimos 7 dias e 6 semanas em Spend e, opcionalmente, redirecione novas sessões para longe de metas acima da cota (<a href="../ALLOCATION_EXPERIMENT.md">detalhes</a>). Configure orçamentos mensais do time em UTC, cotas, exportações CSV e avisos não bloqueantes em 80% e 100%.</td>
  </tr>
  <tr>
    <td><b>MCP somente leitura com OAuth</b></td>
    <td>Conecte apps de IA via OAuth em <code>/api/mcp</code> para ler metas, limites, propostas, registros de decisão, diretivas, pedidos do time e resumos atuando como o usuário conectado. Nenhuma ferramenta MCP cria, edita ou aprova metas; o escopo opcional <code>changes:evidence</code> anexa links de evidência rotulados (<a href="../MCP.md">configuração</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first e páginas de confiança embutidas</b></td>
    <td>Roda localmente em <code>127.0.0.1:3100</code> com um único arquivo SQLite e sem conta ou banco de dados externo (com Teammate Inbox ativado de fábrica), ou em modo self-hosted (<code>HOSTED=1</code>) com Turnstile, passkeys, OAuth do Google/GitHub, códigos por e-mail, retenção automatizada e páginas ao vivo em <code>/privacy</code> e <code>/trust</code> geradas a partir de <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Como funciona

```mermaid
flowchart LR
    People["Time e aprovadores (/app)"] --> Proposals["Metas e propostas versionadas"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Lançar / pausar / parar" --> CLI["CLI align e hooks (SQLite local)"]
    Proposals -- "OAuth somente leitura" --> MCP["/api/mcp (Servidor MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["Revisões BYOK e sandbox sem Docker / contêiner"]
    MCP -. "Metas, limites, briefs" .-> Agents
```

1. **As pessoas decidem no app web.** As metas carregam versões imutáveis, métricas, limites e fatias-alvo. Os aprovadores decidem as propostas e escolhem o momento de lançá-las para as sessões ativas.
2. **Hooks locais mantêm as sessões sincronizadas.** Hooks offline em Claude Code, Codex, Antigravity, Cursor e Gemini CLI leem apenas arquivos locais (nunca a rede), terminam em até 300 ms e disparam uma passada curta de `align sync` em segundo plano. Paradas e pausas de meta bloqueiam (fail-closed) assim que uma sincronização as traz para a máquina; uma chamada de ferramenta logo antes ainda é executada.
3. **Ações locais sensíveis ficam protegidas.** Revisões BYOK diretas (Anthropic, OpenAI ou endpoints locais), edições em sandbox sem Docker ou em contêiner selado e handoffs entre colegas `/app/h/<token>` exigem aprovação humana (macOS Touch ID ou Linux/SSH Ed25519 TTY; passkeys WebAuthn são usadas para login no navegador), registram recibos locais completos (`align sent --share-card`) e permitem desfazer sem sujeira.

---

<a id="quick-start"></a>
## Início rápido

Requer **Node.js 24 ou superior** e git. Tudo roda na sua máquina e não precisa de nenhuma conta externa. A primeira execução baixa pacotes e leva alguns minutos. O instalador obtém a última versão publicada, verificada pelo id do commit; execute-o de novo para atualizar.

```sh
# macOS ou Linux: a CLI align e o app web local, em ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Ou no macOS: a CLI pelo Homebrew e depois só o app web
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Inicie o app web local (escuta em 127.0.0.1:3100, arquivo SQLite único em data/)
cd ~/.align-app
npm run quickstart    # instala dependências, inicia o Align e abre o link de login preenchido
# ou manualmente: npm ci && npm run dev
```

Na primeira execução, o Align exibe a prévia pública interativa em `/` (sem precisar de login), cria uma conta **Local owner** (`owner@align.localhost`) e imprime um link único de login no terminal (também salvo em `data/v2/sign-in.txt`). Abra o link para criar um workspace ou explorar o workspace de exemplo **Northstar** já incluído.

```sh
# 2. Em outro terminal, pareie a CLI align com seu servidor local
align login --server http://127.0.0.1:3100   # aprove o código em /app/device
align install                                # instala hooks para os harnesses detectados (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Compartilhe as novas sessões de uma pasta com uma meta. Antes disso, nada chega ao seu agente e nenhum dado de sessão é enviado
cd ~/your-project
align goals                                  # as metas que você pode escolher
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # mostra o que será enviado
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # ativa
```

Agora inicie uma nova sessão do Claude Code ou do Codex nessa pasta: ela começa com a meta, suas medidas e seus limites. No Codex, abra antes `/hooks` e confie nos hooks do Align.

```sh
# 4. Opcional: revisões por modelo, edições em sandbox, aprovação e Teammate Inbox. Pede a chave de API do provedor
align on --provider anthropic                # ou openai (padrão), ou openai-compatible com --base-url e --model
                                             # no Linux, adicione --allow-software-key
align supervise up                           # o serviço usado por essas revisões e pela inbox; deixe rodando
```

Para o passo a passo completo (passkeys, convite de colegas, configuração do MCP e uso no dia a dia), veja [docs/user/getting-started.md](../user/getting-started.md). Para variáveis de ambiente, retenção, orçamentos do time, testes e self-hosting (`HOSTED=1`), veja [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Resumo da CLI

Comandos de nível superior para coordenação local, privacidade, orçamentos e fluxos entre colegas (rode `align advanced` para comandos de baixo nível; o prefixo `align v3 <subcommand>` continua disponível como alias de compatibilidade):

| Comando | O que faz |
| --- | --- |
| `align status` | Resumo unificado somente leitura de workspaces pareados, hooks ativos, revisões, Teammate Inbox e serviço local (compatível com `--json`) |
| `align doctor` | Verifica armazenamentos locais de estado, sondas dos hooks dos harnesses, status da chave de aprovação e conectividade online opcional (`--fix`, `--online`) |
| `align on` | Configura aprovação multiplataforma (macOS Touch ID ou Linux/SSH Ed25519 TTY), provedor BYOK (Anthropic / OpenAI / local), sandbox sem Docker ou em contêiner selado e Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Envia uma revisão redigida ou pedido `--change` para um colega ou gera um link de convite de handoff `/app/h/<token>` com zero bytes em repouso |
| `align sent` | Lista as revisões, edições e solicitações a colegas enviadas para fora da sua máquina (`align sent --show <sha256>` exibe os bytes exatos; `align sent --share-card` imprime um recibo de segurança Markdown sem código pronto para PR). Dados de sessões compartilhadas não aparecem nesta lista: `align sessions` mostra quais são compartilhadas |
| `align undo` | Desfaz a edição em sandbox mais recente aplicada no repositório atual |
| `align inbox` | Exibe revisões de código e pedidos de edição recebidos e enviados entre colegas (espelha `/app/inbox`) |
| `align approve <id>` | Aprova uma solicitação de colega (veja também `align decline`, `align withdraw`) |
| `align drafts <person> on` | Aplica pedidos de edição recebidos de um colega em uma nova branch de rascunho sem mexer nos seus arquivos locais |
| `align permissions` | Lista ou revoga permissões salvas para um repositório ou colega |
| `align limit <dollars>` | Define seu limite diário de gasto em USD |
| `align budget` | Inspeciona o orçamento mensal UTC do time na sua pasta (`align budget request` envia um pedido para aprovação) |
| `align data-sharing` | Revisa e controla quais metadados, `--signals`, achados derivados ou trechos podem sair da sua máquina |

Veja [packages/align-agent/README.md](../../packages/align-agent/README.md) para a referência completa da CLI, comandos inline `::align` dentro de sessões e supervisão local opcional (`align supervise`).

---

## Feito para confiança, não para hype

**Privacidade de sessão por padrão.** O tráfego dos provedores nunca passa pelo Align. As sessões continuam privadas na sua máquina até você compartilhar alguma explicitamente (`align share` ou `::align share`). Compartilhar envia apenas metadados por padrão; caminhos relativos do repositório e rótulos exigem `--signals`, achados derivados de limites ficam desativados por padrão (e restritos ao ambiente local no modo hospedado), e trechos deliberados exigem opt-in separado e confirmação explícita do trecho, audiência, finalidade e validade. O conteúdo das transcrições permanece nos arquivos originais.

**O que o Align ainda não faz:**

- **Não verifica evidências nem resultados.** Links de evidência recebem o rótulo de quem os adicionou (`self-reported` ou `agent-reported`) e nunca são checados automaticamente. O Align registra leituras de metas e recibos de entrega, não se o trabalho do agente realmente atingiu a meta.
- **Atualizações e pausas de metas chegam apenas a sessões conectadas pela CLI `align`, com fronteiras honestas por harness.** Atualizações, pedidos, paradas e travas chegam a sessões de Claude Code, Codex, Antigravity, Cursor e Gemini CLI rodando os hooks da CLI (com ressalvas conhecidas exibidas na interface, como o `WebSearch` hospedado do Codex ignorando `PreToolUse` e o consumo de tokens do Cursor marcado como não medido localmente). Um app de IA conectado apenas via MCP pode ler metas, mas não pode ser interrompido pelo Align.
- **Não sabe em qual versão da meta um app MCP se baseou.** Home e Apps mostram quando um app conectou pela última vez e quando leu as metas pela última vez, não como ele as utilizou.
- **Registros de decisão de metas não são assinados criptograficamente.** Os registros de decisão do workspace ficam no banco do Align sem assinaturas externas (separados das assinaturas locais de aprovação por hardware macOS Touch ID e chave de software Linux/SSH Ed25519 usadas em transferências e aprovações do Teammate Inbox, e das passkeys WebAuthn usadas no login do navegador, que nunca são misturadas na interface nem nos recibos).
- **Nenhum time externo concluiu uma avaliação independente ainda.** O Align está se preparando para os times piloto externos da Fase A (veja [docs/HOSTING.md](../HOSTING.md) e [docs/roadmap/active-work.md](../roadmap/active-work.md)).

---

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

---

## Comunidade e contribuições

Se o Align ajuda a manter seus agentes de código nos trilhos, deixe uma estrela no repositório, abra uma [issue](https://github.com/liminalworksinc/align/issues) com bugs ou atritos no fluxo, ou mande um [pull request](https://github.com/liminalworksinc/align/pulls). Contribuições em código, documentação e traduções do README em `docs/i18n/` são muito bem-vindas; veja [CONTRIBUTING.md](../../CONTRIBUTING.md) para começar e [SECURITY.md](../../SECURITY.md) para divulgação responsável.

<p align="center">
  Distribuído sob a <a href="../../LICENSE">Licença MIT</a>.<br>
  Construído por <strong>Sean Nejad</strong> e <strong>Shruti Rajagopal Nejad</strong> na Liminal.
</p>
