<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: すべてのコーディングエージェントを承認済みプランどおりに動かす" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>すべてのコーディングエージェントを承認済みプランどおりに動かす。</strong><br>
  Claude Code と Codex のための、バージョン管理されたチーム目標、隔離環境での Codex レビュー、macOS Touch ID で承認し元に戻せるサンドボックス編集、そしてマルチプレイヤー型 Teammate Inbox。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Works with Claude Code and Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">クイックスタート</a> · <a href="#how-it-works">仕組み</a> · <a href="#why-align">Align を選ぶ理由</a> · <a href="../../packages/align-agent/README.md">CLI とコマンド</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">運用とセルフホスト</a> · <a href="../../SECURITY.md">セキュリティと信頼性</a>
</p>

---

<a id="why-align"></a>
## Align を選ぶ理由

コーディングエージェントの動きは速く、計画の変更はそれ以上に速く起きます。共有のコントロール層がないと、実行中のセッションは昨日の仕様のまま進み続け、変更は未レビューのまま反映され、トークン消費量は請求書が届くまで見えず、チーム間のエージェント協業は Slack への diff コピペに逆戻りします。

| 課題 | Align なし | Align あり |
| --- | --- | --- |
| **エージェントの仕様逸脱** | 計画変更が Slack や Notion に置かれたまま、稼働中のセッションが古い仕様を作り続ける。 | イミュータブルなバージョン付き目標、明示的な承認者グループ、読み取りごとの配信レシート、さらに稼働中セッションへのリアルタイムな replan / hold / stop 指示。 |
| **無防備な編集とレビュー** | 一発実行のシェル操作がワーキングツリーを書き換え、監査ログもロールバック手段も残らない。 | 隔離環境での Codex レビューとコンテナサンドボックス編集。macOS Touch ID で承認し、`align sent` にバイト単位で記録、`align undo` で即座に取り消し可能。 |
| **見えないトークン消費** | どの目標にトークンが消費されているか、いつチームの月次予算を超えるかが把握できない。 | 定価ベースでのローカル・トランスクリプト計測、目標ごとのエージェント時間目標配分率、80% / 100% 通知付きのチーム月次予算。 |
| **Slack での diff コピペレビュー** | メンバー同士がチャットでパッチを送り合い、お互いの作業ファイルを上書きしてしまう。 | マルチプレイヤー型 **Teammate Inbox**（`/app/inbox`）で都度承認、権限保存、または受信した編集を新しいドラフトブランチへ反映（`align drafts`）。 |

---

## Align で今すぐ使える機能

<table>
  <tr>
    <td><b>バージョン管理された目標と提案</b></td>
    <td>オーナー、指標、制約（<code>must</code>、<code>must not</code>、<code>out of scope</code>）を備えた会社・チーム目標を定義できます。誰でも <b>Goal proposals</b>（<code>/w/&lt;ws&gt;/requests</code>）で変更を提案でき、決定できるのは承認者グループのみ（その他は HTTP 403）。さらに<b>承認と反映（ローンチ）は分離</b>されており、承認者が更新をローンチするまで接続済みセッションは現行バージョンに留まります。</td>
  </tr>
  <tr>
    <td><b>リアルタイム Claude Code / Codex フック</b></td>
    <td>依存関係ゼロの <code>align</code> CLI でマシンをペアリングし、選択したセッションを目標に共有、トークン使用量をローカル計測します。ローンチされた目標の差分、replan / checkpoint / switch-goal リクエスト、停止指示、フェイルクローズ型の目標保留（hold）を次のプロンプトまたはツール呼び出し時に配信します。</td>
  </tr>
  <tr>
    <td><b>隔離 Codex レビューと Touch ID 承認編集</b></td>
    <td>macOS で <code>align on</code> を実行すると、普段のコーディングアプリから隔離 Codex コードレビューとコンテナサンドボックス編集を利用できます。保存済み権限に該当しない限り、すべての転送に macOS Touch ID（または Mac パスワード）が必要で、<code>align sent</code> に記録され、<code>align limit</code> で上限設定、<code>align undo</code> で取り消せます。</td>
  </tr>
  <tr>
    <td><b>マルチプレイヤー Teammate Inbox</b></td>
    <td><code>/app/inbox</code> または <code>align inbox</code> を使って、ワークスペース内のチームメンバー間でコードレビューと編集リクエストを送受信できます。1 回限りの承認、リポジトリ/メンバー単位の権限保存、却下、またはワーキングツリーに触れずに新しいドラフトブランチへ変更を保存する操作に対応しています。</td>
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
    <td>単一の SQLite ファイルと外部依存ゼロでローカルの <code>127.0.0.1:3100</code> 上で動作します。またホストモード（<code>HOSTED=1</code>）でのセルフホストにも対応し、パスキー、Google/GitHub OAuth、メール認証コード、自動データ保持ポリシー、<code>docs/trust/</code> から直接生成される <code>/privacy</code> および <code>/trust</code> ページを提供します。</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## 仕組み

