<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantén a cada agente de código alineado con el plan aprobado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantén a cada agente de código alineado con el plan aprobado.</strong><br>
  Objetivos de equipo versionados, revisiones aisladas de Codex, ediciones reversibles en sandbox confirmadas con macOS Touch ID y una bandeja colaborativa entre compañeros para Claude Code y Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Estado de CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrellas en GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Funciona con Claude Code y Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocolo: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <b>Español</b> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Inicio rápido</a> · <a href="#how-it-works">Cómo funciona</a> · <a href="#why-align">Por qué Align</a> · <a href="../../packages/align-agent/README.md">CLI y comandos</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operaciones y autoalojamiento</a> · <a href="../../SECURITY.md">Seguridad y confianza</a>
</p>

---

<a id="why-align"></a>
## ¿Por qué Align?

Los agentes de código avanzan rápido, y los planes cambian todavía más rápido. Sin una capa de control compartida, las sesiones se desvían hacia la especificación de ayer, las ediciones aterrizan sin revisión, el consumo de tokens permanece invisible hasta que llega la factura y la colaboración entre agentes de distintos compañeros acaba en copiar y pegar diffs por Slack.

| Problema | Sin Align | Con Align |
| --- | --- | --- |
| **Desviación de agentes** | Los cambios de plan se quedan en Slack o Notion mientras las sesiones activas siguen implementando la especificación anterior. | Objetivos versionados e inmutables, grupos explícitos de aprobadores, acuses de entrega en cada lectura y directivas en vivo de replanificación, pausa o detención en sesiones activas. |
| **Ediciones y revisiones sin control** | Ejecuciones puntuales de shell modifican tu árbol de trabajo sin trazabilidad ni vuelta atrás. | Revisiones aisladas con Codex y ediciones en sandbox de contenedor confirmadas con macOS Touch ID, registradas byte a byte en `align sent` y reversibles con `align undo`. |
| **Gasto invisible** | Sin visibilidad sobre qué objetivos queman tokens ni cuándo el equipo supera su presupuesto mensual. | Medición local de transcripciones a precio de lista, cuotas objetivo de tiempo de agente por meta y presupuestos mensuales de equipo con avisos al 80% y al 100%. |
| **Revisiones pegando parches en Slack** | Los compañeros intercambian parches por chat y se pisan mutuamente los archivos de trabajo. | **Teammate inbox** colaborativo (`/app/inbox`) para aprobar una vez, guardar permisos o aterrizar ediciones entrantes en una nueva rama de borrador (`align drafts`). |

---

## Qué incluye Align hoy

