<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: удерживайте каждого кодинг-агента в рамках согласованного плана" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Удерживайте каждого кодинг-агента в рамках согласованного плана.</strong><br>
  Версионируемые цели команды, изолированные ревью Codex, обратимые правки в песочнице с подтверждением через macOS Touch ID и совместный входящий ящик коллег для Claude Code и Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Статус CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Звезды на GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Работает с Claude Code и Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Протокол: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <b>Русский</b> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Быстрый старт</a> · <a href="#how-it-works">Как это работает</a> · <a href="#why-align">Зачем Align</a> · <a href="../../packages/align-agent/README.md">CLI и команды</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Эксплуатация и self-hosting</a> · <a href="../../SECURITY.md">Безопасность и доверие</a>
</p>

---

<a id="why-align"></a>
## Зачем нужен Align?

Кодинг-агенты работают быстро, а планы меняются еще быстрее. Без общего слоя управления сессии уходят по вчерашней спецификации, правки попадают в код без ревью, расход токенов остается незаметным до прихода счета, а совместная работа агентов в команде превращается в пересылку диффов через Slack.

| Проблема | Без Align | С Align |
| --- | --- | --- |
| **Дрейф агентов** | Изменения плана оседают в Slack или Notion, пока запущенные сессии продолжают реализовывать старую спецификацию. | Неизменяемые версионируемые цели, явные списки согласующих, квитанции доставки при каждом чтении и живые директивы на перепланирование, паузу (hold) или остановку прямо в активных сессиях. |
| **Бесконтрольные правки и ревью** | Разовые shell-запуски меняют рабочее дерево без аудита и возможности отката. | Изолированные ревью Codex и правки в контейнерной песочнице с подтверждением через macOS Touch ID, побайтным журналом в `align sent` и откатом командой `align undo`. |
| **Невидимые расходы** | Нет понимания, какие цели сжигают токены и когда команда выходит за рамки месячного бюджета. | Локальный учет транскриптов по прайс-листу, целевые доли времени агентов по целям и месячные бюджеты команды с уведомлениями на 80% и 100%. |
| **Ревью копипастом в Slack** | Коллеги перекидывают патчи в чате и перетирают рабочие файлы друг друга. | Совместный **Teammate inbox** (`/app/inbox`): разовое одобрение, сохранение разрешений или прием входящих правок в отдельную черновую ветку (`align drafts`). |

---

## Что Align умеет уже сегодня

<table>
  <tr>
    <td><b>Версионируемые цели и предложения</b></td>
    <td>Задавайте цели компании и команды с четкими владельцами, метриками и ограничениями (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Предложить изменения в <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>) может любой участник, решение принимает только группа согласующих (для остальных возвращается HTTP 403), причем <b>согласование не равно раскатке</b>: подключенные сессии остаются на текущей версии, пока согласующий не запустит обновление.</td>
  </tr>
  <tr>
    <td><b>Живые хуки для Claude Code и Codex</b></td>
    <td>Свяжите свой компьютер с CLI <code>align</code> без внешних зависимостей, привязывайте выбранные сессии к цели, учитывайте расход токенов локально и доставляйте дельты запущенных целей, запросы на перепланирование, чекпоинт или смену цели, остановки и fail-closed блокировки целей при следующем промпте или вызове инструмента.</td>
  </tr>
  <tr>
    <td><b>Изолированные ревью Codex и правки по Touch ID</b></td>
    <td>Запустите <code>align on</code> на macOS, чтобы включить изолированные ревью кода Codex и правки в контейнерной песочнице прямо из вашего редактора или CLI. Каждая передача требует подтверждения через macOS Touch ID (или пароль Mac), если нет сохраненного разрешения, логируется в <code>align sent</code>, ограничивается через <code>align limit</code> и откатывается командой <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Совместный Teammate Inbox</b></td>
    <td>Отправляйте и принимайте ревью кода и запросы на правки между коллегами по рабочему пространству в <code>/app/inbox</code> или через <code>align inbox</code>. Одобряйте разово, сохраняйте разрешение для репозитория или коллеги, отклоняйте запросы либо сохраняйте входящие правки в свежую черновую ветку, не трогая рабочее дерево.</td>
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
    <td>Работает локально на <code>127.0.0.1:3100</code> с одним файлом SQLite и без внешних зависимостей, либо в режиме self-hosting (<code>HOSTED=1</code>) с passkeys, Google/GitHub OAuth, одноразовыми кодами по почте, автоматической очисткой по срокам хранения и актуальными страницами <code>/privacy</code> и <code>/trust</code>, собираемыми из <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Как это работает

