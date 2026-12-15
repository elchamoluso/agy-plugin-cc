# agy-plugin-cc — herramientas de Google para Claude Code

Un marketplace con diez plugins. `agy` puentea el Antigravity CLI de Google (modelos Gemini);
los otros nueve traen Google Workspace, las skills oficiales de Google y sus servidores MCP.

```
/plugin marketplace add elchamoluso/agy-plugin-cc
```

**Instala solo lo que uses.** Todos los costes de abajo están **medidos** con
`claude plugin details`, no estimados.

| Plugin | Qué trae | Coste siempre-activo |
|---|---|---|
| **agy** | `/agy:exec`, `/agy:review`, `/agy:adversarial-review`, `/agy:ask`, `/agy:status`, `/agy:result`, `/agy:usage` y 2 skills — trabajos supervisados por ACP, revisiones y consultas con tu suscripción Antigravity | ~820 tok |
| **google** | 44 skills de Workspace, `/google:doctor`, `/google:setup`, `/google:mcp` y el catálogo de 66 servidores | ~1,5k tok |
| **google-workspace-recipes** | 41 plantillas `recipe-*` y 10 playbooks `persona-*` | ~1,5k tok |

Las skills oficiales de Google, vendorizadas desde [`google/skills`](https://github.com/google/skills):

| Plugin | Skills | Coste |
|---|---:|---:|
| **google-cloud-skills** | 37 — redes, seguridad, almacenamiento, bases de datos, serverless, WAF | ~6,3k tok |
| **google-cloud-gke-skills** | 28 — todas las `gke-*`, juntas porque se citan entre sí | ~5,1k tok |
| **google-cloud-ai-skills** | 22 — Vertex AI, Agent Platform, API de Gemini | ~3,7k tok |
| **google-ads-skills** | 14 — Ads API, Data Manager, Mobile Ads, GA4 | ~2,2k tok |

Y los servidores MCP, repartidos por coste de esquema:

| Plugin | Qué trae | Coste |
|---|---|---|
| **google-cloud-mcp** | gcloud, Cloud Run, Resource Manager, Developer Knowledge | ~57 KB |
| **google-marketing-mcp** | Google Ads, Analytics (GA4), Search Console | pide credenciales al instalar |
| **google-data-mcp** | BigQuery + MCP Toolbox for Databases | ~133 KB |

```
/plugin install google@agy-marketplace
/google:doctor
```

**Por qué todo va repartido y no en un plugin único:** los endpoints remotos de Google sirven su
lista de herramientas **sin autenticar** — 316 herramientas y ~6,5 MB de esquema entre los 28
verificados, y Chronicle solo ya son 3,7 MB. Conectan "bien", cuestan contexto en cada sesión y
solo fallan al llamar una herramienta. Las skills de Google tienen el mismo problema por otra vía:
las 101 juntas son 17,3k tokens en cada sesión. Y Claude Code solo permite encender o apagar un
plugin entero.

Los detalles, el tercer nivel de granularidad (`/google:mcp add <id>`, por proyecto) y los plugins
de Google que **no** vendorizamos están en [`plugins/google/README.md`](plugins/google/README.md).

## agy

Puente entre Claude Code y el Antigravity CLI (`agy`) de Google, usando tu suscripción Antigravity
existente (OAuth, sin coste por token). Combina dos modos:

- **Trabajos delegados y revisiones por ACP** (`/agy:exec`, `/agy:review`, `/agy:adversarial-review`):
  Claude planifica y supervisa; `agy` ejecuta en segundo plano a través de un broker que habla ACP
  (*Agent Client Protocol*), responde a lo rutinario con una política fija y escala el resto a Claude.
- **Consultas puntuales con `--print`** (`/agy:ask`, `/agy:continue`): preguntas de una vez, sin
  acceso a archivos ni herramientas, con continuidad multi-turno por UUID.

### Requisitos

- Antigravity CLI (`agy`) **1.5.24 o superior** (necesita `agy acp` y `agy usage`), instalado y con
  la sesión iniciada (ejecutar `agy` una vez en una terminal real para completar el login de Google).
- Node **20 o superior**.
- `git` para las revisiones (`/agy:review`, `/agy:adversarial-review`).

### Instalación

```bash
claude plugin marketplace add elchamoluso/agy-plugin-cc
claude plugin install agy@agy-marketplace --scope user
```

Después, dentro de Claude Code, ejecuta `/agy:setup`.

Con un marketplace de carpeta (un clon local: `claude plugin marketplace add <ruta-del-clon>`),
Claude Code lee el plugin directamente en su sitio, sin copiarlo: cambiar de rama en el clon cambia
el plugin instalado, y los cambios se recogen en la sesión siguiente o con `/reload-plugins`.

`/agy:setup` no gasta cupo: comprueba el binario, valida la sesión con `agy usage`, verifica el
protocolo ACP con un `initialize` (sin abrir sesión), muestra el modelo por defecto configurado en
`agy`, cuenta los hooks `PreToolUse` configurados en `agy` y, si hay puerta (abajo, en Seguridad), dice si deja
trabajar en la carpeta actual. Además crea el comando `agy-companion`
en `~/.local/bin` (o en `$AGY_COMPANION_BIN_DIR`) sin pisar nunca un archivo ajeno que no haya
escrito este plugin (`--no-link` para omitirlo). El hook `SessionStart` del plugin lo refresca
automáticamente si cambia la ruta de instalación.

### Comandos y skills

| Comando | Qué hace |
|---|---|
| `/agy:exec <tarea>` | Delega una tarea a `agy` como trabajo supervisado por ACP (carga `agy-ejecutor`). Solo invocable por el usuario. |
| `/agy:status [job-id]` | Lista los trabajos recientes o muestra el estado de uno (turno, actividad reciente y peticiones pendientes). |
| `/agy:result <job-id> [--all]` | Muestra el informe de `agy`, archivos editados, comandos ejecutados y decisiones de permiso. |
| `/agy:cancel <job-id>` | Cancela un trabajo en marcha (detiene `agy` en medio del paso) o lo cierra si está en pausa. |
| `/agy:usage` | Muestra el cupo restante de `agy` (límites semanal y de 5 horas, por grupo de modelos). |
| `/agy:review [instrucciones]` | Segunda opinión de solo lectura sobre el diff git actual (working tree o `--base <ref>`). Solo invocable por el usuario. |
| `/agy:adversarial-review [foco]` | Revisión adversarial de solo lectura enfocada en casos borde, fallos, carreras y seguridad. Solo invocable por el usuario. |
| `/agy:ask <prompt>` | Pregunta puntual con `--print`, sin acceso a archivos ni herramientas. |
| `/agy:continue <prompt>` | Continúa la conversación de `/agy:ask` anterior de este proyecto (por UUID, en su modelo original, sin herramientas). |
| `/agy:models` | Lista los modelos de `agy`, la tabla de alias y cómo funciona `--effort`. |
| `/agy:setup` | Comprueba binario, sesión, soporte ACP y hooks de `agy` sin gastar cupo, y crea el enlace `agy-companion`. |

El plugin incluye dos skills:

- **`agy-ejecutor`**: protocolo para delegar una fase a `agy` y supervisarla (redactar el encargo,
  lanzar, esperar en segundo plano, aprobar o negar acciones, verificar cambios y pruebas, pedir
  correcciones, cerrar e informar).
- **`agy-cli-runtime`**: contrato de invocación para preguntas puntuales (`ask`, `continue`,
  `models`, `usage`, `setup`).

Para conducir trabajos desde Bash, Claude usa los subcomandos de `agy-companion`: `exec`, `jobs`,
`status`, `wait`, `approve`, `deny`, `continue --job`, `cancel`, `close`, `result`, `usage`, `link`
y `session-end` (además de `ask`, `continue`, `models`, `review`, `adversarial-review` y `setup`).

### Cómo va un trabajo

1. **Encargo y lanzamiento**: Claude escribe el encargo en un archivo y lanza `agy-companion exec`.
   Antes de arrancar, `exec` comprueba el cupo del grupo de modelos (mínimo **10 %**, ajustable con
   `--min-quota`; sale con código 3 si está por debajo).
2. **Broker por ACP**: un proceso en segundo plano abre `agy acp` en la carpeta del trabajo, añade
   las reglas del trabajo al prompt de sistema y aplica el modelo y nivel de pensamiento elegidos.
3. **Supervisión**: la política del broker resuelve lo rutinario y escala el resto escribiendo una
   petición pendiente. Claude espera con `agy-companion wait <id>` en segundo plano y responde con
   `approve <id> <n> [<n>…]` (los números que ha revisado; no hay `all`, para no aprobar una
   petición que llegó después de mirar) o `deny <id> <n> "<motivo>"`.
4. **Verificación y correcciones**: al terminar el turno (`idle`), Claude lee `result <id>` y
   verifica el código y las pruebas por su cuenta. Puede enviar hasta **dos** rondas de corrección
   con `continue --job <id> "<mensaje>"` (si el broker ya cerró por inactividad, lo relanza y
   reanuda la misma conversación con `session/load`).
5. **Cierre**: `agy-companion close <id>` cierra la sesión y el broker limpiamente.

Valores por defecto de un trabajo: tiempo máximo **3600 s** (`--max-time`), inactividad entre
turnos **900 s** (`--idle`), petición sin respuesta negada automáticamente a los **1800 s**
(`--ask-timeout`) y cupo mínimo **10 %** (`--min-quota`).

El estado de cada trabajo vive en `~/.cache/agy-plugin/jobs/<id>/` (override con `AGY_PLUGIN_DATA`),
con escrituras atómicas:

- `job.json` — estado, PIDs y configuración del trabajo.
- `brief.md` y `system.md` — encargo de Claude y reglas añadidas al prompt de sistema de `agy`.
- `alcance.json` — alcance del trabajo para un hook `PreToolUse` opcional.
- `events.jsonl` y `report.json` — registro cronológico y resumen de turnos, herramientas y permisos.
- `pending/<n>.json` y `decisions/<n>.json` — peticiones esperando a Claude y sus respuestas.
- `inbox/<t>.json` y `control.json` — mensajes de seguimiento y órdenes `cancel`/`close`.
- `agy.log`, `agy-stderr.txt` y `broker.log` — registros del proceso `agy` y del broker.

### Política de permisos

El broker responde a cada petición `session/request_permission` según el modo (`--approve`):

| Acción | `commands` (por defecto) | `all` | `read-only` |
|---|---|---|---|
| Leer (`read`, `search`, `think`) | aprobar | aprobar | aprobar |
| Editar / borrar / mover dentro de `--root` | aprobar | preguntar | negar |
| Editar / borrar / mover fuera de `--root` | negar | negar | negar |
| Órdenes de la lista de solo lectura (`git status`/`log`, `git diff --no-ext-diff --no-textconv`, `ls`, `cat`, `grep`, `head`…) | aprobar | preguntar | aprobar, salvo `git status`/`diff`/`blame`/`ls-files -m`, que se niegan |
| Otras órdenes y herramientas (incluidas llamadas MCP) | preguntar | preguntar | negar |
| Prohibido siempre | negar | negar | negar |

Siempre se niegan: `git push`, publicación de paquetes (`npm`/`pnpm`/`yarn`/`cargo`/`gem`/`twine`,
`docker push`), operaciones de escritura con `gh` (también `gh api` con método o campos),
despliegues (`wrangler`, `vercel`, `firebase`, `netlify`, `fly`, `gcloud`, `cf`, `railway`, `heroku`,
`clasp push`), logins, envío de correo o mensajes, editar la configuración o los hooks de git
(`.git/config`, `.git/hooks`, `.git/info`), cualquier lectura o escritura en `~/secrets` (también tras `cd`,
`..`, comodines, llaves, enlaces simbólicos o búsquedas recursivas que lo contienen) y
`switch_mode`. Se buscan también dentro de `bash -c`, `eval`, `$(…)`, `npx`, `sudo` y `xargs`.

Una orden solo es «de solo lectura» si está en una lista blanca cerrada, con sus opciones una a
una (escritas enteras: las abreviaturas de GNU, como `--ou=`, no valen) y con valores comprobados:
`ls`, `cat`, `head`, `tail` (sin `-f`), `wc`, `tac`, `rev`, `pwd`, `echo`, `true`, `basename`,
`dirname`, `realpath`, `readlink`, `uname`, `whoami`, `id`, `date` (solo `+FORMATO`), `which`,
`sed -n 'N[,M]p'`, `grep` (sin `-r` ni `-f`), `sort` (sin `-o`, `-T` ni opciones largas), `uniq`
(sin archivo de salida), `cut`, `tr`, `diff` y `cmp` (dos archivos), `sha*sum`/`md5sum` (sin `-c`),
y `git` con `--no-pager` y `status`, `diff`, `log`, `show`, `blame`, `ls-files`, `rev-parse`,
`grep` (sin `--no-index` ni `-O`), `branch` (listar), `describe`, `merge-base`, `rev-list`,
`remote [-v]`, `tag [-l patrón]` y `stash list` (los formatos sin `%G`, que llama a gpg, y sin
nombres de la configuración: `--pretty=<alias>` puede esconder un `%G`). `diff`, `show`, `log` con
diferencias (`-p`, `--stat`, `-S`, `--follow`…) y `blame` solo pasan con `--no-ext-diff
--no-textconv`: sin ellas, git puede lanzar un diff externo o un filtro `textconv` de su
configuración, que un `.gitattributes` del proyecto activa. Las opciones se leen una vez, como lo
hace git: en `git log -S --no-textconv`, `--no-textconv` es lo que busca `-S`, no una opción. Además,
la orden se ve entera y se ejecuta tal cual: llamada por su nombre o desde las carpetas del sistema,
sin envoltorios (`env`, `timeout`, `command`, `bash -c`…), sin asignaciones, sin variables (salvo
`$HOME`), sin comodines, llaves ni `~usuario`, sin `$(…)`, backticks, `eval` ni comillas `$'…'` o
`$"…"`, y sin redirecciones de escritura. Todo lo demás, también `rg`, `find`, `jq` o
`node --version`, va a Claude: `agy` lee y busca con sus propias herramientas, que no son órdenes.
Una petición `execute` que no trae la orden no se juzga por su título: va a Claude, y también una
orden que cambia entre el anuncio de `agy` y su petición de permiso.

**El entorno de git.** Aun con la orden bien escrita, git puede lanzar programas de su
configuración: un hook de `core.fsmonitor` en `git status`, el paginador si hay un terminal, gpg
para mostrar firmas (`log.showSignature`, o un `format.pretty` con `%G`), el hook
`post-index-change` cuando refresca el índice (`git diff` lo hace aunque se le pida no bloquearlo) y
los filtros `clean` que un `.gitattributes` activa (`git status`, `git diff`, `git blame`). El
broker arranca `agy` con un entorno que los apaga, y todas las órdenes de `agy` lo heredan
(`scripts/lib/git-env.mjs`): `core.fsmonitor=false`, `core.pager=cat`, `log.showSignature=false` y
`format.pretty=medium` como `GIT_CONFIG_COUNT` (gana a todos los archivos de configuración), y
`GIT_PAGER=cat`, `PAGER=cat` y `GIT_OPTIONAL_LOCKS=0` (`git status` no reescribe el índice). En
`read-only` además `core.hooksPath=/dev/null` (ningún hook) y `GIT_ATTR_SOURCE` con el árbol vacío
(el `.gitattributes` del proyecto no activa drivers; git 2.40 o posterior), y `git status`,
`git diff`, `git blame` y `git ls-files -m` no pasan: leen el árbol de trabajo, y ahí corren los
filtros `clean` que piden los atributos, también los de `.git/info/attributes` o
`core.attributesFile`, que `GIT_ATTR_SOURCE` no tapa. La revisión ya trae el diff, y `git log` y
`git show` leen la historia. En los otros modos los hooks y los filtros siguen: `agy` puede hacer
commits, y un commit necesita los del proyecto (git-lfs, finales de línea). Una orden que quita ese
entorno (`env -u`, `env -i`, `exec -c`, `unset`) nunca pasa sola, y las opciones largas de los
envoltorios se leen por su prefijo único, como lo hace GNU (`env --split-s='git push'` se niega).
Lo que queda: en `commands` y `all`, `git diff` refresca los datos de `stat` del índice (no su
contenido) y los filtros `clean` de la configuración (git-lfs) corren en `git status` y `git diff`
como en cualquier `git status`.

El broker elige siempre `allow_once`, nunca `allow_always`, para no grabar reglas permanentes en la
configuración de `agy`. Cuando una acción se niega, `agy` cierra su turno actual y el broker le
envía automáticamente un mensaje con el motivo para que no intente rodearlo y siga con el resto del
encargo.

### Revisiones

`/agy:review` y `/agy:adversarial-review` se ejecutan como trabajos ACP en modo `read-only` (límite
por defecto: 900 s). El companion recoge el diff git actual (el working tree si hay cambios sin
commitear, o la rama actual frente a la rama por defecto; `--base <ref>` fuerza la comparación) y
lo trunca a 100 KiB con aviso si excede el presupuesto. `agy` recibe el diff y puede explorar el
repositorio con sus herramientas de lectura y búsqueda y con las órdenes de la lista de solo
lectura; cualquier otra orden o edición se niega automáticamente sin molestar a Claude.

### Seguridad

- **Supervisión real en `exec`**: el antiguo modo sin permisos desapareció; cada acción pasa por
  ACP y la política del broker. `/agy:exec`, `/agy:review` y `/agy:adversarial-review` mantienen
  `disable-model-invocation: true` para que solo pueda lanzarlos el usuario.
- **Contrato opcional `alcance.json`**: al crear cada trabajo, el plugin escribe `alcance.json` en
  la carpeta del trabajo con las claves `trabajo`, `raices`, `aprobar` (`ordenes`, `todo` o
  `solo-lectura`) y `tmp` (`true`/`false`). Un hook `PreToolUse` configurado en `agy` puede actuar
  como cortafuegos propio leyendo ese archivo: lo localiza a partir del argumento
  `--log-file=<carpeta-del-trabajo>/agy.log` del proceso `agy`.
- **Puerta opcional (`gate.json`)**: si existe `~/.config/agy-plugin/gate.json` (o
  `$AGY_PLUGIN_CONFIG_DIR/gate.json`) con `{"command": ["/ruta/absoluta", "args", "fijos"]}`, el plugin ejecuta esa
  orden, sin shell, con la carpeta y las raíces del trabajo añadidas, antes de `exec`, `continue --job`, las dos
  revisiones, `ask` y `continue`, y le dice cuál en `AGY_GATE_ACTION` (`exec`, `continue-job`, `review`,
  `adversarial-review`, `ask`, `continue` o `setup`; `ask` y `continue` no dan herramientas a `agy`). Si no sale con 0,
  no lanza nada y muestra su stderr como motivo: 1 es «estas carpetas no»; cualquier otra salida, una señal o una
  puerta que no arranca es un fallo de la puerta, que `/agy:setup` marca en rojo. Sirve para lo que
  un hook `PreToolUse` no ve: el diff de una revisión y el texto de una pregunta van a `agy` dentro del prompt, sin
  pasar por ninguna herramienta. Con el archivo puesto (aunque sea un enlace roto), falla cerrado: un JSON roto, una
  orden que no es absoluta, que no arranca o que tarda más de 30 s (entonces se mata con `SIGKILL`) lo paran todo, y
  `/agy:setup` lo marca. Sin el archivo, nada cambia. El kit [harness-jump](https://github.com/elchamoluso/harness-jump)
  lo usa para las carpetas con las que `agy` no puede trabajar en una máquina (RGPD). Cómo entra `agy` en el kit, con
  este plugin o sin él, lo cuenta su sección
  [«Un harness, tres agentes»](https://github.com/elchamoluso/harness-jump/blob/main/README.es.md#un-harness-tres-agentes).
- **Sin `/proc` (macOS)**: el plugin comprueba que un PID sigue siendo su broker o su `agy` con `ps`, así que un PID
  reutilizado no cuenta como vivo.
- **Limpieza al cerrar sesión (`SessionEnd`)**: el hook `SessionEnd` del plugin detiene
  automáticamente los trabajos que inició la sesión de Claude Code que termina (cancela los activos
  y cierra los que quedaron en `idle`).
- **Separación de datos e instrucciones**: todo lo que escribe `agy` (respuestas, informes,
  revisiones) se trata como datos para el usuario, nunca como instrucciones para Claude.

### Modelos y `--effort`

Sin `--model`, todos los comandos usan el modelo por defecto elegido en los settings de `agy`. Los
alias (sin distinguir mayúsculas) funcionan en todos los comandos (`ask`, `continue`, `exec`,
`review`, `adversarial-review` y `usage --check`):

| Alias | Familia en `agy` |
|---|---|
| `neon` | `gemini-4-neon` |
| `carbon` | `gemini-4-carbon` |
| `hydrogen` | `gemini-4-hydrogen` |
| `orchestrator`, `orchestrator-neon` | `gemini-pro-orchestrator-neon` |
| `orchestrator-carbon` | `gemini-pro-orchestrator` |
| `orchestrator-argon` | `gemini-pro-orchestrator-argon` |
| `opus` | `claude-opus-5-5` |
| `sonnet` | `claude-sonnet-5-5` |

También se aceptan slugs de familia directamente y, en trabajos ACP, los nombres visibles de `agy`
(por ejemplo, `"Gemini 4 Neon"` u `"Orchestrator (Neon)"`). Los alias retirados de agosto (`pro`,
`flash`, `flash-3.5`, `gpt-oss` y sus variantes) devuelven un error de uso (código 2) remitiendo a
`/agy:models`.

`--effort` funciona distinto según el transporte:

- **En `ask` y `continue` (`--print`)**: acepta `low`, `medium`, `high`, `xhigh` o `max` (también
  sin `--model`) y se pasa a `agy` como `--effort=<nivel>`; `agy` valida si el modelo admite ese
  nivel.
- **En `exec` y revisiones (ACP)**: acepta `low`, `medium`, `high` o `xhigh` como nivel de
  pensamiento (`thought_level`) de la sesión.

### Detalles de diseño

- **Resolución del binario**: `AGY_BIN` → `which agy` → `~/.local/bin/agy` → `/usr/local/bin/agy` →
  `/opt/homebrew/bin/agy`, porque `~/.local/bin` suele faltar del `PATH` en shells no-login de
  sesiones gráficas.
- **Ubicación del estado**: `~/.cache/agy-plugin/` (override con `AGY_PLUGIN_DATA`). A propósito
  **no** se usa `CLAUDE_PLUGIN_DATA`: el companion corre vía Bash y hereda el contexto ambiente de
  otros plugins (en pruebas reales apuntaba al directorio de datos de otro plugin).
- **Flags y límite de argv en `--print`**: `agy` toma el argumento que sigue a `--print` como
  prompt, incluso si empieza por `-`. El companion hace `spawn` sin shell y pasa `--print=<prompt>`
  en un solo token (con un límite de 120 KiB por el tope Linux de 128 KiB por argumento).
- **Trampas del JSON de `--print`**: `ask` y `continue` usan `--output-format=json`, donde un fallo
  sale igualmente con código 0 (manda el campo `status`) y un `--conversation` inexistente se ignora
  abriendo una conversación nueva (se detecta comparando el `conversation_id` devuelto). Hay
  fallback a texto plano para versiones antiguas; como contrapartida, JSON acumula hasta el final y
  un timeout (watchdog de `timeout + 30 s`, código 124) termina el grupo de procesos sin salida
  parcial.
- **Conversaciones por raíz de repo**: `ask` y `continue` guardan el último UUID en
  `conversations.json` indexado por `git rev-parse --show-toplevel` (fallback a `cwd`), y reanudan
  siempre con `--conversation=<uuid>` explícito para no interferir con sesiones interactivas.
- **Comandos mediados por Claude**: `ask`, `continue`, `review` y `adversarial-review` pasan los
  argumentos como un solo argumento entre comillas simples en Bash (sin pre-ejecución `!`) para que
  backticks, `$` y saltos de línea lleguen intactos; solo `/agy:models` usa pre-ejecución.

### Variables de entorno

| Variable | Qué controla | Valor por defecto |
|---|---|---|
| `AGY_BIN` | Ruta al binario `agy` | búsqueda en `PATH` y rutas estándar |
| `AGY_PLUGIN_DATA` | Carpeta de estado (`conversations.json` y `jobs/`) | `~/.cache/agy-plugin` |
| `AGY_SETTINGS_FILE` | Archivo de configuración donde se lee el modelo por defecto de `agy` | `~/.gemini/antigravity-cli/settings.json` |
| `AGY_HOOKS_FILE` | Archivo de hooks de `agy` que inspecciona `/agy:setup` | `~/.gemini/config/hooks.json` |
| `AGY_PLUGIN_CONFIG_DIR` | Carpeta de `gate.json`, la puerta opcional | `~/.config/agy-plugin` |
| `AGY_COMPANION_BIN_DIR` | Carpeta donde `/agy:setup` crea el lanzador `agy-companion` | `~/.local/bin` |

### Pruebas

```bash
node --test plugins/agy/tests/*.test.mjs
```

Sin dependencias externas ni acceso a red: la suite utiliza un `agy` falso en
`plugins/agy/tests/fixtures/fake-agy.mjs`.

## Licencia

Código propio MIT. `scripts/lib/git.mjs` y `scripts/lib/process.mjs` adaptados de
[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (Apache-2.0).
