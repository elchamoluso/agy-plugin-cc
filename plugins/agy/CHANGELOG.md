# Historial de cambios

Todos los cambios relevantes del plugin `agy` se documentan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el versionado sigue
[Semantic Versioning](https://semver.org/lang/es/).

## [1.2.0] - 2026-12-05

Arreglos de la segunda revisión adversarial de `agy` (sobre la 1.1.0), que mostró que una lista de
opciones peligrosas siempre deja huecos. Cada arreglo tiene su prueba, y las órdenes de la revisión
están en las pruebas.

### Seguridad

- **Lista blanca en lugar de lista negra.** Una orden solo pasa sola si su herramienta está en una
  lista cerrada y cada opción está en la suya, escrita entera y con su valor comprobado (lo
  detalla el README). Ya no pasan solas `rg`, `find`, `fd`, `jq`, `tree`, `file`, `test`,
  `printf`, `xxd`, `node --version`, `git -C`, `git config`, ni nada con envoltorios (`env`,
  `timeout`, `time`, `command`, `bash -c`), asignaciones, comodines, llaves, `~usuario` o `$"…"`.
  `agy` lee y busca con sus propias herramientas.
- El analizador de la shell marca los comodines y las llaves de cada orden, trata `$"…"` como opaco
  y lee entero el cuerpo de un heredoc sin comillas: un `$(…)` de varias líneas se revisa para las
  prohibiciones, y cualquier variable lo hace opaco (`$API_KEY` ya no se imprime solo).
- `command -v` solo cuenta con las opciones propias de `command`; `bash -c --` y `bash -c -e`
  encuentran el guion; `timeout .5` o `1m` ya no esconden la orden; los envoltorios se desenvuelven
  hasta 64 veces.
- `~/secrets`: con una ruta pegada a una opción (`-f$HOME/secrets/x`), tras un enlace y un comodín
  (`s/*`), con rangos de llaves (`{r..t}`) o más de 16 opciones, con comodines que lo contienen
  (`/home/*`), tras un `cd` en una subshell, una rama o una tubería (la carpeta de una orden es un
  conjunto de posibles), y en `git grep --no-index` o `--untracked`.
- `git diff`, `git show`, `git log` con diferencias y `git blame` solo pasan solos con
  `--no-ext-diff --no-textconv` (hallazgo del codex review): sin ellas, git puede lanzar un diff
  externo o un filtro `textconv` de su configuración, y un `.gitattributes` del proyecto los activa.
- Tercera revisión (codex review, sobre `64185d7`): las opciones de git se leen una vez, como lo
  hace git, y `--no-ext-diff`/`--no-textconv` solo cuentan si son opciones de verdad
  (`git log -S --no-textconv -p --no-ext-diff` ya no pasa solo: `-S` se come la opción como
  valor). `--pretty=`/`--format=` solo con los formatos de git o una cadena con `%`: un nombre de
  la configuración puede esconder un `%G`.
- El broker arranca `agy` con git apagado por el entorno (`scripts/lib/git-env.mjs`, hallazgos
  del codex review): sin hook de `core.fsmonitor`, sin paginador, sin gpg por
  `log.showSignature` o `format.pretty`, y `git status` sin reescribir el índice
  (`GIT_OPTIONAL_LOCKS=0`). En `read-only`, además, sin hooks (`git diff` refresca el índice y
  lanzaría `post-index-change`) y sin los filtros que activa el `.gitattributes` del proyecto
  (`GIT_ATTR_SOURCE` con el árbol vacío, el de sha1 o el de sha256). Probado con git de verdad y
  con `agy`: las trampas dejan marca sin el entorno y ninguna con él.
- Cuarta revisión (codex review, sobre `9e8229b`): en `read-only`, `git status`, `git diff`,
  `git blame` y `git ls-files -m` ya no pasan solos. Leen el árbol de trabajo, y ahí corren los
  filtros `clean` de los atributos, también los de `.git/info/attributes` o `core.attributesFile`,
  que `GIT_ATTR_SOURCE` no tapa (y que git anterior a 2.40 ignora). Las revisiones ya traen el
  diff; `git log` y `git show` siguen.
- Las opciones largas de los envoltorios (`env`, `sudo`, `timeout`, `time`, `nice`, `stdbuf`,
  `xargs`) se leen por su prefijo único, como `getopt_long`: `env --split-s='git push'`,
  `env --uns X git push` o `xargs --arg lista git push` se niegan. `xargs --eof`, `--replace` y
  `--max-lines` ya no se comen la palabra siguiente (su valor va pegado).
- `.git/info` (attributes, exclude) se protege como `.git/config` y `.git/hooks`.
- `env -` ya no esconde la orden a las prohibiciones (`env - git push` se niega).
- `gh api -XPOST` (método pegado) se niega como `-X POST`.
- Las actualizaciones de una llamada de `agy` ya no borran lo que anunció: `rawInput` se fusiona
  campo a campo y se guardan todas las rutas. Si la orden cambia entre el anuncio y la petición,
  decide Claude.
- `realPath` vuelve a resolver los enlaces tras un `..` que sale de una carpeta inexistente.
- El texto de `agy` pierde también los controles C1 y las marcas BiDi, y U+2028, U+2029 y NEL
  cuentan como saltos de línea. El modelo aplicado y la sesión pasan por el mismo saneado.

### Corregido

- `cancel`, la parada de una revisión y `SessionEnd` mandan un solo aviso al broker (la señal, o el
  archivo de control si la señal no llega). Antes eran dos, el broker los tomaba por un segundo
  cancel y mataba a `agy` sin darle los 10 s de gracia. El broker toma además por uno solo dos
  cancel que llegan en menos de 2 s.
- `continue` sale con 1 si el broker nuevo no toma el mensaje, y deja de esperar en cuanto ese
  broker termina.
- El candado del broker se crea entero (nunca se ve vacío) y un candado huérfano se recupera bajo un
  segundo candado: dos brokers que lo recuperan a la vez ya no pueden quedarse los dos.

### Cambiado

- Los avisos a `agy` le piden leer y buscar con sus herramientas, no con órdenes.

## [1.1.0] - 2026-12-05

Arreglos de la revisión de `agy` sobre la 1.0.0 (P0 y P1, y las P2 baratas), cada uno con su prueba.

### Seguridad

- La política solo aprueba sola una orden que puede ver entera. El analizador de la shell entiende
  las comillas `$'…'`, los heredocs sin comillas (que ejecutan `$(…)`), `>&archivo`, `/dev/fd/..` y
  las comillas sin cerrar; mira dentro de `$(…)`, backticks, `eval`, `env -S`, `npx -c`, `sudo` y
  `xargs` para las prohibiciones.
- Ya no pasan por «solo lectura»: `sed` con `e`, `w`, `r` o `-f`; `git` con `-c`, `--config-env`,
  `--exec-path`, `--output`, `--ext-diff`, `grep -O` o `remote show` sin `-n`; `fd -x/-X`;
  `rg --pre`; `ag --pager`; `uniq`/`xxd` con salida; `tree -o/-R`; `sort --compress-program/-T`;
  rutas relativas (`./ls`); asignaciones que cambian la conducta (`PATH=`, `LD_PRELOAD=`,
  `GIT_EXTERNAL_DIFF=`, `BASH_ENV=`); `npx`/`bunx`/`pnpm dlx`; opciones de `bash` antes de `-c`
  (`--rcfile`, `-i`) o un script delante; `--version` de cualquier ejecutable; variables.
- `realPath` resuelve los enlaces simbólicos componente a componente (un enlace colgante cuenta como
  su destino, y `enlace/..` sube desde el destino).
- `~/secrets` se protege también tras `cd`, `..`, `./`, comodines, llaves, enlaces, la carpeta de la
  orden (`Cwd`) y las búsquedas recursivas en carpetas que lo contienen. Las rutas de las
  herramientas se buscan a cualquier profundidad y en más claves (`SearchDirectory`, `Cwd`…), y
  `file://` se decodifica.
- Se niega editar la configuración y los hooks de git (`.git/config`, `.git/hooks`): convertirían
  un `git status` aprobado en cualquier programa.
- Una petición `execute` sin la orden ya no se juzga por su título: va a Claude.
- El texto de `agy` llega a Claude como datos: sin secuencias de escape, una línea por campo, las
  órdenes de varias líneas sangradas, y el informe y las revisiones entre marcas con una etiqueta
  aleatoria que `agy` no conoce.
- `approve` exige los números revisados (`approve <id> 1 2`): ya no hay `all`.

### Corregido

- `cancel`, el límite de tiempo y `SessionEnd` paran también un `agy` colgado al arrancar; un
  segundo `cancel` no espera la gracia de 10 s; `close` responde la petición pendiente.
- Ninguna petición se queda abierta: al cancelar, cerrar o arrancar tras un broker muerto se
  responden, y `status`/`wait` solo las muestran mientras el trabajo corre.
- La primera respuesta gana entre Claude y el tiempo de espera del broker.
- Un solo broker por trabajo (`broker.lock`); `continue --job` comprueba que el broker lee el
  mensaje, lo relanza si se estaba cerrando y descarta un `control.json` viejo.
- La petición de permiso se juzga con lo que dijo antes la notificación `tool_call`.
- Parar `/agy:review` para su trabajo y `agy`; `cancel` y `SessionEnd` terminan un `agy` huérfano;
  al cerrar se terminan también los procesos que `agy` dejó en su grupo; `/agy:setup` no deja un
  `agy acp` vivo.
- `/agy:cancel` cierra un trabajo en pausa; `followUps` vuelve a cero en cada mensaje de Claude; el
  nivel de pensamiento se aplica tras cambiar de modelo; un mensaje ACP `null` no tumba el broker;
  `usage --check` y `--effort` se validan antes de arrancar; `exec` sale con 1 si el broker se
  pierde; el enlace `agy-companion` se escribe de forma atómica, nunca a través de un enlace
  simbólico, y con la ruta entre comillas simples.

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
