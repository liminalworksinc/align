<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: すべてのコーディングエージェントを承認済みプランどおりに動かす" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>すべてのコーディングエージェントを承認済みプランどおりに動かす。</strong><br>
  Claude Code、Codex、Antigravity、Cursor、Gemini CLI のための、バージョン管理されたチーム目標、マルチプロバイダー BYOK レビュー、クロス OS 承認付きのゼロ Docker・密閉コンテナ型取り消し可能サンドボックス、そしてマルチプレイヤー型 Teammate Inbox。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Claude Code、Codex、Antigravity、Cursor、Gemini CLI に対応"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID / Linux・SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">動作プレビュー</a> · <a href="#quick-start">クイックスタート</a> · <a href="#how-it-works">仕組み</a> · <a href="#why-align">Align を選ぶ理由</a> · <a href="../../packages/align-agent/README.md">CLI とコマンド</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">運用とセルフホスト</a> · <a href="../../SECURITY.md">セキュリティと信頼性</a>
</p>

---

<a id="see-it-in-action"></a>
## 動作プレビュー

**公開ランディングページとインタラクティブな Northstar コントロールループ・プレビュー（`/`）：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align の公開ランディングページとインタラクティブな Northstar コントロールループ・プレビュー" width="100%">
  </picture>
</p>

**4 項目の日次ループ用ワークスペースナビゲーションを備えたマルチプレイヤー型 Teammate Inbox（`/app/inbox`）：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align の Teammate Inbox と 4 項目の日次ループ用ワークスペースナビゲーション" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Align を選ぶ理由

コーディングエージェントの動きは速く、計画の変更はそれ以上に速く起きます。共有のコントロール層がないと、実行中のセッションは昨日の仕様のまま進み続け、変更は未レビューのまま反映され、トークン消費量は請求書が届くまで見えず、チーム間のエージェント協業は Slack への diff コピペに逆戻りします。

| 課題 | Align なし | Align あり |
| --- | --- | --- |
| **エージェントの仕様逸脱** | 計画変更が Slack や Notion に置かれたまま、稼働中のセッションが古い仕様を作り続ける。 | イミュータブルなバージョン付き目標、明示的な承認者グループ、読み取りごとの配信レシート、さらに Claude Code、Codex、Antigravity、Cursor、Gemini CLI を横断するリアルタイムな replan / hold / stop 指示。 |
| **無防備な編集とレビュー** | 一発実行のシェル操作がワーキングツリーを書き換え、監査ログもロールバック手段も残らない。 | マルチプロバイダー BYOK レビュー（Anthropic、OpenAI、またはローカル OpenAI 互換エンドポイント）、ゼロ Docker の `patch_worktree` または密閉コンテナのサンドボックス編集、クロス OS ローカル承認（macOS Touch ID または Linux/SSH Ed25519 TTY、ブラウザサインインは WebAuthn パスキー対応）、バイト単位のレシート（`align sent --share-card`）、そして `align undo` による即時取り消し。 |
| **見えないトークン消費** | どの目標にトークンが消費されているか、いつチームの月次予算を超えるかが把握できない。 | 定価ベースでのローカル・トランスクリプト計測（クラウド側で不透明なハーネスには未計測ラベルを明示）、目標ごとのエージェント時間目標配分率、80% / 100% 通知付きのチーム月次予算。 |
| **Slack での diff コピペレビュー** | メンバー同士がチャットでパッチを送り合い、お互いの作業ファイルを上書きしてしまう。 | マルチプレイヤー型 **Teammate Inbox**（`/app/inbox`）と静止時ゼロバイトの `/app/h/<token>` ハンドオフ招待リンクにより、都度承認、権限保存、または受信した編集の新しいドラフトブランチへの反映（`align drafts`）を実現。 |

---

## Align で今すぐ使える機能

