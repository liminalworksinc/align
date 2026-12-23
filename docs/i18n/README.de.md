<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Halte jeden Coding-Agenten auf dem freigegebenen Plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Halte jeden Coding-Agenten auf dem freigegebenen Plan.</strong><br>
  Ändere den Plan einmal. Align liefert ihn an die Sitzungen von Claude Code, Codex, Cursor, Gemini CLI und Antigravity, die dein Team teilt, und kann einen Agenten vor seiner nächsten Änderung stoppen.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI-Status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub-Sterne"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <b>Deutsch</b> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Schnellstart</a> · <a href="#why-align">Warum Align</a> · <a href="#how-it-works">Funktionsweise</a> · <a href="#what-align-does-not-do-yet">Grenzen</a> · <a href="../user/getting-started.md">Doku</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Eine Planänderung wird freigegeben, an eine laufende Claude-Code-Sitzung ausgerollt und das Ziel dann angehalten, wodurch die nächste Änderung des Agenten blockiert wird. Danach landet die Änderung eines Teammitglieds auf einem Entwurfs-Branch." width="100%">
</p>

<p align="center"><sub>Die interaktive Vorschau mit Beispieldaten: Gib eine Planänderung frei, rolle sie an eine laufende Sitzung aus und halte das Ziel dann an. Die nächste Änderung des Agenten wird abgelehnt.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Probiere es zuerst mit deinen eigenen Sitzungen

`align audit` liest die Logs von Claude Code und Codex, die bereits auf deinem Computer liegen, und zeigt, welche Anweisungen du ständig wiederholst. Du brauchst dafür kein Konto, keinen Server und keinen API-Schlüssel. Der Befehl sendet nichts und schreibt nichts.

```sh
# macOS mit Homebrew
brew install liminalworksinc/tap/align

# oder macOS / Linux mit Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Ein Teil der Ausgabe, aus fünf erfundenen Sitzungen:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

Der Befehl sucht nach Mustern in dem, was du getippt hast. Nimm die Zahlen als Anlass zum Nachsehen, nicht als Messung. [So funktioniert das Audit](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Warum Align?

Wenn du dich bei einem Agenten wiederholst, wiederholt sich ein Team bei allen. Pläne ändern sich in Slack oder in einem Dokument, und Sitzungen, die schon laufen, bauen weiter nach dem alten Plan.

| Ohne Align | Mit Align |
| --- | --- |
| **Agenten driften ab.** Laufende Sitzungen arbeiten weiter nach der Spezifikation von gestern. | Ziele haben Versionen, Verantwortliche und Grenzen. Wenn eine freigebende Person eine neue Version ausrollt, erhalten die für dieses Ziel geteilten Sitzungen sie beim nächsten Prompt (in Cursor nach dem nächsten Tool-Aufruf). |
| **Um einen Agenten zu stoppen, musst du erst sein Terminal finden.** | Halte ein Ziel an oder stoppe eine geteilte Sitzung in der Web-App. Sobald der Computer des Agenten synchronisiert hat, blockiert der lokale Hook den nächsten Tool-Aufruf. |
| **Änderungen von Agenten lassen sich schwer nachverfolgen und rückgängig machen.** | Sandbox-Änderungen brauchen deine Freigabe, hinterlassen einen Beleg darüber, was genau gesendet wurde, und lassen sich mit `align undo` zurücknehmen. |
| **Teammitglieder fügen Diffs in den Chat ein.** | Sende eine Review- oder Änderungsanfrage an den Posteingang eines Teammitglieds. Eingehende Änderungen können auf einem Entwurfs-Branch landen, getrennt von den Arbeitsdateien. |
| **Token-Kosten tauchen erst auf der Rechnung auf.** | Sieh den Verbrauch pro Ziel, geschätzt zum Listenpreis, und lege monatliche Teambudgets fest, mit Hinweisen bei 80 % und 100 %. |

<a id="quick-start"></a>
## Schnellstart

Erfordert **Node.js 24 oder neuer** und git. Alles läuft auf deinem Rechner und braucht kein externes Konto. Der erste Start lädt Pakete herunter und dauert einige Minuten. Der Installer holt die neueste veröffentlichte Version, geprüft anhand ihrer Commit-ID; ein erneuter Aufruf aktualisiert sie.

**1. Installiere die CLI und die Web-App.**

```sh
# macOS oder Linux: die align-CLI und die lokale Web-App in ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Oder unter macOS: die CLI über Homebrew, danach nur die Web-App
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

