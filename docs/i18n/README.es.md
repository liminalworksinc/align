<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantén a cada agente de código alineado con el plan aprobado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantén a cada agente de código alineado con el plan aprobado.</strong><br>
  Cambia el plan una sola vez. Align lo entrega a las sesiones de Claude Code, Codex, Cursor, Gemini CLI y Antigravity que tu equipo comparte, y puede detener a un agente antes de su siguiente edición.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Estado de CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrellas en GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <b>Español</b> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Inicio rápido</a> · <a href="#why-align">Por qué Align</a> · <a href="#how-it-works">Cómo funciona</a> · <a href="#what-align-does-not-do-yet">Límites</a> · <a href="../user/getting-started.md">Documentación</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Se aprueba un cambio de plan, se lanza a una sesión activa de Claude Code y después el objetivo se pone en pausa, lo que bloquea la siguiente edición del agente. Luego, la edición de un compañero llega a una rama de borrador." width="100%">
</p>

<p align="center"><sub>La vista previa interactiva, con datos de ejemplo: aprueba un cambio de plan, lánzalo a una sesión activa y pausa el objetivo. La siguiente edición del agente se deniega.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Pruébalo primero con tus propias sesiones

`align audit` lee los registros de Claude Code y Codex que ya están en tu equipo y muestra qué instrucciones repites. No necesita cuenta, servidor ni clave de API. No envía nada y no escribe nada.

```sh
# macOS con Homebrew
brew install liminalworksinc/tap/align

# o macOS / Linux con Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Parte de la salida, de cinco sesiones inventadas:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

Busca patrones en lo que escribiste, así que toma los recuentos como una pista para mirar, no como una medición. [Cómo funciona la auditoría](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## ¿Por qué Align?

Si tú le repites las cosas a un agente, un equipo se las repite a todos. Los planes cambian en Slack o en un documento, y las sesiones que ya están en marcha siguen construyendo el plan anterior.

| Sin Align | Con Align |
| --- | --- |
| **Los agentes se desvían.** Las sesiones activas siguen trabajando con la especificación de ayer. | Los objetivos tienen versiones, responsables y límites. Cuando un aprobador lanza una versión nueva, las sesiones compartidas con ese objetivo la reciben en su siguiente mensaje (en Cursor, tras la siguiente llamada a herramienta). |
| **Detener a un agente exige encontrar su terminal.** | Pausa un objetivo o detén una sesión compartida desde la app web. Cuando el equipo del agente se ha sincronizado, el hook local bloquea su siguiente llamada a herramienta. |
| **Las ediciones de los agentes son difíciles de rastrear y deshacer.** | Las ediciones en sandbox necesitan tu aprobación, dejan un recibo de lo que se envió exactamente y se revierten con `align undo`. |
| **Los compañeros pegan diffs en el chat.** | Envía una solicitud de revisión o edición a la bandeja de un compañero. Las ediciones entrantes pueden llegar a una rama de borrador, lejos de sus archivos de trabajo. |
| **El gasto en tokens aparece en la factura.** | Consulta el uso por objetivo, estimado a precio de lista, y fija presupuestos mensuales de equipo con avisos al 80% y al 100%. |

<a id="quick-start"></a>
## Inicio rápido

Requiere **Node.js 24 o superior** y git. Todo se ejecuta en tu equipo y no necesita ninguna cuenta externa. La primera ejecución descarga paquetes y tarda unos minutos. El instalador obtiene la última versión publicada, verificada por el id de su commit; si lo ejecutas de nuevo, la actualiza.

**1. Instala el CLI y la app web.**

```sh
# macOS o Linux: el CLI align y la app web local, en ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# O en macOS: el CLI desde Homebrew y después solo la app web
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