<table>
  <tr>
    <td><b>バージョン管理された目標と提案</b></td>
    <td>オーナー、指標、制約（<code>must</code>、<code>must not</code>、<code>out of scope</code>）を備えた会社・チーム目標を定義できます。誰でも <b>Goal proposals</b>（<code>/app/w/&lt;ws&gt;/requests</code>）で変更を提案でき、決定できるのは承認者グループのみ（その他は HTTP 403）。さらに<b>承認と反映（ローンチ）は分離</b>されており、承認者が更新をローンチするまで接続済みセッションは現行バージョンに留まります。目標のオーナーは提案なしで新しいバージョンを直接保存することもでき、その目標のセッションには次のターンで届きます。</td>
  </tr>
  <tr>
    <td><b>5 つのコーディングハーネスにまたがるリアルタイムフック</b></td>
    <td>依存関係ゼロの <code>align</code> CLI でマシンをペアリングし、<b>Claude Code</b>、<b>OpenAI Codex</b>、<b>Antigravity</b>、<b>Cursor</b>、<b>Gemini CLI</b>（さらに OpenCode）を接続できます。オフラインフックは 300 ms 以内の制限時間で実行され、ローカルトークン使用量を計測し、各ハーネスの対応能力と適用境界を正直に報告したうえで、ローンチされた目標の差分、replan / checkpoint / switch-goal リクエスト、停止指示、フェイルクローズ型の目標保留（hold）を次のプロンプトまたはツール呼び出し時に配信します。</td>
  </tr>
  <tr>
    <td><b>マルチプロバイダー BYOK、ゼロ Docker サンドボックス、クロス OS 承認</b></td>
    <td><code>align on</code> を使えば、<b>Anthropic</b>、<b>OpenAI</b>、または<b>ローカル / OpenAI 互換</b>の BYOK エンドポイントへ直接 TLS 通信で接続できます（プロンプトが Align を経由することはありません）。<b>ゼロ Docker</b> の Tier 1（<code>patch_worktree</code>）モードですぐに開始でき、必要に応じてネットワーク遮断型の Tier 2 密閉コンテナ（<code>align sandbox setup</code>）へアップグレード可能です。すべての機密転送はローカルで <b>macOS Touch ID</b>（Secure Enclave P-256）または Linux/SSH の <b>Ed25519 TTY ソフトウェアキー</b>で承認され（ブラウザサインインは <b>WebAuthn パスキー</b>対応）、<code>align sent</code> にバイト単位で記録、<code>align sent --share-card</code> で PR 用の Markdown カードを出力、<code>align limit</code> で上限を設定、<code>align undo</code> でクリーンに元へ戻せます。</td>
  </tr>
  <tr>
    <td><b>マルチプレイヤー Teammate Inbox と <code>/app/h/&lt;token&gt;</code> ハンドオフ</b></td>
    <td><code>align ask</code>、<code>/app/inbox</code>、または <code>align inbox</code> を使って、チームメンバー間でコードレビューと編集リクエストを送受信できます。まだワークスペースに参加していないメンバーとも静止時ゼロバイトの <code>/app/h/&lt;token&gt;</code> ハンドオフ招待リンクを共有でき（双方が確認するまでソースコードは 1 バイトもアップロードされません）、1 回限りの承認、リポジトリ/メンバー単位の権限保存、却下、またはワーキングツリーに触れずに新しいドラフトブランチへ変更を反映（<code>align drafts</code>）できます。</td>
  </tr>
  <tr>
    <td><b>エージェント時間配分とチーム予算</b></td>
    <td>目標にバージョン付きのエージェント時間目標配分率を紐づけ、Spend 画面で直近 7 日間および 6 週間の実績を追跡できます。オプションで配分超過の目標から新規セッションをそらす誘導も可能です（<a href="../ALLOCATION_EXPERIMENT.md">詳細</a>）。UTC ベースの月次チーム予算、上限枠、CSV エクスポート、作業を止めない 80% / 100% 通知を備えています。</td>
  </tr>
  <tr>
    <td><b>読み取り専用 OAuth MCP</b></td>
    <td>OAuth 経由で AI アプリを <code>/api/mcp</code> に接続し、接続ユーザー権限で目標、制約、提案、意思決定レコード、指示、チーム依頼、ブリーフを読み取れます。MCP ツールから目標の作成・編集・承認は一切できません。オプトインの <code>changes:evidence</code> を有効にするとラベル付きエビデンスリンクを添付できます（<a href="../MCP.md">セットアップ</a>）。</td>
  </tr>
  <tr>
    <td><b>ローカルファーストと組み込みトラストページ</b></td>
    <td>単一の SQLite ファイルと外部アカウントやデータベースなしでローカルの <code>127.0.0.1:3100</code> 上で動作します（Teammate Inbox も標準で有効）。またホストモード（<code>HOSTED=1</code>）でのセルフホストにも対応し、Turnstile、パスキー、Google/GitHub OAuth、メール認証コード、自動データ保持ポリシー、<code>docs/trust/</code> から直接生成される <code>/privacy</code> および <code>/trust</code> ページを提供します。</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## 仕組み

