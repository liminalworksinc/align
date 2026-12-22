<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: 모든 코딩 에이전트가 승인된 계획대로 움직이게 유지하세요" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>모든 코딩 에이전트가 승인된 계획대로 움직이게 유지하세요.</strong><br>
  Claude Code, Codex, Antigravity, Cursor, Gemini CLI를 위한 버전 관리 팀 목표, 멀티 프로바이더 BYOK 리뷰, 크로스 OS 승인을 지원하는 제로 Docker 및 밀폐 컨테이너 기반 되돌리기 가능 샌드박스, 그리고 멀티플레이어 팀원 인박스(Teammate Inbox).
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI 지원"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID 및 Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <b>한국어</b> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">실제 화면 미리보기</a> · <a href="#quick-start">빠른 시작</a> · <a href="#how-it-works">동작 방식</a> · <a href="#why-align">왜 Align인가</a> · <a href="../../packages/align-agent/README.md">CLI 및 명령어</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">운영 및 셀프 호스팅</a> · <a href="../../SECURITY.md">보안 및 신뢰</a>
</p>

---

<a id="see-it-in-action"></a>
## 실제 화면 미리보기

**공개 랜딩 페이지 및 인터랙티브 Northstar 제어 루프 미리보기(`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align 공개 랜딩 페이지 및 인터랙티브 Northstar 제어 루프 미리보기" width="100%">
  </picture>
</p>

**4개 항목의 일상 루프 워크스페이스 내비게이션을 갖춘 멀티플레이어 Teammate Inbox(`/app/inbox`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align Teammate Inbox 및 4개 항목 일상 루프 워크스페이스 내비게이션" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## 왜 Align인가요?

코딩 에이전트는 빠르게 움직이고, 팀의 계획은 그보다 더 빠르게 바뀝니다. 공유된 제어 레이어가 없으면 실행 중인 세션은 어제의 스펙을 계속 구현하고, 코드 변경은 리뷰 없이 반영되며, 토큰 비용은 청구서가 날아올 때까지 보이지 않고, 팀원 간 에이전트 협업은 Slack에 diff를 복붙하는 수준으로 돌아갑니다.

| 문제점 | Align 없이 | Align과 함께 |
| --- | --- | --- |
| **에이전트 방향 이탈** | 계획 변경은 Slack이나 Notion에 머물러 있고, 실행 중인 세션은 예전 스펙대로 계속 작업합니다. | 불변(immutable) 버전 관리 목표, 명시적 승인자 그룹, 매 조회마다 남는 전달 확인 기록, 그리고 Claude Code, Codex, Antigravity, Cursor, Gemini CLI 전반으로 즉시 전달되는 replan / hold / stop 지시. |
| **무방비 편집과 리뷰** | 일회성 셸 실행이 감사 로그나 롤백 수단 없이 작업 트리(working tree)를 그대로 수정합니다. | 멀티 프로바이더 BYOK 리뷰(Anthropic, OpenAI 또는 로컬 OpenAI 호환 엔드포인트), 제로 Docker `patch_worktree` 또는 밀폐 컨테이너 샌드박스 편집, 크로스 OS 로컬 승인(macOS Touch ID 또는 Linux/SSH Ed25519 TTY, 브라우저 로그인은 WebAuthn 패스키 지원), 바이트 단위 영수증(`align sent --share-card`), 그리고 즉각적인 `align undo`. |
| **보이지 않는 비용** | 어떤 목표가 토큰을 소모하는지, 팀이 월간 예산을 언제 넘기는지 알 수 없습니다. | 정가(list price) 기준 로컬 트랜스크립트 계측(클라우드 불투명 하네스는 미계측 라벨로 정직하게 표시), 목표별 에이전트 시간 목표 비중, 80% / 100% 알림을 포함한 월간 팀 예산 관리. |
| **Slack 복붙 리뷰** | 팀원들이 메신저로 패치를 주고받다 서로의 작업 파일을 덮어씁니다. | 멀티플레이어 **Teammate Inbox**(`/app/inbox`)와 저장 시 0바이트 방식의 `/app/h/<token>` 핸드오프 초대 링크로 일회성 승인, 권한 저장, 또는 수신한 편집을 새 드래프트 브랜치에 반영(`align drafts`). |

---

## 지금 바로 사용할 수 있는 기능

<table>
  <tr>
    <td><b>버전 관리 목표 및 제안</b></td>
    <td>담당자, 지표, 제약 조건(<code>must</code>, <code>must not</code>, <code>out of scope</code>)을 갖춘 회사 및 팀 목표를 정의합니다. 누구나 <b>목표 제안(Goal proposals)</b>(<code>/app/w/&lt;ws&gt;/requests</code>)에서 변경을 제안할 수 있지만 결정은 승인자 그룹만 내릴 수 있으며(그 외에는 HTTP 403), <b>승인과 배포(launch)는 분리</b>되어 승인자가 업데이트를 배포하기 전까지 연결된 세션은 기존 버전에 머뭅니다. 목표 소유자는 제안 없이 새 버전을 바로 저장할 수도 있으며, 해당 목표의 세션은 다음 턴에 이를 받습니다.</td>
  </tr>
  <tr>
    <td><b>5개 코딩 하네스를 아우르는 실시간 훅</b></td>
    <td>외부 의존성이 없는 <code>align</code> CLI로 내 컴퓨터를 페어링해 <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b>, <b>Gemini CLI</b>(및 OpenCode)를 연결합니다. 오프라인 훅은 300 ms 제한 시간 내에 실행되어 로컬 토큰 사용량을 계측하고, 각 하네스의 기능 및 적용 상태를 정직하게 보고하며, 배포된 목표 변경분, replan / checkpoint / switch-goal 요청, 중지 지시, 페일 클로즈(fail-closed) 목표 보류(hold)를 다음 프롬프트 또는 도구 호출 시점에 즉시 전달합니다.</td>
  </tr>
  <tr>
    <td><b>멀티 프로바이더 BYOK, 제로 Docker 샌드박스 &amp; 크로스 OS 승인</b></td>
    <td><code>align on</code>을 실행해 <b>Anthropic</b>, <b>OpenAI</b> 또는 <b>로컬 / OpenAI 호환</b> BYOK 엔드포인트에 직접 TLS로 연결합니다(프롬프트는 절대 Align을 경유하지 않습니다). <b>제로 Docker</b> Tier 1(<code>patch_worktree</code>) 모드로 즉시 시작하거나 네트워크가 차단된 Tier 2 밀폐 컨테이너(<code>align sandbox setup</code>)로 업그레이드할 수 있습니다. 모든 민감한 전송은 로컬에서 <b>macOS Touch ID</b>(Secure Enclave P-256) 또는 Linux/SSH <b>Ed25519 TTY 소프트웨어 키</b>로 승인하고(브라우저 로그인에는 <b>WebAuthn 패스키</b> 지원), <code>align sent</code>에 바이트 단위로 기록하며, <code>align sent --share-card</code>로 PR에 바로 붙일 수 있는 Markdown 카드를 내보내고, <code>align limit</code>으로 지출 한도를 설정하며, <code>align undo</code>로 깔끔하게 되돌립니다.</td>
  </tr>
  <tr>
    <td><b>멀티플레이어 Teammate Inbox &amp; <code>/app/h/&lt;token&gt;</code> 핸드오프</b></td>
    <td><code>align ask</code>, <code>/app/inbox</code> 또는 <code>align inbox</code>를 통해 팀원들과 코드 리뷰 및 편집 요청을 주고받습니다. 아직 워크스페이스에 합류하지 않은 팀원과도 저장 시 0바이트 방식의 <code>/app/h/&lt;token&gt;</code> 핸드오프 초대 링크를 공유할 수 있으며(양쪽 모두가 확인하기 전까지 소스 바이트는 업로드되지 않습니다), 일회성 승인, 저장소/팀원별 권한 저장, 거절, 또는 현재 작업 트리를 건드리지 않고 새 드래프트 브랜치에 수신 편집을 반영(<code>align drafts</code>)할 수 있습니다.</td>
  </tr>
  <tr>
    <td><b>에이전트 시간 배분 및 팀 예산</b></td>
    <td>목표에 버전 관리되는 에이전트 시간 목표 비중을 지정하고, Spend 화면에서 최근 7일 및 6주 실적을 추적하며, 선택적으로 목표 비중을 초과한 목표에서 새 세션을 다른 목표로 유도할 수 있습니다(<a href="../ALLOCATION_EXPERIMENT.md">자세히 보기</a>). UTC 기준 월간 팀 예산, 허용량, CSV 내보내기, 작업을 차단하지 않는 80% / 100% 알림을 지원합니다.</td>
  </tr>
  <tr>
    <td><b>읽기 전용 OAuth MCP</b></td>
    <td>OAuth를 통해 AI 앱을 <code>/api/mcp</code>에 연결하면 연결된 사용자 권한으로 목표, 제약 조건, 제안, 의사결정 기록, 지시사항, 팀 요청, 브리프를 읽을 수 있습니다. 어떤 MCP 도구도 목표를 생성, 수정, 승인할 수 없으며, 옵트인 스코프인 <code>changes:evidence</code>를 활성화하면 출처 라벨이 붙은 증빙 링크를 첨부할 수 있습니다(<a href="../MCP.md">설정 가이드</a>).</td>
  </tr>
  <tr>
    <td><b>로컬 퍼스트 &amp; 내장 트러스트 페이지</b></td>
    <td>단일 SQLite 파일과 외부 계정이나 데이터베이스 없이 로컬 <code>127.0.0.1:3100</code>에서 실행하며(Teammate Inbox 기본 활성화), 호스팅 모드(<code>HOSTED=1</code>)로 셀프 호스팅할 수도 있습니다. Turnstile, 패스키(Passkeys), Google/GitHub OAuth, 이메일 인증 코드, 자동 데이터 보관 정책, 그리고 <code>docs/trust/</code>에서 직접 빌드되는 실시간 <code>/privacy</code> 및 <code>/trust</code> 페이지를 기본 제공합니다.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## 동작 방식

```mermaid
flowchart LR
    People["팀과 승인자 (/app)"] --> Proposals["버전 관리 목표 및 제안"]
    People --> Inbox["팀원 인박스 (/app/inbox & /app/h/token)"]
    Proposals -- "배포 / 보류 / 중지" --> CLI["align CLI 및 훅 (로컬 SQLite)"]
    Proposals -- "읽기 전용 OAuth" --> MCP["/api/mcp (MCP 서버)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK 리뷰 및 제로 Docker / 컨테이너 샌드박스"]
    MCP -. "목표, 제약, 브리프" .-> Agents
```

1. **사람이 웹 앱에서 의사결정합니다.** 목표는 불변 버전, 지표, 제약 조건, 목표 시간 비중을 가집니다. 승인자가 제안을 결정하고 실행 중인 세션에 언제 배포할지 선택합니다.
2. **로컬 훅이 세션의 동기화를 유지합니다.** Claude Code, Codex, Antigravity, Cursor, Gemini CLI 전반의 오프라인 훅은 로컬 파일만 읽고(네트워크 호출 없음) 300 ms 이내에 종료되며, 백그라운드에서 가벼운 단발성 `align sync`를 실행합니다. 중지와 목표 보류는 동기화를 통해 컴퓨터에 도착한 시점부터 페일 클로즈로 차단됩니다. 그 직전의 도구 호출은 실행됩니다.
3. **민감한 로컬 작업은 항상 승인을 거칩니다.** 직접 BYOK 리뷰(Anthropic, OpenAI 또는 로컬 엔드포인트), 제로 Docker 또는 밀폐 컨테이너 샌드박스 편집, `/app/h/<token>` 팀원 핸드오프는 모두 사람의 승인(macOS Touch ID 또는 Linux/SSH Ed25519 TTY, 브라우저 로그인은 WebAuthn 패스키)을 거쳐야 하며, 완전한 로컬 영수증(`align sent --share-card`)을 남기고 깔끔하게 되돌릴 수 있습니다.

---

<a id="quick-start"></a>
## 빠른 시작

**Node.js 24 이상**과 git이 필요합니다. 모든 것이 내 컴퓨터에서 실행되며 외부 계정이 필요 없습니다. 처음 실행할 때는 패키지를 내려받느라 몇 분이 걸립니다. 설치 프로그램은 최신 릴리스 버전을 가져와 커밋 ID로 검증하며, 다시 실행하면 업데이트됩니다.

```sh
# macOS 또는 Linux: align CLI와 로컬 웹 앱(~/.align-app)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 또는 macOS에서: Homebrew로 CLI, 이어서 웹 앱만 설치
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. 로컬 웹 앱 시작 (127.0.0.1:3100 바인딩, data/ 폴더의 단일 SQLite 파일 사용)
cd ~/.align-app
npm run quickstart    # 의존성 설치, Align 실행, 로그인 링크 자동 열기
# 수동 실행 시: npm ci && npm run dev
```

최초 실행 시 Align은 로그인 없이 체험할 수 있는 인터랙티브 공개 미리보기를 `/`에서 제공하고, **Local owner** 계정(`owner@align.localhost`)을 생성해 터미널에 일회성 로그인 링크를 출력합니다(`data/v2/sign-in.txt`에도 저장됨). 링크를 열어 새 워크스페이스를 만들거나 기본 내장된 **Northstar** 샘플 워크스페이스를 둘러볼 수 있습니다.

```sh
# 2. 다른 터미널에서 align CLI를 로컬 서버와 페어링
align login --server http://127.0.0.1:3100   # /app/device에서 코드 승인
align install                                # 감지된 하네스용 훅 설치 (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. 폴더의 새 세션을 목표에 공유. 그 전에는 에이전트에 아무것도 전달되지 않고 세션 데이터도 전송되지 않습니다
cd ~/your-project
align goals                                  # 선택할 수 있는 목표
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 전송될 내용을 표시
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 활성화
```

이제 그 폴더에서 새 Claude Code 또는 Codex 세션을 시작하면 목표와 측정 지표, 제한이 함께 열립니다. Codex에서는 먼저 `/hooks`를 열어 Align 훅을 신뢰하세요.

```sh
# 4. 선택 사항: 모델 리뷰, 샌드박스 편집, 승인, Teammate Inbox. 제공자의 API 키를 묻습니다
align on --provider anthropic                # 또는 openai(기본값), 또는 --base-url과 --model을 지정한 openai-compatible
                                             # Linux에서는 --allow-software-key 추가
align supervise up                           # 리뷰와 인박스가 사용하는 서비스. 계속 실행해 두세요
```

전체 워크스루(패스키, 팀원 초대, MCP 설정, 일상적인 사용법)는 [docs/user/getting-started.md](../user/getting-started.md)를 참고하세요. 환경 변수, 데이터 보관 정책, 팀 예산, 테스트 및 셀프 호스팅(`HOSTED=1`)은 [docs/OPERATIONS.md](../OPERATIONS.md)에서 확인할 수 있습니다.

---

## CLI 한눈에 보기

로컬 협업, 프라이버시, 예산, 팀원 워크플로우를 위한 최상위 명령어입니다(저수준 명령어는 `align advanced`로 확인하며, `align v3 <subcommand>` 접두사도 호환 별칭으로 계속 지원됩니다).

| 명령어 | 설명 |
| --- | --- |
| `align status` | 페어링된 워크스페이스, 활성 훅, 리뷰, Teammate Inbox, 로컬 서비스를 아우르는 통합 읽기 전용 요약(`--json` 지원) |
| `align doctor` | 로컬 상태 저장소, 하네스 훅 프로브, 승인 키 상태 및 선택적 온라인 연결성 검증(`--fix`, `--online`) |
| `align on` | 크로스 OS 승인(macOS Touch ID 또는 Linux/SSH Ed25519 TTY), BYOK 프로바이더(Anthropic / OpenAI / 로컬), 제로 Docker 또는 밀폐 컨테이너 샌드박스, Teammate Inbox 구성 |
| `align ask <email> --files <path> "<summary>"` | 팀원에게 민감 정보가 마스킹된 리뷰나 `--change` 요청을 전송하거나 저장 시 0바이트 `/app/h/<token>` 핸드오프 초대 링크 발급 |
| `align sent` | 내 컴퓨터 외부로 전송된 리뷰, 편집, 팀원 요청 목록 조회(`align sent --show <sha256>`으로 정확한 바이트 확인, `align sent --share-card`로 소스 코드 없는 Markdown PR 안전 영수증 출력). 공유 세션 데이터는 이 목록에 없으며, 공유 중인 세션은 `align sessions`에서 확인합니다 |
| `align undo` | 현재 저장소에 적용된 가장 최근의 샌드박스 편집 되돌리기 |
| `align inbox` | 수신 및 발신 팀원 코드 리뷰와 편집 요청 조회(`/app/inbox`와 동일) |
| `align approve <id>` | 팀원 요청 승인(`align decline`, `align withdraw`도 지원) |
| `align drafts <person> on` | 내 작업 파일을 건드리지 않고 특정 팀원의 수신 편집 요청을 새 드래프트 브랜치에 반영 |
| `align permissions` | 저장소 또는 팀원별로 저장된 권한 목록 조회 및 철회 |
| `align limit <dollars>` | 일일 지출 한도 설정(USD 기준) |
| `align budget` | 현재 폴더의 UTC 월간 팀 예산 확인(`align budget request`로 승인 요청 제출) |
| `align data-sharing` | 내 컴퓨터 외부로 나갈 수 있는 메타데이터, `--signals`, 파생 탐지 결과, 발췌 내용 검토 및 제어 |

전체 CLI 레퍼런스, 세션 내 인라인 명령어 `::align`, 선택적 로컬 감독 기능(`align supervise`)은 [packages/align-agent/README.md](../../packages/align-agent/README.md)를 참고하세요.

---

## 과장이 아닌 신뢰를 위한 설계

**기본값이 프라이버시인 세션 관리.** 모델 프로바이더 트래픽은 절대 Align을 거치지 않습니다. 사용자가 명시적으로 공유(`align share` 또는 `::align share`)하기 전까지 모든 세션은 로컬 머신에 비공개로 남습니다. 공유 시에도 기본적으로 메타데이터만 전송됩니다. 저장소 상대 경로와 라벨을 보내려면 `--signals`가 필요하며, 제약 조건 관련 파생 탐지 결과는 기본적으로 꺼져 있고(호스팅 모드에서도 로컬 전용), 의도적인 발췌 공유는 별도 옵트인과 함께 발췌 구간, 대상, 목적, 만료 시점을 명시적으로 확인해야 합니다. 원본 트랜스크립트 내용은 기존 파일에 그대로 유지됩니다.

**Align이 아직 하지 않는 일:**

- **증빙이나 결과물을 검증하지 않습니다.** 증빙 링크는 추가한 주체에 따라 라벨(`self-reported` 또는 `agent-reported`)만 붙을 뿐 진위를 확인하지 않습니다. Align은 목표 조회와 전달 확인 기록을 남길 뿐, 에이전트의 작업이 목표를 충족했는지 판별하지 않습니다.
- **목표 업데이트와 보류(hold)는 `align` CLI로 연결된 세션에만 전달되며, 하네스별 경계를 투명하게 공개합니다.** 업데이트, 요청, 중지, 보류 지시는 CLI 훅이 실행 중인 Claude Code, Codex, Antigravity, Cursor, Gemini CLI 세션에 도달합니다(Codex 호스팅 `WebSearch`가 `PreToolUse`를 우회하는 점이나 Cursor 토큰 사용량이 로컬에서 미계측으로 표시되는 점 등 알려진 제약 사항은 UI에 명확히 고지됩니다). MCP로만 연결된 AI 앱은 목표를 읽을 수 있지만 Align이 중지시킬 수는 없습니다.
- **MCP 앱이 어떤 목표 버전을 기준으로 작업했는지 알지 못합니다.** Home과 Apps 화면에는 앱의 마지막 연결 시각과 마지막 목표 조회 시각만 표시되며, 해당 정보를 어떻게 활용했는지는 추적하지 않습니다.
- **목표 의사결정 기록에는 암호화 서명이 적용되지 않았습니다.** 워크스페이스 의사결정 기록은 외부 서명 없이 Align 데이터베이스에 저장됩니다(로컬 전송 및 Teammate Inbox 승인에 쓰이는 macOS Touch ID 하드웨어 및 Linux/SSH Ed25519 소프트웨어 키 승인 서명과 브라우저 로그인용 WebAuthn 패스키와는 별개이며, UI나 영수증에서 절대 혼동하지 않습니다).
- **외부 팀의 독립적인 평가는 아직 완료되지 않았습니다.** Align은 현재 Phase A 외부 파일럿 팀을 맞이할 준비를 진행 중입니다([docs/HOSTING.md](../HOSTING.md) 및 [docs/roadmap/active-work.md](../roadmap/active-work.md) 참고).

---

## 문서 및 아키텍처

| 주제 | 참고 문서 |
| --- | --- |
| 시작 가이드 및 일상 워크플로우 | [시작 가이드](../user/getting-started.md) · [프로젝트 가이드](../README.md) |
| CLI, 훅, 샌드박스 및 로컬 감독 | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire Contract](../v2/WIRE.md) |
| 설정, 예산, 관리자 기능 및 테스트 | [운영 및 설정 가이드](../OPERATIONS.md) |
| 셀프 호스팅 및 Docker / Fly.io 배포 | [호스팅 가이드](../HOSTING.md) · [데이터 보관 일정](../RETENTION.md) |
| OAuth MCP로 AI 앱 연결 | [MCP 설정 가이드](../MCP.md) |
| 동작 명세서 | [`specs/align/spec.md`](../../specs/align/spec.md) · [시간 배분 실험](../ALLOCATION_EXPERIMENT.md) |
| 보안, 프라이버시 및 취약점 제보 | [보안 개요](../trust/security-overview.md) · [개인정보 처리방침](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| 기여 및 번역 | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [행동 강령](../../CODE_OF_CONDUCT.md) |

---

## 커뮤니티 및 기여

Align이 코딩 에이전트를 궤도 위에 유지하는 데 도움이 되었다면 저장소에 Star를 눌러 주시고, 버그나 워크플로우 불편 사항은 [이슈](https://github.com/liminalworksinc/align/issues)로 제보하거나 [Pull Request](https://github.com/liminalworksinc/align/pulls)를 보내 주세요. 코드, 문서, `docs/i18n/`의 README 번역 기여를 모두 환영합니다. 시작 방법은 [CONTRIBUTING.md](../../CONTRIBUTING.md)를, 책임 있는 보안 취약점 공개 절차는 [SECURITY.md](../../SECURITY.md)를 참고해 주세요.

<p align="center">
  <a href="../../LICENSE">MIT 라이선스</a>로 배포됩니다.<br>
  Liminal의 <strong>Sean Nejad</strong>와 <strong>Shruti Rajagopal Nejad</strong>가 만들었습니다.
</p>
