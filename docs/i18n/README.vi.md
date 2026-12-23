<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Giữ mọi coding agent bám sát kế hoạch đã duyệt" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Giữ mọi coding agent bám sát kế hoạch đã duyệt.</strong><br>
  Chỉ cần đổi kế hoạch một lần. Align chuyển nó tới các phiên Claude Code, Codex, Cursor, Gemini CLI và Antigravity mà nhóm bạn chia sẻ, và có thể dừng một agent trước lần sửa tiếp theo.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Trạng thái CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Sao GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <b>Tiếng Việt</b> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Bắt đầu nhanh</a> · <a href="#why-align">Tại sao chọn Align</a> · <a href="#how-it-works">Cách hoạt động</a> · <a href="#what-align-does-not-do-yet">Giới hạn</a> · <a href="../user/getting-started.md">Tài liệu</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Một thay đổi kế hoạch được phê duyệt, phát hành tới một phiên Claude Code đang chạy, rồi mục tiêu bị tạm giữ, khiến lần sửa tiếp theo của agent bị chặn. Sau đó, thay đổi của một đồng đội được đưa vào nhánh nháp." width="100%">
</p>

<p align="center"><sub>Bản xem trước tương tác với dữ liệu mẫu: phê duyệt một thay đổi kế hoạch, phát hành tới phiên đang chạy, rồi tạm giữ mục tiêu. Lần sửa tiếp theo của agent bị từ chối.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Thử trước trên các phiên của chính bạn

`align audit` đọc nhật ký Claude Code và Codex đã có trên máy tính của bạn và cho thấy những chỉ dẫn bạn cứ phải lặp lại. Lệnh này không cần tài khoản, máy chủ hay khóa API. Nó không gửi gì và không ghi gì.

```sh
# macOS với Homebrew
brew install liminalworksinc/tap/align

# hoặc macOS / Linux với Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Một phần kết quả, từ năm phiên hư cấu:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

Lệnh này dò mẫu trong những gì bạn đã gõ, nên hãy xem các con số như gợi ý để xem lại, không phải phép đo. [Cách audit hoạt động](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Tại sao chọn Align?

Nếu bạn phải lặp lại với một agent, cả nhóm phải lặp lại với mọi agent. Kế hoạch thay đổi trong Slack hoặc trong một tài liệu, còn các phiên đang chạy vẫn làm theo kế hoạch cũ.

| Khi không có Align | Khi có Align |
| --- | --- |
| **Agent đi chệch hướng.** Các phiên đang chạy vẫn làm theo đặc tả của hôm qua. | Mục tiêu có phiên bản, người phụ trách và giới hạn. Khi người phê duyệt phát hành phiên bản mới, các phiên được chia sẻ cho mục tiêu đó nhận được ở lần nhắc tiếp theo (trong Cursor là sau lệnh gọi công cụ tiếp theo). |
| **Muốn dừng một agent phải tìm ra terminal của nó.** | Tạm giữ mục tiêu hoặc dừng một phiên được chia sẻ từ ứng dụng web. Khi máy của agent đã đồng bộ, hook cục bộ chặn lệnh gọi công cụ tiếp theo. |
| **Khó truy vết và hoàn tác các thay đổi của agent.** | Thay đổi trong sandbox cần bạn phê duyệt, để lại biên nhận ghi đúng những gì đã gửi, và hoàn tác được bằng `align undo`. |
| **Đồng đội dán diff vào khung chat.** | Gửi yêu cầu review hoặc chỉnh sửa tới hộp thư của đồng đội. Thay đổi nhận được có thể nằm trên nhánh nháp, tách khỏi các tệp đang làm việc của họ. |
| **Đến khi có hóa đơn mới thấy chi phí token.** | Xem mức sử dụng theo mục tiêu, ước tính theo giá niêm yết, và đặt ngân sách nhóm hằng tháng, có thông báo ở mức 80% và 100%. |

<a id="quick-start"></a>
## Bắt đầu nhanh

Yêu cầu **Node.js 24 trở lên** và git. Mọi thứ chạy trên máy của bạn và không cần tài khoản bên ngoài. Lần chạy đầu tải các gói và mất vài phút. Trình cài đặt lấy phiên bản phát hành mới nhất, được xác minh bằng mã commit; chạy lại để cập nhật.

**1. Cài CLI và ứng dụng web.**

```sh
# macOS hoặc Linux: align CLI và ứng dụng web cục bộ, trong ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Hoặc trên macOS: CLI từ Homebrew, sau đó chỉ ứng dụng web
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

