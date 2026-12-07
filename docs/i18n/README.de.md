<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Halte jeden Coding-Agenten auf dem freigegebenen Plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Halte jeden Coding-Agenten auf dem freigegebenen Plan.</strong><br>
  Versionierte Teamziele, isolierte Codex-Reviews, rückgängig machbare Sandbox-Änderungen mit macOS Touch ID-Bestätigung und ein Multiplayer-Teammate-Postfach für Claude Code und Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI-Status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub-Sterne"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Funktioniert mit Claude Code und Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokoll: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <b>Deutsch</b> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Schnellstart</a> · <a href="#how-it-works">Funktionsweise</a> · <a href="#why-align">Warum Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Befehle</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Betrieb &amp; Self-Hosting</a> · <a href="../../SECURITY.md">Sicherheit &amp; Vertrauen</a>
</p>

---

<a id="why-align"></a>
## Warum Align?

Coding-Agenten arbeiten schnell, und Pläne ändern sich noch schneller. Ohne eine gemeinsame Steuerungsschicht driften laufende Sessions auf die Spezifikation von gestern ab, Änderungen landen ungeprüft im Code, der Token-Verbrauch bleibt bis zur Rechnung unsichtbar und die Zusammenarbeit über mehrere Agenten hinweg endet beim Kopieren von Diffs in Slack.

| Problem | Ohne Align | Mit Align |
| --- | --- | --- |
| **Agenten-Drift** | Planänderungen liegen in Slack oder Notion, während laufende Sessions weiter nach der alten Spec bauen. | Unveränderliche, versionierte Ziele, explizite Freigabekreise, Zustellbestätigungen bei jedem Lesezugriff sowie Live-Direktiven für Replan, Hold oder Stop in laufenden Sessions. |
| **Unkontrollierte Edits & Reviews** | Ad-hoc-Shell-Läufe verändern dein Arbeitsverzeichnis ohne Audit-Trail oder Rollback. | Isolierte Codex-Reviews und Container-Sandbox-Edits mit macOS Touch ID-Bestätigung, Byte für Byte in `align sent` protokolliert und mit `align undo` rückgängig machbar. |
| **Unsichtbare Kosten** | Keine Transparenz darüber, welche Ziele Tokens verbrauchen oder wann ein Team sein Monatsbudget überschreitet. | Lokale Transkript-Verbrauchsmessung zu Listenpreisen, Zielanteile für Agentenzeit pro Ziel und monatliche Teambudgets mit Hinweisen bei 80 % und 100 %. |
| **Slack-Copy-Paste-Reviews** | Teammitglieder tauschen Patches im Chat aus und überschreiben sich gegenseitig Arbeitsdateien. | Multiplayer **Teammate Inbox** (`/app/inbox`) für einmalige Freigaben, gespeicherte Berechtigungen oder die Übernahme eingehender Änderungen auf einen neuen Draft-Branch (`align drafts`). |

---

## Was Align heute bietet

