<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Giữ mọi coding agent bám sát kế hoạch đã duyệt" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Giữ mọi coding agent bám sát kế hoạch đã duyệt.</strong><br>
  Mục tiêu nhóm có quản lý phiên bản, review BYOK đa nhà cung cấp, sandbox không cần Docker và container cô lập có thể hoàn tác với phê duyệt đa hệ điều hành, cùng Teammate Inbox nhiều người dùng cho Claude Code, Codex, Antigravity, Cursor và Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Trạng thái CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Sao GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Hoạt động với Claude Code, Codex, Antigravity, Cursor và Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Giao thức: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Ưu tiên cục bộ: SQLite + macOS Touch ID và Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <b>Tiếng Việt</b> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">Xem trực quan</a> · <a href="#quick-start">Bắt đầu nhanh</a> · <a href="#how-it-works">Cách hoạt động</a> · <a href="#why-align">Tại sao chọn Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Lệnh</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Vận hành &amp; Tự lưu trữ</a> · <a href="../../SECURITY.md">Bảo mật &amp; Tin cậy</a>
</p>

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

Coding agent chạy rất nhanh, nhưng kế hoạch thay đổi còn nhanh hơn. Khi thiếu một lớp kiểm soát chung, các phiên làm việc dễ trượt khỏi đặc tả cũ, thay đổi được áp dụng mà không qua review, mức tiêu thụ token ẩn kín cho tới khi có hóa đơn, và việc phối hợp agent giữa các đồng đội biến thành dán diff qua Slack.

| Vấn đề | Khi không có Align | Khi có Align |
| --- | --- | --- |
| **Agent lệch kế hoạch** | Thay đổi kế hoạch nằm trong Slack hoặc Notion trong khi các phiên đang chạy vẫn bám theo đặc tả cũ. | Mục tiêu bất biến có phiên bản, nhóm phê duyệt rõ ràng, biên nhận đã đọc ở mỗi lần truy cập, và chỉ thị lập kế hoạch lại, tạm giữ (hold) hoặc dừng trực tiếp trên Claude Code, Codex, Antigravity, Cursor và Gemini CLI. |
| **Chỉnh sửa & review thiếu kiểm soát** | Các lệnh shell chạy một lần làm biến đổi working tree mà không có nhật ký kiểm toán hay cách hoàn tác. | Review BYOK đa nhà cung cấp (Anthropic, OpenAI hoặc endpoint tương thích OpenAI cục bộ), chỉnh sửa sandbox `patch_worktree` không cần Docker hoặc container cô lập với phê duyệt cục bộ đa hệ điều hành (macOS Touch ID hoặc Linux/SSH Ed25519 TTY; passkey WebAuthn cho đăng nhập trình duyệt), biên nhận từng byte (`align sent --share-card`) và hoàn tác tức thì qua `align undo`. |
| **Chi phí ẩn** | Không biết mục tiêu nào đang đốt token hay khi nào nhóm vượt ngân sách tháng. | Đo lường transcript cục bộ theo giá niêm yết (kèm nhãn chưa đo minh bạch với harness đóng phía cloud), tỷ trọng mục tiêu thời gian agent theo từng mục tiêu, và ngân sách nhóm hàng tháng kèm cảnh báo 80% / 100%. |
| **Review sao chép dán trên Slack** | Đồng đội trao đổi bản vá qua chat và ghi đè lên tệp đang làm việc của nhau. | **Teammate Inbox** nhiều người dùng (`/app/inbox`) cùng liên kết mời chuyển giao không lưu mã nguồn `/app/h/<token>` để duyệt một lần, lưu quyền, hoặc đưa các chỉnh sửa gửi đến vào một nhánh nháp mới (`align drafts`). |

---

## Những gì Align cung cấp hôm nay

