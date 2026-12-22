<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: удерживайте каждого кодинг-агента в рамках согласованного плана" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Удерживайте каждого кодинг-агента в рамках согласованного плана.</strong><br>
  Версионируемые цели команды, мультипровайдерные BYOK-ревью, обратимые песочницы без Docker или в изолированном контейнере с кроссплатформенным подтверждением и совместный Teammate Inbox для Claude Code, Codex, Antigravity, Cursor и Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Статус CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Звезды на GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Работает с Claude Code, Codex, Antigravity, Cursor и Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Протокол: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID и Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <b>Русский</b> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">В действии</a> · <a href="#quick-start">Быстрый старт</a> · <a href="#how-it-works">Как это работает</a> · <a href="#why-align">Зачем Align</a> · <a href="../../packages/align-agent/README.md">CLI и команды</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Эксплуатация и self-hosting</a> · <a href="../../SECURITY.md">Безопасность и доверие</a>
</p>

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

Кодинг-агенты работают быстро, а планы меняются еще быстрее. Без общего слоя управления сессии уходят по вчерашней спецификации, правки попадают в код без ревью, расход токенов остается незаметным до прихода счета, а совместная работа агентов в команде превращается в пересылку диффов через Slack.

| Проблема | Без Align | С Align |
| --- | --- | --- |
| **Дрейф агентов** | Изменения плана оседают в Slack или Notion, пока запущенные сессии продолжают реализовывать старую спецификацию. | Неизменяемые версионируемые цели, явные списки согласующих, квитанции доставки при каждом чтении и живые директивы на перепланирование, паузу (hold) или остановку для Claude Code, Codex, Antigravity, Cursor и Gemini CLI. |
| **Бесконтрольные правки и ревью** | Разовые shell-запуски меняют рабочее дерево без аудита и возможности отката. | Мультипровайдерные BYOK-ревью (Anthropic, OpenAI или локальные OpenAI-совместимые эндпоинты), правки в песочнице `patch_worktree` без Docker или в изолированном контейнере с кроссплатформенным локальным подтверждением (macOS Touch ID или Linux/SSH Ed25519 TTY; passkeys WebAuthn для входа в браузере), побайтные квитанции (`align sent --share-card`) и мгновенный `align undo`. |
| **Невидимые расходы** | Нет понимания, какие цели сжигают токены и когда команда выходит за рамки месячного бюджета. | Локальный учет транскриптов по прайс-листу (с честной пометкой «не измеряется», если харнесс закрыт в облаке), целевые доли времени агентов по целям и месячные бюджеты команды с уведомлениями на 80% и 100%. |
| **Ревью копипастом в Slack** | Коллеги перекидывают патчи в чате и перетирают рабочие файлы друг друга. | Совместный **Teammate Inbox** (`/app/inbox`) и ссылки-приглашения передачи `/app/h/<token>` без хранения байтов на сервере: разовое одобрение, сохранение разрешений или прием входящих правок в отдельную черновую ветку (`align drafts`). |

---

## Что Align умеет уже сегодня

