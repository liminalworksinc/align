<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: すべてのコーディングエージェントを承認済みプランどおりに動かす" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>すべてのコーディングエージェントを承認済みプランどおりに動かす。</strong><br>
  計画の変更は一度で済みます。Align は、チームが共有している Claude Code、Codex、Cursor、Gemini CLI、Antigravity のセッションに変更を届け、次の編集の前にエージェントを止めることもできます。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">クイックスタート</a> · <a href="#why-align">Align を選ぶ理由</a> · <a href="#how-it-works">仕組み</a> · <a href="#what-align-does-not-do-yet">制限事項</a> · <a href="../user/getting-started.md">ドキュメント</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="計画の変更が承認され、稼働中の Claude Code セッションにローンチされ、その後保留されてエージェントの次の編集がブロックされる。最後に、チームメンバーの編集がドラフトブランチに入る。" width="100%">
</p>

<p align="center"><sub>サンプルデータを使ったインタラクティブプレビュー。計画の変更を承認し、稼働中のセッションにローンチし、目標を保留します。エージェントの次の編集は拒否されます。</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## まず自分のセッションで試す

`align audit` は、すでにコンピューター上にある Claude Code と Codex のログを読み取り、繰り返している指示を表示します。アカウント、サーバー、API キーは不要です。何も送信せず、何も書き込みません。

```sh
# macOS（Homebrew）
brew install liminalworksinc/tap/align

# または macOS / Linux（Node.js 24+）
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

架空の 5 セッションから得た出力の一部です。

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

入力した文章のパターンを照合しているだけなので、件数は測定値ではなく、確認のきっかけとして扱ってください。[audit の仕組み](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Align を選ぶ理由

1 つのエージェントに同じことを繰り返しているなら、チームはすべてのエージェントに同じことを繰り返しています。計画は Slack やドキュメントで変わりますが、すでに動いているセッションは古い計画のまま作り続けます。

| Align なし | Align あり |
| --- | --- |
| **エージェントがずれていく。** 稼働中のセッションが昨日の仕様のまま作業を続けます。 | 目標にはバージョン、オーナー、制限があります。承認者が新しいバージョンをローンチすると、その目標に共有されたセッションは次のプロンプトで受け取ります（Cursor では次のツール呼び出しの後）。 |
| **エージェントを止めるには、そのターミナルを探す必要がある。** | Web アプリから目標を保留するか、共有セッションを停止します。エージェントのコンピューターが同期すると、ローカルフックが次のツール呼び出しをブロックします。 |
| **エージェントの編集は追跡も取り消しも難しい。** | サンドボックス編集にはあなたの承認が必要です。送信した内容を正確に示すレシートが残り、`align undo` で取り消せます。 |
| **チームメンバーがチャットに diff を貼り付ける。** | レビューや編集のリクエストをチームメンバーの受信箱に送ります。届いた編集は、作業中のファイルとは別のドラフトブランチに入れられます。 |
| **トークンの費用は請求書で初めてわかる。** | 目標ごとの使用量を定価ベースの見積もりで確認し、チームの月次予算を設定できます。80% と 100% で通知されます。 |

<a id="quick-start"></a>
## クイックスタート

**Node.js 24 以降**と git が必要です。すべて自分のマシン上で動作し、外部アカウントは不要です。初回はパッケージをダウンロードするため数分かかります。インストーラーは最新のリリース版を取得してコミット ID で検証します。もう一度実行すると更新されます。

**1. CLI と Web アプリをインストールします。**

```sh
# macOS または Linux: align CLI とローカル Web アプリ（~/.align-app）
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# または macOS で: Homebrew から CLI、続いて Web アプリのみ
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