<table>
  <tr>
    <td><b>Mục tiêu có phiên bản &amp; đề xuất</b></td>
    <td>Định nghĩa mục tiêu công ty và nhóm với người phụ trách, thước đo và giới hạn rõ ràng (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Bất kỳ ai cũng có thể đề xuất thay đổi tại <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>), chỉ nhóm phê duyệt mới có quyền quyết định (HTTP 403 cho mọi người khác), và <b>phê duyệt không đồng nghĩa với phát hành</b>: các phiên đang kết nối giữ nguyên phiên bản hiện tại cho đến khi người phê duyệt phát hành bản cập nhật. Chủ sở hữu mục tiêu cũng có thể lưu trực tiếp một phiên bản mới mà không cần đề xuất; các phiên của mục tiêu nhận được ở lượt kế tiếp.</td>
  </tr>
  <tr>
    <td><b>Hook trực tiếp trên 5 coding harness</b></td>
    <td>Ghép nối máy tính bằng <code>align</code> CLI không phụ thuộc ngoài để kết nối <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> và <b>Gemini CLI</b> (cùng OpenCode). Các hook ngoại tuyến chạy dưới ngưỡng 300 ms để đo lượng token tiêu thụ tại máy, báo cáo trung thực khả năng và mức độ thực thi của từng harness, đồng thời chuyển các thay đổi mục tiêu đã phát hành, yêu cầu replan/checkpoint/switch-goal, lệnh dừng và trạng thái tạm giữ fail-closed ở lời nhắc hoặc lần gọi công cụ kế tiếp.</td>
  </tr>
  <tr>
    <td><b>BYOK đa nhà cung cấp, sandbox không cần Docker &amp; phê duyệt đa hệ điều hành</b></td>
    <td>Chạy <code>align on</code> với các endpoint BYOK từ <b>Anthropic</b>, <b>OpenAI</b> hoặc <b>cục bộ / tương thích OpenAI</b> qua TLS trực tiếp (prompt không bao giờ đi qua Align). Bắt đầu ngay ở chế độ Tier 1 <b>không cần Docker</b> (<code>patch_worktree</code>) hoặc nâng cấp lên container cô lập không mạng Tier 2 (<code>align sandbox setup</code>). Mọi lượt truyền nhạy cảm đều xác nhận cục bộ qua <b>macOS Touch ID</b> (Secure Enclave P-256) hoặc <b>khóa phần mềm Ed25519 TTY</b> trên Linux/SSH (đăng nhập trình duyệt hỗ trợ <b>WebAuthn passkey</b>), ghi từng byte trong <code>align sent</code>, xuất thẻ Markdown sẵn sàng dán vào PR qua <code>align sent --share-card</code>, giới hạn chi tiêu bằng <code>align limit</code> và hoàn tác gọn gàng bằng <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox nhiều người dùng &amp; chuyển giao <code>/app/h/&lt;token&gt;</code></b></td>
    <td>Gửi và nhận review mã cũng như yêu cầu chỉnh sửa giữa các đồng đội qua <code>align ask</code>, <code>/app/inbox</code> hoặc <code>align inbox</code>. Chia sẻ liên kết mời chuyển giao không lưu byte mã nguồn <code>/app/h/&lt;token&gt;</code> với đồng đội chưa vào workspace của bạn (không tải lên bất kỳ byte mã nguồn nào cho tới khi cả hai bên xác nhận), phê duyệt một lần, lưu quyền theo repo/đồng đội, từ chối, hoặc đưa các chỉnh sửa nhận được vào một nhánh nháp mới (<code>align drafts</code>) mà không chạm tới working tree của bạn.</td>
  </tr>
  <tr>
    <td><b>Phân bổ thời gian agent &amp; ngân sách nhóm</b></td>
    <td>Gắn tỷ trọng mục tiêu thời gian agent có phiên bản vào từng mục tiêu, theo dõi thực tế 7 ngày và 6 tuần gần nhất trên trang Spend, và tùy chọn điều hướng phiên mới tránh các mục tiêu đã vượt mức (<a href="../ALLOCATION_EXPERIMENT.md">chi tiết</a>). Thiết lập ngân sách nhóm theo tháng UTC, hạn mức bổ sung, xuất CSV và thông báo 80% / 100% không gây gián đoạn.</td>
  </tr>
  <tr>
    <td><b>OAuth MCP chỉ đọc</b></td>
    <td>Kết nối các ứng dụng AI qua OAuth tới <code>/api/mcp</code> để đọc mục tiêu, giới hạn, đề xuất, hồ sơ quyết định, chỉ thị, yêu cầu nhóm và bản tóm tắt với tư cách người dùng đang kết nối. Không công cụ MCP nào có thể tạo, sửa hoặc phê duyệt mục tiêu; quyền tùy chọn <code>changes:evidence</code> cho phép đính kèm liên kết bằng chứng có gắn nhãn (<a href="../MCP.md">cài đặt</a>).</td>
  </tr>
  <tr>
    <td><b>Ưu tiên cục bộ &amp; trang tin cậy tích hợp sẵn</b></td>
    <td>Chạy cục bộ tại <code>127.0.0.1:3100</code> chỉ với một tệp SQLite duy nhất và không cần tài khoản hay cơ sở dữ liệu bên ngoài (Teammate Inbox bật sẵn ngay từ đầu), hoặc tự lưu trữ ở chế độ hosted (<code>HOSTED=1</code>) với Turnstile, passkey, Google/GitHub OAuth, mã email, lưu giữ dữ liệu tự động và các trang <code>/privacy</code>, <code>/trust</code> trực tiếp dựng từ <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Cách hoạt động