Si ya instalaste el CLI [más arriba](#try-it-on-your-own-sessions-first), ejecuta solo la línea con `--app-only`: añade la app web. Si tu shell no encuentra `align` tras instalar con curl, añade `~/.local/bin` a tu `PATH`.

**2. Inicia la app web.**

```sh
cd ~/.align-app
npm run quickstart    # instala dependencias, inicia Align y abre el enlace de inicio de sesión prellenado
```

En el primer arranque, Align sirve la vista previa pública interactiva en `/` (sin inicio de sesión), crea una cuenta **Local owner** (`owner@align.localhost`) e imprime un enlace de inicio de sesión de un solo uso en la terminal (también guardado en `data/v2/sign-in.txt`). Ábrelo para crear un workspace o explorar el workspace de ejemplo **Northstar** incluido. Deja la app en marcha.

**3. Conecta tus agentes de código en una segunda terminal.**

```sh
align login --server http://127.0.0.1:3100   # aprueba el código en /app/device
align install                                # instala hooks para los harnesses detectados (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Comparte las sesiones nuevas de una carpeta con un objetivo.** Solo las sesiones compartidas reciben actualizaciones del plan, pausas y detenciones. Los nombres de aquí son del workspace de ejemplo; usa los tuyos.

```sh
cd ~/your-project
align goals                                  # los objetivos que puedes elegir
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # muestra lo que se enviará
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # lo activa
```

Ahora inicia una sesión nueva de Claude Code o Codex en esa carpeta: empieza con el objetivo, sus medidas y sus límites. En Codex, abre antes `/hooks` y confía en los hooks de Align. Para compartir solo la sesión en la que estás, escribe `::align share` en ella. `align unshare --dir` elimina la regla de la carpeta.

Para ver todos los agentes de este equipo y lo que necesitan de ti, ejecuta `align open` (en versiones posteriores a la 0.5.0): abre **Mission Control** en tu navegador e inicia el servicio en segundo plano de Align si no está en marcha. Si lo ha iniciado, omite `align supervise up` en el paso 5.

**5. Opcional: activa las revisiones, las ediciones en sandbox y las solicitudes de compañeros.**

```sh
align on --provider anthropic                # u openai (por defecto), u openai-compatible con --base-url y --model
                                             # en Linux, añade --allow-software-key
align supervise install
align supervise up                           # el servicio que usan esas revisiones y la bandeja; déjalo en marcha
```

Detén el servicio con Ctrl+C o, en versiones posteriores a la 0.5.0, con `align supervise stop` desde cualquier terminal.

Para la guía completa (passkeys, invitación a compañeros, configuración de MCP y uso diario), consulta [docs/user/getting-started.md](../user/getting-started.md). Para variables de entorno, retención, presupuestos de equipo, pruebas y autoalojamiento (`HOSTED=1`), consulta [docs/OPERATIONS.md](../OPERATIONS.md).

<a id="how-it-works"></a>
## Cómo funciona

```mermaid
flowchart LR
    Team["Tu equipo"] -- "proponer y aprobar" --> Goals["Objetivos versionados"]
    Goals -- "lanzar, pausar, detener" --> CLI["CLI align y hooks<br/>en cada equipo"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "MCP de solo lectura" .-> Apps["Otras apps de IA"]
```

1. **Deciden las personas.** Cualquiera puede proponer un cambio a un objetivo. Solo sus aprobadores pueden aceptarlo. **Aprobar no es lanzar:** las sesiones compartidas siguen en la versión actual hasta que un aprobador lanza la nueva. El responsable de un objetivo también puede guardar una versión nueva directamente, sin propuesta, y sus sesiones la reciben en el siguiente turno.
2. **Entregan los hooks locales.** Los hooks solo leen archivos locales, nunca la red, y tienen un plazo de 300 ms. Una sincronización breve en segundo plano trae las actualizaciones, y un prompt en una sesión compartida espera como máximo 1,5 segundos al plan más reciente. Las pausas y detenciones bloquean las llamadas a herramientas hasta que se levantan. Surten efecto cuando una sincronización las ha traído al equipo, así que una llamada justo antes todavía se ejecuta.
3. **Tú apruebas lo que sale de tu equipo.** Las revisiones, las ediciones en sandbox y las solicitudes a compañeros necesitan tu confirmación con Touch ID en macOS o con una clave local en Linux y SSH. Puedes guardar permisos para personas y repositorios de confianza.

**Tus prompts y el tráfico con los modelos nunca pasan por Align.** Las sesiones son privadas hasta que compartes una, y al compartir solo se envían metadatos por defecto. Next.js, el framework de la app web, envía informes de uso a su fabricante si no se desactivan: las versiones posteriores a la 0.5.0 los desactivan, y en la 0.5.0 y anteriores debes definir `NEXT_TELEMETRY_DISABLED=1`. Consulta el [resumen de seguridad](../trust/security-overview.md) y la [política de privacidad](../trust/privacy-policy.md).

<a id="what-align-does-not-do-yet"></a>
## Lo que Align todavía no hace

- **No comprueba el trabajo.** Align registra qué objetivos se entregaron y leyeron, no si el agente los cumplió. Los enlaces de evidencia indican quién los añadió y no se verifican.
- **Solo puede actualizar o detener sesiones que compartes con el CLI `align`.** Una app de IA conectada solo por MCP puede leer objetivos, pero Align no puede detenerla ni saber con qué versión actuó.
- **La cobertura varía según el agente.** Por ejemplo, el `WebSearch` alojado de Codex se salta el hook. Cursor no muestra las solicitudes de compañeros y su uso de tokens no se puede medir localmente. Consulta [qué admite cada agente](../../packages/align-agent/README.md#coding-apps).
- **Los límites de los objetivos y las reglas de bloqueo no son una barrera de seguridad.** Los límites de un objetivo llegan al agente como contexto y no bloquean nada. Las reglas de bloqueo locales que puedes añadir leen el comando que escribió el agente, no lo que hace después un script, un alias u otro programa. Para una rama a la que no se deba hacer push, usa la protección de ramas de tu servicio de Git.
- **Los registros de decisión de objetivos no están firmados criptográficamente.** Se guardan en la base de datos de Align. Son independientes de las firmas locales con las que se aprueban las transferencias.
- **Ningún equipo externo lo ha evaluado todavía de forma independiente.** Consulta la [hoja de ruta](../roadmap/active-work.md).

## El CLI de un vistazo

<details>
<summary>Comandos habituales</summary>

| Comando | Qué hace |
| --- | --- |
| `align status` | Resumen unificado de solo lectura con workspaces vinculados, hooks activos, revisiones, Teammate Inbox y servicio local (compatible con `--json`) |
| `align doctor` | Verifica almacenes de estado locales, sondas de hooks de harnesses, estado de la clave de aprobación y conectividad opcional en línea (`--fix`, `--online`) |
| `align audit` | Lee tus sesiones de código recientes en este equipo y muestra lo que repites y dónde pudiste corregir al agente, con un cambio para probar (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` compara los días anteriores y posteriores a un cambio que hiciste. No se envía ni se escribe nada |
| `align on` | Configura la aprobación multiplataforma (macOS Touch ID o Linux/SSH Ed25519 TTY), proveedor BYOK (Anthropic / OpenAI / local), sandbox sin Docker o en contenedor sellado y Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Crea un enlace de entrega para un compañero: una revisión por defecto, o `--change` o `--message` (`--files` elige qué incluir). Antes apruebas cada uno en la ventana de Align |
| `align sent` | Lista las revisiones, ediciones y solicitudes a compañeros enviadas fuera de tu equipo (`align sent --show <sha256>` imprime los bytes exactos; `align sent --share-card` genera una tarjeta de seguridad Markdown sin código lista para PR). Los datos de las sesiones compartidas no están en esta lista: `align sessions` muestra cuáles se comparten |
| `align undo` | Revierte la edición de sandbox más reciente aplicada en el repositorio actual |
| `align inbox` | Muestra revisiones de código y solicitudes de edición entrantes y salientes entre compañeros (espejo de `/app/inbox`) |
| `align approve [<id>]` | Responde a una solicitud de un compañero (`ho_...`) o, en versiones posteriores a la 0.5.0, firma en tu propia terminal una aprobación que una app de código espera en Linux o por SSH (`ap_...`); sin id, lista las que están en espera (ver también `align decline`, `align withdraw`) |
| `align drafts <person> on` | Aterriza las solicitudes de edición entrantes de un compañero en una rama de borrador nueva sin tocar tus archivos de trabajo |
| `align permissions` | Lista o revoca permisos guardados para un repositorio o compañero |
| `align limit <dollars>` | Define tu límite de gasto diario en USD |
| `align budget` | Inspecciona el presupuesto mensual UTC del equipo en tu carpeta (`align budget request` envía una solicitud de aprobación) |
| `align data-sharing` | Revisa y controla qué metadatos, `--signals`, hallazgos derivados o extractos pueden salir de tu máquina |

</details>

Ejecuta `align advanced` para ver comandos de más bajo nivel, o consulta la [referencia completa del CLI](../../packages/align-agent/README.md).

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

## Comunidad y contribuciones

Si Align te ayuda a mantener tus agentes de código en curso, dale estrella al repositorio, abre un [issue](https://github.com/liminalworksinc/align/issues) para reportar errores o fricciones en tu flujo, o envía un [pull request](https://github.com/liminalworksinc/align/pulls). Las contribuciones de código, documentación y traducciones del README en `docs/i18n/` son bienvenidas; revisa [CONTRIBUTING.md](../../CONTRIBUTING.md) para empezar y [SECURITY.md](../../SECURITY.md) para divulgación responsable.

<p align="center">
  Publicado bajo la <a href="../../LICENSE">Licencia MIT</a>.<br>
  Desarrollado por <strong>Sean Nejad</strong> y <strong>Shruti Rajagopal Nejad</strong> en Liminal.
</p>
