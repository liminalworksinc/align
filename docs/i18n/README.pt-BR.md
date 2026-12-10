<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantenha cada agente de código alinhado ao plano aprovado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantenha cada agente de código alinhado ao plano aprovado.</strong><br>
  Inspecione o trabalho dos agentes, coordene-o com as metas aprovadas e escolha quando ativar controles autorizados por pessoas.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status do CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrelas no GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocolo: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID e Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <b>Português (Brasil)</b> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Comece pelo seu fluxo de trabalho</a> · <a href="#see-it-in-action">Veja na prática</a> · <a href="#quick-start">Início rápido</a> · <a href="#how-it-works">Como funciona</a> · <a href="#why-align">Por que Align</a> · <a href="../../packages/align-agent/README.md">CLI e comandos</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operações e self-hosting</a> · <a href="../../SECURITY.md">Segurança e confiança</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Comece pelo seu fluxo de trabalho

Já tem agentes, regras, memória ou um harness próprio? Não precisa substituí-los para avaliar o Align. Comece com dados sintéticos e examine as evidências adicionais.

- Observar: briefs locais, histórico de ferramentas, mudanças de instruções, colisões e estimativas de gasto conforme a cobertura do adaptador. [Avaliar um harness existente](../user/evaluate-existing-harness.md).
- Coordenar: metas versionadas, decisões, lançamento de mudanças, recibos de entrega e compartilhamento explícito. [Início rápido](#quick-start).
- Controlar (opcional): bloqueios de metas compatíveis, steering, guardrails, revisões autorizadas e edições em sandbox. [CLI](../../packages/align-agent/README.md).

Esta página descreve o código-fonte. Uma CLI publicada pode estar atrás de main mesmo com o mesmo número de versão. Confira o commit da release. A README em inglês e a documentação dessa revisão são a referência completa. [Releases da CLI](https://github.com/liminalworksinc/align/releases) · [Referência em inglês](../../README.md).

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

Os agentes produzem trabalho enquanto os planos mudam. Align conecta decisões humanas, execução observada e evidências. Um recibo de entrega não comprova que o plano foi seguido.

---

## Recursos neste código-fonte

- Adaptadores para Claude Code, Codex, Antigravity, Cursor, Gemini CLI e OpenCode. Eventos, medição e controles variam por adaptador; hooks que falham ou são contornados podem limitar a cobertura. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Metas e propostas: membros habilitados propõem alterações, aprovadores decidem; aprovação não é lançamento. OAuth MCP lê metas autorizadas e pode anexar links de evidência com opt-in, mas não aprova metas nem interrompe clientes conectados apenas via MCP. [MCP](../MCP.md).
- Supervisão local: briefs, log de execução, origem das instruções e sinais de atenção no ledger local. Não é estritamente somente leitura; algumas ferramentas alteram atribuições de projetos. Steering, guardrails, wake, proxy e OTLP são opcionais. [Avaliar um harness existente](../user/evaluate-existing-harness.md).
- Revisões BYOK opcionais, edições de patch em worktree sem Docker ou execução em contêiner ativada explicitamente. Transferências compatíveis exigem autorização ou permissão salva aplicável. Touch ID usa Secure Enclave; a chave de software Linux/SSH exige opt-in explícito no código atual. WebAuthn é para login no navegador. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox e links de handoff: o convite por si só não envia conteúdo-fonte, mas destinatário, resumo redigido e metadados vão ao servidor do workspace. Gastos são estimativas e orçamentos, com cobertura variável. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Como funciona

Pessoas definem e aprovam o plano, depois lançam as alterações. Hooks compatíveis leem estado local e podem sincronizar em segundo plano. Controles ativos são ativados à parte; recibos não comprovam resultados.

[Recursos e limites completos](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Início rápido

Requer Node.js 24 ou superior. Escolha uma opção; instalação de dependências e build podem levar tempo.

### A. Aplicação web local e CLI compilada do código (macOS / Linux)

Revise o script e a previsão de alterações antes de executá-lo. A instalação completa clona o repositório em ~/.align-app por padrão e compila a CLI. Para reprodução, escolha um commit revisado.

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --dry-run
bash align-install.sh
```

```sh
cd ~/.align-app
npm run quickstart
```

A aplicação escuta em 127.0.0.1:3100 por padrão. Abra o link de login de uso único e explore o workspace Northstar antes de conectar agentes reais. Mantenha o código privado.

### B. Apenas CLI (servidor existente ou supervisão local)

Escolha somente um destes métodos. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

Ou use o script revisado de A (macOS / Linux) com as somas de verificação da release fixada:

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --cli-only --dry-run
bash align-install.sh --cli-only
```

```sh
align --version
align doctor
```

Essas instalações não criam a aplicação web nem seu checkout. Confira a revisão da release; doctor pode informar configurações opcionais ausentes.

### Conecte um harness quando necessário

Para o servidor local de A, especifique o endereço. Sem ele, login pode escolher um servidor hospedado ou salvo. Revise as mudanças nos hooks antes de instalar o adaptador escolhido. Comece em uma conta isolada.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

A observação local inicial não requer pareamento de workspace nem align on. Siga o guia de avaliação sem registrar MCP ou ativar controles. Habilite BYOK e outros controles após revisar os fluxos de dados. [Avaliar um harness existente](../user/evaluate-existing-harness.md).

---

## Resumo da CLI

Comandos selecionados; todas as opções constam da referência CLI.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Avaliar um harness existente](../user/evaluate-existing-harness.md)

---

## Feito para confiança, não para hype

Compartilhar com o workspace envia metadados por padrão; sinais, achados e trechos adicionais exigem os opt-ins correspondentes. A supervisão local pode guardar prompts, argumentos de ferramentas e resultados em um ledger separado (~/.align-local). Eventos brutos têm retenção padrão de 7/14/30 dias; agregações e registros selecionados permanecem por mais tempo. Desinstalar não apaga o ledger ou transcrições originais.

Conexões com provedores, proxy local/OTLP opcional e modelos de decisão têm fluxos próprios. Revise destinos e configurações; não presuma ausência de tráfego de rede.

Align não verifica independentemente links de evidência ou resultados, não comprova raciocínio arquitetural nem diagnostica automaticamente toda correção recorrente. Registros de decisão do workspace não são assinados criptograficamente. Clientes apenas MCP não podem ser interrompidos. Auditoria de históricos e recomendações gerais são experimentais. Nenhuma avaliação externa independente foi concluída.

[Dados e limpeza](../user/evaluate-existing-harness.md#data-and-cleanup) · [Segurança e retenção](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
