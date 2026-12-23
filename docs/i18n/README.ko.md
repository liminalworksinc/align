<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: 모든 코딩 에이전트가 승인된 계획대로 움직이게 유지하세요" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>모든 코딩 에이전트가 승인된 계획대로 움직이게 유지하세요.</strong><br>
  계획은 한 번만 바꾸면 됩니다. Align은 팀이 공유한 Claude Code, Codex, Cursor, Gemini CLI, Antigravity 세션에 변경 사항을 전달하고, 에이전트가 다음 편집을 하기 전에 멈출 수 있습니다.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <b>한국어</b> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">빠른 시작</a> · <a href="#why-align">왜 Align인가</a> · <a href="#how-it-works">동작 방식</a> · <a href="#what-align-does-not-do-yet">한계</a> · <a href="../user/getting-started.md">문서</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="계획 변경이 승인되어 실행 중인 Claude Code 세션에 배포된 뒤, 목표가 보류되어 에이전트의 다음 편집이 차단된다. 이어서 팀원의 편집이 초안 브랜치에 들어간다." width="100%">
</p>

<p align="center"><sub>샘플 데이터를 사용한 인터랙티브 미리보기입니다. 계획 변경을 승인하고, 실행 중인 세션에 배포한 다음, 목표를 보류합니다. 에이전트의 다음 편집은 거부됩니다.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## 먼저 내 세션으로 확인해 보기

`align audit`은 컴퓨터에 이미 있는 Claude Code와 Codex 로그를 읽고 반복해서 내리는 지시를 보여 줍니다. 계정, 서버, API 키가 필요 없습니다. 아무것도 전송하지 않고 아무것도 기록하지 않습니다.

```sh
# macOS, Homebrew 사용
brew install liminalworksinc/tap/align

# 또는 macOS / Linux, Node.js 24+ 사용
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

가상의 세션 다섯 개에서 나온 출력의 일부입니다.

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

입력한 문장의 패턴을 맞춰 보는 방식이므로, 횟수는 측정값이 아니라 살펴볼 단서로 보세요. [audit 작동 방식](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## 왜 Align인가요?

에이전트 하나에게 같은 말을 반복한다면, 팀은 모든 에이전트에게 같은 말을 반복합니다. 계획은 Slack이나 문서에서 바뀌지만, 이미 실행 중인 세션은 이전 계획대로 계속 만듭니다.

| Align 없이 | Align과 함께 |
| --- | --- |
| **에이전트가 목표에서 벗어납니다.** 실행 중인 세션이 어제의 사양으로 계속 작업합니다. | 목표에는 버전, 담당자, 제한이 있습니다. 승인자가 새 버전을 배포하면 해당 목표로 공유된 세션이 다음 프롬프트에서 받습니다(Cursor에서는 다음 도구 호출 이후). |
| **에이전트를 멈추려면 터미널부터 찾아야 합니다.** | 웹 앱에서 목표를 보류하거나 공유 세션을 중지합니다. 에이전트가 있는 컴퓨터가 동기화되면 로컬 훅이 다음 도구 호출을 차단합니다. |
| **에이전트의 편집은 추적하고 되돌리기 어렵습니다.** | 샌드박스 편집에는 승인이 필요하고, 전송된 내용을 정확히 담은 영수증이 남으며, `align undo`로 되돌릴 수 있습니다. |
| **팀원이 채팅에 diff를 붙여 넣습니다.** | 리뷰나 편집 요청을 팀원의 받은편지함으로 보냅니다. 받은 편집은 작업 중인 파일과 분리된 초안 브랜치에 넣을 수 있습니다. |
| **토큰 비용은 청구서를 받아야 보입니다.** | 목표별 사용량을 정가 기준 추정치로 확인하고, 팀 월간 예산을 설정해 80%와 100%에서 알림을 받습니다. |

<a id="quick-start"></a>
## 빠른 시작

**Node.js 24 이상**과 git이 필요합니다. 모든 것이 내 컴퓨터에서 실행되며 외부 계정이 필요 없습니다. 처음 실행할 때는 패키지를 내려받느라 몇 분이 걸립니다. 설치 프로그램은 최신 릴리스 버전을 가져와 커밋 ID로 검증하며, 다시 실행하면 업데이트됩니다.

**1. CLI와 웹 앱을 설치합니다.**

```sh
# macOS 또는 Linux: align CLI와 로컬 웹 앱(~/.align-app)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 또는 macOS에서: Homebrew로 CLI, 이어서 웹 앱만 설치
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