<table>
  <tr>
    <td><b>Versionierte Ziele &amp; Vorschläge</b></td>
    <td>Definiere Unternehmens- und Teamziele mit klaren Verantwortlichen, Kennzahlen und Grenzen (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Jede Person kann unter <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>) Änderungen vorschlagen, nur der Freigabekreis entscheidet (HTTP 403 für alle anderen), und <b>Freigeben ist nicht Ausrollen</b>: Verbundene Sessions bleiben auf der aktuellen Version, bis eine freigabeberechtigte Person das Update ausrollt.</td>
  </tr>
  <tr>
    <td><b>Live-Hooks für Claude Code &amp; Codex</b></td>
    <td>Kopple deinen Rechner mit der abhängigkeitsfreien <code>align</code>-CLI, ordne ausgewählte Sessions einem Ziel zu, erfasse den Token-Verbrauch lokal und liefere ausgerollte Ziel-Deltas, Replan-/Checkpoint-/Zielwechsel-Anfragen, Stopps und Fail-Closed-Ziel-Holds beim nächsten Prompt oder Tool-Aufruf aus.</td>
  </tr>
  <tr>
    <td><b>Isolierte Codex-Reviews &amp; Touch ID-Edits</b></td>
    <td>Führe unter macOS <code>align on</code> aus, um isolierte Codex-Code-Reviews und Container-Sandbox-Edits direkt aus deiner Coding-App zu aktivieren. Jede Übertragung erfordert macOS Touch ID (oder das Mac-Passwort), sofern keine gespeicherte Berechtigung greift, wird in <code>align sent</code> protokolliert, über <code>align limit</code> gedeckelt und mit <code>align undo</code> rückgängig gemacht.</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox</b></td>
    <td>Sende und empfange Code-Reviews und Änderungsanfragen zwischen Workspace-Kollegen unter <code>/app/inbox</code> oder per <code>align inbox</code>. Einmal freigeben, eine Repo-/Kollegen-Berechtigung speichern, ablehnen oder eingehende Änderungen auf einem frischen Draft-Branch ablegen, ohne dein Arbeitsverzeichnis anzufassen.</td>
  </tr>
  <tr>
    <td><b>Agentenzeit-Allokation &amp; Teambudgets</b></td>
    <td>Weise Zielen versionierte Zielanteile an der Agentenzeit zu, verfolge die tatsächlichen 7-Tage- und 6-Wochen-Werte unter Spend und lenke neue Sessions optional von überbuchten Zielen weg (<a href="../ALLOCATION_EXPERIMENT.md">Details</a>). Lege monatliche UTC-Teambudgets, Kontingente, CSV-Exporte und nicht blockierende Hinweise bei 80 % / 100 % fest.</td>
  </tr>
  <tr>
    <td><b>Read-only OAuth MCP</b></td>
    <td>Verbinde KI-Apps per OAuth mit <code>/api/mcp</code>, um Ziele, Grenzen, Vorschläge, Entscheidungsprotokolle, Direktiven, Team-Anfragen und Briefings im Namen des angemeldeten Nutzers zu lesen. Kein MCP-Tool kann Ziele anlegen, bearbeiten oder freigeben; das optionale <code>changes:evidence</code> hängt gekennzeichnete Nachweis-Links an (<a href="../MCP.md">Einrichtung</a>).</td>
  </tr>
  <tr>
    <td><b>Local-First &amp; integrierte Trust-Seiten</b></td>
    <td>Läuft lokal auf <code>127.0.0.1:3100</code> mit einer einzigen SQLite-Datei und ohne externe Abhängigkeiten oder selbst gehostet im Hosted-Modus (<code>HOSTED=1</code>) mit Passkeys, Google-/GitHub-OAuth, E-Mail-Codes, automatisierter Aufbewahrung sowie Live-Seiten unter <code>/privacy</code> und <code>/trust</code> direkt aus <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Funktionsweise

```mermaid
flowchart LR
    People["Team und Freigabekreis (/app)"] --> Proposals["Versionierte Ziele und Vorschläge"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Ausrollen / Hold / Stop" --> CLI["align CLI und Hooks (Lokales SQLite)"]
    Proposals -- "Read-only OAuth" --> MCP["/api/mcp (MCP-Server)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code- und Codex-Sessions"]
    CLI -- "macOS Touch ID" --> Sandbox["Isoliertes Codex-Review und umkehrbare Sandbox"]
    MCP -. "Ziele, Grenzen, Briefs" .-> Agents
```

1. **Menschen entscheiden in der Web-App.** Ziele tragen unveränderliche Versionen, Messgrößen, Grenzen und Zielanteile. Freigabeberechtigte entscheiden über Vorschläge und bestimmen den Zeitpunkt für den Rollout an laufende Sessions.
2. **Lokale Hooks halten Sessions synchron.** Hooks lesen ausschließlich lokale Dateien (nie das Netzwerk), beenden sich innerhalb von 300 ms und starten im Hintergrund einen kurzen `align sync`-Durchlauf. Stop-Sperren und Ziel-Holds greifen sofort im Fail-Closed-Modus.
3. **Sensible lokale Aktionen bleiben geschützt.** Isolierte Codex-Reviews, Sandbox-Edits und Kollegen-Anfragen werden per macOS Touch ID bestätigt, laufen in isolierten Containern, hinterlassen vollständige lokale Quittungen und lassen sich sauber rückgängig machen.

---

<a id="quick-start"></a>
## Schnellstart

Erfordert **Node.js 24 oder neuer**. Installiere die `align`-CLI mit einer Zeile und starte Align lokal in 30 Sekunden ohne externe Konten:

```sh
# CLI-Schnellinstallation in einer Zeile (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Lokale Web-App starten (bindet an 127.0.0.1:3100, einzelne SQLite-Datei in data/)
npm ci
npm run dev        # oder: npm run build && npm start
```

Beim ersten Start legt Align ein **Local owner**-Konto (`owner@align.localhost`) an und gibt einen einmaligen Anmelde-Link im Terminal aus (zusätzlich gespeichert in `data/v2/sign-in.txt`). Öffne ihn, um einen Workspace anzulegen oder den integrierten Beispiel-Workspace **Northstar** zu erkunden.

```sh
# 2. Die align-CLI mit dem lokalen Server koppeln
align login --server http://127.0.0.1:3100   # Code unter /app/device bestätigen
align install                                # Hooks für Claude Code und Codex installieren

# 3. Optional (macOS): Touch ID-Freigabe, isolierte Sandbox und Teammate Inbox aktivieren
align on
```

