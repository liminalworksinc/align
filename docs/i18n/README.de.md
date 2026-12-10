<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Halte jeden Coding-Agenten auf dem freigegebenen Plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Halte jeden Coding-Agenten auf dem freigegebenen Plan.</strong><br>
  Untersuche die Arbeit deiner Agenten, koordiniere sie anhand freigegebener Ziele und aktiviere menschlich autorisierte Kontrollen nur bei Bedarf.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI-Status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub-Sterne"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokoll: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID und Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <b>Deutsch</b> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Mit dem eigenen Workflow beginnen</a> · <a href="#see-it-in-action">In Aktion sehen</a> · <a href="#quick-start">Schnellstart</a> · <a href="#how-it-works">Funktionsweise</a> · <a href="#why-align">Warum Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Befehle</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Betrieb &amp; Self-Hosting</a> · <a href="../../SECURITY.md">Sicherheit &amp; Vertrauen</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Mit dem eigenen Workflow beginnen

Du hast bereits Coding-Agenten, Regeln oder einen eigenen Harness? Für eine erste Bewertung musst du nichts davon ersetzen. Beginne mit synthetischen Daten und prüfe, welche zusätzlichen Belege Align liefert.

- Beobachten: lokale Ausführungsprotokolle, Briefings, Regeländerungen, Kollisionen und geschätzte Kosten im Rahmen der Adapterabdeckung. [Vorhandenen Harness evaluieren](../user/evaluate-existing-harness.md).
- Koordinieren: versionierte Ziele, Freigaben, Veröffentlichung von Änderungen, Empfangsbelege und explizite Freigabe von Sitzungen. [Schnellstart](#quick-start).
- Kontrollieren (optional): unterstützte Zielstopps, lokale Steuerung, Guardrails, autorisierte Reviews und Sandbox-Änderungen. [CLI](../../packages/align-agent/README.md).

Diese Seite beschreibt den Quellstand. Veröffentlichte CLI-Artefakte können gegenüber main zurückliegen, auch bei gleicher Versionsnummer. Prüfe den Release-Commit. Die englische README und die Dokumentation des gewählten Commits sind die vollständige Referenz. [CLI-Releases](https://github.com/liminalworksinc/align/releases) · [Englische Referenz](../../README.md).

---

<a id="see-it-in-action"></a>
## In Aktion sehen

**Öffentliche Startseite und interaktive Vorschau der Northstar-Kontrollschleife (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Öffentliche Align-Startseite und interaktive Vorschau der Northstar-Kontrollschleife" width="100%">
  </picture>
</p>

**Multiplayer Teammate Inbox (`/app/inbox`) mit der 4-Punkte-Navigation für den täglichen Workspace-Ablauf:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align Teammate Inbox und 4-Punkte-Navigation für den täglichen Workspace-Ablauf" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Warum Align?

Agenten können viel Arbeit erzeugen, während sich der Plan ändert. Align macht die Beziehung zwischen menschlicher Entscheidung, beobachteter Ausführung und Belegen sichtbar. Ein Empfangsbeleg ist kein Nachweis der Planbefolgung.

---

## Funktionen in diesem Quellstand

- Adapter für Claude Code, Codex, Antigravity, Cursor, Gemini CLI und OpenCode; Ereignisse, Kostenmessung und Durchsetzung unterscheiden sich. Ein abgestürzter oder umgangener Hook kann die Abdeckung einschränken. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Ziele und Vorschläge: Berechtigte Mitglieder schlagen Änderungen vor, festgelegte Personen genehmigen sie; Genehmigung und Veröffentlichung sind getrennt. OAuth MCP liest autorisierte Ziele und kann bei explizitem Opt-in Beleglinks hinzufügen, aber keine Ziele genehmigen oder reine MCP-Clients stoppen. [MCP](../MCP.md).
- Lokale Supervision: Briefings, Ausführungslog, Regelprovenienz und Hinweise aus dem lokalen Ledger. Sie ist nicht strikt schreibgeschützt; einige Werkzeuge ändern Projektzuordnungen. Aktive Steuerung, Guardrails, Wake, Proxy und OTLP sind optional. [Vorhandenen Harness evaluieren](../user/evaluate-existing-harness.md).
- Optionale Reviews mit eigenem Provider (BYOK), Patch-Worktree-Änderungen ohne Docker oder explizit aktivierte Container-Ausführung. Unterstützte Transfers erfordern eine Freigabe oder eine passende gespeicherte Berechtigung. Touch ID nutzt Secure Enclave; Linux/SSH-Softwarekeys müssen im aktuellen Quellstand ausdrücklich aktiviert werden. WebAuthn dient der Browseranmeldung. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox und Übergabelinks: Die Einladung allein lädt keinen Quellinhalt hoch; Empfänger, redigierte Zusammenfassung und Metadaten gehen an den Workspace-Server. Kostenansichten bieten Schätzungen und Budgets, nicht vollständige Abdeckung jedes Providers. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Funktionsweise

Menschen definieren und genehmigen einen Plan und veröffentlichen Änderungen. Unterstützte Hooks lesen lokale Zustände und können im Hintergrund synchronisieren. Optionale Kontrollen werden separat aktiviert; die Belege bleiben von der Bewertung des Ergebnisses getrennt.

[Vollständige Funktionen und Grenzen](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Schnellstart

Voraussetzung: Node.js 24 oder neuer. Wähle einen Installationsweg. Installation und Builds können Zeit benötigen.

### A. Lokale Web-App und CLI aus dem Quellcode (macOS / Linux)

Lies das Installationsskript und die geplanten Änderungen vor der Ausführung. Die vollständige Installation erstellt standardmäßig ~/.align-app und baut die CLI. Für Wiederholbarkeit verwende einen geprüften Commit.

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

Die App startet standardmäßig auf 127.0.0.1:3100. Öffne den einmaligen Anmeldelink und den Northstar-Beispielworkspace, bevor du echte Agenten verbindest. Halte den Code privat.

### B. Nur CLI (bestehender Server oder lokale Supervision)

Wähle genau eine der beiden Methoden. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

Alternativ das geprüfte Skript von A (macOS / Linux) mit den festgelegten Release-Prüfsummen:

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

Die CLI-Installation erstellt keine Web-App und keinen App-Checkout. Vergleiche die Release-Revision; doctor kann fehlende optionale Einrichtung melden.

### Erst bei Bedarf verbinden

Für die lokale App aus A verwende die explizite Serveradresse. Ohne Adresse kann login einen gehosteten oder gespeicherten Server wählen. Prüfe vor der Installation die Änderungen an einem ausgewählten Harness. Verwende zuerst ein isoliertes Testkonto.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

Für die erste lokale Beobachtung sind weder Workspace-Pairing noch align on erforderlich. Nutze die Evaluationsanleitung; dort bleiben MCP-Registrierung und aktive Funktionen aus. Aktiviere BYOK und weitere Kontrollen erst nach Prüfung der Datenwege. [Vorhandenen Harness evaluieren](../user/evaluate-existing-harness.md).

---

## CLI im Überblick

Ausgewählte Befehle; die vollständige CLI-Referenz enthält alle Optionen.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Vorhandenen Harness evaluieren](../user/evaluate-existing-harness.md)

---

## Gebaut für Vertrauen, nicht für Hype

Workspace-Freigaben senden standardmäßig Metadaten; zusätzliche Signale, Befunde und Ausschnitte erfordern die vorgesehenen Opt-ins. Die lokale Supervision kann Prompts, Tool-Argumente und Ergebnisse in einem getrennten Ledger (~/.align-local) speichern. Rohereignisse haben standardmäßig 7/14/30 Tage Aufbewahrung; Rollups und ausgewählte Datensätze bleiben länger erhalten. Deinstallation löscht weder dieses Ledger noch Originaltranskripte.

Providerverbindungen, optionaler lokaler Proxy/OTLP und Entscheidungsmodelle haben eigene Datenwege. Keine blanket Garantie für fehlenden Netzwerkverkehr; prüfe Einstellungen und Empfänger.

Align prüft Beleglinks oder Ergebnisse nicht unabhängig, beweist keine architektonische Analyse und erkennt nicht automatisch jede wiederkehrende Korrektur. Entscheidungsdatensätze im Workspace sind nicht kryptografisch signiert. Reine MCP-Apps können Ziele lesen, aber nicht angehalten werden. Historische Run-Audits und allgemeine Empfehlungen sind experimentell. Eine unabhängige externe Evaluation ist noch nicht abgeschlossen.

[Daten und Bereinigung](../user/evaluate-existing-harness.md#data-and-cleanup) · [Sicherheit und Aufbewahrung](../trust/security-overview.md) · [Retention](../RETENTION.md)

---

## Dokumentation & Architektur

| Thema | Referenz |
| --- | --- |
| Einstieg & täglicher Workflow | [Erste Schritte](../user/getting-started.md) · [Projektübersicht](../README.md) |
| CLI, Hooks, Sandbox & Supervision | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire-Vertrag](../v2/WIRE.md) |
| Konfiguration, Budgets, Admin & Tests | [Betrieb & Konfiguration](../OPERATIONS.md) |
| Self-Hosting & Docker- / Fly.io-Deploy | [Hosting-Leitfaden](../HOSTING.md) · [Aufbewahrungsfristen](../RETENTION.md) |
| KI-Apps per OAuth MCP verbinden | [MCP-Einrichtung](../MCP.md) |
| Verhaltensspezifikationen | [`specs/align/spec.md`](../../specs/align/spec.md) · [Allokations-Experiment](../ALLOCATION_EXPERIMENT.md) |
| Sicherheit, Datenschutz & Schwachstellen melden | [Sicherheitsübersicht](../trust/security-overview.md) · [Datenschutzerklärung](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Mitwirken & Übersetzungen | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Verhaltenskodex](../../CODE_OF_CONDUCT.md) |

---

## Community & Mitwirken

Wenn Align dir hilft, deine Coding-Agenten auf Kurs zu halten, gib dem Repository einen Stern, erstelle ein [Issue](https://github.com/liminalworksinc/align/issues) bei Bugs oder Reibungspunkten im Workflow oder reiche einen [Pull Request](https://github.com/liminalworksinc/align/pulls) ein. Beiträge zu Code, Dokumentation und README-Übersetzungen unter `docs/i18n/` sind willkommen; starte mit [CONTRIBUTING.md](../../CONTRIBUTING.md) und beachte [SECURITY.md](../../SECURITY.md) für verantwortungsvolle Meldungen.

<p align="center">
  Veröffentlicht unter der <a href="../../LICENSE">MIT-Lizenz</a>.<br>
  Entwickelt von <strong>Sean Nejad</strong> und <strong>Shruti Rajagopal Nejad</strong> bei Liminal.
</p>