Nếu bạn đã cài CLI [ở trên](#try-it-on-your-own-sessions-first), chỉ cần chạy dòng có `--app-only`: lệnh này thêm ứng dụng web. Nếu shell không tìm thấy `align` sau khi cài bằng curl, hãy thêm `~/.local/bin` vào `PATH`.

**2. Khởi động ứng dụng web.**

```sh
cd ~/.align-app
npm run quickstart    # cài đặt gói phụ thuộc, khởi chạy Align và mở liên kết đăng nhập điền sẵn
```

Trong lần khởi chạy đầu tiên, Align phục vụ bản xem trước công khai có tương tác tại `/` (không cần đăng nhập), tạo một tài khoản **Local owner** (`owner@align.localhost`) và in liên kết đăng nhập dùng một lần ra terminal (đồng thời lưu tại `data/v2/sign-in.txt`). Mở liên kết này để tạo workspace hoặc khám phá workspace mẫu **Northstar** có sẵn. Hãy để ứng dụng tiếp tục chạy.

**3. Kết nối các coding agent của bạn trong một terminal thứ hai.**

```sh
align login --server http://127.0.0.1:3100   # phê duyệt mã tại /app/device
align install                                # cài đặt hook cho các harness được phát hiện (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Chia sẻ các phiên mới của một thư mục cho một mục tiêu.** Chỉ các phiên được chia sẻ mới nhận cập nhật kế hoạch, lệnh tạm giữ và lệnh dừng. Các tên ở đây thuộc workspace mẫu; hãy dùng tên của bạn.

```sh
cd ~/your-project
align goals                                  # các mục tiêu bạn có thể chọn
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # in ra những gì sẽ được gửi
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # bật chia sẻ
```

Bây giờ hãy mở một phiên Claude Code hoặc Codex mới trong thư mục đó: phiên bắt đầu với mục tiêu, các thước đo và giới hạn của nó. Trong Codex, trước tiên hãy mở `/hooks` và tin cậy các hook của Align. Để chỉ chia sẻ phiên bạn đang mở, hãy gõ `::align share` trong phiên đó. `align unshare --dir` gỡ quy tắc của thư mục.

Để xem mọi agent trên máy tính này và chúng cần gì từ bạn, hãy chạy `align open` (ở các phiên bản sau 0.5.0): lệnh mở **Mission Control** trong trình duyệt và khởi động dịch vụ nền của Align nếu nó chưa chạy. Nếu lệnh đã khởi động dịch vụ, hãy bỏ qua `align supervise up` ở bước 5.

**5. Tùy chọn: bật review, chỉnh sửa trong sandbox và yêu cầu từ đồng đội.**

```sh
align on --provider anthropic                # hoặc openai (mặc định), hoặc openai-compatible kèm --base-url và --model
                                             # trên Linux, thêm --allow-software-key
align supervise install
align supervise up                           # dịch vụ mà các review đó và hộp thư dùng; hãy để nó chạy
```

Dừng dịch vụ bằng Ctrl+C hoặc, ở các phiên bản sau 0.5.0, bằng `align supervise stop` từ bất kỳ terminal nào.

Để xem hướng dẫn đầy đủ (passkey, mời đồng đội, thiết lập MCP và sử dụng hằng ngày), hãy đọc [docs/user/getting-started.md](../user/getting-started.md). Về biến môi trường, chính sách lưu giữ, ngân sách nhóm, kiểm thử và tự lưu trữ (`HOSTED=1`), hãy xem [docs/OPERATIONS.md](../OPERATIONS.md).

<a id="how-it-works"></a>
## Cách hoạt động

```mermaid
flowchart LR
    Team["Nhóm của bạn"] -- "đề xuất và phê duyệt" --> Goals["Mục tiêu có phiên bản"]
    Goals -- "phát hành, tạm giữ, dừng" --> CLI["align CLI và hook<br/>trên từng máy tính"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "MCP chỉ đọc" .-> Apps["Ứng dụng AI khác"]
```

1. **Con người quyết định.** Ai cũng có thể đề xuất thay đổi một mục tiêu. Chỉ người phê duyệt của mục tiêu đó mới có thể chấp nhận. **Phê duyệt chưa phải là phát hành:** các phiên được chia sẻ giữ phiên bản hiện tại cho đến khi người phê duyệt phát hành phiên bản mới. Người phụ trách mục tiêu cũng có thể lưu thẳng một phiên bản mới mà không cần đề xuất, và các phiên nhận được ở lượt kế tiếp.
2. **Hook cục bộ chuyển giao.** Hook chỉ đọc tệp cục bộ, không bao giờ gọi mạng, và có thời hạn 300 ms. Một lần đồng bộ ngắn ở chế độ nền lấy các cập nhật, và một prompt trong phiên được chia sẻ chờ kế hoạch mới nhất tối đa 1,5 giây. Lệnh tạm giữ và lệnh dừng chặn các lệnh gọi công cụ cho đến khi được gỡ. Chúng có hiệu lực sau khi một lần đồng bộ đưa về máy, nên lệnh gọi công cụ ngay trước đó vẫn chạy.
3. **Bạn phê duyệt những gì rời khỏi máy tính của mình.** Review, chỉnh sửa trong sandbox và yêu cầu gửi đồng đội cần bạn xác nhận bằng Touch ID trên macOS hoặc khóa cục bộ trên Linux và SSH. Bạn có thể lưu quyền cho những người và kho mã mà bạn tin tưởng.

**Prompt và lưu lượng mô hình của bạn không bao giờ đi qua Align.** Các phiên ở chế độ riêng tư cho đến khi bạn chia sẻ, và việc chia sẻ mặc định chỉ gửi siêu dữ liệu. Next.js, framework của ứng dụng web, gửi báo cáo sử dụng cho nhà phát triển của nó nếu không được tắt: các phiên bản sau 0.5.0 tắt báo cáo này, còn ở 0.5.0 trở về trước bạn hãy đặt `NEXT_TELEMETRY_DISABLED=1`. Xem [tổng quan bảo mật](../trust/security-overview.md) và [chính sách quyền riêng tư](../trust/privacy-policy.md).

<a id="what-align-does-not-do-yet"></a>
## Những gì Align chưa làm được

- **Align không kiểm tra kết quả công việc.** Align ghi nhận mục tiêu nào đã được chuyển và đã được đọc, không ghi nhận agent có đạt mục tiêu hay không. Liên kết bằng chứng cho biết ai đã thêm nhưng không được xác minh.
- **Align chỉ có thể cập nhật hoặc dừng các phiên bạn chia sẻ qua `align` CLI.** Ứng dụng AI chỉ kết nối qua MCP có thể đọc mục tiêu, nhưng Align không thể dừng nó và không biết nó đã làm theo phiên bản nào.
- **Mức hỗ trợ khác nhau theo từng agent.** Ví dụ, `WebSearch` hosted của Codex bỏ qua hook. Cursor không hiển thị yêu cầu từ đồng đội, và mức dùng token của nó không đo được cục bộ. Xem [từng agent hỗ trợ những gì](../../packages/align-agent/README.md#coding-apps).
- **Giới hạn mục tiêu và quy tắc chặn không phải là ranh giới bảo mật.** Giới hạn của mục tiêu đến với agent dưới dạng ngữ cảnh và không chặn gì cả. Các quy tắc chặn cục bộ bạn có thể thêm chỉ đọc lệnh mà agent đã viết, không thấy được script, alias hay chương trình khác làm gì sau đó. Với nhánh không được phép push, hãy dùng tính năng bảo vệ nhánh của dịch vụ Git.
- **Hồ sơ quyết định mục tiêu không được ký bằng mật mã.** Chúng nằm trong cơ sở dữ liệu của Align. Điều này tách biệt với chữ ký cục bộ dùng để phê duyệt việc truyền dữ liệu.
- **Chưa có nhóm bên ngoài nào đánh giá độc lập.** Xem [lộ trình](../roadmap/active-work.md).

## Tổng quan CLI

<details>
<summary>Các lệnh thường dùng</summary>

| Lệnh | Chức năng |
| --- | --- |
| `align status` | Tóm tắt chỉ đọc thống nhất trên các workspace đã ghép nối, hook đang hoạt động, lượt review, Teammate Inbox và dịch vụ cục bộ (hỗ trợ `--json`) |
| `align doctor` | Kiểm tra kho trạng thái cục bộ, đầu dò hook của harness, trạng thái khóa phê duyệt và kết nối trực tuyến tùy chọn (`--fix`, `--online`) |
| `align audit` | Đọc các phiên lập trình gần đây của bạn trên máy này và in ra những gì bạn lặp lại cùng những chỗ bạn có thể đã sửa agent, kèm một thay đổi để thử (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` so sánh các ngày trước và sau một thay đổi bạn đã thực hiện. Không gửi hay ghi gì |
| `align on` | Cấu hình phê duyệt đa hệ điều hành (macOS Touch ID hoặc Linux/SSH Ed25519 TTY), nhà cung cấp BYOK (Anthropic / OpenAI / cục bộ), sandbox không cần Docker hoặc container cô lập và Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Tạo liên kết chuyển giao cho đồng đội: mặc định là review, hoặc `--change` hoặc `--message` (`--files` chọn nội dung đưa vào). Bạn phê duyệt từng liên kết trong cửa sổ Align trước |
| `align sent` | Liệt kê các review, chỉnh sửa và yêu cầu tới đồng đội đã gửi khỏi máy của bạn (`align sent --show <sha256>` in chính xác từng byte; `align sent --share-card` in biên nhận an toàn Markdown PR không chứa mã nguồn). Dữ liệu của các phiên được chia sẻ không nằm trong danh sách này: `align sessions` cho biết phiên nào đang chia sẻ |
| `align undo` | Đảo ngược chỉnh sửa sandbox gần nhất đã áp dụng trong kho lưu trữ hiện tại |
| `align inbox` | Xem các review mã và yêu cầu chỉnh sửa gửi đến và gửi đi của đồng đội (đồng bộ với `/app/inbox`) |
| `align approve [<id>]` | Trả lời yêu cầu của đồng đội (`ho_...`) hoặc, ở các phiên bản sau 0.5.0, ký trong terminal của chính bạn một phê duyệt mà ứng dụng lập trình đang chờ trên Linux hoặc qua SSH (`ap_...`); nếu không có id thì liệt kê các mục đang chờ (xem thêm `align decline`, `align withdraw`) |
| `align drafts <person> on` | Đưa các yêu cầu chỉnh sửa gửi đến từ một đồng đội vào nhánh nháp mới mà không chạm vào tệp đang làm việc của bạn |
| `align permissions` | Liệt kê hoặc thu hồi các quyền đã lưu cho một kho lưu trữ hoặc đồng đội |
| `align limit <dollars>` | Đặt hạn mức chi tiêu hằng ngày theo USD |
| `align budget` | Kiểm tra ngân sách nhóm theo tháng UTC của thư mục hiện tại (`align budget request` gửi yêu cầu phê duyệt) |
| `align data-sharing` | Xem lại và kiểm soát loại siêu dữ liệu, `--signals`, phát hiện suy dẫn hoặc đoạn trích nào được phép rời khỏi máy bạn |

</details>

Chạy `align advanced` để xem các lệnh cấp thấp hơn, hoặc xem [tài liệu tham khảo CLI đầy đủ](../../packages/align-agent/README.md).

## Tài liệu & Kiến trúc

| Chủ đề | Tài liệu tham khảo |
| --- | --- |
| Hướng dẫn khởi đầu & quy trình hằng ngày | [Getting Started](../user/getting-started.md) · [Project Guide](../README.md) |
| CLI, hook, sandbox & giám sát | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire Contract](../v2/WIRE.md) |
| Cấu hình, ngân sách, quản trị & kiểm thử | [Operations & Configuration](../OPERATIONS.md) |
| Tự lưu trữ & triển khai Docker / Fly.io | [Hosting Guide](../HOSTING.md) · [Retention Schedule](../RETENTION.md) |
| Kết nối ứng dụng AI qua OAuth MCP | [MCP Setup](../MCP.md) |
| Đặc tả hành vi | [`specs/align/spec.md`](../../specs/align/spec.md) · [Allocation Experiment](../ALLOCATION_EXPERIMENT.md) |
| Bảo mật, quyền riêng tư & báo cáo lỗ hổng | [Security Overview](../trust/security-overview.md) · [Privacy Policy](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Đóng góp & bản dịch | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Code of Conduct](../../CODE_OF_CONDUCT.md) |

## Cộng đồng & Đóng góp

Nếu Align giúp giữ các coding agent của bạn đi đúng hướng, hãy gắn sao cho repo, mở [issue](https://github.com/liminalworksinc/align/issues) để báo lỗi hoặc điểm bất tiện trong quy trình, hoặc gửi [pull request](https://github.com/liminalworksinc/align/pulls). Mọi đóng góp về mã nguồn, tài liệu và bản dịch README trong `docs/i18n/` đều được hoan nghênh; xem [CONTRIBUTING.md](../../CONTRIBUTING.md) để bắt đầu và [SECURITY.md](../../SECURITY.md) cho quy trình báo cáo bảo mật có trách nhiệm.

<p align="center">
  Phát hành theo <a href="../../LICENSE">Giấy phép MIT</a>.<br>
  Xây dựng bởi <strong>Sean Nejad</strong> và <strong>Shruti Rajagopal Nejad</strong> tại Liminal.
</p>
