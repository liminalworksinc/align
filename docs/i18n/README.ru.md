<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: удерживайте каждого кодинг-агента в рамках согласованного плана" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Удерживайте каждого кодинг-агента в рамках согласованного плана.</strong><br>
  Наблюдайте за работой агентов, согласовывайте её с утверждёнными целями и включайте разрешённые человеком механизмы управления только при необходимости.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Статус CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Звезды на GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Протокол: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID и Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <b>Русский</b> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Начните с существующего процесса</a> · <a href="#see-it-in-action">В действии</a> · <a href="#quick-start">Быстрый старт</a> · <a href="#how-it-works">Как это работает</a> · <a href="#why-align">Зачем Align</a> · <a href="../../packages/align-agent/README.md">CLI и команды</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Эксплуатация и self-hosting</a> · <a href="../../SECURITY.md">Безопасность и доверие</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Начните с существующего процесса

Уже используете агентов, правила, память или собственный harness? Не нужно их заменять для оценки Align. Начните с синтетических данных и проверьте дополнительные свидетельства.

- Наблюдение: локальные сводки, история инструментов, изменения инструкций, конфликты и оценки затрат в пределах возможностей адаптера. [Оценить существующий harness](../user/evaluate-existing-harness.md).
- Координация: версионируемые цели, решения, запуск изменений, подтверждения доставки и явный обмен данными. [Быстрый старт](#quick-start).
- Управление (необязательно): поддерживаемые приостановки целей, steering, guardrails, разрешённые ревью и правки в песочнице. [CLI](../../packages/align-agent/README.md).

Страница описывает исходный код. Опубликованная CLI может отставать от main даже при одинаковой версии. Проверьте коммит релиза. Полный справочник находится в английской README и документации соответствующей ревизии. [Релизы CLI](https://github.com/liminalworksinc/align/releases) · [Английский справочник](../../README.md).

---

<a id="see-it-in-action"></a>
## В действии

**Публичная главная страница и интерактивное превью цикла управления Northstar (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Публичная страница Align и интерактивное превью цикла управления Northstar" width="100%">
  </picture>
</p>

**Совместный Teammate Inbox (`/app/inbox`) с ежедневной навигацией рабочего пространства из 4 разделов:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Teammate Inbox в Align и ежедневная навигация рабочего пространства из 4 разделов" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Зачем нужен Align?

Агенты выполняют работу, пока планы меняются. Align связывает решения людей, наблюдаемое исполнение и свидетельства. Подтверждение доставки не доказывает соблюдение плана.

---

## Возможности этого исходного кода

- Адаптеры Claude Code, Codex, Antigravity, Cursor, Gemini CLI и OpenCode. Поддерживаемые события, учёт затрат и контроль различаются; сбой или обход hook ограничивает охват. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Цели и предложения: уполномоченные участники предлагают изменения, утверждающие лица принимают решения; утверждение и запуск различаются. OAuth MCP читает разрешённые цели и добавляет ссылки на свидетельства при opt-in, но не утверждает цели и не останавливает клиентов только MCP. [MCP](../MCP.md).
- Локальная супервизия: сводки, журнал исполнения, происхождение инструкций и сигналы внимания. Это не строго режим чтения; некоторые инструменты меняют назначения проектов. Steering, guardrails, wake, proxy и OTLP необязательны. [Оценить существующий harness](../user/evaluate-existing-harness.md).
- Опциональные BYOK-ревью, правки патчей в worktree без Docker или явно включаемое выполнение в контейнере. Поддерживаемые передачи требуют разрешения либо подходящего сохранённого права. Touch ID использует Secure Enclave; программный ключ Linux/SSH в текущем коде требует явного opt-in. WebAuthn предназначен для входа в браузере. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox и ссылки передачи: само приглашение не загружает исходное содержимое, но получатель, отредактированное резюме и метаданные передаются серверу workspace. Учёт затрат и бюджеты основаны на оценках, охват различается. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Как это работает

Люди определяют и утверждают план, затем запускают изменения. Поддерживаемые hooks читают локальное состояние и могут синхронизироваться в фоне. Активные средства включаются отдельно; подтверждение доставки не является доказательством результата.

[Полные возможности и ограничения](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Быстрый старт

Требуется Node.js 24 или новее. Выберите один путь установки; зависимости и сборка могут занять время.

### A. Локальное веб-приложение и CLI из исходного кода (macOS / Linux)

Перед выполнением изучите скрипт и предварительный просмотр изменений. Полная установка по умолчанию клонирует репозиторий в ~/.align-app и собирает CLI. Для повторяемости используйте проверенный коммит.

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

Приложение по умолчанию слушает 127.0.0.1:3100. Откройте одноразовую ссылку входа и попробуйте пример Northstar до подключения реальных агентов. Не раскрывайте код входа.

### B. Только CLI (существующий сервер или локальная супервизия)

Выберите один из двух вариантов. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

Или используйте проверенный скрипт A (macOS / Linux) с контрольными суммами закреплённого релиза:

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

Такая установка не создаёт веб-приложение или его checkout. Проверьте ревизию релиза; doctor может указать на отсутствующие необязательные настройки.

### Подключайте harness по необходимости

Для локального сервера A задайте адрес явно. Иначе login может выбрать хостинговый или сохранённый сервер. Проверьте изменения hooks и установите только нужный адаптер. Начните с изолированной тестовой учётной записи.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

Для первой локальной проверки не нужно связывать workspace или запускать align on. Следуйте руководству без регистрации MCP и активного управления. Включайте BYOK и другие средства после проверки потоков данных. [Оценить существующий harness](../user/evaluate-existing-harness.md).

---

## Краткий справочник CLI

Основные команды; все параметры приведены в справочнике CLI.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Оценить существующий harness](../user/evaluate-existing-harness.md)

---

## Сделано ради доверия, а не хайпа

При обмене с workspace по умолчанию отправляются метаданные; дополнительные сигналы, выводы и фрагменты требуют соответствующего opt-in. Локальная супервизия может сохранять промпты, аргументы инструментов и результаты в отдельном журнале (~/.align-local). Сырые события по умолчанию хранятся 7/14/30 дней, агрегаты и отдельные записи дольше. Удаление установки не стирает журнал и исходные транскрипты.

Подключения к провайдерам, опциональный локальный proxy/OTLP и модели принятия решений имеют разные пути данных. Проверяйте адресатов и настройки; не предполагайте отсутствие сетевого трафика.

Align не проверяет независимо ссылки на свидетельства или результаты, не доказывает архитектурные рассуждения и не диагностирует автоматически каждое повторное исправление. Записи решений workspace не подписаны криптографически. Клиентов только MCP нельзя остановить. Аудит прошлых запусков и общие рекомендации экспериментальны. Независимая внешняя оценка ещё не завершена.

[Данные и очистка](../user/evaluate-existing-harness.md#data-and-cleanup) · [Безопасность и хранение](../trust/security-overview.md) · [Retention](../RETENTION.md)

---

## Документация и архитектура

| Тема | Ссылка |
| --- | --- |
| Быстрое знакомство и ежедневная работа | [Начало работы](../user/getting-started.md) · [Гид по проекту](../README.md) |
| CLI, хуки, песочница и супервизия | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Сетевой контракт (Wire)](../v2/WIRE.md) |
| Конфигурация, бюджеты, администрирование и тесты | [Эксплуатация и конфигурация](../OPERATIONS.md) |
| Self-hosting и деплой в Docker / Fly.io | [Руководство по хостингу](../HOSTING.md) · [График хранения данных](../RETENTION.md) |
| Подключение AI-приложений через OAuth MCP | [Настройка MCP](../MCP.md) |
| Поведенческие спецификации | [`specs/align/spec.md`](../../specs/align/spec.md) · [Эксперимент по аллокации](../ALLOCATION_EXPERIMENT.md) |
| Безопасность, приватность и сообщения об уязвимостях | [Обзор безопасности](../trust/security-overview.md) · [Политика конфиденциальности](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Участие в проекте и переводы | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Кодекс поведения](../../CODE_OF_CONDUCT.md) |

---

## Сообщество и участие

Если Align помогает удерживать ваших кодинг-агентов в рамках плана, поставьте репозиторию звезду, откройте [issue](https://github.com/liminalworksinc/align/issues) с описанием бага или шероховатости в работе либо отправьте [pull request](https://github.com/liminalworksinc/align/pulls). Приветствуются вклад в код, документацию и переводы README в `docs/i18n/`; с чего начать, читайте в [CONTRIBUTING.md](../../CONTRIBUTING.md), а правила ответственного раскрытия уязвимостей описаны в [SECURITY.md](../../SECURITY.md).

<p align="center">
  Распространяется под <a href="../../LICENSE">лицензией MIT</a>.<br>
  Создано <strong>Sean Nejad</strong> и <strong>Shruti Rajagopal Nejad</strong> в Liminal.
</p>
