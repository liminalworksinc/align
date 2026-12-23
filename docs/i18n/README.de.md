<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Halte jeden Coding-Agenten auf dem freigegebenen Plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Halte jeden Coding-Agenten auf dem freigegebenen Plan.</strong><br>
  Versionierte Teamziele, Multi-Provider-BYOK-Reviews, rückgängig machbare Sandboxes ohne Docker oder im abgeschotteten Container mit plattformübergreifender Freigabe sowie eine Multiplayer-Teammate-Inbox für Claude Code, Codex, Antigravity, Cursor und Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI-Status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub-Sterne"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Funktioniert mit Claude Code, Codex, Antigravity, Cursor und Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokoll: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID und Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <b>Deutsch</b> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">In Aktion sehen</a> · <a href="#quick-start">Schnellstart</a> · <a href="#how-it-works">Funktionsweise</a> · <a href="#why-align">Warum Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Befehle</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Betrieb &amp; Self-Hosting</a> · <a href="../../SECURITY.md">Sicherheit &amp; Vertrauen</a>
</p>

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

Coding-Agenten arbeiten schnell, und Pläne ändern sich noch schneller. Ohne eine gemeinsame Steuerungsschicht driften laufende Sessions auf die Spezifikation von gestern ab, Änderungen landen ungeprüft im Code, der Token-Verbrauch bleibt bis zur Rechnung unsichtbar und die Zusammenarbeit über mehrere Agenten hinweg endet beim Kopieren von Diffs in Slack.

| Problem | Ohne Align | Mit Align |
| --- | --- | --- |
| **Agenten-Drift** | Planänderungen liegen in Slack oder Notion, während laufende Sessions weiter nach der alten Spec bauen. | Unveränderliche, versionierte Ziele, explizite Freigabekreise, Zustellbestätigungen bei jedem Lesezugriff sowie Live-Direktiven für Replan, Hold oder Stop über Claude Code, Codex, Antigravity, Cursor und Gemini CLI hinweg. |
| **Unkontrollierte Edits & Reviews** | Ad-hoc-Shell-Läufe verändern dein Arbeitsverzeichnis ohne Audit-Trail oder Rollback. | Multi-Provider-BYOK-Reviews (Anthropic, OpenAI oder lokale OpenAI-kompatible Endpunkte), Sandbox-Edits ohne Docker (`patch_worktree`) oder im abgeschotteten Container mit plattformübergreifender lokaler Freigabe (macOS Touch ID oder Linux/SSH Ed25519 TTY; WebAuthn-Passkeys für die Browser-Anmeldung), Byte-für-Byte-Quittungen (`align sent --share-card`) und sofortiges `align undo`. |
| **Unsichtbare Kosten** | Keine Transparenz darüber, welche Ziele Tokens verbrauchen oder wann ein Team sein Monatsbudget überschreitet. | Lokale Transkript-Verbrauchsmessung zu Listenpreisen (mit ehrlicher Kennzeichnung als nicht gemessen, wo ein Harness in der Cloud intransparent ist), Zielanteile für Agentenzeit pro Ziel und monatliche Teambudgets mit Hinweisen bei 80 % und 100 %. |
| **Slack-Copy-Paste-Reviews** | Teammitglieder tauschen Patches im Chat aus und überschreiben sich gegenseitig Arbeitsdateien. | Multiplayer **Teammate Inbox** (`/app/inbox`) und `/app/h/<token>`-Übergabe-Einladungslinks ohne ruhende Daten für einmalige Freigaben, gespeicherte Berechtigungen oder die Übernahme eingehender Änderungen auf einen neuen Draft-Branch (`align drafts`). |

---

## Was Align heute bietet