```mermaid
flowchart LR
    People["Команда и согласующие (/app)"] --> Proposals["Версионируемые цели и предложения"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Запуск / пауза / стоп" --> CLI["CLI align и хуки (локальный SQLite)"]
    Proposals -- "OAuth только для чтения" --> MCP["/api/mcp (MCP-сервер)"]
    Inbox <--> CLI
    CLI <--> Agents["Сессии Claude Code и Codex"]
    CLI -- "macOS Touch ID" --> Sandbox["Изолированное ревью Codex и обратимая песочница"]
    MCP -. "Цели, лимиты, брифы" .-> Agents
```

1. **Люди принимают решения в веб-приложении.** Цели содержат неизменяемые версии, метрики, ограничения и целевые доли. Согласующие рассматривают предложения и сами решают, когда раскатывать их в активные сессии.
2. **Локальные хуки поддерживают синхронизацию сессий.** Хуки читают только локальные файлы (никогда не ходят в сеть), завершаются за 300 мс и запускают короткий однопроходный `align sync` в фоне. Блокировки остановки и паузы целей срабатывают мгновенно по принципу fail-closed.
3. **Чувствительные локальные действия остаются за шлюзом.** Изолированные ревью Codex, правки в песочнице и запросы от коллег подтверждаются через macOS Touch ID, выполняются в изолированных контейнерах, сохраняют полные локальные квитанции и чисто откатываются.

---

<a id="quick-start"></a>
## Быстрый старт

Требуется **Node.js 24 или выше**. Установите CLI `align` одной командой и запустите Align локально за 30 секунд без внешних аккаунтов:

```sh
# Быстрая установка CLI в одну строку (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Запустите локальное веб-приложение (слушает 127.0.0.1:3100, один файл SQLite в data/)
npm ci
npm run dev        # или: npm run build && npm start
```

При первом запуске Align создает учетную запись **Local owner** (`owner@align.localhost`) и печатает в терминале одноразовую ссылку для входа (также сохраняется в `data/v2/sign-in.txt`). Откройте ее, чтобы создать рабочее пространство или изучить встроенный демо-воркспейс **Northstar**.

```sh
# 2. Привяжите CLI align к локальному серверу
align login --server http://127.0.0.1:3100   # подтвердите код на /app/device
align install                                # установите хуки для Claude Code и Codex

# 3. Опционально (macOS): включите подтверждение по Touch ID, изолированную песочницу и Teammate Inbox
align on
```

Полное руководство (passkeys, приглашение коллег, настройка MCP и ежедневная работа) доступно в [docs/user/getting-started.md](../user/getting-started.md). Переменные окружения, сроки хранения данных, бюджеты команд, тесты и self-hosting (`HOSTED=1`) описаны в [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Краткий справочник CLI

Основные команды для локальной координации, приватности, бюджетов и командных сценариев (префикс `align v3 <subcommand>` сохраняется как алиас для совместимости):

| Команда | Назначение |
| --- | --- |
| `align on` | Настраивает подтверждение по macOS Touch ID (`/app/approval-key`), ключ провайдера, образ изолированной песочницы и Teammate Inbox |
| `align sent` | Показывает каждый payload, отправленный с вашего компьютера (`align sent --show <sha256>` выводит точные байты) |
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
- **Обновления целей и блокировки доходят только до сессий, подключенных через CLI `align`.** Обновления, запросы, остановки и паузы работают в сессиях Claude Code и Codex с установленными CLI-хуками. AI-приложение, подключенное только по MCP, умеет читать цели, но Align не может его остановить.
- **Не отслеживает, на какой версии цели действовало MCP-приложение.** Разделы Home и Apps показывают время последнего подключения и последнего чтения целей, но не то, как приложение использовало эти данные.
- **Записи о решениях по целям не имеют криптографической подписи.** Записи о решениях в рабочем пространстве хранятся в базе данных Align без внешних подписей (в отличие от подписей подтверждения macOS Touch ID, применяемых для локальных передач и одобрений в Teammate Inbox).
- **Независимую оценку еще не провела ни одна внешняя команда.** Align представляет собой активный прототип и пока не развертывался для внешних команд.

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="График роста звезд Align на GitHub" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Распространяется под <a href="../../LICENSE">лицензией MIT</a>.<br>
  Создано <strong>Sean Nejad</strong> и <strong>Shruti Rajagopal Nejad</strong> в Liminal.
</p>