```mermaid
flowchart LR
    People["Nhóm và Người phê duyệt (/app)"] --> Proposals["Mục tiêu có phiên bản và Đề xuất"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Phát hành / tạm giữ / dừng" --> CLI["align CLI và Hooks (SQLite cục bộ)"]
    Proposals -- "OAuth chỉ đọc" --> MCP["/api/mcp (Máy chủ MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["Review BYOK & Sandbox không Docker / Container"]
    MCP -. "Mục tiêu, giới hạn, tóm tắt" .-> Agents
```

1. **Con người quyết định trên ứng dụng web.** Mục tiêu mang các phiên bản bất biến, thước đo, giới hạn và tỷ trọng mục tiêu. Người phê duyệt quyết định các đề xuất và chọn thời điểm phát hành tới các phiên đang chạy.
2. **Hook cục bộ giữ các phiên luôn đồng bộ.** Hook ngoại tuyến trên Claude Code, Codex, Antigravity, Cursor và Gemini CLI chỉ đọc tệp cục bộ (không bao giờ gọi mạng), kết thúc trong vòng 300 ms và kích hoạt một lượt `align sync` ngắn ở chế độ nền. Lệnh dừng và trạng thái tạm giữ mục tiêu chặn theo kiểu fail-closed ngay khi một lần đồng bộ đưa chúng về máy; lệnh gọi công cụ ngay trước đó vẫn chạy.
3. **Các hành động cục bộ nhạy cảm luôn có cổng kiểm soát.** Review BYOK trực tiếp (Anthropic, OpenAI hoặc endpoint cục bộ), chỉnh sửa sandbox không cần Docker hoặc trong container cô lập, cùng các lượt chuyển giao đồng đội `/app/h/<token>` đều yêu cầu con người phê duyệt (macOS Touch ID hoặc Linux/SSH Ed25519 TTY; passkey WebAuthn dùng cho đăng nhập trình duyệt), lưu đầy đủ biên nhận cục bộ (`align sent --share-card`) và hoàn tác gọn gàng.

---

<a id="quick-start"></a>
## Bắt đầu nhanh

Yêu cầu **Node.js 24 trở lên** và git. Mọi thứ chạy trên máy của bạn và không cần tài khoản bên ngoài. Lần chạy đầu tải các gói và mất vài phút. Trình cài đặt lấy phiên bản phát hành mới nhất, được xác minh bằng mã commit; chạy lại để cập nhật.

```sh
# macOS hoặc Linux: align CLI và ứng dụng web cục bộ, trong ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Hoặc trên macOS: CLI từ Homebrew, sau đó chỉ ứng dụng web
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Khởi chạy ứng dụng web cục bộ (gắn cổng 127.0.0.1:3100, một tệp SQLite duy nhất trong data/)
cd ~/.align-app
npm run quickstart    # cài đặt gói phụ thuộc, khởi chạy Align và mở liên kết đăng nhập điền sẵn
# hoặc thủ công: npm ci && npm run dev
```