<table>
  <tr>
    <td><b>Versionierte Ziele &amp; Vorschläge</b></td>
    <td>Definiere Unternehmens- und Teamziele mit klaren Verantwortlichen, Kennzahlen und Grenzen (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Jede Person kann unter <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>) Änderungen vorschlagen, nur der Freigabekreis entscheidet (HTTP 403 für alle anderen), und <b>Freigeben ist nicht Ausrollen</b>: Verbundene Sessions bleiben auf der aktuellen Version, bis eine freigabeberechtigte Person das Update ausrollt. Wem ein Ziel gehört, kann eine neue Version auch direkt ohne Vorschlag speichern; die Sessions des Ziels erhalten sie beim nächsten Turn.</td>
  </tr>
  <tr>
    <td><b>Live-Hooks über 5 Coding-Harnesses</b></td>
    <td>Kopple deinen Rechner mit der abhängigkeitsfreien <code>align</code>-CLI für <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> und <b>Gemini CLI</b> (sowie OpenCode). Offline-Hooks laufen unter einer Frist von 300 ms, erfassen den lokalen Token-Verbrauch, melden Fähigkeiten und Durchsetzungsstatus transparent und liefern ausgerollte Ziel-Deltas, Replan-/Checkpoint-/Zielwechsel-Anfragen, Stopps und Fail-Closed-Ziel-Holds beim nächsten Prompt oder Tool-Aufruf aus.</td>
  </tr>
  <tr>
    <td><b>Multi-Provider-BYOK, Sandbox ohne Docker &amp; Cross-OS-Freigabe</b></td>
    <td>Starte <code>align on</code> mit <b>Anthropic</b>-, <b>OpenAI</b>- oder <b>lokalen / OpenAI-kompatiblen</b> BYOK-Endpunkten über direktes TLS (Prompts laufen niemals über Align als Proxy). Starte sofort im <b>Zero-Docker</b>-Modus Tier 1 (<code>patch_worktree</code>) oder wechsle auf einen abgeschotteten Tier-2-Container ohne Netzwerk (<code>align sandbox setup</code>). Jede sensible Übertragung wird lokal per <b>macOS Touch ID</b> (Secure Enclave P-256) oder Linux/SSH-<b>Ed25519-TTY-Softwareschlüssel</b> bestätigt (die Browser-Anmeldung unterstützt zudem <b>WebAuthn-Passkeys</b>), Byte für Byte in <code>align sent</code> protokolliert, per <code>align sent --share-card</code> als PR-fertige Markdown-Karte exportiert, über <code>align limit</code> gedeckelt und mit <code>align undo</code> sauber rückgängig gemacht.</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox &amp; <code>/app/h/&lt;token&gt;</code>-Übergaben</b></td>
    <td>Sende und empfange Code-Reviews und Änderungsanfragen zwischen Teammitgliedern über <code>align ask</code>, <code>/app/inbox</code> oder <code>align inbox</code>. Teile <code>/app/h/&lt;token&gt;</code>-Übergabelinks ohne ruhende Daten mit Kollegen, die noch nicht in deinem Workspace sind (kein einziges Quellcode-Byte wird hochgeladen, bevor beide Seiten bestätigen), gib einmalig frei, speichere eine Repo-/Kollegen-Berechtigung, lehne ab oder lege eingehende Änderungen auf einem frischen Draft-Branch (<code>align drafts</code>) ab, ohne dein Arbeitsverzeichnis anzufassen.</td>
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
    <td>Läuft lokal auf <code>127.0.0.1:3100</code> mit einer einzigen SQLite-Datei und ohne externes Konto oder externe Datenbank (Teammate Inbox standardmäßig aktiviert) oder selbst gehostet im Hosted-Modus (<code>HOSTED=1</code>) mit Turnstile, Passkeys, Google-/GitHub-OAuth, E-Mail-Codes, automatisierter Aufbewahrung sowie Live-Seiten unter <code>/privacy</code> und <code>/trust</code> direkt aus <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Funktionsweise