[위에서](#try-it-on-your-own-sessions-first) CLI를 이미 설치했다면 `--app-only`가 있는 줄만 실행하세요. 웹 앱이 추가됩니다. curl로 설치한 뒤 셸이 `align`을 찾지 못하면 `~/.local/bin`을 `PATH`에 추가하세요.

**2. 웹 앱을 시작합니다.**

```sh
cd ~/.align-app
npm run quickstart    # 의존성 설치, Align 실행, 로그인 링크 자동 열기
```

최초 실행 시 Align은 로그인 없이 체험할 수 있는 인터랙티브 공개 미리보기를 `/`에서 제공하고, **Local owner** 계정(`owner@align.localhost`)을 생성해 터미널에 일회성 로그인 링크를 출력합니다(`data/v2/sign-in.txt`에도 저장됨). 링크를 열어 새 워크스페이스를 만들거나 기본 내장된 **Northstar** 샘플 워크스페이스를 둘러볼 수 있습니다. 앱은 계속 실행해 두세요.

**3. 두 번째 터미널에서 코딩 에이전트를 연결합니다.**

```sh
align login --server http://127.0.0.1:3100   # /app/device에서 코드 승인
align install                                # 감지된 하네스용 훅 설치 (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. 폴더의 새 세션을 목표로 공유합니다.** 공유된 세션만 계획 업데이트, 보류, 중지를 받습니다. 여기의 이름은 샘플 워크스페이스의 것이니 자신의 이름으로 바꾸세요.

```sh
cd ~/your-project
align goals                                  # 선택할 수 있는 목표
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 전송될 내용을 표시
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 활성화
```

이제 그 폴더에서 새 Claude Code 또는 Codex 세션을 시작하면 목표와 측정 지표, 제한이 함께 열립니다. Codex에서는 먼저 `/hooks`를 열어 Align 훅을 신뢰하세요. 지금 있는 세션만 공유하려면 그 안에서 `::align share`를 입력하세요. `align unshare --dir`은 폴더 규칙을 제거합니다.

이 컴퓨터의 모든 에이전트와 에이전트가 기다리는 결정을 보려면 `align open`을 실행하세요(0.5.0 이후 버전). 브라우저에서 **Mission Control**이 열리고, Align 백그라운드 서비스가 실행 중이 아니면 시작합니다. 이렇게 시작되었다면 5단계의 `align supervise up`은 건너뛰세요.

**5. 선택 사항: 리뷰, 샌드박스 편집, 팀원 요청을 켭니다.**

```sh
align on --provider anthropic                # 또는 openai(기본값), 또는 --base-url과 --model을 지정한 openai-compatible
                                             # Linux에서는 --allow-software-key 추가
align supervise install
align supervise up                           # 리뷰와 인박스가 사용하는 서비스. 계속 실행해 두세요
```

서비스는 Ctrl+C로 중지합니다. 0.5.0 이후 버전에서는 아무 터미널에서나 `align supervise stop`으로도 중지할 수 있습니다.

전체 워크스루(패스키, 팀원 초대, MCP 설정, 일상적인 사용법)는 [docs/user/getting-started.md](../user/getting-started.md)를 참고하세요. 환경 변수, 데이터 보관 정책, 팀 예산, 테스트 및 셀프 호스팅(`HOSTED=1`)은 [docs/OPERATIONS.md](../OPERATIONS.md)에서 확인할 수 있습니다.

<a id="how-it-works"></a>
## 동작 방식

```mermaid
flowchart LR
    Team["우리 팀"] -- "제안 및 승인" --> Goals["버전 관리 목표"]
    Goals -- "배포, 보류, 중지" --> CLI["align CLI 및 훅<br/>각 컴퓨터에서 실행"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "읽기 전용 MCP" .-> Apps["다른 AI 앱"]
```

1. **결정은 사람이 합니다.** 누구나 목표 변경을 제안할 수 있지만, 해당 목표의 승인자만 수락할 수 있습니다. **승인은 배포가 아닙니다.** 승인자가 새 버전을 배포할 때까지 공유 세션은 현재 버전을 유지합니다. 목표 담당자는 제안 없이 새 버전을 직접 저장할 수도 있으며, 세션은 다음 턴에 이를 받습니다.
2. **전달은 로컬 훅이 합니다.** 훅은 로컬 파일만 읽고 네트워크에는 접속하지 않으며, 제한 시간은 300 ms입니다. 업데이트는 백그라운드의 짧은 동기화가 가져오며, 공유 세션의 프롬프트는 최신 계획을 최대 1.5초 기다립니다. 보류와 중지는 해제될 때까지 도구 호출을 차단합니다. 동기화로 컴퓨터에 도착한 뒤에 효력이 생기므로, 그 직전의 도구 호출은 실행됩니다.
3. **컴퓨터 밖으로 나가는 것은 직접 승인합니다.** 리뷰, 샌드박스 편집, 팀원 요청에는 macOS에서는 Touch ID, Linux와 SSH에서는 로컬 키로 확인이 필요합니다. 신뢰하는 사람과 저장소에는 권한을 저장할 수 있습니다.

**프롬프트와 모델 트래픽은 Align을 거치지 않습니다.** 세션은 공유하기 전까지 비공개이며, 공유해도 기본적으로 메타데이터만 전송됩니다. 웹 앱의 프레임워크인 Next.js는 끄지 않으면 사용 보고서를 개발사에 보냅니다. 0.5.0 이후 버전은 이를 끄며, 0.5.0 이하에서는 `NEXT_TELEMETRY_DISABLED=1`을 설정하세요. [보안 개요](../trust/security-overview.md)와 [개인정보 처리방침](../trust/privacy-policy.md)을 참고하세요.

<a id="what-align-does-not-do-yet"></a>
## Align이 아직 하지 못하는 것

- **작업 결과를 확인하지 않습니다.** Align은 어떤 목표가 전달되고 읽혔는지를 기록하며, 에이전트가 목표를 달성했는지는 기록하지 않습니다. 증빙 링크에는 추가한 주체가 표시되지만 검증되지는 않습니다.
- **`align` CLI로 공유한 세션만 업데이트하거나 중지할 수 있습니다.** MCP로만 연결된 AI 앱은 목표를 읽을 수 있지만, Align은 그 앱을 중지하거나 어떤 버전에 따라 동작했는지 알 수 없습니다.
- **에이전트마다 지원 범위가 다릅니다.** 예를 들어 Codex의 호스팅 `WebSearch`는 훅을 우회합니다. Cursor에는 팀원의 요청이 표시되지 않으며, 토큰 사용량도 로컬에서 계측할 수 없습니다. [에이전트별 지원 범위](../../packages/align-agent/README.md#coding-apps)를 참고하세요.
- **목표 제한과 차단 규칙은 보안 경계가 아닙니다.** 목표의 제한은 에이전트에게 컨텍스트로 전달될 뿐 아무것도 차단하지 않습니다. 추가할 수 있는 로컬 차단 규칙은 에이전트가 작성한 명령만 읽으며, 이후 스크립트, 별칭, 다른 프로그램이 하는 일은 보지 못합니다. 푸시하면 안 되는 브랜치에는 Git 호스트의 브랜치 보호를 사용하세요.
- **목표 의사결정 기록은 암호화 서명되지 않습니다.** 기록은 Align의 데이터베이스에 저장됩니다. 전송 승인에 쓰이는 로컬 서명과는 별개입니다.
- **아직 외부 팀이 독립적으로 평가한 적이 없습니다.** [로드맵](../roadmap/active-work.md)을 참고하세요.

## CLI 한눈에 보기

<details>
<summary>자주 쓰는 명령어</summary>

| 명령어 | 설명 |
| --- | --- |
| `align status` | 페어링된 워크스페이스, 활성 훅, 리뷰, Teammate Inbox, 로컬 서비스를 아우르는 통합 읽기 전용 요약(`--json` 지원) |
| `align doctor` | 로컬 상태 저장소, 하네스 훅 프로브, 승인 키 상태 및 선택적 온라인 연결성 검증(`--fix`, `--online`) |
| `align audit` | 이 컴퓨터에 있는 자신의 최근 코딩 세션을 읽고, 반복하는 말과 에이전트를 바로잡았을 만한 부분을 시도해 볼 변경 한 가지와 함께 출력(`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>`는 변경 전후의 날을 비교. 아무것도 전송하거나 기록하지 않음 |
| `align on` | 크로스 OS 승인(macOS Touch ID 또는 Linux/SSH Ed25519 TTY), BYOK 프로바이더(Anthropic / OpenAI / 로컬), 제로 Docker 또는 밀폐 컨테이너 샌드박스, Teammate Inbox 구성 |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | 팀원에게 보낼 핸드오프 링크 생성. 기본은 리뷰이며 `--change` 또는 `--message`도 가능(`--files`로 포함할 항목 선택). 매번 먼저 Align 창에서 직접 승인 |
| `align sent` | 내 컴퓨터 외부로 전송된 리뷰, 편집, 팀원 요청 목록 조회(`align sent --show <sha256>`으로 정확한 바이트 확인, `align sent --share-card`로 소스 코드 없는 Markdown PR 안전 영수증 출력). 공유 세션 데이터는 이 목록에 없으며, 공유 중인 세션은 `align sessions`에서 확인합니다 |
| `align undo` | 현재 저장소에 적용된 가장 최근의 샌드박스 편집 되돌리기 |
| `align inbox` | 수신 및 발신 팀원 코드 리뷰와 편집 요청 조회(`/app/inbox`와 동일) |
| `align approve [<id>]` | 팀원 요청(`ho_...`)에 응답. 0.5.0 이후 버전에서는 Linux나 SSH에서 코딩 앱이 기다리는 승인(`ap_...`)에 자신의 터미널에서 서명 가능. id가 없으면 대기 중인 항목을 표시(`align decline`, `align withdraw` 참고) |
| `align drafts <person> on` | 내 작업 파일을 건드리지 않고 특정 팀원의 수신 편집 요청을 새 드래프트 브랜치에 반영 |
| `align permissions` | 저장소 또는 팀원별로 저장된 권한 목록 조회 및 철회 |
| `align limit <dollars>` | 일일 지출 한도 설정(USD 기준) |
| `align budget` | 현재 폴더의 UTC 월간 팀 예산 확인(`align budget request`로 승인 요청 제출) |
| `align data-sharing` | 내 컴퓨터 외부로 나갈 수 있는 메타데이터, `--signals`, 파생 탐지 결과, 발췌 내용 검토 및 제어 |

</details>

더 낮은 수준의 명령어는 `align advanced`로 확인하거나 [전체 CLI 참조](../../packages/align-agent/README.md)를 보세요.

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

## 커뮤니티 및 기여

Align이 코딩 에이전트를 궤도 위에 유지하는 데 도움이 되었다면 저장소에 Star를 눌러 주시고, 버그나 워크플로우 불편 사항은 [이슈](https://github.com/liminalworksinc/align/issues)로 제보하거나 [Pull Request](https://github.com/liminalworksinc/align/pulls)를 보내 주세요. 코드, 문서, `docs/i18n/`의 README 번역 기여를 모두 환영합니다. 시작 방법은 [CONTRIBUTING.md](../../CONTRIBUTING.md)를, 책임 있는 보안 취약점 공개 절차는 [SECURITY.md](../../SECURITY.md)를 참고해 주세요.

<p align="center">
  <a href="../../LICENSE">MIT 라이선스</a>로 배포됩니다.<br>
  Liminal의 <strong>Sean Nejad</strong>와 <strong>Shruti Rajagopal Nejad</strong>가 만들었습니다.
</p>