Den vollständigen Leitfaden (Passkeys, Kollegen einladen, MCP-Setup und täglicher Einsatz) findest du in [docs/user/getting-started.md](../user/getting-started.md). Umgebungsvariablen, Retention, Teambudgets, Tests und Self-Hosting (`HOSTED=1`) sind in [docs/OPERATIONS.md](../OPERATIONS.md) dokumentiert.

---

## CLI im Überblick

Die wichtigsten Befehle für lokale Koordination, Datenschutz, Budgets und Team-Workflows (das Präfix `align v3 <subcommand>` bleibt als Kompatibilitäts-Alias erhalten):

| Befehl | Funktion |
| --- | --- |
| `align on` | Konfiguriert macOS Touch ID-Freigabe (`/app/approval-key`), Provider-Key, isoliertes Sandbox-Image und Teammate Inbox |
| `align sent` | Listet jede Payload auf, die deinen Rechner verlassen hat (`align sent --show <sha256>` zeigt die exakten Bytes) |
| `align undo` | Macht die zuletzt im aktuellen Repository angewendete Sandbox-Änderung rückgängig |
| `align inbox` | Zeigt ein- und ausgehende Code-Reviews und Änderungsanfragen von Kollegen (entspricht `/app/inbox`) |
| `align approve <id>` | Gibt eine Kollegen-Anfrage frei (siehe auch `align decline`, `align withdraw`) |
| `align drafts <person> on` | Übernimmt eingehende Änderungsanfragen eines Kollegen auf einen neuen Draft-Branch, ohne deine Arbeitsdateien zu berühren |
| `align permissions` | Listet gespeicherte Berechtigungen für ein Repository oder einen Kollegen auf oder widerruft sie |
| `align limit <dollars>` | Setzt dein tägliches Ausgabenlimit in USD |
| `align budget` | Prüft das monatliche UTC-Teambudget deines Ordners (`align budget request` stellt einen Freigabeantrag) |
| `align data-sharing` | Prüft und steuert, welche Metadaten, `--signals`, abgeleiteten Befunde oder Auszüge deinen Rechner verlassen dürfen |

Siehe [packages/align-agent/README.md](../../packages/align-agent/README.md) für die vollständige CLI-Referenz, Inline-Session-Befehle mit `::align` und die optionale lokale Überwachung (`align supervise`).

---

## Gebaut für Vertrauen, nicht für Hype

**Session-Datenschutz standardmäßig.** Provider-Traffic läuft niemals über Align. Sessions bleiben privat auf deinem Rechner, bis du eine Session ausdrücklich teilst (`align share` oder `::align share`). Standardmäßig werden beim Teilen nur Metadaten gesendet; repo-relative Pfade und Labels erfordern `--signals`, abgeleitete Grenz-Befunde sind standardmäßig aus (und im Hosted-Modus rein lokal), und bewusste Auszüge erfordern ein separates Opt-in sowie die explizite Bestätigung von Passage, Empfängerkreis, Zweck und Ablaufzeit. Transkriptinhalte bleiben in ihren Originaldateien.

**Was Align noch nicht tut:**

- **Keine automatische Prüfung von Nachweisen oder Ergebnissen.** Nachweis-Links werden danach gekennzeichnet, wer sie hinzugefügt hat (`self-reported` oder `agent-reported`), und nicht geprüft. Align protokolliert Ziel-Lesezugriffe und Zustellbestätigungen, nicht ob die Arbeit eines Agenten das Ziel tatsächlich erfüllt hat.
- **Ziel-Updates und Holds erreichen nur Sessions mit angebundener `align`-CLI.** Updates, Anfragen, Stopps und Holds erreichen Claude Code- und Codex-Sessions mit aktiven CLI-Hooks. Eine KI-App, die nur über MCP angebunden ist, kann Ziele lesen, aber nicht von Align gestoppt werden.
- **Keine Aussage darüber, auf welcher Zielversion eine MCP-App gehandelt hat.** Home und Apps zeigen, wann sich eine App zuletzt verbunden und wann sie zuletzt Ziele gelesen hat, nicht wie sie diese verwendet hat.
- **Ziel-Entscheidungsprotokolle sind nicht kryptografisch signiert.** Workspace-Entscheidungsprotokolle liegen ohne externe Signaturen in der Datenbank von Align (getrennt von den macOS Touch ID-Bestätigungssignaturen für lokale Übertragungen und Teammate-Inbox-Freigaben).
- **Noch keine unabhängige Evaluierung durch ein externes Team.** Align ist ein aktiver Prototyp und wurde bisher noch nicht bei externen Teams produktiv eingesetzt.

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Align GitHub-Sterne-Verlauf" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Veröffentlicht unter der <a href="../../LICENSE">MIT-Lizenz</a>.<br>
  Entwickelt von <strong>Sean Nejad</strong> und <strong>Shruti Rajagopal Nejad</strong> bei Liminal.
</p>