```mermaid
flowchart LR
    People["Team und Freigabekreis (/app)"] --> Proposals["Versionierte Ziele und Vorschläge"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Ausrollen / Hold / Stop" --> CLI["align CLI und Hooks (Lokales SQLite)"]
    Proposals -- "Read-only OAuth" --> MCP["/api/mcp (MCP-Server)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK-Reviews & Zero-Docker- / Container-Sandbox"]
    MCP -. "Ziele, Grenzen, Briefs" .-> Agents
```

1. **Menschen entscheiden in der Web-App.** Ziele tragen unveränderliche Versionen, Messgrößen, Grenzen und Zielanteile. Freigabeberechtigte entscheiden über Vorschläge und bestimmen den Zeitpunkt für den Rollout an laufende Sessions.
2. **Lokale Hooks halten Sessions synchron.** Offline-Hooks für Claude Code, Codex, Antigravity, Cursor und Gemini CLI lesen ausschließlich lokale Dateien (nie das Netzwerk), beenden sich innerhalb von 300 ms und starten im Hintergrund einen kurzen `align sync`-Durchlauf. Stopps und Ziel-Holds blockieren (fail-closed), sobald ein Sync sie auf den Rechner gebracht hat; ein Tool-Aufruf kurz davor läuft noch.
3. **Sensible lokale Aktionen bleiben geschützt.** Direkte BYOK-Reviews (Anthropic, OpenAI oder lokale Endpunkte), Sandbox-Edits ohne Docker oder im abgeschotteten Container sowie `/app/h/<token>`-Übergaben an Kollegen erfordern menschliche Freigabe (macOS Touch ID oder Linux/SSH Ed25519 TTY; WebAuthn-Passkeys dienen der Browser-Anmeldung), erstellen vollständige lokale Quittungen (`align sent --share-card`) und lassen sich sauber rückgängig machen.

---

<a id="quick-start"></a>
## Schnellstart

Erfordert **Node.js 24 oder neuer** und git. Alles läuft auf deinem Rechner und braucht kein externes Konto. Der erste Start lädt Pakete herunter und dauert einige Minuten. Der Installer holt die neueste veröffentlichte Version, geprüft anhand ihrer Commit-ID; ein erneuter Aufruf aktualisiert sie.

```sh
# macOS oder Linux: die align-CLI und die lokale Web-App in ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Oder unter macOS: die CLI über Homebrew, danach nur die Web-App
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Lokale Web-App starten (bindet an 127.0.0.1:3100, einzelne SQLite-Datei in data/)
cd ~/.align-app
npm run quickstart    # installiert Pakete, startet Align und öffnet den vorausgefüllten Anmelde-Link
# oder manuell: npm ci && npm run dev
```

Beim ersten Start stellt Align die interaktive öffentliche Vorschau unter `/` bereit (kein Login nötig), legt ein **Local owner**-Konto (`owner@align.localhost`) an und gibt einen einmaligen Anmelde-Link im Terminal aus (zusätzlich gespeichert in `data/v2/sign-in.txt`). Öffne ihn, um einen Workspace anzulegen oder den integrierten Beispiel-Workspace **Northstar** zu erkunden.

```sh
# 2. In einem weiteren Terminal die align-CLI mit dem lokalen Server koppeln
align login --server http://127.0.0.1:3100   # Code unter /app/device bestätigen
align install                                # Hooks für erkannte Harnesses installieren (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Neue Sessions eines Ordners für ein Ziel teilen. Vorher erreicht nichts deinen Agenten und es werden keine Session-Daten gesendet
cd ~/your-project
align goals                                  # die wählbaren Ziele
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # zeigt, was gesendet wird
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # schaltet es ein
```

Starte nun in diesem Ordner eine neue Claude-Code- oder Codex-Session: Sie beginnt mit dem Ziel, seinen Messgrößen und Grenzen. Öffne in Codex zuerst `/hooks` und vertraue den Align-Hooks.

```sh
# 4. Optional: Modell-Reviews, Sandbox-Änderungen, Freigabe und Teammate Inbox. Fragt nach dem API-Schlüssel des Providers
align on --provider anthropic                # oder openai (Standard) oder openai-compatible mit --base-url und --model
                                             # unter Linux --allow-software-key ergänzen
align supervise up                           # der Dienst für diese Reviews und die Inbox; laufen lassen
```

