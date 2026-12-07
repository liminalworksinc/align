<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantenha cada agente de código alinhado ao plano aprovado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantenha cada agente de código alinhado ao plano aprovado.</strong><br>
  Metas de time versionadas, revisões isoladas do Codex, edições reversíveis em sandbox confirmadas com macOS Touch ID e uma caixa colaborativa entre colegas para Claude Code e Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status do CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrelas no GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Funciona com Claude Code e Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocolo: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <b>Português (Brasil)</b> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Início rápido</a> · <a href="#how-it-works">Como funciona</a> · <a href="#why-align">Por que Align</a> · <a href="../../packages/align-agent/README.md">CLI e comandos</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operações e self-hosting</a> · <a href="../../SECURITY.md">Segurança e confiança</a>
</p>

---

<a id="why-align"></a>
## Por que o Align?

Agentes de código evoluem rápido, e os planos mudam ainda mais rápido. Sem uma camada de controle compartilhada, as sessões continuam seguindo a spec de ontem, alterações caem no código sem revisão, o gasto com tokens fica invisível até a fatura chegar e o trabalho com agentes entre colegas vira colar diffs no Slack.

| Dor real | Sem Align | Com Align |
| --- | --- | --- |
| **Desvio dos agentes** | Mudanças de plano ficam paradas no Slack ou Notion enquanto sessões abertas seguem implementando a spec antiga. | Metas versionadas e imutáveis, conjuntos explícitos de aprovadores, recibos de entrega a cada leitura e diretivas ao vivo de replanejamento, pausa ou parada nas sessões em execução. |
| **Edições e revisões no modo YOLO** | Comandos avulsos no shell alteram sua working tree sem trilha de auditoria nem rollback. | Revisões isoladas com Codex e edições em sandbox de contêiner confirmadas com macOS Touch ID, registradas byte a byte em `align sent` e reversíveis com `align undo`. |
| **Gasto invisível** | Nenhuma visibilidade sobre quais metas queimam tokens ou quando o time estoura o orçamento mensal. | Medição local das transcrições a preço de tabela, fatias-alvo de tempo de agente por meta e orçamentos mensais do time com avisos em 80% e 100%. |
| **Code review via copia e cola no Slack** | Colegas trocam patches pelo chat e acabam sobrescrevendo arquivos uns dos outros. | **Teammate inbox** colaborativo (`/app/inbox`) para aprovar uma vez, salvar permissões ou aplicar edições recebidas em uma nova branch de rascunho (`align drafts`). |

---

## O que o Align entrega hoje

<table>
  <tr>
    <td><b>Metas e propostas versionadas</b></td>
    <td>Defina metas da empresa e do time com responsáveis claros, métricas e limites (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Qualquer pessoa pode propor mudanças em <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>), apenas o grupo de aprovadores decide (HTTP 403 para os demais) e <b>aprovar não significa lançar</b>: as sessões conectadas continuam na versão atual até que um aprovador faça o lançamento da atualização.</td>
  </tr>
  <tr>
    <td><b>Hooks em tempo real para Claude Code e Codex</b></td>
    <td>Pareie sua máquina com a CLI <code>align</code> sem dependências externas, compartilhe sessões escolhidas vinculadas a uma meta, meça o consumo de tokens localmente e entregue deltas de metas lançadas, pedidos de replanejamento, checkpoint ou troca de meta, paradas e travas fail-closed no próximo prompt ou chamada de ferramenta.</td>
  </tr>
  <tr>
    <td><b>Revisões isoladas do Codex e edições com Touch ID</b></td>
    <td>Rode <code>align on</code> no macOS para habilitar revisões isoladas de código com Codex e edições em sandbox de contêiner direto do seu app de código. Toda transferência exige macOS Touch ID (ou senha do Mac), salvo se houver permissão salva, fica registrada em <code>align sent</code>, limitada via <code>align limit</code> e reversível com <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox colaborativo</b></td>
    <td>Envie e receba revisões de código e pedidos de edição entre colegas do workspace em <code>/app/inbox</code> ou por <code>align inbox</code>. Aprove uma vez, salve uma permissão por repositório ou colega, recuse ou salve edições recebidas em uma nova branch de rascunho sem encostar na sua working tree.</td>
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
    <td>Roda localmente em <code>127.0.0.1:3100</code> com um único arquivo SQLite e zero dependências externas, ou em modo self-hosted (<code>HOSTED=1</code>) com passkeys, OAuth do Google/GitHub, códigos por e-mail, retenção automatizada e páginas ao vivo em <code>/privacy</code> e <code>/trust</code> geradas a partir de <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Como funciona