```mermaid
flowchart LR
    People["チームと承認者 (/app)"] --> Proposals["バージョン付き目標と提案"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "ローンチ / 保留 / 停止" --> CLI["align CLI とフック (ローカル SQLite)"]
    Proposals -- "読み取り専用 OAuth" --> MCP["/api/mcp (MCP サーバー)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK レビューとゼロ Docker / コンテナサンドボックス"]
    MCP -. "目標・制約・ブリーフ" .-> Agents
```

1. **意思決定は人が Web アプリで行う。** 目標にはイミュータブルなバージョン、指標、制約、目標配分率を持たせます。承認者が提案を判断し、稼働中セッションへいつローンチするかを決めます。
2. **ローカルフックがセッションを同期し続ける。** Claude Code、Codex、Antigravity、Cursor、Gemini CLI にわたるオフラインフックはローカルファイルのみを読み取り（ネットワーク通信は一切行わず）、300 ms 以内に終了して、バックグラウンドで単発の軽量な `align sync` を起動します。停止と目標保留は、同期でマシンに届いた時点からフェイルクローズで適用されます。その直前のツール呼び出しは実行されます。
3. **機密性の高いローカル操作は常にゲート管理される。** 直接 BYOK レビュー（Anthropic、OpenAI、またはローカルエンドポイント）、ゼロ Docker または密閉コンテナでのサンドボックス編集、そして `/app/h/<token>` チームハンドオフは人の承認（macOS Touch ID または Linux/SSH Ed25519 TTY、ブラウザサインインは WebAuthn パスキー）を必要とし、完全なローカルレシート（`align sent --share-card`）を残し、きれいに元へ戻せます。

---

<a id="quick-start"></a>
## クイックスタート

**Node.js 24 以降**と git が必要です。すべて自分のマシン上で動作し、外部アカウントは不要です。初回はパッケージをダウンロードするため数分かかります。インストーラーは最新のリリース版を取得してコミット ID で検証します。もう一度実行すると更新されます。

```sh
# macOS または Linux: align CLI とローカル Web アプリ（~/.align-app）
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# または macOS で: Homebrew から CLI、続いて Web アプリのみ
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. ローカル Web アプリを起動（127.0.0.1:3100 にバインド、data/ 内の単一 SQLite ファイルを使用）
cd ~/.align-app
npm run quickstart    # 依存関係をインストールして Align を起動し、入力済みサインインリンクを開きます
# 手動で起動する場合: npm ci && npm run dev
```

初回起動時、Align はログイン不要のインタラクティブな公開プレビューを `/` で配信し、**Local owner** アカウント（`owner@align.localhost`）を作成してワンタイムサインイン用リンクをターミナルに出力します（`data/v2/sign-in.txt` にも保存されます）。リンクを開くとワークスペースを作成できるほか、組み込みの **Northstar** サンプルワークスペースも試せます。

```sh
# 2. 別のターミナルで align CLI をローカルサーバーとペアリング
align login --server http://127.0.0.1:3100   # /app/device でコードを承認
align install                                # 検出されたハーネス用のフックを導入（Claude Code、Codex、Antigravity、Cursor、Gemini CLI）

# 3. フォルダーの新しいセッションを目標に共有する。それまではエージェントに何も届かず、セッションのデータも送信されません
cd ~/your-project
align goals                                  # 選択できる目標
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 送信される内容を表示
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 有効化
```