Den vollständigen Leitfaden (Passkeys, Kollegen einladen, MCP-Setup und täglicher Einsatz) findest du in [docs/user/getting-started.md](../user/getting-started.md). Umgebungsvariablen, Retention, Teambudgets, Tests und Self-Hosting (`HOSTED=1`) sind in [docs/OPERATIONS.md](../OPERATIONS.md) dokumentiert.

---

## CLI im Überblick

Die wichtigsten Befehle für lokale Koordination, Datenschutz, Budgets und Team-Workflows (führe `align advanced` für Low-Level-Befehle aus; das Präfix `align v3 <subcommand>` bleibt als Kompatibilitäts-Alias erhalten):

| Befehl | Funktion |
| --- | --- |
| `align status` | Einheitliche Read-only-Übersicht über gekoppelte Workspaces, aktive Hooks, Reviews, Teammate Inbox und lokalen Dienst (`--json` unterstützt) |
| `align doctor` | Prüft lokale Zustandsspeicher, Hook-Probes der Harnesses, Status des Freigabeschlüssels und optionale Online-Konnektivität (`--fix`, `--online`) |
| `align on` | Konfiguriert Cross-OS-Freigabe (macOS Touch ID oder Linux/SSH Ed25519 TTY), BYOK-Provider (Anthropic / OpenAI / lokal), Zero-Docker- oder abgeschottete Container-Sandbox und Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Sendet eine geschwärzte Review- oder `--change`-Anfrage an einen Kollegen oder erzeugt einen `/app/h/<token>`-Übergabelink ohne ruhende Daten |
| `align sent` | Listet Reviews, Änderungen und Kollegen-Anfragen auf, die deinen Rechner verlassen haben (`align sent --show <sha256>` zeigt die exakten Bytes; `align sent --share-card` erstellt eine codefreie Markdown-PR-Sicherheitsquittung). Daten geteilter Sessions stehen nicht in dieser Liste: `align sessions` zeigt, welche geteilt sind |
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
- **Ziel-Updates und Holds erreichen nur Sessions mit angebundener `align`-CLI, mit ehrlichen Grenzen pro Harness.** Updates, Anfragen, Stopps und Holds erreichen Claude Code-, Codex-, Antigravity-, Cursor- und Gemini CLI-Sessions mit aktiven CLI-Hooks (mit bekannten Einschränkungen direkt in der Oberfläche ausgewiesen, etwa dass Codex-gehostetes `WebSearch` `PreToolUse` umgeht und der Cursor-Token-Verbrauch lokal als nicht gemessen markiert wird). Eine KI-App, die nur über MCP angebunden ist, kann Ziele lesen, aber nicht von Align gestoppt werden.
- **Keine Aussage darüber, auf welcher Zielversion eine MCP-App gehandelt hat.** Home und Apps zeigen, wann sich eine App zuletzt verbunden und wann sie zuletzt Ziele gelesen hat, nicht wie sie diese verwendet hat.
- **Ziel-Entscheidungsprotokolle sind nicht kryptografisch signiert.** Workspace-Entscheidungsprotokolle liegen ohne externe Signaturen in der Datenbank von Align (getrennt von lokalen macOS-Touch-ID-Hardware- und Linux/SSH-Ed25519-Software-Freigabesignaturen für Übertragungen und Teammate-Inbox-Freigaben sowie WebAuthn-Passkeys für die Browser-Anmeldung, die in Oberfläche und Quittungen niemals vermischt werden).
- **Noch keine unabhängige Evaluierung durch ein externes Team.** Align bereitet sich auf externe Phase-A-Pilotteams vor (siehe [docs/HOSTING.md](../HOSTING.md) und [docs/roadmap/active-work.md](../roadmap/active-work.md)).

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