```mermaid
flowchart LR
    People["Time e aprovadores (/app)"] --> Proposals["Metas e propostas versionadas"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Lançar / pausar / parar" --> CLI["CLI align e hooks (SQLite local)"]
    Proposals -- "OAuth somente leitura" --> MCP["/api/mcp (Servidor MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Sessões de Claude Code e Codex"]
    CLI -- "macOS Touch ID" --> Sandbox["Revisão Codex isolada e sandbox reversível"]
    MCP -. "Metas, limites, briefs" .-> Agents
```

1. **As pessoas decidem no app web.** As metas carregam versões imutáveis, métricas, limites e fatias-alvo. Os aprovadores decidem as propostas e escolhem o momento de lançá-las para as sessões ativas.
2. **Hooks locais mantêm as sessões sincronizadas.** Os hooks leem apenas arquivos locais (nunca a rede), terminam em até 300 ms e disparam uma passada curta de `align sync` em segundo plano. Travas de parada e pausas de meta aplicam bloqueio imediato (fail-closed).
3. **Ações locais sensíveis ficam protegidas.** Revisões isoladas do Codex, edições em sandbox e solicitações de colegas são confirmadas com macOS Touch ID, rodam em contêineres isolados, mantêm recibos locais completos e permitem desfazer sem sujeira.

---

<a id="quick-start"></a>
## Início rápido

Requer **Node.js 24 ou superior**. Instale a CLI `align` em uma única linha e suba o Align localmente em 30 segundos sem nenhuma conta externa:

```sh
# Instalação rápida da CLI em uma linha (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Inicie o app web local (escuta em 127.0.0.1:3100, arquivo SQLite único em data/)
npm ci
npm run dev        # ou: npm run build && npm start
```

Na primeira execução, o Align cria uma conta **Local owner** (`owner@align.localhost`) e imprime um link único de login no terminal (também salvo em `data/v2/sign-in.txt`). Abra o link para criar um workspace ou explorar o workspace de exemplo **Northstar** já incluído.

```sh
# 2. Pareie a CLI align com seu servidor local
align login --server http://127.0.0.1:3100   # aprove o código em /app/device
align install                                # instala os hooks do Claude Code e Codex

# 3. Opcional (macOS): ative confirmação por Touch ID, sandbox isolado e Teammate Inbox
align on
```

Para o passo a passo completo (passkeys, convite de colegas, configuração do MCP e uso no dia a dia), veja [docs/user/getting-started.md](../user/getting-started.md). Para variáveis de ambiente, retenção, orçamentos do time, testes e self-hosting (`HOSTED=1`), veja [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Resumo da CLI

Comandos de nível superior para coordenação local, privacidade, orçamentos e fluxos entre colegas (o prefixo `align v3 <subcommand>` continua disponível como alias de compatibilidade):

| Comando | O que faz |
| --- | --- |
| `align on` | Configura a confirmação por macOS Touch ID (`/app/approval-key`), chave do provedor, imagem de sandbox isolado e Teammate Inbox |
| `align sent` | Lista cada payload enviado para fora da sua máquina (`align sent --show <sha256>` exibe os bytes exatos) |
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
- **Atualizações e pausas de metas chegam apenas a sessões conectadas pela CLI `align`.** Atualizações, pedidos, paradas e travas chegam a sessões do Claude Code e Codex rodando os hooks da CLI. Um app de IA conectado apenas via MCP pode ler metas, mas não pode ser interrompido pelo Align.
- **Não sabe em qual versão da meta um app MCP se baseou.** Home e Apps mostram quando um app conectou pela última vez e quando leu as metas pela última vez, não como ele as utilizou.
- **Registros de decisão de metas não são assinados criptograficamente.** Os registros de decisão do workspace ficam no banco do Align sem assinaturas externas (separados das assinaturas de confirmação via macOS Touch ID usadas em transferências locais e aprovações do Teammate Inbox).
- **Nenhum time externo concluiu uma avaliação independente ainda.** O Align é um protótipo ativo que ainda não foi implantado para times externos.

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Histórico de estrelas do Align" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Distribuído sob a <a href="../../LICENSE">Licença MIT</a>.<br>
  Construído por <strong>Sean Nejad</strong> e <strong>Shruti Rajagopal Nejad</strong> na Liminal.
</p>