そのフォルダーで Claude Code または Codex の新しいセッションを開始すると、目標とその指標、制限が最初に読み込まれます。Codex では先に `/hooks` を開き、Align のフックを信頼してください。

```sh
# 4. 任意: モデルによるレビュー、サンドボックス編集、承認、Teammate Inbox。プロバイダーの API キーを尋ねます
align on --provider anthropic                # または openai（既定）、または --base-url と --model を付けた openai-compatible
                                             # Linux では --allow-software-key を追加
align supervise up                           # レビューと Inbox が使うサービス。起動したままにします
```

詳細な手順（パスキー、チームメンバーの招待、MCP 設定、日々の使い方）は [docs/user/getting-started.md](../user/getting-started.md) をご覧ください。環境変数、データ保持ポリシー、チーム予算、テスト、セルフホスト（`HOSTED=1`）については [docs/OPERATIONS.md](../OPERATIONS.md) を参照してください。

---

## CLI コマンド一覧

ローカル連携、プライバシー、予算、チームワークフロー向けのトップレベルコマンドです（低レベルコマンドは `align advanced` で確認でき、互換エイリアスとして `align v3 <subcommand>` プレフィックスも引き続き利用できます）。

| コマンド | 概要 |
| --- | --- |
| `align status` | ペアリング済みワークスペース、有効なフック、レビュー、Teammate Inbox、ローカルサービスの統合読み取り専用サマリー（`--json` 対応） |
| `align doctor` | ローカル状態ストア、ハーネスフックのプローブ、承認鍵の状態、オプションのオンライン接続性を検証（`--fix`、`--online`） |
| `align on` | クロス OS 承認（macOS Touch ID または Linux/SSH Ed25519 TTY）、BYOK プロバイダー（Anthropic / OpenAI / ローカル）、ゼロ Docker または密閉コンテナサンドボックス、Teammate Inbox を設定 |
| `align ask <email> --files <path> "<summary>"` | チームメンバーへ墨消し済みのレビューまたは `--change` 編集リクエストを送信、あるいは静止時ゼロバイトの `/app/h/<token>` ハンドオフ招待リンクを発行 |
| `align sent` | マシン外へ送信したレビュー、編集、チームメンバーへのリクエストを一覧表示（`align sent --show <sha256>` で正確なバイト列を確認、`align sent --share-card` でソースコードを含まない Markdown PR 安全レシートを出力）。共有セッションのデータはこの一覧に含まれず、どれを共有しているかは `align sessions` で確認できます |
| `align undo` | 現在のリポジトリに適用された直近のサンドボックス編集を取り消し |
| `align inbox` | チームメンバーとの送受信レビュー・編集リクエストを表示（`/app/inbox` と同期） |
| `align approve <id>` | チームメンバーからのリクエストを承認（`align decline`、`align withdraw` も利用可能） |
| `align drafts <person> on` | ワーキングツリーを変更せず、指定メンバーからの編集リクエストを新しいドラフトブランチに反映 |
| `align permissions` | リポジトリやメンバー単位で保存された権限の一覧表示および取り消し |
| `align limit <dollars>` | 1 日あたりの利用上限額（米ドル）を設定 |
| `align budget` | 対象フォルダの UTC 月次チーム予算を確認（`align budget request` で承認申請を作成） |
| `align data-sharing` | マシン外へ送信可能なメタデータ、`--signals`、派生検出結果、抜粋の設定を確認・制御 |

完全な CLI リファレンス、セッション内インラインコマンド `::align`、およびオプションのローカル監視機能（`align supervise`）については [packages/align-agent/README.md](../../packages/align-agent/README.md) を参照してください。

---

## 誇張ではなく、信頼のための設計

**デフォルトでセッションのプライバシーを保護。** モデルプロバイダーとの通信は一切 Align を経由しません。明示的に共有（`align share` または `::align share`）しない限り、セッションは手元のマシンに非公開で保持されます。共有時もデフォルトで送信されるのはメタデータのみです。リポジトリ相対パスやラベルの送信には `--signals` が必要で、制約チェックの派生検出結果はデフォルトでオフ（ホストモードではローカル限定）となっており、意図的な抜粋の共有には別途オプトインのうえで抜粋箇所・対象者・目的・有効期限の明示的な確認が必要です。トランスクリプト本文は元のファイルにそのまま残ります。

