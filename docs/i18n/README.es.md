<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Mantén a cada agente de código alineado con el plan aprobado" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Mantén a cada agente de código alineado con el plan aprobado.</strong><br>
  Inspecciona el trabajo de los agentes, coordínalo con los objetivos aprobados y decide cuándo activar controles autorizados por personas.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Estado de CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Estrellas en GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocolo: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID y Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <b>Español</b> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Empieza con tu flujo de trabajo</a> · <a href="#see-it-in-action">Ver en acción</a> · <a href="#quick-start">Inicio rápido</a> · <a href="#how-it-works">Cómo funciona</a> · <a href="#why-align">Por qué Align</a> · <a href="../../packages/align-agent/README.md">CLI y comandos</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operaciones y autoalojamiento</a> · <a href="../../SECURITY.md">Seguridad y confianza</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Empieza con tu flujo de trabajo

¿Ya tienes agentes, reglas, memoria o un harness propio? No necesitas sustituirlos para evaluar Align. Empieza con datos sintéticos y comprueba qué evidencia adicional aporta.

- Observar: informes locales de ejecución, historial de herramientas, cambios de instrucciones, colisiones y estimaciones de gasto según la cobertura del adaptador. [Evaluar un harness existente](../user/evaluate-existing-harness.md).
- Coordinar: objetivos versionados, decisiones, publicación de cambios, acuses de entrega y uso compartido explícito. [Inicio rápido](#quick-start).
- Controlar (opcional): pausas de objetivos compatibles, orientación, guardrails, revisiones autorizadas y ediciones en sandbox. [CLI](../../packages/align-agent/README.md).

Esta página describe el código fuente. Una CLI publicada puede ir por detrás de main incluso con el mismo número de versión. Comprueba el commit de la publicación. La README en inglés y la documentación de esa revisión son la referencia completa. [Versiones publicadas de la CLI](https://github.com/liminalworksinc/align/releases) · [Referencia en inglés](../../README.md).

---

<a id="see-it-in-action"></a>
## Ver en acción

**Página pública y vista previa interactiva del ciclo de control de Northstar (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Página pública de Align y vista previa interactiva del ciclo de control de Northstar" width="100%">
  </picture>
</p>

**Teammate Inbox colaborativo (`/app/inbox`) con la navegación diaria de 4 secciones del workspace:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Teammate Inbox de Align y navegación diaria de 4 secciones del workspace" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## ¿Por qué Align?

Los agentes producen trabajo mientras los planes cambian. Align ayuda a relacionar decisiones humanas, ejecución observada y evidencia. Un acuse de entrega no demuestra que se haya seguido el plan.

---

## Capacidades en este código fuente

- Adaptadores para Claude Code, Codex, Antigravity, Cursor, Gemini CLI y OpenCode; varían los eventos, la medición y los controles compatibles. Un hook que falla o se omite puede limitar la cobertura. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Objetivos y propuestas: los miembros habilitados proponen cambios, los aprobadores deciden y la aprobación no equivale al lanzamiento. OAuth MCP lee objetivos autorizados y puede adjuntar enlaces de evidencia con opt-in; no puede aprobar objetivos ni detener clientes conectados solo mediante MCP. [MCP](../MCP.md).
- Supervisión local: informes, registro de ejecución, procedencia de instrucciones y señales de atención en el ledger local. No es estrictamente de solo lectura; algunas herramientas cambian asignaciones de proyectos. Steering, guardrails, wake, proxy y OTLP son opcionales. [Evaluar un harness existente](../user/evaluate-existing-harness.md).
- Revisiones BYOK opcionales, ediciones de parches en worktrees sin Docker o ejecución en contenedor activada expresamente. Las transferencias compatibles requieren autorización o un permiso guardado aplicable. Touch ID utiliza Secure Enclave; las claves de software Linux/SSH requieren opt-in explícito en el código actual. WebAuthn es para iniciar sesión en el navegador. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox y enlaces de traspaso: la invitación por sí sola no sube el contenido fuente; el destinatario, resumen redactado y metadatos llegan al servidor del workspace. Las vistas de gasto ofrecen estimaciones y presupuestos con cobertura variable. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Cómo funciona

Las personas definen y aprueban un plan y publican los cambios. Los hooks compatibles usan estado local y pueden sincronizar en segundo plano. Los controles activos se habilitan aparte; los acuses no prueban los resultados.

[Capacidades y límites completos](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Inicio rápido

Requiere Node.js 24 o posterior. Elige una vía; instalar dependencias y compilar puede llevar tiempo.

### A. Aplicación web local y CLI compilada desde el código (macOS / Linux)

Revisa el script y la vista previa antes de ejecutarlo. La instalación completa clona el repositorio en ~/.align-app de forma predeterminada y compila la CLI. Usa un commit revisado para una evaluación reproducible.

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

La aplicación escucha en 127.0.0.1:3100 de forma predeterminada. Abre el enlace de inicio de sesión de un solo uso y prueba el workspace Northstar antes de conectar agentes reales. Mantén el código privado.

### B. Solo CLI (servidor existente o supervisión local)

Elige una sola de estas dos opciones. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

O usa el script revisado de A (macOS / Linux), con las sumas de comprobación de la publicación fijada:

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

Estas instalaciones no crean la aplicación web ni su checkout. Comprueba la revisión publicada; doctor puede indicar que faltan opciones de configuración.

### Conectar un harness cuando sea necesario

Para el servidor local de A, especifica su dirección. Sin ella, login puede elegir un servidor alojado o guardado. Revisa los cambios de hooks antes de instalar solo el adaptador deseado. Empieza en una cuenta aislada.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

No necesitas vincular un workspace ni ejecutar align on para observar localmente por primera vez. Sigue la guía de evaluación, sin registrar MCP ni activar controles. Habilita BYOK y otros controles solo tras revisar los flujos de datos. [Evaluar un harness existente](../user/evaluate-existing-harness.md).

---

## El CLI de un vistazo

Comandos seleccionados; consulta la referencia CLI para todas las opciones.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Evaluar un harness existente](../user/evaluate-existing-harness.md)

---

## Diseñado para la confianza, no para el hype

Compartir un workspace envía metadatos de forma predeterminada; las señales, hallazgos y extractos adicionales requieren los opt-ins correspondientes. La supervisión puede guardar prompts, argumentos de herramientas y resultados en un ledger local separado (~/.align-local). Los eventos brutos tienen plazos predeterminados de 7/14/30 días; los agregados y registros seleccionados se conservan más tiempo. Desinstalar no borra el ledger ni las transcripciones originales.

Las conexiones a proveedores, el proxy local/OTLP opcional y las llamadas a modelos de decisión tienen flujos distintos. Revisa destinos y configuración; no presupongas ausencia de tráfico de red.

Align no verifica independientemente enlaces de evidencia ni resultados, no demuestra razonamiento arquitectónico ni detecta automáticamente todas las correcciones recurrentes. Los registros de decisión del workspace no llevan firmas criptográficas. Un cliente conectado solo por MCP no puede ser detenido. La auditoría de ejecuciones históricas y las recomendaciones generales son experimentales. Ningún equipo externo ha completado una evaluación independiente.

[Datos y limpieza](../user/evaluate-existing-harness.md#data-and-cleanup) · [Seguridad y retención](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
  Publicado bajo la <a href="../../LICENSE">Licencia MIT</a>.<br>
  Desarrollado por <strong>Sean Nejad</strong> y <strong>Shruti Rajagopal Nejad</strong> en Liminal.
</p>