Wenn du die CLI [oben](#try-it-on-your-own-sessions-first) schon installiert hast, führe nur die Zeile mit `--app-only` aus: Sie ergänzt die Web-App. Wenn deine Shell `align` nach der Installation mit curl nicht findet, füge `~/.local/bin` zu deinem `PATH` hinzu.

**2. Starte die Web-App.**

```sh
cd ~/.align-app
npm run quickstart    # installiert Pakete, startet Align und öffnet den vorausgefüllten Anmelde-Link
```

Beim ersten Start stellt Align die interaktive öffentliche Vorschau unter `/` bereit (kein Login nötig), legt ein **Local owner**-Konto (`owner@align.localhost`) an und gibt einen einmaligen Anmelde-Link im Terminal aus (zusätzlich gespeichert in `data/v2/sign-in.txt`). Öffne ihn, um einen Workspace anzulegen oder den integrierten Beispiel-Workspace **Northstar** zu erkunden. Lass die App laufen.

**3. Verbinde deine Coding-Agenten in einem zweiten Terminal.**

```sh
align login --server http://127.0.0.1:3100   # Code unter /app/device bestätigen
align install                                # Hooks für erkannte Harnesses installieren (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Teile die neuen Sitzungen eines Ordners für ein Ziel.** Nur geteilte Sitzungen erhalten Planänderungen, Pausen und Stopps. Die Namen hier stammen aus dem Beispiel-Workspace; verwende deine eigenen.

```sh
cd ~/your-project
align goals                                  # die wählbaren Ziele
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # zeigt, was gesendet wird
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # schaltet es ein
```

Starte nun in diesem Ordner eine neue Claude-Code- oder Codex-Session: Sie beginnt mit dem Ziel, seinen Messgrößen und Grenzen. Öffne in Codex zuerst `/hooks` und vertraue den Align-Hooks. Um nur die aktuelle Sitzung zu teilen, tippe darin `::align share`. `align unshare --dir` entfernt die Ordnerregel.

Um alle Agenten auf diesem Computer zu sehen und was sie von dir brauchen, führe `align open` aus (in Versionen nach 0.5.0): Der Befehl öffnet **Mission Control** im Browser und startet den Hintergrunddienst von Align, falls er nicht läuft. Hat er ihn gestartet, lass `align supervise up` in Schritt 5 weg.

**5. Optional: Schalte Reviews, Sandbox-Änderungen und Anfragen von Teammitgliedern ein.**

```sh
align on --provider anthropic                # oder openai (Standard) oder openai-compatible mit --base-url und --model
                                             # unter Linux --allow-software-key ergänzen
align supervise install
align supervise up                           # der Dienst für diese Reviews und die Inbox; laufen lassen
```

Beende den Dienst mit Strg+C oder, in Versionen nach 0.5.0, mit `align supervise stop` aus einem beliebigen Terminal.

Den vollständigen Leitfaden (Passkeys, Kollegen einladen, MCP-Setup und täglicher Einsatz) findest du in [docs/user/getting-started.md](../user/getting-started.md). Umgebungsvariablen, Retention, Teambudgets, Tests und Self-Hosting (`HOSTED=1`) sind in [docs/OPERATIONS.md](../OPERATIONS.md) dokumentiert.

<a id="how-it-works"></a>
## Funktionsweise

```mermaid
flowchart LR
    Team["Dein Team"] -- "vorschlagen und freigeben" --> Goals["Versionierte Ziele"]
    Goals -- "ausrollen, anhalten, stoppen" --> CLI["align CLI und Hooks<br/>auf jedem Computer"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "MCP, nur lesend" .-> Apps["Andere KI-Apps"]
```

1. **Menschen entscheiden.** Alle können eine Änderung an einem Ziel vorschlagen. Annehmen können sie nur die Personen, die für dieses Ziel freigeben dürfen. **Freigeben ist nicht Ausrollen:** Geteilte Sitzungen bleiben auf der aktuellen Version, bis eine freigebende Person die neue ausrollt. Die für ein Ziel verantwortliche Person kann eine neue Version auch direkt ohne Vorschlag speichern; die Sitzungen erhalten sie in der nächsten Runde.
2. **Lokale Hooks liefern aus.** Hooks lesen nur lokale Dateien, nie das Netzwerk, und haben ein Zeitlimit von 300 ms. Eine kurze Synchronisierung im Hintergrund holt Aktualisierungen, und ein Prompt in einer geteilten Sitzung wartet höchstens 1,5 Sekunden auf den neuesten Plan. Pausen und Stopps blockieren Tool-Aufrufe, bis sie aufgehoben werden. Sie wirken, sobald eine Synchronisierung sie auf den Computer gebracht hat; ein Tool-Aufruf kurz davor läuft noch.
3. **Du gibst frei, was deinen Computer verlässt.** Reviews, Sandbox-Änderungen und Anfragen an Teammitglieder brauchen deine Bestätigung mit Touch ID unter macOS oder einem lokalen Schlüssel unter Linux und SSH. Für Personen und Repositorys, denen du vertraust, kannst du Berechtigungen speichern.

**Deine Prompts und dein Modellverkehr laufen nie über Align.** Sitzungen bleiben privat, bis du eine teilst, und beim Teilen werden standardmäßig nur Metadaten gesendet. Next.js, das Framework der Web-App, sendet Nutzungsberichte an seinen Hersteller, sofern sie nicht abgeschaltet sind: Versionen nach 0.5.0 schalten sie ab, in 0.5.0 und früher setzt du `NEXT_TELEMETRY_DISABLED=1`. Siehe [Sicherheitsübersicht](../trust/security-overview.md) und [Datenschutzerklärung](../trust/privacy-policy.md).

<a id="what-align-does-not-do-yet"></a>
## Was Align noch nicht kann

- **Es prüft die Arbeit nicht.** Align zeichnet auf, welche Ziele zugestellt und gelesen wurden, nicht, ob der Agent sie erreicht hat. Nachweis-Links zeigen, wer sie hinzugefügt hat, und werden nicht überprüft.
- **Es kann nur Sitzungen aktualisieren oder stoppen, die du über die `align` CLI teilst.** Eine nur über MCP verbundene KI-App kann Ziele lesen, aber Align kann sie nicht stoppen und nicht erkennen, nach welcher Version sie gehandelt hat.
- **Die Abdeckung unterscheidet sich je nach Agent.** Zum Beispiel umgeht das gehostete `WebSearch` von Codex den Hook. Cursor zeigt keine Anfragen von Teammitgliedern an, und sein Token-Verbrauch lässt sich lokal nicht messen. Siehe [was jeder Agent unterstützt](../../packages/align-agent/README.md#coding-apps).
- **Zielgrenzen und Blockierregeln sind keine Sicherheitsgrenze.** Die Grenzen eines Ziels erreichen den Agenten als Kontext und blockieren nichts. Die lokalen Blockierregeln, die du hinzufügen kannst, lesen den Befehl, den der Agent geschrieben hat, nicht das, was ein Skript, ein Alias oder ein anderes Programm danach tut. Für einen Branch, auf den nicht gepusht werden darf, nutze den Branch-Schutz deines Git-Hosts.
- **Entscheidungseinträge zu Zielen sind nicht kryptografisch signiert.** Sie liegen in der Datenbank von Align. Das ist getrennt von den lokalen Signaturen, mit denen Übertragungen freigegeben werden.
- **Noch kein externes Team hat es unabhängig bewertet.** Siehe die [Roadmap](../roadmap/active-work.md).

## CLI im Überblick

<details>
<summary>Häufige Befehle</summary>

| Befehl | Funktion |
| --- | --- |
| `align status` | Einheitliche Read-only-Übersicht über gekoppelte Workspaces, aktive Hooks, Reviews, Teammate Inbox und lokalen Dienst (`--json` unterstützt) |
| `align doctor` | Prüft lokale Zustandsspeicher, Hook-Probes der Harnesses, Status des Freigabeschlüssels und optionale Online-Konnektivität (`--fix`, `--online`) |
| `align audit` | Liest deine letzten Coding-Sitzungen auf diesem Computer und zeigt, was du wiederholst und wo du den Agenten vielleicht korrigiert hast, mit einer Änderung zum Ausprobieren (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` vergleicht die Tage vor und nach einer Änderung von dir. Es wird nichts gesendet oder geschrieben |
| `align on` | Konfiguriert Cross-OS-Freigabe (macOS Touch ID oder Linux/SSH Ed25519 TTY), BYOK-Provider (Anthropic / OpenAI / lokal), Zero-Docker- oder abgeschottete Container-Sandbox und Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Erstellt einen Übergabelink für ein Teammitglied: standardmäßig ein Review, oder `--change` oder `--message` (`--files` wählt den Inhalt aus). Du gibst jeden zuerst im Align-Fenster frei |
| `align sent` | Listet Reviews, Änderungen und Kollegen-Anfragen auf, die deinen Rechner verlassen haben (`align sent --show <sha256>` zeigt die exakten Bytes; `align sent --share-card` erstellt eine codefreie Markdown-PR-Sicherheitsquittung). Daten geteilter Sessions stehen nicht in dieser Liste: `align sessions` zeigt, welche geteilt sind |
| `align undo` | Macht die zuletzt im aktuellen Repository angewendete Sandbox-Änderung rückgängig |
| `align inbox` | Zeigt ein- und ausgehende Code-Reviews und Änderungsanfragen von Kollegen (entspricht `/app/inbox`) |
| `align approve [<id>]` | Beantwortet die Anfrage eines Teammitglieds (`ho_...`) oder signiert, in Versionen nach 0.5.0, in deinem eigenen Terminal eine Freigabe, auf die eine Coding-App unter Linux oder über SSH wartet (`ap_...`); ohne ID werden die wartenden aufgelistet (siehe auch `align decline`, `align withdraw`) |
| `align drafts <person> on` | Übernimmt eingehende Änderungsanfragen eines Kollegen auf einen neuen Draft-Branch, ohne deine Arbeitsdateien zu berühren |
| `align permissions` | Listet gespeicherte Berechtigungen für ein Repository oder einen Kollegen auf oder widerruft sie |
| `align limit <dollars>` | Setzt dein tägliches Ausgabenlimit in USD |
| `align budget` | Prüft das monatliche UTC-Teambudget deines Ordners (`align budget request` stellt einen Freigabeantrag) |
| `align data-sharing` | Prüft und steuert, welche Metadaten, `--signals`, abgeleiteten Befunde oder Auszüge deinen Rechner verlassen dürfen |

</details>

Führe `align advanced` für Befehle auf niedrigerer Ebene aus oder lies die [vollständige CLI-Referenz](../../packages/align-agent/README.md).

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

## Community & Mitwirken

Wenn Align dir hilft, deine Coding-Agenten auf Kurs zu halten, gib dem Repository einen Stern, erstelle ein [Issue](https://github.com/liminalworksinc/align/issues) bei Bugs oder Reibungspunkten im Workflow oder reiche einen [Pull Request](https://github.com/liminalworksinc/align/pulls) ein. Beiträge zu Code, Dokumentation und README-Übersetzungen unter `docs/i18n/` sind willkommen; starte mit [CONTRIBUTING.md](../../CONTRIBUTING.md) und beachte [SECURITY.md](../../SECURITY.md) für verantwortungsvolle Meldungen.

<p align="center">
  Veröffentlicht unter der <a href="../../LICENSE">MIT-Lizenz</a>.<br>
  Entwickelt von <strong>Sean Nejad</strong> und <strong>Shruti Rajagopal Nejad</strong> bei Liminal.
</p>