Trong lần khởi chạy đầu tiên, Align phục vụ bản xem trước công khai có tương tác tại `/` (không cần đăng nhập), tạo một tài khoản **Local owner** (`owner@align.localhost`) và in liên kết đăng nhập dùng một lần ra terminal (đồng thời lưu tại `data/v2/sign-in.txt`). Mở liên kết này để tạo workspace hoặc khám phá workspace mẫu **Northstar** có sẵn.

```sh
# 2. Trong một terminal khác, ghép nối align CLI với máy chủ cục bộ
align login --server http://127.0.0.1:3100   # phê duyệt mã tại /app/device
align install                                # cài đặt hook cho các harness được phát hiện (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Chia sẻ các phiên mới của một thư mục cho một mục tiêu. Trước đó, không có gì tới agent và không có dữ liệu phiên nào được gửi đi
cd ~/your-project
align goals                                  # các mục tiêu bạn có thể chọn
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # in ra những gì sẽ được gửi
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # bật chia sẻ
```

Bây giờ hãy mở một phiên Claude Code hoặc Codex mới trong thư mục đó: phiên bắt đầu với mục tiêu, các thước đo và giới hạn của nó. Trong Codex, trước tiên hãy mở `/hooks` và tin cậy các hook của Align.

```sh
# 4. Tùy chọn: review bằng mô hình, chỉnh sửa trong sandbox, phê duyệt và Teammate Inbox. Sẽ hỏi khóa API của nhà cung cấp
align on --provider anthropic                # hoặc openai (mặc định), hoặc openai-compatible kèm --base-url và --model
                                             # trên Linux, thêm --allow-software-key
align supervise up                           # dịch vụ mà các review đó và hộp thư dùng; hãy để nó chạy
```

