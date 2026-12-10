<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Giữ mọi coding agent bám sát kế hoạch đã duyệt" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Giữ mọi coding agent bám sát kế hoạch đã duyệt.</strong><br>
  Quan sát công việc của agent, điều phối theo mục tiêu đã duyệt và chỉ bật kiểm soát do con người cấp quyền khi cần.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Trạng thái CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Sao GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Giao thức: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Ưu tiên cục bộ: SQLite + macOS Touch ID và Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <b>Tiếng Việt</b> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Bắt đầu với quy trình sẵn có</a> · <a href="#see-it-in-action">Xem trực quan</a> · <a href="#quick-start">Bắt đầu nhanh</a> · <a href="#how-it-works">Cách hoạt động</a> · <a href="#why-align">Tại sao chọn Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Lệnh</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Vận hành &amp; Tự lưu trữ</a> · <a href="../../SECURITY.md">Bảo mật &amp; Tin cậy</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Bắt đầu với quy trình sẵn có

Đã có agent, quy tắc, bộ nhớ hoặc harness riêng? Không cần thay thế chúng để đánh giá Align. Hãy bắt đầu bằng dữ liệu tổng hợp và kiểm tra bằng chứng bổ sung.

- Quan sát: báo cáo thực thi cục bộ, lịch sử công cụ, thay đổi chỉ dẫn, xung đột và chi phí ước tính theo phạm vi adapter. [Đánh giá harness hiện có](../user/evaluate-existing-harness.md).
- Điều phối: mục tiêu có phiên bản, quyết định, phát hành thay đổi, biên nhận giao và chia sẻ rõ ràng. [Bắt đầu nhanh](#quick-start).
- Kiểm soát (tùy chọn): tạm giữ mục tiêu được hỗ trợ, steering, guardrail, review được cấp quyền và chỉnh sửa sandbox. [CLI](../../packages/align-agent/README.md).

Trang này mô tả mã nguồn. CLI đã phát hành có thể chậm hơn main dù cùng số phiên bản. Kiểm tra commit phát hành. README tiếng Anh và tài liệu của revision tương ứng là tham chiếu đầy đủ. [Các bản phát hành CLI](https://github.com/liminalworksinc/align/releases) · [Tham chiếu tiếng Anh](../../README.md).

---

<a id="see-it-in-action"></a>
## Xem trực quan

**Trang đích công khai và bản xem trước tương tác vòng điều khiển Northstar (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Trang đích công khai của Align và bản xem trước tương tác vòng điều khiển Northstar" width="100%">
  </picture>
</p>

**Teammate Inbox nhiều người dùng (`/app/inbox`) với thanh điều hướng workspace 4 mục theo chu trình hằng ngày:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align Teammate Inbox và thanh điều hướng workspace 4 mục theo chu trình hằng ngày" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Tại sao chọn Align?

Agent tạo ra công việc trong khi kế hoạch thay đổi. Align liên kết quyết định của con người, thực thi được quan sát và bằng chứng. Biên nhận giao không chứng minh việc tuân thủ kế hoạch.

---

## Khả năng trong mã nguồn này

- Adapter cho Claude Code, Codex, Antigravity, Cursor, Gemini CLI và OpenCode; sự kiện, đo lường và kiểm soát có phạm vi khác nhau. Hook lỗi hoặc bị bỏ qua có thể hạn chế khả năng quan sát. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Mục tiêu và đề xuất: thành viên đủ quyền đề xuất thay đổi, người duyệt quyết định; phê duyệt khác với phát hành. OAuth MCP đọc mục tiêu được phép và thêm liên kết bằng chứng khi opt-in; không phê duyệt mục tiêu hay dừng client chỉ kết nối MCP. [MCP](../MCP.md).
- Giám sát cục bộ: báo cáo, nhật ký thực thi, nguồn gốc chỉ dẫn và tín hiệu cần chú ý. Không phải chỉ đọc nghiêm ngặt; một số công cụ thay đổi phân công dự án. Steering, guardrail, wake, proxy và OTLP là tùy chọn. [Đánh giá harness hiện có](../user/evaluate-existing-harness.md).
- Review BYOK tùy chọn, chỉnh sửa patch worktree không cần Docker hoặc thực thi container được bật rõ ràng. Chuyển dữ liệu được hỗ trợ cần phê duyệt hoặc quyền đã lưu phù hợp. Touch ID dùng Secure Enclave; khóa phần mềm Linux/SSH cần opt-in rõ ràng trong mã hiện tại. WebAuthn dùng để đăng nhập trình duyệt. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox và liên kết bàn giao: riêng lời mời không tải nội dung nguồn lên; người nhận, bản tóm tắt đã lọc và metadata được gửi tới máy chủ workspace. Chi phí là ước tính và ngân sách với phạm vi đo lường thay đổi. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Cách hoạt động

Con người đặt và duyệt kế hoạch rồi phát hành thay đổi. Hook được hỗ trợ đọc trạng thái cục bộ và có thể đồng bộ nền. Kiểm soát chủ động được bật riêng; biên nhận không phải bằng chứng kết quả.

[Khả năng và giới hạn đầy đủ](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Bắt đầu nhanh

Cần Node.js 24 trở lên. Chọn một phương thức cài đặt; cài dependency và build có thể mất thời gian.

### A. Ứng dụng web cục bộ và CLI build từ mã nguồn (macOS / Linux)

Xem script và các thay đổi dự kiến trước khi chạy. Cài đặt đầy đủ mặc định clone repo vào ~/.align-app và build CLI. Chọn commit đã kiểm tra để có thể tái lập đánh giá.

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

Ứng dụng mặc định lắng nghe 127.0.0.1:3100. Mở liên kết đăng nhập một lần và thử workspace mẫu Northstar trước khi kết nối agent thật. Giữ mã đăng nhập riêng tư.

### B. Chỉ CLI (máy chủ hiện có hoặc giám sát cục bộ)

Chọn một trong hai phương thức. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

Hoặc dùng script đã kiểm tra ở A (macOS / Linux) với checksum của bản phát hành được ghim:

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

Các cách cài này không tạo ứng dụng web hay checkout. Kiểm tra revision phát hành; doctor có thể báo thiếu thiết lập tùy chọn.

### Kết nối harness khi cần

Chỉ rõ địa chỉ máy chủ cục bộ A. Nếu không, login có thể chọn máy chủ hosted hoặc đã lưu. Xem trước thay đổi hook rồi chỉ cài adapter đã chọn. Bắt đầu trong tài khoản thử nghiệm cô lập.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

Quan sát cục bộ lần đầu không cần ghép workspace hoặc align on. Làm theo hướng dẫn đánh giá, không đăng ký MCP hay bật kiểm soát chủ động. Chỉ bật BYOK và các kiểm soát khác sau khi xem xét luồng dữ liệu. [Đánh giá harness hiện có](../user/evaluate-existing-harness.md).

---

## Tổng quan CLI

Một số lệnh; tham khảo tài liệu CLI để biết đầy đủ tùy chọn.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Đánh giá harness hiện có](../user/evaluate-existing-harness.md)

---

## Xây dựng vì sự tin cậy, không chạy theo thổi phồng

Chia sẻ với workspace mặc định gửi metadata; tín hiệu, phát hiện và đoạn trích bổ sung cần opt-in tương ứng. Giám sát cục bộ có thể lưu prompt, đối số công cụ và kết quả trong sổ ghi riêng (~/.align-local). Sự kiện thô có thời hạn lưu mặc định 7/14/30 ngày; bản tổng hợp và một số bản ghi được giữ lâu hơn. Gỡ cài đặt không xóa sổ ghi hoặc transcript gốc.

Kết nối nhà cung cấp, proxy/OTLP cục bộ tùy chọn và mô hình quyết định có đường dữ liệu riêng. Kiểm tra đích và cấu hình; không giả định không có lưu lượng mạng.

Align không xác minh độc lập liên kết bằng chứng hoặc kết quả, không chứng minh suy luận kiến trúc và không tự chẩn đoán mọi sửa lỗi lặp lại. Bản ghi quyết định workspace không có chữ ký mật mã. Client chỉ MCP không thể bị dừng. Kiểm toán các lần chạy trước và khuyến nghị chung đang thử nghiệm. Chưa có đánh giá độc lập bên ngoài hoàn tất.

[Dữ liệu và dọn dẹp](../user/evaluate-existing-harness.md#data-and-cleanup) · [Bảo mật và lưu giữ](../trust/security-overview.md) · [Retention](../RETENTION.md)

---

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

---

## Cộng đồng & Đóng góp

Nếu Align giúp giữ các coding agent của bạn đi đúng hướng, hãy gắn sao cho repo, mở [issue](https://github.com/liminalworksinc/align/issues) để báo lỗi hoặc điểm bất tiện trong quy trình, hoặc gửi [pull request](https://github.com/liminalworksinc/align/pulls). Mọi đóng góp về mã nguồn, tài liệu và bản dịch README trong `docs/i18n/` đều được hoan nghênh; xem [CONTRIBUTING.md](../../CONTRIBUTING.md) để bắt đầu và [SECURITY.md](../../SECURITY.md) cho quy trình báo cáo bảo mật có trách nhiệm.

<p align="center">
  Phát hành theo <a href="../../LICENSE">Giấy phép MIT</a>.<br>
  Xây dựng bởi <strong>Sean Nejad</strong> và <strong>Shruti Rajagopal Nejad</strong> tại Liminal.
</p>
