<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: すべてのコーディングエージェントを承認済みプランどおりに動かす" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>すべてのコーディングエージェントを承認済みプランどおりに動かす。</strong><br>
  エージェントの作業を観察し、承認済みの目標と調整し、人が許可した制御を必要な場合だけ有効にします。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID / Linux・SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">既存のワークフローから始める</a> · <a href="#see-it-in-action">動作プレビュー</a> · <a href="#quick-start">クイックスタート</a> · <a href="#how-it-works">仕組み</a> · <a href="#why-align">Align を選ぶ理由</a> · <a href="../../packages/align-agent/README.md">CLI とコマンド</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">運用とセルフホスト</a> · <a href="../../SECURITY.md">セキュリティと信頼性</a>
</p>

---

<a id="start-with-your-workflow"></a>
## 既存のワークフローから始める

独自のエージェント、ルール、メモリ、ハーネスをお持ちですか？ 評価のために置き換える必要はありません。まず合成データで追加の証拠を確認してください。

- 観察：アダプターの対応範囲内で、ローカル実行ブリーフ、ツール履歴、指示の変更、競合、費用の推定値を確認。 [既存ハーネスを評価する](../user/evaluate-existing-harness.md).
- 調整：バージョン管理された目標、意思決定、変更の公開、配信記録、明示的な共有。 [クイックスタート](#quick-start).
- 制御（任意）：対応する目標の保留、ステアリング、ガードレール、承認されたレビューとサンドボックス編集。 [CLI](../../packages/align-agent/README.md).

このページはソースツリーを説明しています。公開済み CLI は同じバージョン番号でも main より古い場合があります。リリースのコミットを確認してください。完全な参照先は英語 README と該当リビジョンの文書です。 [CLI リリース](https://github.com/liminalworksinc/align/releases) · [英語の完全版](../../README.md).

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

計画が変わってもエージェントは作業を続けます。Align は人の意思決定、観測された実行、証拠の関係を可視化します。配信記録は計画に従った証明ではありません。

---

## このソースツリーの機能

- Claude Code、Codex、Antigravity、Cursor、Gemini CLI、OpenCode のアダプターがあります。対応イベント、計測、制御は異なり、フックの失敗や迂回で観測範囲が制限されます。 [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- 目標と提案：権限のあるメンバーが変更を提案し、承認者が判断します。承認と公開は別です。OAuth MCP は許可された目標の読み取りとオプトインした証拠リンクの追加に対応しますが、目標の承認や MCP のみで接続したクライアントの停止はできません。 [MCP](../MCP.md).
- ローカル監督：実行ブリーフ、ログ、指示の由来、注意事項をローカル台帳で確認できます。厳密な読み取り専用ではなく、一部のツールはプロジェクトの割り当てを変更します。ステアリング、ガードレール、wake、プロキシ、OTLP は任意です。 [既存ハーネスを評価する](../user/evaluate-existing-harness.md).
- 任意の BYOK レビュー、Docker 不要のパッチ worktree 編集、または明示的に有効にしたコンテナ実行。対応する転送には承認または適用可能な保存済み許可が必要です。Touch ID は Secure Enclave を使用し、現在のソースでは Linux/SSH ソフトウェア鍵に明示的な同意が必要です。WebAuthn はブラウザのサインイン用です。 [CLI](../../packages/align-agent/README.md).
- Teammate Inbox と引き継ぎリンク：招待のみではソース内容をアップロードしませんが、宛先、編集済み要約、メタデータはワークスペースサーバーに送信されます。費用は推定値と予算であり、計測範囲は異なります。 [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## 仕組み

人が計画を決めて承認し、変更を公開します。対応するフックはローカル状態を読み、バックグラウンド同期を行う場合があります。能動的な制御は別途有効にします。受領記録は成果の証明ではありません。

[機能と制限の完全版](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## クイックスタート

Node.js 24 以降が必要です。インストール方法を一つ選んでください。依存関係の導入とビルドには時間がかかる場合があります。

### A. ローカル Web アプリとソースからビルドする CLI（macOS / Linux）

実行前にスクリプトと変更予定を確認してください。完全インストールは既定で ~/.align-app にクローンし CLI をビルドします。再現性のためにレビュー済みコミットを選んでください。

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

アプリは既定で 127.0.0.1:3100 を使用します。実際のエージェントを接続する前にワンタイムサインインリンクを開き、Northstar サンプルワークスペースを試してください。コードは非公開にしてください。

### B. CLI のみ（既存サーバーまたはローカル監督）

次の二つから一つを選びます。Homebrew（macOS）：

```sh
brew install liminalworksinc/tap/align
```

または A で確認したスクリプト（macOS / Linux）と固定リリースのチェックサムを使用します：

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

これらの方法では Web アプリやそのチェックアウトは作成されません。リリースのリビジョンを確認してください。doctor が任意の設定不足を報告する場合があります。

### 必要になったらハーネスを接続する

A のローカルサーバーにはアドレスを明示します。指定しないと login はホスト型または保存済みサーバーを選ぶ場合があります。変更予定を確認し、選んだアダプターだけをインストールしてください。まず隔離されたテストアカウントを使用します。

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

最初のローカル観察にはワークスペースのペアリングや align on は不要です。評価ガイドに従い、MCP 登録や能動的制御を有効にしないでください。データ経路を確認してから BYOK などを有効にします。 [既存ハーネスを評価する](../user/evaluate-existing-harness.md).

---

## CLI コマンド一覧

主なコマンド。全オプションは CLI リファレンスを参照してください。

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [既存ハーネスを評価する](../user/evaluate-existing-harness.md)

---

## 誇張ではなく、信頼のための設計

ワークスペースへの共有は既定でメタデータのみを送ります。追加のシグナル、派生結果、抜粋には所定のオプトインが必要です。ローカル監督はプロンプト、ツール引数、結果を別の台帳（既定 ~/.align-local）に記録する場合があります。生イベントの既定保存期間は 7/14/30 日で、集計と一部の記録はより長く保持されます。アンインストールで台帳や元のトランスクリプトは削除されません。

プロバイダー接続、任意のローカルプロキシ/OTLP、意思決定モデルには個別のデータ経路があります。宛先と設定を確認し、ネットワーク通信がないとは仮定しないでください。

Align は証拠リンクや成果を独立検証せず、設計上の推論を証明せず、反復するすべての修正を自動診断しません。ワークスペースの意思決定記録に暗号署名はありません。MCP のみのクライアントは停止できません。過去の実行監査や一般的な推奨は実験段階です。外部チームによる独立評価はまだ完了していません。

[データとクリーンアップ](../user/evaluate-existing-harness.md#data-and-cleanup) · [セキュリティと保存期間](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