<table>
  <tr>
    <td><b>Версионируемые цели и предложения</b></td>
    <td>Задавайте цели компании и команды с четкими владельцами, метриками и ограничениями (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Предложить изменения в <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>) может любой участник, решение принимает только группа согласующих (для остальных возвращается HTTP 403), причем <b>согласование не равно раскатке</b>: подключенные сессии остаются на текущей версии, пока согласующий не запустит обновление. Владелец цели также может сохранить новую версию напрямую, без предложения; сессии этой цели получат её на следующем ходу.</td>
  </tr>
  <tr>
    <td><b>Живые хуки для 5 кодинг-харнессов</b></td>
    <td>Свяжите свой компьютер с CLI <code>align</code> без внешних зависимостей, чтобы подключить <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> и <b>Gemini CLI</b> (плюс OpenCode). Офлайн-хуки укладываются в 300 мс, локально считают расход токенов, честно сообщают о возможностях и уровне контроля и доставляют дельты запущенных целей, запросы на перепланирование, чекпоинт или смену цели, остановки и fail-closed блокировки целей при следующем промпте или вызове инструмента.</td>
  </tr>
  <tr>
    <td><b>Мультипровайдерный BYOK, песочница без Docker и кросс-ОС подтверждение</b></td>
    <td>Запустите <code>align on</code> с BYOK-эндпоинтами <b>Anthropic</b>, <b>OpenAI</b> или <b>локальными / OpenAI-совместимыми</b> по прямому TLS (промпты никогда не проксируются через Align). Начните сразу в режиме Tier 1 <b>без Docker</b> (<code>patch_worktree</code>) или перейдите на изолированный контейнер Tier 2 без доступа к сети (<code>align sandbox setup</code>). Каждая чувствительная передача подтверждается локально через <b>macOS Touch ID</b> (Secure Enclave P-256) или <b>программный ключ TTY Ed25519</b> в Linux/SSH (в браузере для входа поддерживаются <b>WebAuthn passkeys</b>), побайтно логируется в <code>align sent</code>, экспортируется в готовую для PR Markdown-карточку через <code>align sent --share-card</code>, ограничивается через <code>align limit</code> и чисто откатывается командой <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Совместный Teammate Inbox и передачи <code>/app/h/&lt;token&gt;</code></b></td>
    <td>Отправляйте и принимайте ревью кода и запросы на правки между коллегами через <code>align ask</code>, <code>/app/inbox</code> или <code>align inbox</code>. Делитесь ссылками-приглашениями передачи <code>/app/h/&lt;token&gt;</code> без хранения байтов на сервере с коллегами, которых еще нет в рабочем пространстве (ни один байт исходного кода не загружается, пока обе стороны не подтвердят), одобряйте разово, сохраняйте разрешение для репозитория или коллеги, отклоняйте запросы либо складывайте входящие правки в свежую черновую ветку (<code>align drafts</code>), не трогая рабочее дерево.</td>
  </tr>
  <tr>
    <td><b>Распределение времени агентов и бюджеты команды</b></td>
    <td>Привязывайте к целям версионируемые целевые доли времени агентов, отслеживайте фактический расход за скользящие 7 дней и 6 недель на вкладке Spend и при желании отводите новые сессии от целей, вышедших за квоту (<a href="../ALLOCATION_EXPERIMENT.md">подробнее</a>). Настраивайте месячные бюджеты команды по UTC, лимиты, выгрузку в CSV и неблокирующие уведомления при 80% и 100%.</td>
  </tr>
  <tr>
    <td><b>MCP только для чтения поверх OAuth</b></td>
    <td>Подключайте AI-приложения по OAuth к <code>/api/mcp</code> для чтения целей, ограничений, предложений, записей о решениях, директив, командных запросов и брифов от имени подключенного пользователя. Ни один MCP-инструмент не может создавать, редактировать или утверждать цели; опциональный скоуп <code>changes:evidence</code> прикрепляет маркированные ссылки на подтверждения (<a href="../MCP.md">настройка</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first и встроенные страницы доверия</b></td>
    <td>Работает локально на <code>127.0.0.1:3100</code> с одним файлом SQLite, без внешних аккаунтов и баз данных (Teammate Inbox включен из коробки), либо в режиме self-hosting (<code>HOSTED=1</code>) с Turnstile, passkeys, Google/GitHub OAuth, одноразовыми кодами по почте, автоматической очисткой по срокам хранения и актуальными страницами <code>/privacy</code> и <code>/trust</code>, собираемыми из <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Как это работает

```mermaid
flowchart LR
    People["Команда и согласующие (/app)"] --> Proposals["Версионируемые цели и предложения"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Запуск / пауза / стоп" --> CLI["CLI align и хуки (локальный SQLite)"]
    Proposals -- "OAuth только для чтения" --> MCP["/api/mcp (MCP-сервер)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK-ревью и песочница без Docker / контейнер"]
    MCP -. "Цели, лимиты, брифы" .-> Agents
```

1. **Люди принимают решения в веб-приложении.** Цели содержат неизменяемые версии, метрики, ограничения и целевые доли. Согласующие рассматривают предложения и сами решают, когда раскатывать их в активные сессии.
2. **Локальные хуки поддерживают синхронизацию сессий.** Офлайн-хуки в Claude Code, Codex, Antigravity, Cursor и Gemini CLI читают только локальные файлы (никогда не ходят в сеть), завершаются за 300 мс и запускают короткий однопроходный `align sync` в фоне. Остановки и паузы целей блокируют (fail-closed), как только синхронизация доставит их на компьютер; вызов инструмента прямо перед этим ещё выполнится.
3. **Чувствительные локальные действия остаются за шлюзом.** Прямые BYOK-ревью (Anthropic, OpenAI или локальные эндпоинты), правки в песочнице без Docker или в изолированном контейнере и передачи коллегам `/app/h/<token>` требуют подтверждения человека (macOS Touch ID или Linux/SSH Ed25519 TTY; passkeys WebAuthn используются для входа в браузере), сохраняют полные локальные квитанции (`align sent --share-card`) и чисто откатываются.

---

<a id="quick-start"></a>
## Быстрый старт

Требуются **Node.js 24 или выше** и git. Всё работает на вашем компьютере, внешние аккаунты не нужны. Первый запуск скачивает пакеты и занимает несколько минут. Установщик берёт последнюю выпущенную версию и проверяет её по идентификатору коммита; повторный запуск обновляет её.

```sh
# macOS или Linux: CLI align и локальное веб-приложение в ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Или на macOS: CLI из Homebrew, затем только веб-приложение
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Запустите локальное веб-приложение (слушает 127.0.0.1:3100, один файл SQLite в data/)
cd ~/.align-app
npm run quickstart    # установит зависимости, запустит Align и откроет предзаполненную ссылку для входа
# или вручную: npm ci && npm run dev
```

При первом запуске Align открывает интерактивное публичное превью по адресу `/` (логин не требуется), создает учетную запись **Local owner** (`owner@align.localhost`) и печатает в терминале одноразовую ссылку для входа (также сохраняется в `data/v2/sign-in.txt`). Откройте ее, чтобы создать рабочее пространство или изучить встроенный демо-воркспейс **Northstar**.

```sh
# 2. В другом терминале свяжите CLI align с локальным сервером
align login --server http://127.0.0.1:3100   # подтвердите код на /app/device
align install                                # установите хуки для найденных харнессов (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Откройте доступ к новым сессиям папки для цели. До этого агент ничего не получает и данные сессий не отправляются
cd ~/your-project
align goals                                  # цели, которые можно выбрать
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # показывает, что будет отправлено
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # включает
```

Теперь начните в этой папке новую сессию Claude Code или Codex: она откроется с целью, её показателями и ограничениями. В Codex сначала откройте `/hooks` и подтвердите доверие хукам Align.

```sh
# 4. По желанию: ревью моделями, правки в песочнице, подтверждение и Teammate Inbox. Спросит API-ключ провайдера
align on --provider anthropic                # или openai (по умолчанию), или openai-compatible с --base-url и --model
                                             # в Linux добавьте --allow-software-key
align supervise up                           # служба для этих ревью и входящих; оставьте её работать
```

Полное руководство (passkeys, приглашение коллег, настройка MCP и ежедневная работа) доступно в [docs/user/getting-started.md](../user/getting-started.md). Переменные окружения, сроки хранения данных, бюджеты команд, тесты и self-hosting (`HOSTED=1`) описаны в [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Краткий справочник CLI

Основные команды для локальной координации, приватности, бюджетов и командных сценариев (запустите `align advanced` для низкоуровневых команд; префикс `align v3 <subcommand>` сохраняется как алиас для совместимости):

| Команда | Назначение |
| --- | --- |
| `align status` | Единая сводка только для чтения по привязанным рабочим пространствам, активным хукам, ревью, Teammate Inbox и локальному сервису (поддерживается `--json`) |
| `align doctor` | Проверяет локальные хранилища состояния, пробы хуков харнессов, статус ключа подтверждения и опциональную сетевую доступность (`--fix`, `--online`) |
| `align on` | Настраивает кроссплатформенное подтверждение (macOS Touch ID или Linux/SSH Ed25519 TTY), BYOK-провайдер (Anthropic / OpenAI / локальный), песочницу без Docker или в изолированном контейнере и Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Отправляет отредактированное ревью или запрос `--change` коллеге либо выпускает ссылку-приглашение передачи `/app/h/<token>` без хранения байтов на сервере |
| `align sent` | Показывает ревью, правки и запросы коллегам, отправленные с вашего компьютера (`align sent --show <sha256>` выводит точные байты; `align sent --share-card` печатает готовую для PR Markdown-квитанцию безопасности без исходного кода). Данных сессий с открытым доступом в этом списке нет: их показывает `align sessions` |
| `align undo` | Откатывает последнюю правку из песочницы, примененную в текущем репозитории |
| `align inbox` | Показывает входящие и исходящие ревью кода и запросы на правки от коллег (зеркало `/app/inbox`) |
| `align approve <id>` | Одобряет запрос коллеги (см. также `align decline`, `align withdraw`) |
| `align drafts <person> on` | Складывает входящие запросы на правки от коллеги в новую черновую ветку, не затрагивая ваши рабочие файлы |
| `align permissions` | Показывает или отзывает сохраненные разрешения для репозитория или коллеги |
| `align limit <dollars>` | Устанавливает дневной лимит расходов в USD |
| `align budget` | Показывает месячный UTC-бюджет команды для вашей папки (`align budget request` отправляет запрос на согласование) |
| `align data-sharing` | Позволяет проверить и настроить, какие метаданные, `--signals`, производные выводы или фрагменты могут покидать машину |

Полный справочник CLI, встроенные команды сессий `::align` и опциональное локальное наблюдение (`align supervise`) описаны в [packages/align-agent/README.md](../../packages/align-agent/README.md).

---

## Сделано ради доверия, а не хайпа

**Приватность сессий по умолчанию.** Трафик к провайдерам моделей никогда не проходит через Align. Сессии остаются приватными на вашей машине, пока вы явно не поделитесь одной из них (`align share` или `::align share`). По умолчанию при отправке передаются только метаданные; пути относительно репозитория и метки требуют флага `--signals`, производные выводы по ограничениям по умолчанию выключены (и в hosted-режиме остаются строго локальными), а передача отдельных фрагментов требует отдельного включения и явного подтверждения самого текста, аудитории, цели и срока действия. Содержимое транскриптов остается в исходных файлах.

**Чего Align пока не делает:**

- **Не проверяет доказательства и итоговый результат.** Ссылки на подтверждения помечаются по автору (`self-reported` или `agent-reported`) и не валидируются автоматически. Align фиксирует факты чтения целей и квитанции доставки, а не соответствие работы агента самой цели.
- **Обновления целей и блокировки доходят только до сессий, подключенных через CLI `align`, с честными границами по каждому харнессу.** Обновления, запросы, остановки и паузы работают в сессиях Claude Code, Codex, Antigravity, Cursor и Gemini CLI с установленными CLI-хуками (известные ограничения раскрываются в интерфейсе: например, облачный `WebSearch` в Codex обходит `PreToolUse`, а расход токенов в Cursor локально помечен как неизмеряемый). AI-приложение, подключенное только по MCP, умеет читать цели, но Align не может его остановить.
- **Не отслеживает, на какой версии цели действовало MCP-приложение.** Разделы Home и Apps показывают время последнего подключения и последнего чтения целей, но не то, как приложение использовало эти данные.
- **Записи о решениях по целям не имеют криптографической подписи.** Записи о решениях в рабочем пространстве хранятся в базе данных Align без внешних подписей (отдельно от локальных аппаратных подписей macOS Touch ID и программных подписей Linux/SSH Ed25519 для передач и одобрений в Teammate Inbox, а также WebAuthn passkeys для входа в браузере, которые никогда не смешиваются в интерфейсе и квитанциях).
- **Независимую оценку еще не провела ни одна внешняя команда.** Align готовится к внешним пилотным командам фазы A (см. [docs/HOSTING.md](../HOSTING.md) и [docs/roadmap/active-work.md](../roadmap/active-work.md)).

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
