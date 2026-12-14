<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align：讓每個程式開發 Agent 始終依循核准的計畫推進" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>讓每個程式開發 Agent 始終依循核准的計畫推進。</strong><br>
  觀察 Agent 的工作，依核准目標協調，並只在需要時啟用經人工授權的控制。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID 與 Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">從現有工作流程開始</a> · <a href="#see-it-in-action">實機預覽</a> · <a href="#quick-start">快速上手</a> · <a href="#how-it-works">運作方式</a> · <a href="#why-align">為什麼需要 Align</a> · <a href="../../packages/align-agent/README.md">CLI 與指令</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">維運與自架部署</a> · <a href="../../SECURITY.md">資安與信任</a>
</p>

---

<a id="start-with-your-workflow"></a>
## 從現有工作流程開始

已有 Agent、規則、記憶或自訂 harness？評估 Align 不必取代它們。先使用合成資料，檢查 Align 能提供哪些額外證據。

- 觀察：在配接器支援範圍內查看本機執行簡報、工具歷史、指令變更、衝突與費用估算。 [評估現有 harness](../user/evaluate-existing-harness.md).
- 協調：版本化目標、決策、啟動變更、送達紀錄及明確分享。 [快速上手](#quick-start).
- 控制（選用）：支援的目標暫停、引導、護欄、經授權的審查及沙盒編輯。 [CLI](../../packages/align-agent/README.md).

本頁描述原始碼。即使版本號相同，已發行的 CLI 也可能落後於 main。請核對發行版本的 commit。英文 README 及對應版本文件是完整參考。 [CLI 發行版本](https://github.com/liminalworksinc/align/releases) · [英文完整參考](../../README.md).

---

<a id="see-it-in-action"></a>
## 實機預覽

**公開首頁與互動式 Northstar 控制迴圈預覽（`/`）：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align 公開首頁與互動式 Northstar 控制迴圈預覽" width="100%">
  </picture>
</p>

**多人協作團隊成員收件匣（`/app/inbox`）與 4 項日常工作循環導覽：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align 團隊成員收件匣與 4 項日常工作循環導覽" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## 為什麼需要 Align？

計畫變動時 Agent 仍在工作。Align 連結人的決策、已觀察的執行及證據。送達紀錄不能證明 Agent 遵循了計畫。

---

## 目前原始碼中的功能

- 包含 Claude Code、Codex、Antigravity、Cursor、Gemini CLI 與 OpenCode 的配接器。事件涵蓋、計量及控制功能各異；hook 失敗或被略過可能限制涵蓋範圍。 [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- 目標與提案：有權限的成員提出變更，由核准者決定；核准與啟動是不同步驟。OAuth MCP 可讀取授權目標，並在明確選用時附加證據連結；不能核准目標或停止僅透過 MCP 連線的用戶端。 [MCP](../MCP.md).
- 本機監督：執行簡報、日誌、指令來源及注意訊號。本機監督並非嚴格唯讀；部分工具可變更專案歸屬。引導、護欄、wake、代理與 OTLP 均為選用功能。 [評估現有 harness](../user/evaluate-existing-harness.md).
- 選用 BYOK 審查、不需 Docker 的修補 worktree 編輯，或明確啟用的容器執行。支援的傳輸需要授權或適用的已儲存權限。Touch ID 使用 Secure Enclave；目前原始碼的 Linux/SSH 軟體金鑰需要明確選用。WebAuthn 用於瀏覽器登入。 [CLI](../../packages/align-agent/README.md).
- Teammate Inbox 與交接連結：只建立邀請不會上傳原始碼內容，但收件人、去識別摘要及中繼資料會送至工作區伺服器。費用顯示為估算與預算，涵蓋範圍可能不同。 [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## 運作方式

人定義並核准計畫，再啟動變更。支援的 hook 讀取本機狀態，並可能在背景同步。主動控制需另外啟用；送達紀錄不能證明成果。

[完整功能與限制](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## 快速上手

需要 Node.js 24 或更新版本。選擇一種安裝方式；安裝相依套件與建置可能需要時間。

### A. 本機 Web 應用程式與原始碼建置的 CLI（macOS / Linux）

執行前請審查指令碼與預計變更。完整安裝預設將儲存庫 clone 至 ~/.align-app 並建置 CLI。為可重現評估，請選用已審查的 commit。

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

應用程式預設監聽 127.0.0.1:3100。連接真實 Agent 前，請開啟一次性登入連結並試用 Northstar 範例工作區。請勿透露登入碼。

### B. 僅安裝 CLI（現有伺服器或本機監督）

以下兩種方式擇一。Homebrew（macOS）：

```sh
brew install liminalworksinc/tap/align
```

或使用 A 中已審查的指令碼（macOS / Linux）與固定發行版本的校驗值：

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

這兩種方式不會建立 Web 應用程式或其原始碼目錄。請核對發行版本的 commit；doctor 可能報告選用設定尚未完成。

### 需要時連接 harness

對 A 中的本機伺服器請明確指定位址。否則 login 可能選擇託管伺服器或已儲存的伺服器。先預覽 hook 變更，再安裝選定配接器。請先使用隔離測試帳號。

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

首次本機觀察無需配對工作區或執行 align on。請依評估指南操作，不註冊 MCP 或啟用主動控制。審查資料路徑後再啟用 BYOK 等控制。 [評估現有 harness](../user/evaluate-existing-harness.md).

---

## CLI 指令一覽

常用指令；所有選項請參閱 CLI 參考。

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [評估現有 harness](../user/evaluate-existing-harness.md)

---

## 為信任而生，而非追逐話題

工作區分享預設傳送中繼資料；額外訊號、衍生結果與摘錄須對應的明確選用。本機監督可能將提示、工具引數和結果記錄於獨立本機台帳（預設 ~/.align-local）。原始事件預設保留 7/14/30 天，彙總和部分紀錄保留更久。解除安裝不會刪除台帳或原始對話紀錄。

供應商連線、選用的本機代理/OTLP 及決策模型有各自的資料路徑。請檢查目的地與設定，不要假設完全沒有網路通訊。

Align 不會獨立驗證證據連結或結果，不證明架構推理，也不自動診斷所有重複更正。工作區決策紀錄未經密碼學簽章。無法停止僅透過 MCP 連線的用戶端。歷史執行稽核與一般建議仍屬實驗功能。尚無外部團隊完成獨立評估。

[資料與清理](../user/evaluate-existing-harness.md#data-and-cleanup) · [資安與保留政策](../trust/security-overview.md) · [Retention](../RETENTION.md)

---

## 文件與架構

| 主題 | 參考連結 |
| --- | --- |
| 入門教學與日常工作流程 | [快速入門指南](../user/getting-started.md) · [專案文件導覽](../README.md) |
| CLI、Hooks、沙盒與本機監控 | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [通訊協定（Wire Contract）](../v2/WIRE.md) |
| 設定、預算、系統管理與測試 | [維運與設定指南](../OPERATIONS.md) |
| 自架部署與 Docker / Fly.io 部署 | [部署託管指南](../HOSTING.md) · [資料保留排程](../RETENTION.md) |
| 透過 OAuth MCP 連接 AI 應用程式 | [MCP 設定指南](../MCP.md) |
| 行為規格書 | [`specs/align/spec.md`](../../specs/align/spec.md) · [時間配比實驗](../ALLOCATION_EXPERIMENT.md) |
| 資安、隱私與漏洞通報 | [資安概覽](../trust/security-overview.md) · [隱私權政策](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| 參與貢獻與多語翻譯 | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [社群行為準則](../../CODE_OF_CONDUCT.md) |

---

## 社群與貢獻

如果 Align 讓你的程式開發 Agent 運作更有條理，歡迎替本專案加上 Star、透過 [Issue](https://github.com/liminalworksinc/align/issues) 回報錯誤或流程問題，或直接提交 [Pull Request](https://github.com/liminalworksinc/align/pulls)。我們歡迎程式碼、文件以及 `docs/i18n/` 多語系 README 翻譯的貢獻；開始前請參閱 [CONTRIBUTING.md](../../CONTRIBUTING.md)，資安漏洞負責任揭露流程請參閱 [SECURITY.md](../../SECURITY.md)。

<p align="center">
  依據 <a href="../../LICENSE">MIT 授權條款</a> 開源釋出。<br>
  由 <strong>Sean Nejad</strong> 與 <strong>Shruti Rajagopal Nejad</strong> 於 Liminal 打造。
</p>