**Align がまだ行わないこと：**

- **エビデンスや成果物の真偽は検証しません。** エビデンスリンクには追加者のラベル（`self-reported` または `agent-reported`）が付くのみで、内容の検証は行いません。Align が記録するのは目標の読み取りと配信レシートであり、エージェントの作業が目標を満たしたかどうかではありません。
- **目標の更新と保留が届くのは `align` CLI 経由で接続されたセッションのみであり、ハーネスごとの境界を率直に開示します。** 更新・リクエスト・停止・保留は CLI フックを実行している Claude Code、Codex、Antigravity、Cursor、Gemini CLI セッションに届きます（Codex ホスト型 `WebSearch` が `PreToolUse` をバイパスする点や、Cursor のトークン使用量がローカルで未計測と表示される点など、既知の制約は UI に明示されます）。MCP のみで接続している AI アプリは目標を読み取れますが、Align から停止させることはできません。
- **MCP アプリがどの目標バージョンに基づいて行動したかは把握できません。** Home および Apps 画面では、アプリの最終接続時刻と最終目標読み取り時刻のみを表示し、それをどう利用したかは追跡しません。
- **目標の意思決定レコードは暗号署名されていません。** ワークスペースの意思決定レコードは外部署名なしで Align のデータベースに保存されます（ローカル転送および Teammate Inbox 承認に使われる macOS Touch ID ハードウェアおよび Linux/SSH Ed25519 ソフトウェアキーの承認署名、ならびにブラウザサインイン用の WebAuthn パスキーとは別機構であり、UI やレシート上で混同されることはありません）。
- **外部チームによる独立評価はまだ完了していません。** Align は現在 Phase A 外部パイロットチーム向けの準備段階にあります（[docs/HOSTING.md](../HOSTING.md) および [docs/roadmap/active-work.md](../roadmap/active-work.md) を参照）。

---

## ドキュメントとアーキテクチャ

| トピック | リファレンス |
| --- | --- |
| 導入ガイドと日々のワークフロー | [Getting Started](../user/getting-started.md) · [プロジェクトガイド](../README.md) |
| CLI、フック、サンドボックスと監視機能 | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire Contract](../v2/WIRE.md) |
| 設定、予算、管理とテスト | [運用と設定ガイド](../OPERATIONS.md) |
| セルフホストと Docker / Fly.io デプロイ | [ホスティングガイド](../HOSTING.md) · [データ保持スケジュール](../RETENTION.md) |
| OAuth MCP による AI アプリ連携 | [MCP セットアップ](../MCP.md) |
| 振る舞い仕様書 | [`specs/align/spec.md`](../../specs/align/spec.md) · [配分実験ドキュメント](../ALLOCATION_EXPERIMENT.md) |
| セキュリティ、プライバシーと脆弱性報告 | [セキュリティ概要](../trust/security-overview.md) · [プライバシーポリシー](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| コントリビューションと翻訳 | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [行動規範](../../CODE_OF_CONDUCT.md) |

---

## コミュニティとコントリビューション

Align がコーディングエージェントの軌道修正に役立ったら、ぜひリポジトリに Star を付け、バグやワークフロー上の課題は [Issue](https://github.com/liminalworksinc/align/issues) へ、改善提案は [Pull Request](https://github.com/liminalworksinc/align/pulls) をお送りください。コード、ドキュメント、`docs/i18n/` 配下の README 翻訳へのコントリビューションを歓迎します。開始手順は [CONTRIBUTING.md](../../CONTRIBUTING.md)、セキュリティ脆弱性の責任ある開示については [SECURITY.md](../../SECURITY.md) をご覧ください。

<p align="center">
  <a href="../../LICENSE">MIT ライセンス</a>のもとで公開されています。<br>
  Liminal の <strong>Sean Nejad</strong> と <strong>Shruti Rajagopal Nejad</strong> によって開発されました。
</p>