[上の手順](#try-it-on-your-own-sessions-first)で CLI をインストール済みの場合は、`--app-only` の付いた行だけを実行してください。Web アプリが追加されます。curl でのインストール後にシェルが `align` を見つけられない場合は、`~/.local/bin` を `PATH` に追加してください。

**2. Web アプリを起動します。**

```sh
cd ~/.align-app
npm run quickstart    # 依存関係をインストールして Align を起動し、入力済みサインインリンクを開きます
```

初回起動時、Align はログイン不要のインタラクティブな公開プレビューを `/` で配信し、**Local owner** アカウント（`owner@align.localhost`）を作成してワンタイムサインイン用リンクをターミナルに出力します（`data/v2/sign-in.txt` にも保存されます）。リンクを開くとワークスペースを作成できるほか、組み込みの **Northstar** サンプルワークスペースも試せます。アプリは起動したままにしてください。

**3. 別のターミナルで、コーディングエージェントを接続します。**

```sh
align login --server http://127.0.0.1:3100   # /app/device でコードを承認
align install                                # 検出されたハーネス用のフックを導入（Claude Code、Codex、Antigravity、Cursor、Gemini CLI）
```

**4. フォルダー内の新しいセッションを目標に共有します。** 計画の更新、保留、停止が届くのは共有したセッションだけです。ここの名前はサンプルワークスペースのものなので、自分のものに置き換えてください。

```sh
cd ~/your-project
align goals                                  # 選択できる目標
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 送信される内容を表示
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 有効化
```

そのフォルダーで Claude Code または Codex の新しいセッションを開始すると、目標とその指標、制限が最初に読み込まれます。Codex では先に `/hooks` を開き、Align のフックを信頼してください。今いるセッションだけを共有するには、その中で `::align share` と入力します。`align unshare --dir` でフォルダーのルールを削除します。

このコンピューター上のすべてのエージェントと、あなたの対応が必要なことを見るには、`align open` を実行します（0.5.0 より後のバージョン）。ブラウザーで **Mission Control** が開き、Align のバックグラウンドサービスが動いていなければ開始します。開始した場合、手順 5 の `align supervise up` は不要です。

**5. 任意: レビュー、サンドボックス編集、チームメンバーからのリクエストを有効にします。**

```sh
align on --provider anthropic                # または openai（既定）、または --base-url と --model を付けた openai-compatible
                                             # Linux では --allow-software-key を追加
align supervise install
align supervise up                           # レビューと Inbox が使うサービス。起動したままにします
```

サービスは Ctrl+C で停止します。0.5.0 より後のバージョンでは、任意のターミナルから `align supervise stop` でも停止できます。

詳細な手順（パスキー、チームメンバーの招待、MCP 設定、日々の使い方）は [docs/user/getting-started.md](../user/getting-started.md) をご覧ください。環境変数、データ保持ポリシー、チーム予算、テスト、セルフホスト（`HOSTED=1`）については [docs/OPERATIONS.md](../OPERATIONS.md) を参照してください。

<a id="how-it-works"></a>
## 仕組み

```mermaid
flowchart LR
    Team["あなたのチーム"] -- "提案と承認" --> Goals["バージョン付き目標"]
    Goals -- "ローンチ、保留、停止" --> CLI["align CLI とフック<br/>各コンピューター上"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "読み取り専用 MCP" .-> Apps["他の AI アプリ"]
```

1. **決めるのは人です。** 目標の変更は誰でも提案できますが、受け入れられるのはその目標の承認者だけです。**承認とローンチは別です。** 承認者が新しいバージョンをローンチするまで、共有セッションは現在のバージョンのままです。目標のオーナーは提案なしで新しいバージョンを直接保存することもでき、セッションは次のターンで受け取ります。
2. **届けるのはローカルフックです。** フックはローカルファイルだけを読み取り、ネットワークには接続せず、制限時間は 300 ms です。更新はバックグラウンドの短い同期で取得し、共有セッションのプロンプトは最新のプランを最長 1.5 秒待ちます。保留と停止は、解除されるまでツール呼び出しをブロックします。効力が生じるのは同期でコンピューターに届いてからなので、その直前のツール呼び出しは実行されます。
3. **コンピューターの外に出るものは、あなたが承認します。** レビュー、サンドボックス編集、チームメンバーへのリクエストには、macOS では Touch ID、Linux と SSH ではローカルキーによる確認が必要です。信頼する相手やリポジトリには権限を保存できます。

**プロンプトとモデルの通信が Align を経由することはありません。** セッションは共有するまで非公開で、共有時も既定ではメタデータだけを送信します。Web アプリのフレームワークである Next.js は、無効にしない限り利用状況レポートを開発元に送信します。0.5.0 より後のバージョンでは無効になっており、0.5.0 以前では `NEXT_TELEMETRY_DISABLED=1` を設定してください。[セキュリティ概要](../trust/security-overview.md)と[プライバシーポリシー](../trust/privacy-policy.md)を参照してください。

<a id="what-align-does-not-do-yet"></a>
## Align がまだできないこと

- **作業の中身は確認しません。** Align が記録するのは、どの目標が届き、読まれたかであり、エージェントが目標を達成したかどうかは記録しません。エビデンスリンクには追加者のラベルが付きますが、検証はされません。
- **更新や停止ができるのは、`align` CLI で共有したセッションだけです。** MCP だけで接続した AI アプリは目標を読み取れますが、Align から停止することも、どのバージョンに基づいて動いたかを知ることもできません。
- **対応範囲はエージェントごとに異なります。** たとえば、Codex のホスト型 `WebSearch` はフックを通りません。Cursor にはチームメンバーからのリクエストが表示されず、トークン使用量もローカルでは計測できません。[各エージェントの対応状況](../../packages/align-agent/README.md#coding-apps)を参照してください。
- **目標の制限とブロックルールはセキュリティ境界ではありません。** 目標の制限はコンテキストとしてエージェントに渡るだけで、何もブロックしません。追加できるローカルのブロックルールが読むのはエージェントが書いたコマンドであり、スクリプト、エイリアス、他のプログラムがその後に行うことは見えません。プッシュを禁止したいブランチには、Git ホストのブランチ保護を使ってください。
- **目標の意思決定レコードは暗号署名されていません。** Align のデータベースに保存されます。転送の承認に使うローカル署名とは別のものです。
- **外部チームによる独立した評価はまだありません。** [ロードマップ](../roadmap/active-work.md)を参照してください。

## CLI コマンド一覧

<details>
<summary>よく使うコマンド</summary>

| コマンド | 概要 |
| --- | --- |
| `align status` | ペアリング済みワークスペース、有効なフック、レビュー、Teammate Inbox、ローカルサービスの統合読み取り専用サマリー（`--json` 対応） |
| `align doctor` | ローカル状態ストア、ハーネスフックのプローブ、承認鍵の状態、オプションのオンライン接続性を検証（`--fix`、`--online`） |
| `align audit` | このマシンにある自分の最近のコーディングセッションを読み取り、繰り返している内容とエージェントを訂正した可能性のある箇所を、試すべき変更 1 つとともに表示（`--last <n>`、`--days <n>`、`--show-text`、`--json`）。`--since <date>` は変更の前後の日を比較。何も送信せず、何も書き込まない |
| `align on` | クロス OS 承認（macOS Touch ID または Linux/SSH Ed25519 TTY）、BYOK プロバイダー（Anthropic / OpenAI / ローカル）、ゼロ Docker または密閉コンテナサンドボックス、Teammate Inbox を設定 |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | チームメンバー向けのハンドオフリンクを作成。既定はレビューで、`--change` または `--message` も指定可能（`--files` で含めるものを選択）。毎回、先に Align のウィンドウで自分が承認する |
| `align sent` | マシン外へ送信したレビュー、編集、チームメンバーへのリクエストを一覧表示（`align sent --show <sha256>` で正確なバイト列を確認、`align sent --share-card` でソースコードを含まない Markdown PR 安全レシートを出力）。共有セッションのデータはこの一覧に含まれず、どれを共有しているかは `align sessions` で確認できます |
| `align undo` | 現在のリポジトリに適用された直近のサンドボックス編集を取り消し |
| `align inbox` | チームメンバーとの送受信レビュー・編集リクエストを表示（`/app/inbox` と同期） |
| `align approve [<id>]` | チームメンバーのリクエスト（`ho_...`）に回答。0.5.0 より後のバージョンでは、Linux や SSH でコーディングアプリが待っている承認（`ap_...`）に自分のターミナルで署名することも可能。id なしでは待機中のものを一覧表示（`align decline`、`align withdraw` も参照） |
| `align drafts <person> on` | ワーキングツリーを変更せず、指定メンバーからの編集リクエストを新しいドラフトブランチに反映 |
| `align permissions` | リポジトリやメンバー単位で保存された権限の一覧表示および取り消し |
| `align limit <dollars>` | 1 日あたりの利用上限額（米ドル）を設定 |
| `align budget` | 対象フォルダの UTC 月次チーム予算を確認（`align budget request` で承認申請を作成） |
| `align data-sharing` | マシン外へ送信可能なメタデータ、`--signals`、派生検出結果、抜粋の設定を確認・制御 |

</details>

より低レベルのコマンドは `align advanced` で確認するか、[CLI の全リファレンス](../../packages/align-agent/README.md)を参照してください。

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

## コミュニティとコントリビューション

Align がコーディングエージェントの軌道修正に役立ったら、ぜひリポジトリに Star を付け、バグやワークフロー上の課題は [Issue](https://github.com/liminalworksinc/align/issues) へ、改善提案は [Pull Request](https://github.com/liminalworksinc/align/pulls) をお送りください。コード、ドキュメント、`docs/i18n/` 配下の README 翻訳へのコントリビューションを歓迎します。開始手順は [CONTRIBUTING.md](../../CONTRIBUTING.md)、セキュリティ脆弱性の責任ある開示については [SECURITY.md](../../SECURITY.md) をご覧ください。

<p align="center">
  <a href="../../LICENSE">MIT ライセンス</a>のもとで公開されています。<br>
  Liminal の <strong>Sean Nejad</strong> と <strong>Shruti Rajagopal Nejad</strong> によって開発されました。
</p>
