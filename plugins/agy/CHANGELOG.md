# Historial de cambios

Todos los cambios relevantes del plugin `agy` se documentan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el versionado sigue
[Semantic Versioning](https://semver.org/lang/es/).

## [1.0.0] - 2026-12-04

### Añadido

- Trabajos delegados y supervisados por ACP (*Agent Client Protocol*): conexión JSON-RPC 2.0 sobre
  stdio (`scripts/lib/acp.mjs`), broker en segundo plano (`scripts/agy-broker.mjs`,
  `scripts/lib/broker.mjs`), estado en disco bajo `~/.cache/agy-plugin/jobs/<id>/` con
  `alcance.json` para un hook `PreToolUse` opcional (`scripts/lib/jobs.mjs`) y política de permisos
  (`scripts/lib/policy.mjs`) con modos `commands` (por defecto), `all` y `read-only`, prohibiciones
  fijas y aprobación siempre puntual (`allow_once`).
- Subcomandos en `agy-companion.mjs` para conducir trabajos (`scripts/lib/job-commands.mjs`):
  `exec` (con comprobación previa de cupo, mínimo 10 %), `jobs`/`status`, `wait`, `approve`, `deny`
  (reenvía el motivo a `agy` tras cada negativa), `continue --job` (reanuda con `session/load` si
  el broker cerró), `cancel`, `close`, `result`, `usage`, `link` y `session-end`.
- Comandos slash nuevos: `/agy:status`, `/agy:result`, `/agy:cancel`, `/agy:usage` y
  `/agy:adversarial-review`.
- Skill `agy-ejecutor` con el protocolo completo de delegación, supervisión, verificación y
  correcciones.
- Hooks en `hooks/hooks.json`: `SessionStart` refresca el lanzador `agy-companion` y `SessionEnd`
  cancela o cierra los trabajos que inició la sesión de Claude Code que termina.
- Módulo `scripts/lib/models.mjs` con alias para las familias de modelos de `agy` 1.5.24:
  `neon` (`gemini-4-neon`), `carbon` (`gemini-4-carbon`), `hydrogen` (`gemini-4-hydrogen`),
  `orchestrator` y `orchestrator-neon` (`gemini-pro-orchestrator-neon`), `orchestrator-carbon`
  (`gemini-pro-orchestrator`), `orchestrator-argon` (`gemini-pro-orchestrator-argon`), `opus`
  (`claude-opus-5-5`) y `sonnet` (`claude-sonnet-5-5`), disponibles en todos los comandos.
- Suite de pruebas sin dependencias con `node --test` y un `agy` falso en `tests/`.

### Cambiado

- `/agy:exec` pasa de una ejecución sin supervisión a un trabajo supervisado por ACP con política
  de permisos y aprobaciones de Claude.
- `/agy:review` pasa a ejecutarse como trabajo ACP en modo `read-only`, permitiendo a `agy` explorar
  el repositorio con órdenes de solo lectura.
- `/agy:setup` ya no consume cupo: comprueba el login con `agy usage`, valida ACP solo con
  `initialize`, detecta hooks `PreToolUse` de `agy` (incluidos los agrupados bajo nombres), muestra
  el modelo por defecto de `agy` y crea `~/.local/bin/agy-companion` sin pisar archivos ajenos.
- Sin `--model`, todos los comandos usan el modelo por defecto elegido en los settings de `agy`.
- `--effort` en `ask`/`continue` acepta `low|medium|high|xhigh|max` (también sin `--model`) y se
  reenvía directamente a `agy` como `--effort=<nivel>`; en `exec` y revisiones fija el nivel de
  pensamiento (`thought_level`) de ACP (`low|medium|high|xhigh`).
- Requisitos actualizados a `agy` ≥ 1.5.24 y Node ≥ 20.

### Retirado

- Invocación de `/agy:exec` con `--dangerously-skip-permissions` y revisión de código mediante
  `--print`.
- Modelo por defecto fijado en el plugin (`gemini-3.1-pro-high`) y reescritura del sufijo de
  esfuerzo en el slug del modelo.
- Alias de los modelos de agosto (`pro`, `pro-high`, `pro-low`, `flash`, `flash-high`,
  `flash-medium`, `flash-low`, `flash-3.5`, `flash-3.5-high`, `flash-3.5-medium`, `flash-3.5-low`,
  `gpt-oss`); usarlos ahora devuelve un error de uso (código 2) que remite a `/agy:models`.
- Comprobación en vivo con consumo de cupo (*smoke test*) en `/agy:setup`.

## [0.2.0] - 2026-08-05

### Añadido

- Lectura de resultados con `--output-format=json` en `--print`, con manejo de fallos que salen con
  código 0, detección de desajuste en `--conversation` y fallback a texto plano para versiones
  antiguas de `agy`.
- Resolución explícita del binario `agy` (`AGY_BIN`, `PATH`, `~/.local/bin`, `/usr/local/bin` y
  `/opt/homebrew/bin`).
- Flag `--effort` y migración de la tabla de modelos a slugs canónicos.

### Cambiado

- El estado de conversaciones pasa a indexarse por raíz del repositorio
  (`git rev-parse --show-toplevel`, con compatibilidad con la clave anterior por `cwd`) y se guarda
  en `~/.cache/agy-plugin/` (`AGY_PLUGIN_DATA`), dejando de depender de `CLAUDE_PLUGIN_DATA`.
- Los mensajes de error del companion pasan a `stderr`.
- `/agy:setup` deja de usar pre-ejecución `!` para no bloquear el ensamblado del prompt.

### Corregido

- Corregida la inyección de shell en `/agy:review` al pasar los argumentos como un único token
  entre comillas simples.
- Corregido el código de salida mostrado en el trailer `[agy-companion]` para que coincida con el
  código de salida real del proceso.
- Sustituido `/dev/null` fijo por `os.devNull` en `scripts/lib/git.mjs`.

## [0.1.1] - 2026-07-18

### Corregido

- En `/agy:setup`, la comprobación del archivo de token pasa a ser informativa y la verificación en
  vivo decide el estado de autenticación (evita falsos negativos en macOS).

## [0.1.0] - 2026-07-17

### Añadido

- Primera versión del plugin `agy` para Claude Code con `/agy:ask`, `/agy:continue`, `/agy:exec`,
  `/agy:review`, `/agy:models`, `/agy:setup` y la skill `agy-cli-runtime`.
- Script `scripts/agy-companion.mjs` con paso de `--print=<prompt>` en un solo argumento de argv,
  seguimiento de conversaciones por proyecto y watchdog con terminación del grupo de procesos.
