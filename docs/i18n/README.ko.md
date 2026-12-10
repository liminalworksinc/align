<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: 모든 코딩 에이전트가 승인된 계획대로 움직이게 유지하세요" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>모든 코딩 에이전트가 승인된 계획대로 움직이게 유지하세요.</strong><br>
  에이전트의 작업을 관찰하고 승인된 목표에 맞춰 조율하며 사람이 승인한 제어는 필요할 때만 활성화합니다.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID 및 Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <b>한국어</b> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">기존 워크플로에서 시작하기</a> · <a href="#see-it-in-action">실제 화면 미리보기</a> · <a href="#quick-start">빠른 시작</a> · <a href="#how-it-works">동작 방식</a> · <a href="#why-align">왜 Align인가</a> · <a href="../../packages/align-agent/README.md">CLI 및 명령어</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">운영 및 셀프 호스팅</a> · <a href="../../SECURITY.md">보안 및 신뢰</a>
</p>

---

<a id="start-with-your-workflow"></a>
## 기존 워크플로에서 시작하기

이미 에이전트, 규칙, 메모리 또는 자체 하네스가 있나요? 평가를 위해 교체할 필요는 없습니다. 합성 데이터로 시작하여 추가로 어떤 증거를 얻는지 확인하세요.

- 관찰: 어댑터 지원 범위 내 로컬 실행 브리프, 도구 기록, 지시 변경, 충돌 및 비용 추정치. [기존 하네스 평가](../user/evaluate-existing-harness.md).
- 조율: 버전 관리 목표, 의사 결정, 변경 배포, 전달 기록 및 명시적 공유. [빠른 시작](#quick-start).
- 제어(선택): 지원되는 목표 보류, 스티어링, 가드레일, 승인된 리뷰와 샌드박스 편집. [CLI](../../packages/align-agent/README.md).

이 페이지는 소스 트리를 설명합니다. 공개된 CLI는 같은 버전 번호라도 main보다 이전 상태일 수 있습니다. 릴리스 커밋을 확인하세요. 영어 README와 해당 리비전 문서가 전체 참조 자료입니다. [공개 CLI 릴리스](https://github.com/liminalworksinc/align/releases) · [영어 전체 참조](../../README.md).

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

계획이 바뀌는 동안 에이전트는 작업을 계속합니다. Align은 사람의 결정, 관찰된 실행과 증거의 관계를 보여 줍니다. 전달 기록이 계획 준수를 증명하지는 않습니다.

---

## 이 소스 트리의 기능

- Claude Code, Codex, Antigravity, Cursor, Gemini CLI 및 OpenCode 어댑터가 있습니다. 지원 이벤트, 사용량 측정 및 제어 범위가 다릅니다. 후크의 실패나 우회는 관찰 범위를 제한할 수 있습니다. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- 목표와 제안: 권한 있는 구성원이 변경을 제안하고 승인자가 결정합니다. 승인과 배포는 별개입니다. OAuth MCP는 허용된 목표를 읽고 옵트인한 증거 링크를 첨부할 수 있지만 목표를 승인하거나 MCP만 연결된 클라이언트를 중지할 수 없습니다. [MCP](../MCP.md).
- 로컬 감독: 실행 브리프, 로그, 지시 출처 및 주의 신호를 로컬 원장에서 확인합니다. 엄격한 읽기 전용이 아니며 일부 도구는 프로젝트 할당을 변경합니다. 스티어링, 가드레일, wake, 프록시, OTLP는 선택 사항입니다. [기존 하네스 평가](../user/evaluate-existing-harness.md).
- 선택적 BYOK 리뷰, Docker가 필요 없는 패치 worktree 편집 또는 명시적으로 활성화한 컨테이너 실행. 지원되는 전송에는 승인 또는 적용 가능한 저장 권한이 필요합니다. Touch ID는 Secure Enclave를 사용하며 현재 소스에서 Linux/SSH 소프트웨어 키는 명시적 동의가 필요합니다. WebAuthn은 브라우저 로그인용입니다. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox와 인계 링크: 초대만으로 소스 콘텐츠가 업로드되지는 않지만 수신자, 편집된 요약과 메타데이터는 워크스페이스 서버에 전송됩니다. 비용은 추정값과 예산이며 측정 범위가 다릅니다. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## 동작 방식

사람이 계획을 정하고 승인한 뒤 변경을 배포합니다. 지원 후크는 로컬 상태를 읽고 백그라운드 동기화를 실행할 수 있습니다. 능동 제어는 별도로 활성화하며 전달 기록은 결과의 증명이 아닙니다.

[전체 기능과 한계](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## 빠른 시작

Node.js 24 이상이 필요합니다. 하나의 설치 경로를 선택하세요. 의존성 설치와 빌드에는 시간이 걸릴 수 있습니다.

### A. 로컬 웹 앱과 소스 빌드 CLI (macOS / Linux)

실행 전에 스크립트와 예정된 변경을 검토하세요. 전체 설치는 기본적으로 ~/.align-app에 복제하고 CLI를 빌드합니다. 재현 가능한 평가에는 검토한 커밋을 사용하세요.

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

앱은 기본적으로 127.0.0.1:3100에서 실행됩니다. 실제 에이전트를 연결하기 전에 일회용 로그인 링크를 열어 Northstar 예제 워크스페이스를 탐색하세요. 코드는 비공개로 유지하세요.

### B. CLI만 설치 (기존 서버 또는 로컬 감독)

두 방법 중 하나만 선택하세요. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

또는 A에서 검토한 스크립트 (macOS / Linux)와 고정 릴리스 체크섬을 사용하세요:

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

이 설치 방식은 웹 앱이나 그 체크아웃을 생성하지 않습니다. 릴리스 리비전을 확인하세요. doctor는 선택 설정이 누락되었다고 보고할 수 있습니다.

### 필요할 때 하네스 연결

A의 로컬 서버 주소를 명시하세요. 주소를 지정하지 않으면 login은 호스팅 서버나 저장된 서버를 선택할 수 있습니다. 예정된 후크 변경을 검토하고 선택한 어댑터만 설치하세요. 먼저 격리된 테스트 계정을 사용하세요.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

초기 로컬 관찰에는 워크스페이스 페어링이나 align on이 필요하지 않습니다. 평가 가이드에 따라 MCP 등록 및 능동 제어를 활성화하지 마세요. 데이터 흐름을 검토한 뒤 BYOK 등을 활성화하세요. [기존 하네스 평가](../user/evaluate-existing-harness.md).

---

## CLI 한눈에 보기

주요 명령어입니다. 전체 옵션은 CLI 참조를 확인하세요.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [기존 하네스 평가](../user/evaluate-existing-harness.md)

---

## 과장이 아닌 신뢰를 위한 설계

워크스페이스 공유는 기본적으로 메타데이터만 전송하며 추가 신호, 파생 결과, 발췌에는 해당 옵트인이 필요합니다. 로컬 감독은 프롬프트, 도구 인수, 결과를 별도 로컬 원장(기본 ~/.align-local)에 저장할 수 있습니다. 원시 이벤트의 기본 보존 기간은 7/14/30일이며 집계 및 일부 기록은 더 오래 보존됩니다. 제거해도 원장이나 원본 트랜스크립트는 삭제되지 않습니다.

공급자 연결, 선택적 로컬 프록시/OTLP 및 의사 결정 모델은 별도 데이터 경로를 사용합니다. 목적지와 설정을 확인하고 네트워크 통신이 없다고 가정하지 마세요.

Align은 증거 링크나 결과를 독립적으로 검증하지 않고 아키텍처 추론을 증명하지 않으며 모든 반복 수정을 자동 진단하지 않습니다. 워크스페이스 결정 기록에는 암호학적 서명이 없습니다. MCP만 연결한 클라이언트는 중지할 수 없습니다. 과거 실행 감사와 일반 추천은 실험적입니다. 독립적인 외부 평가는 아직 완료되지 않았습니다.

[데이터 및 정리](../user/evaluate-existing-harness.md#data-and-cleanup) · [보안과 보존](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