Để xem hướng dẫn đầy đủ (passkey, mời đồng đội, thiết lập MCP và sử dụng hằng ngày), hãy đọc [docs/user/getting-started.md](../user/getting-started.md). Về biến môi trường, chính sách lưu giữ, ngân sách nhóm, kiểm thử và tự lưu trữ (`HOSTED=1`), hãy xem [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Tổng quan CLI

Các lệnh cấp cao nhất cho điều phối cục bộ, quyền riêng tư, ngân sách và quy trình làm việc với đồng đội (chạy `align advanced` để xem các lệnh cấp thấp hơn; tiền tố `align v3 <subcommand>` vẫn được giữ làm bí danh tương thích):

| Lệnh | Chức năng |
| --- | --- |
| `align status` | Tóm tắt chỉ đọc thống nhất trên các workspace đã ghép nối, hook đang hoạt động, lượt review, Teammate Inbox và dịch vụ cục bộ (hỗ trợ `--json`) |
| `align doctor` | Kiểm tra kho trạng thái cục bộ, đầu dò hook của harness, trạng thái khóa phê duyệt và kết nối trực tuyến tùy chọn (`--fix`, `--online`) |
| `align on` | Cấu hình phê duyệt đa hệ điều hành (macOS Touch ID hoặc Linux/SSH Ed25519 TTY), nhà cung cấp BYOK (Anthropic / OpenAI / cục bộ), sandbox không cần Docker hoặc container cô lập và Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Gửi yêu cầu review đã ẩn thông tin nhạy cảm hoặc yêu cầu `--change` tới đồng đội, hoặc tạo liên kết mời chuyển giao không lưu mã nguồn `/app/h/<token>` |
| `align sent` | Liệt kê các review, chỉnh sửa và yêu cầu tới đồng đội đã gửi khỏi máy của bạn (`align sent --show <sha256>` in chính xác từng byte; `align sent --share-card` in biên nhận an toàn Markdown PR không chứa mã nguồn). Dữ liệu của các phiên được chia sẻ không nằm trong danh sách này: `align sessions` cho biết phiên nào đang chia sẻ |
| `align undo` | Đảo ngược chỉnh sửa sandbox gần nhất đã áp dụng trong kho lưu trữ hiện tại |
| `align inbox` | Xem các review mã và yêu cầu chỉnh sửa gửi đến và gửi đi của đồng đội (đồng bộ với `/app/inbox`) |
| `align approve <id>` | Phê duyệt yêu cầu từ đồng đội (xem thêm `align decline`, `align withdraw`) |
| `align drafts <person> on` | Đưa các yêu cầu chỉnh sửa gửi đến từ một đồng đội vào nhánh nháp mới mà không chạm vào tệp đang làm việc của bạn |
| `align permissions` | Liệt kê hoặc thu hồi các quyền đã lưu cho một kho lưu trữ hoặc đồng đội |
| `align limit <dollars>` | Đặt hạn mức chi tiêu hằng ngày theo USD |
| `align budget` | Kiểm tra ngân sách nhóm theo tháng UTC của thư mục hiện tại (`align budget request` gửi yêu cầu phê duyệt) |
| `align data-sharing` | Xem lại và kiểm soát loại siêu dữ liệu, `--signals`, phát hiện suy dẫn hoặc đoạn trích nào được phép rời khỏi máy bạn |

Xem [packages/align-agent/README.md](../../packages/align-agent/README.md) để có tài liệu tham chiếu CLI đầy đủ, các lệnh phiên nội tuyến `::align` và chế độ giám sát cục bộ tùy chọn (`align supervise`).

---

## Xây dựng vì sự tin cậy, không chạy theo thổi phồng

**Quyền riêng tư phiên làm việc theo mặc định.** Lưu lượng tới nhà cung cấp mô hình không bao giờ đi qua Align. Các phiên luôn riêng tư trên máy bạn cho đến khi bạn chủ động chia sẻ (`align share` hoặc `::align share`). Theo mặc định, chia sẻ chỉ gửi siêu dữ liệu; đường dẫn tương đối trong repo và nhãn yêu cầu `--signals`, các phát hiện giới hạn suy dẫn luôn tắt theo mặc định (và chỉ ở cục bộ trong chế độ hosted), còn các đoạn trích có chủ đích đòi hỏi bật riêng và xác nhận rõ nội dung, người nhận, mục đích và thời hạn. Nội dung transcript vẫn nằm nguyên trong các tệp gốc.

**Những điều Align chưa làm:**

- **Không xác minh bằng chứng hoặc kết quả.** Các liên kết bằng chứng được gắn nhãn theo người thêm (`self-reported` hoặc `agent-reported`) và không được kiểm chứng. Align ghi nhận lượt đọc mục tiêu và biên nhận chuyển phát, chứ không kiểm tra xem công việc của agent có đạt mục tiêu hay không.
- **Cập nhật mục tiêu và lệnh tạm giữ chỉ tới được các phiên kết nối qua `align` CLI, cùng ranh giới minh bạch theo từng harness.** Cập nhật, yêu cầu, lệnh dừng và tạm giữ chỉ áp dụng cho phiên Claude Code, Codex, Antigravity, Cursor và Gemini CLI có chạy hook CLI (các giới hạn đã biết được công bố rõ trong giao diện, chẳng hạn `WebSearch` hosted của Codex bỏ qua `PreToolUse` và mức dùng token của Cursor được đánh dấu là chưa đo cục bộ). Một ứng dụng AI chỉ kết nối qua MCP có thể đọc mục tiêu nhưng Align không thể dừng nó.
- **Không biết ứng dụng MCP đã hành động dựa trên phiên bản mục tiêu nào.** Trang Home và Apps cho biết lần cuối ứng dụng kết nối và lần cuối đọc mục tiêu, không cho biết ứng dụng sử dụng thông tin đó ra sao.
- **Hồ sơ quyết định mục tiêu không được ký bằng mật mã.** Hồ sơ quyết định trong workspace nằm trong cơ sở dữ liệu của Align mà không có chữ ký bên ngoài (tách biệt với chữ ký phê duyệt phần cứng macOS Touch ID và khóa phần mềm Linux/SSH Ed25519 cục bộ dùng cho truyền dữ liệu và phê duyệt Teammate Inbox, cùng passkey WebAuthn cho đăng nhập trình duyệt, không bao giờ bị đánh đồng trong giao diện hay biên nhận).
- **Chưa có nhóm bên ngoài nào hoàn tất đánh giá độc lập.** Align đang chuẩn bị cho các nhóm thử nghiệm bên ngoài Giai đoạn A (xem [docs/HOSTING.md](../HOSTING.md) và [docs/roadmap/active-work.md](../roadmap/active-work.md)).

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