```mermaid
flowchart LR
    People["チームと承認者 (/app)"] --> Proposals["バージョン付き目標と提案"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "ローンチ / 保留 / 停止" --> CLI["align CLI とフック (ローカル SQLite)"]
    Proposals -- "読み取り専用 OAuth" --> MCP["/api/mcp (MCP サーバー)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code / Codex セッション"]
    CLI -- "macOS Touch ID" --> Sandbox["隔離 Codex レビューと取り消し可能なサンドボックス"]
    MCP -. "目標・制約・ブリーフ" .-> Agents
```

1. **意思決定は人が Web アプリで行う。** 目標にはイミュータブルなバージョン、指標、制約、目標配分率を持たせます。承認者が提案を判断し、稼働中セッションへいつローンチするかを決めます。
2. **ローカルフックがセッションを同期し続ける。** フックはローカルファイルのみを読み取り（ネットワーク通信は一切行わず）、300 ms 以内に終了して、バックグラウンドで単発の軽量な `align sync` を起動します。停止ラッチと目標保留は即座にフェイルクローズで適用されます。
3. **機密性の高いローカル操作は常にゲート管理される。** 隔離 Codex レビュー、サンドボックス編集、チームメンバーからのリクエストは macOS Touch ID で承認され、隔離コンテナ内で実行され、完全なローカルレシートを残し、きれいに元へ戻せます。

---

<a id="quick-start"></a>
## クイックスタート

**Node.js 24 以降**が必要です。外部アカウント不要で、30 秒以内にローカルで Align を起動できます。

```sh
# 1 行で align CLI をインストール（macOS / Linux、Node.js 24+）
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. ローカル Web アプリを起動（127.0.0.1:3100 にバインド、data/ 内の単一 SQLite ファイルを使用）
npm ci
npm run dev        # または: npm run build && npm start
```

初回起動時、Align は **Local owner** アカウント（`owner@align.localhost`）を作成し、ワンタイムサインイン用リンクをターミナルに出力します（`data/v2/sign-in.txt` にも保存されます）。リンクを開くとワークスペースを作成できるほか、組み込みの **Northstar** サンプルワークスペースも試せます。

```sh
# 2. align CLI をビルドしてローカルサーバーとペアリング
cd packages/align-agent && npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # /app/device でコードを承認
node dist/cli.js install                                # Claude Code と Codex のフックを導入

# 3. オプション（macOS）: Touch ID 承認、隔離サンドボックス、Teammate Inbox を有効化
node dist/cli.js on
```

詳細な手順（パスキー、チームメンバーの招待、MCP 設定、日々の使い方）は [docs/user/getting-started.md](../user/getting-started.md) をご覧ください。環境変数、データ保持ポリシー、チーム予算、テスト、セルフホスト（`HOSTED=1`）については [docs/OPERATIONS.md](../OPERATIONS.md) を参照してください。

---

## CLI コマンド一覧

ローカル連携、プライバシー、予算、チームワークフロー向けのトップレベルコマンドです（互換エイリアスとして `align v3 <subcommand>` プレフィックスも引き続き利用できます）。

| コマンド | 概要 |
| --- | --- |
| `align on` | macOS Touch ID 承認（`/app/approval-key`）、プロバイダーキー、隔離サンドボックスイメージ、Teammate Inbox を設定 |
| `align sent` | マシン外へ送信された全ペイロードを一覧表示（`align sent --show <sha256>` で正確なバイト列を確認） |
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
- **目標の更新と保留が届くのは `align` CLI 経由で接続されたセッションのみです。** 更新・リクエスト・停止・保留は CLI フックを実行している Claude Code および Codex セッションに届きます。MCP のみで接続している AI アプリは目標を読み取れますが、Align から停止させることはできません。
- **MCP アプリがどの目標バージョンに基づいて行動したかは把握できません。** Home および Apps 画面では、アプリの最終接続時刻と最終目標読み取り時刻のみを表示し、それをどう利用したかは追跡しません。
- **目標の意思決定レコードは暗号署名されていません。** ワークスペースの意思決定レコードは外部署名なしで Align のデータベースに保存されます（ローカル転送および Teammate Inbox 承認に使われる macOS Touch ID 確認署名とは別機構です）。
- **外部チームによる独立評価はまだ完了していません。** Align は現在活発に開発中のプロトタイプであり、外部チームへの本格導入はまだ行われていません。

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Align Star 推移チャート" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  <a href="../../LICENSE">MIT ライセンス</a>のもとで公開されています。<br>
  Liminal の <strong>Sean Nejad</strong> と <strong>Shruti Rajagopal Nejad</strong> によって開発されました。
</p>