<table>
  <tr>
    <td><b>Objetivos y propuestas versionados</b></td>
    <td>Define objetivos de empresa y de equipo con responsables claros, métricas y límites (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Cualquiera puede proponer cambios en <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>), solo el grupo de aprobadores decide (HTTP 403 para el resto) y <b>aprobar no equivale a desplegar</b>: las sesiones conectadas siguen en la versión actual hasta que un aprobador lanza la actualización.</td>
  </tr>
  <tr>
    <td><b>Hooks en vivo para Claude Code y Codex</b></td>
    <td>Vincula tu equipo con el CLI <code>align</code> sin dependencias externas, comparte sesiones seleccionadas hacia un objetivo, mide el consumo de tokens de forma local y entrega deltas de objetivos lanzados, solicitudes de replanificación, checkpoint o cambio de objetivo, detenciones y bloqueos fail-closed en el siguiente prompt o llamada de herramienta.</td>
  </tr>
  <tr>
    <td><b>Revisiones aisladas de Codex y ediciones con Touch ID</b></td>
    <td>Ejecuta <code>align on</code> en macOS para habilitar revisiones aisladas de código con Codex y ediciones en sandbox de contenedor desde tu app de desarrollo. Cada transferencia requiere macOS Touch ID (o la contraseña del Mac), salvo que exista un permiso guardado; queda registrada en <code>align sent</code>, limitada con <code>align limit</code> y reversible con <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Bandeja colaborativa entre compañeros (Teammate Inbox)</b></td>
    <td>Envía y recibe revisiones de código y solicitudes de edición entre compañeros del workspace en <code>/app/inbox</code> o mediante <code>align inbox</code>. Aprueba una vez, guarda un permiso por repositorio o compañero, rechaza o guarda las ediciones entrantes en una rama de borrador nueva sin tocar tu árbol de trabajo.</td>
  </tr>
  <tr>
    <td><b>Asignación de tiempo de agente y presupuestos de equipo</b></td>
    <td>Asocia cuotas objetivo versionadas de tiempo de agente a cada meta, consulta los datos reales acumulados de 7 días y 6 semanas en Spend y, opcionalmente, desvía sesiones nuevas de objetivos que ya superaron su cuota (<a href="../ALLOCATION_EXPERIMENT.md">detalles</a>). Configura presupuestos mensuales de equipo en UTC, asignaciones, exportaciones CSV y avisos no bloqueantes al 80% y 100%.</td>
  </tr>
  <tr>
    <td><b>MCP de solo lectura sobre OAuth</b></td>
    <td>Conecta aplicaciones de IA mediante OAuth a <code>/api/mcp</code> para leer objetivos, límites, propuestas, registros de decisión, directivas, peticiones del equipo y resúmenes actuando como el usuario conectado. Ninguna herramienta MCP puede crear, editar ni aprobar objetivos; el permiso opcional <code>changes:evidence</code> permite adjuntar enlaces de evidencia etiquetados (<a href="../MCP.md">configuración</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first y páginas de confianza integradas</b></td>
    <td>Funciona localmente en <code>127.0.0.1:3100</code> con un único archivo SQLite y cero dependencias externas, o autoalojado en modo servidor (<code>HOSTED=1</code>) con passkeys, OAuth de Google/GitHub, códigos por correo, retención automatizada y páginas vivas en <code>/privacy</code> y <code>/trust</code> generadas desde <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Cómo funciona

```mermaid
flowchart LR
    People["Equipo y aprobadores (/app)"] --> Proposals["Objetivos y propuestas versionados"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Lanzar / pausar / detener" --> CLI["CLI align y hooks (SQLite local)"]
    Proposals -- "OAuth solo lectura" --> MCP["/api/mcp (Servidor MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Sesiones de Claude Code y Codex"]
    CLI -- "macOS Touch ID" --> Sandbox["Revisión Codex aislada y sandbox reversible"]
    MCP -. "Objetivos, límites, briefs" .-> Agents
```

1. **Las personas deciden en la app web.** Los objetivos incluyen versiones inmutables, métricas, límites y cuotas objetivo. Los aprobadores deciden las propuestas y eligen cuándo lanzarlas a las sesiones activas.
2. **Los hooks locales mantienen las sesiones sincronizadas.** Los hooks leen únicamente archivos locales (nunca la red), terminan en menos de 300 ms y disparan en segundo plano una pasada breve de `align sync`. Los cerrojos de detención y las pausas de objetivo fallan en modo cerrado (fail-closed) de inmediato.
3. **Las acciones locales sensibles siguen protegidas.** Las revisiones aisladas con Codex, las ediciones en sandbox y las solicitudes de compañeros se confirman con macOS Touch ID, se ejecutan en contenedores aislados, conservan recibos locales completos y se deshacen de forma limpia.

---

<a id="quick-start"></a>
## Inicio rápido

Requiere **Node.js 24 o superior**. Instala el CLI `align` en una sola línea y arranca Align en local en 30 segundos sin cuentas externas:

```sh
# Instalación rápida del CLI en una línea (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Inicia la app web local (escucha en 127.0.0.1:3100, un solo archivo SQLite en data/)
npm ci
npm run dev        # o bien: npm run build && npm start
```

En el primer arranque, Align crea una cuenta **Local owner** (`owner@align.localhost`) e imprime un enlace de inicio de sesión de un solo uso en la terminal (también guardado en `data/v2/sign-in.txt`). Ábrelo para crear un workspace o explorar el workspace de ejemplo **Northstar** incluido.

```sh
# 2. Vincula el CLI align con tu servidor local
align login --server http://127.0.0.1:3100   # aprueba el código en /app/device
align install                                # instala los hooks de Claude Code y Codex

# 3. Opcional (macOS): activa aprobación con Touch ID, sandbox aislado y Teammate Inbox
align on
```

Para la guía completa (passkeys, invitación a compañeros, configuración de MCP y uso diario), consulta [docs/user/getting-started.md](../user/getting-started.md). Para variables de entorno, retención, presupuestos de equipo, pruebas y autoalojamiento (`HOSTED=1`), consulta [docs/OPERATIONS.md](../OPERATIONS.md).

---

## El CLI de un vistazo

Comandos principales para coordinación local, privacidad, presupuestos y flujos entre compañeros (el prefijo `align v3 <subcommand>` sigue disponible como alias de compatibilidad):

| Comando | Qué hace |
| --- | --- |
| `align on` | Configura la aprobación con macOS Touch ID (`/app/approval-key`), la clave del proveedor, la imagen de sandbox aislado y Teammate Inbox |
| `align sent` | Lista cada payload enviado fuera de tu equipo (`align sent --show <sha256>` muestra los bytes exactos) |
| `align undo` | Revierte la edición de sandbox más reciente aplicada en el repositorio actual |
| `align inbox` | Muestra revisiones de código y solicitudes de edición entrantes y salientes entre compañeros (espejo de `/app/inbox`) |
| `align approve <id>` | Aprueba una solicitud de un compañero (ver también `align decline`, `align withdraw`) |
| `align drafts <person> on` | Aterriza las solicitudes de edición entrantes de un compañero en una rama de borrador nueva sin tocar tus archivos de trabajo |
| `align permissions` | Lista o revoca permisos guardados para un repositorio o compañero |
| `align limit <dollars>` | Define tu límite de gasto diario en USD |
| `align budget` | Inspecciona el presupuesto mensual UTC del equipo en tu carpeta (`align budget request` envía una solicitud de aprobación) |
| `align data-sharing` | Revisa y controla qué metadatos, `--signals`, hallazgos derivados o extractos pueden salir de tu máquina |

Consulta [packages/align-agent/README.md](../../packages/align-agent/README.md) para la referencia completa del CLI, los comandos en línea `::align` dentro de sesiones y la supervisión local opcional (`align supervise`).

---

## Diseñado para la confianza, no para el hype

**Privacidad de sesiones por defecto.** El tráfico hacia los proveedores nunca pasa por Align. Las sesiones permanecen privadas en tu máquina hasta que compartes una explícitamente (`align share` o `::align share`). Al compartir se envían solo metadatos por defecto; las rutas relativas al repositorio y etiquetas requieren `--signals`, los hallazgos derivados de límites permanecen desactivados por defecto (y solo en local en modo autoalojado), y los extractos deliberados requieren opt-in independiente y confirmación explícita del pasaje, audiencia, propósito y caducidad. El contenido de las transcripciones permanece en sus archivos originales.

**Lo que Align todavía no hace:**

- **No verifica evidencias ni resultados.** Los enlaces de evidencia se etiquetan según quién los añadió (`self-reported` o `agent-reported`) y nunca se validan automáticamente. Align registra lecturas de objetivos y acuses de entrega, no si el trabajo de un agente cumplió el objetivo.
- **Las actualizaciones y pausas de objetivos solo llegan a sesiones conectadas por el CLI `align`.** Las actualizaciones, solicitudes, detenciones y bloqueos llegan a sesiones de Claude Code y Codex que ejecutan hooks del CLI. Una app de IA conectada únicamente por MCP puede leer objetivos, pero Align no puede detenerla.
- **No sabe sobre qué versión del objetivo actuó una app MCP.** Home y Apps muestran cuándo se conectó por última vez una app y cuándo leyó objetivos por última vez, no cómo los utilizó.
- **Los registros de decisión de objetivos no están firmados criptográficamente.** Los registros de decisión del workspace residen en la base de datos de Align sin firmas externas (independientes de las firmas de confirmación con macOS Touch ID usadas para transferencias locales y aprobaciones del Teammate Inbox).
- **Ningún equipo externo ha completado todavía una evaluación independiente.** Align es un prototipo activo que aún no se ha desplegado para equipos externos.

---

## Documentación y arquitectura

| Tema | Referencia |
| --- | --- |
| Guía inicial y flujo diario | [Primeros pasos](../user/getting-started.md) · [Guía del proyecto](../README.md) |
| CLI, hooks, sandbox y supervisión | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Contrato de protocolo (Wire)](../v2/WIRE.md) |
| Configuración, presupuestos, administración y pruebas | [Operaciones y configuración](../OPERATIONS.md) |
| Autoalojamiento y despliegue en Docker / Fly.io | [Guía de hosting](../HOSTING.md) · [Política de retención](../RETENTION.md) |
| Conexión de apps de IA vía OAuth MCP | [Configuración de MCP](../MCP.md) |
| Especificaciones de comportamiento | [`specs/align/spec.md`](../../specs/align/spec.md) · [Experimento de asignación](../ALLOCATION_EXPERIMENT.md) |
| Seguridad, privacidad y reporte de vulnerabilidades | [Resumen de seguridad](../trust/security-overview.md) · [Política de privacidad](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Contribuciones y traducciones | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Código de conducta](../../CODE_OF_CONDUCT.md) |

---

## Comunidad y contribuciones

Si Align te ayuda a mantener tus agentes de código en curso, dale estrella al repositorio, abre un [issue](https://github.com/liminalworksinc/align/issues) para reportar errores o fricciones en tu flujo, o envía un [pull request](https://github.com/liminalworksinc/align/pulls). Las contribuciones de código, documentación y traducciones del README en `docs/i18n/` son bienvenidas; revisa [CONTRIBUTING.md](../../CONTRIBUTING.md) para empezar y [SECURITY.md](../../SECURITY.md) para divulgación responsable.

<p align="center">
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Historial de estrellas de Align" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Publicado bajo la <a href="../../LICENSE">Licencia MIT</a>.<br>
  Desarrollado por <strong>Sean Nejad</strong> y <strong>Shruti Rajagopal Nejad</strong> en Liminal.
</p>
