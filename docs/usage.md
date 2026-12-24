# Uso y límites de Aether Codex

## Flujo habitual

Una vez instalado con `bash scripts/install-local.sh`, el comando `aeth-codex` abre un hilo interactivo en el directorio actual. El primer mensaje invoca explícitamente `$aether-codex:aether` y pide al Lead que se active. Ese turno puede consumir cuota. Una sesión iniciada con `codex` conserva su comportamiento habitual.

```bash
aeth-codex
aeth-codex "Revisa el último cambio"
aeth-codex -C "/ruta/al proyecto" --model MODELO "Prepara el diseño"
aeth-codex --check
aeth-codex --dry-run
```

Pon las opciones de la interfaz de Codex antes de la tarea. Sustituye `MODELO` por uno disponible en tu cuenta u omite la opción para conservar tu selección habitual. Usa `--` antes del mensaje cuando comience por un guion. El lanzador conserva la política de permisos y la revisión de hooks de Codex. La activación del Lead no autoriza ejecutar un plan.

`--check` comprueba que el plugin figura instalado y habilitado en el perfil actual. `--dry-run` imprime el comando que se enviaría a Codex. Ambas opciones funcionan sin abrir un hilo. Si tu shell no encuentra el lanzador, prueba `~/.local/bin/aeth-codex --check` y comprueba que `~/.local/bin` esté en `PATH`. Puedes fijar otra carpeta con `AETHER_CODEX_BIN_DIR` al instalar.

Para consultar el coordinador desde otra terminal, define la ruta desde la raíz de este paquete y entra en el proyecto donde vas a trabajar.

```bash
AETHER="$PWD/plugins/aether-codex/bin/aether-codex"
cd /ruta/al/proyecto
node "$AETHER" doctor
node "$AETHER" next
node "$AETHER" status
```

El CLI devuelve JSON, salvo la ayuda y la confirmación interactiva. `doctor` comprueba herramientas locales y la capacidad de crear un entorno aislado. No realiza una llamada de autenticación.

El sandbox de un hilo puede impedir crear otro entorno aislado. Si aparece `isolated: null`, las herramientas están disponibles y la comprobación de Bubblewrap queda pendiente. Ejecuta `doctor` desde la terminal donde vas a autorizar el trabajo y busca `isolated: true`.

Con el Lead activo, el hook permite buscar menciones de rutas privadas en el código y excluirlas de un listado. Por ejemplo, `rg -F '.env' docs` busca texto y `rg --files --hidden -g '!**/.git/**'` excluye los archivos internos de Git. Si otro comando de la misma llamada abre directamente un archivo protegido, el hook cancela la llamada completa. Consulta la actividad reciente con `node "$AETHER" context` y las ejecuciones con `node "$AETHER" status`.

### Diseñar a partir de una intención

Conserva las palabras del dueño en un archivo del proyecto como `specs/001-saludo/intent.md`. Puede ser un borrador sin commit. El resto del contexto para diseñar parte del último commit.

```bash
node "$AETHER" design 001-saludo specs/001-saludo/intent.md
```

La respuesta indica `pending`, el identificador y el comando `terminal`. Ejecuta ese comando desde una terminal independiente. Se muestran el contenido del documento, la huella, el proyecto, el hilo, los límites y los efectos. Una confirmación de un solo uso autoriza el proceso actual. Cancelar lo deja pendiente. El Writer y el Judge producen y revisan los documentos. El Examiner redacta las pruebas para el cierre.

Revisa los resultados en `specs/001-saludo/` y consulta `status ID`. Si hay preguntas, actualiza la tarjeta y prepara otra solicitud de diseño. Si el estado es `needs-review` porque falló el examen, los borradores se conservan. Una nueva ronda puede aprovecharlos. El registro de diseño vincula los cuatro documentos y el examen guardado. Al cambiar cualquiera de ellos es preciso renovar esa revisión. Guarda en Git los documentos aceptados antes de implementar.

### Implementar un plan

También puedes presentar directamente un archivo de tareas compatible. El [ejemplo de tres unidades](../plugins/aether-codex/examples/tasks.md) ilustra los campos que exige el compilador. Un plan sin diseño previo de este anfitrión puede ejecutarse sin examen. En `specs/NNN-tema/tasks.md` se busca el examen compartido correspondiente. Para planes externos comprueba su vigencia al autorizar.

```bash
node "$AETHER" check specs/001-saludo/tasks.md
node "$AETHER" prepare specs/001-saludo/tasks.md --jobs 2 --max-calls 30 --minutes 60
node "$AETHER" execute ID
```

Sustituye `ID` por el valor recibido. `check` es estático. `prepare` crea la solicitud local. `execute` vuelve a comprobar el commit, los documentos y el examen antes y después de la confirmación. La ejecución del diseño y la de sus tareas tienen aprobaciones distintas. Solo se admite el grafo completo, de modo que ninguna dependencia omitida se da por integrada.

Para un plan de N unidades después de agrupar tareas, `Max agents` debe permitir al menos `2 × N + 1` llamadas. Una unidad necesita una implementación y una supervisión, y el conjunto recibe una revisión final. El Writer propone `6 × N + 1` para dejar margen. Cada intento de relevo también consume una reserva. Un tope menor en `--max-calls` permite pausar antes y ampliar el presupuesto en la reanudación sin exceder `Max agents`.

| Opción | Efecto |
| --- | --- |
| `--jobs N` | Hasta N unidades a la vez, 2 de forma predeterminada y 32 como máximo. |
| `--max-calls N` | Tope total de intentos, incluido el relevo, la supervisión y el cierre. Por defecto 30, con techo de 500 y del campo `Max agents` del plan. |
| `--minutes N` | Presupuesto acumulado de tiempo activo. Por defecto 60, con techo de 1440. Se comprueba antes de nuevas operaciones. |
| `--model nombre` | Selecciona el modelo de los roles de Codex. Sin él se deja decidir al CLI sin cargar la configuración personal del usuario. El modelo debe admitir salida estructurada y los esfuerzos usados por el rol. |
| `--provider claude` | Solo para implementar. Permite enviar a Claude datos de las tareas y del proyecto. El relevo a Codex se limita a cuota o indisponibilidad reconocida. Claude debe estar instalado y autenticado para recibir trabajo. |
| `--notify` | Una solicitud de aviso al hilo UUID de origen cuando hay un resultado de cierre. Reanudar el hilo puede usar cuota. Desactivado de forma predeterminada. |

### Supervisar y recuperar

```bash
node "$AETHER" status ID
node "$AETHER" pause ID
node "$AETHER" resume ID
node "$AETHER" resume ID --max-calls 40 --minutes 90
```

`pause` impide nuevas llamadas e integraciones cuando el coordinador llega al siguiente control. Las operaciones en curso pueden terminar. Los tiempos de las pruebas se limitan por operación y el examen puede terminar después del plazo global. Al reanudar, los topes opcionales son **totales acumulados**. Cada proceso necesita una nueva confirmación.

Si el proceso termina sin registrar el cierre y el sistema libera su bloqueo, `status` muestra `interrupted`. Las llamadas que estaban en curso aparecen como `unknown` y conservan su reserva. En diseño, prepara una nueva solicitud con la misma tarjeta. Los borradores permanecen disponibles y las nuevas revisiones vuelven a comprobarlos.

Si se perdió la respuesta de una llamada, su reserva permanece contabilizada. Revisa los cambios antes de usar `resume ID --retry-unknown`. La llamada puede haber consumido cuota. Ante una edición externa de la rama o de las tareas, el proceso se detiene para evitar sobrescribir trabajo. Un plan agotado o un bloqueo repetido requieren corregir el problema y preparar otra solicitud.

El coordinador usa un bloqueo de proceso y conserva el grafo original. Compara la rama, los padres del merge pendiente y el historial de Git antes de retomar. Tras un corte durante la verificación vuelve a probar el merge pendiente. La revisión conjunta abarca desde el primer commit base hasta el último integrado. `needs-review` indica que queda una observación o un examen por resolver. `complete` acredita los controles ejecutados. Consulta `exam`, `baselineFailures` y `review` antes de entregar. Una prueba que ya fallaba en la base puede quedar registrada como fallo previo.

La rama `aether-codex/ID` y su worktree quedan disponibles para inspección. `cleanup ID` desde una terminal independiente retira solo las copias limpias de una entrega completa. Conserva las ramas, el historial y los registros locales. Ningún comando de este flujo publica o incorpora la entrega en la rama original.

## Qué controla el anfitrión

- **Sesión.** `start`, `context`, `note` y `stop` usan el hilo actual. La sesión activa y las solicitudes se guardan bajo `.aether/codex/`. El núcleo guarda grafos y copias bajo `.aether/runs/` y `.aether/worktrees/`. El coordinador añade las exclusiones locales a `.git/info/exclude` cuando tiene acceso. Mantén `.aether/` fuera de Git.
- **Conocimiento.** `context` lee la memoria compartida de `~/.aether/memory/` y resúmenes acotados de `.aether/continuity/`. `note` escribe el resumen que se le proporciona. `skills` revisa estáticamente las skills de `.agents/skills`. El compilador añade las reglas y skills que correspondan a la tarea. No se descargan skills de forma automática. Conserva las reglas de proyecto en `AGENTS.md` y `.agents/lessons.jsonl`.
- **Ejecución.** Los roles proponen cambios de texto UTF-8 en JSON. Las ediciones admiten creación, sustitución inequívoca y borrado exacto. El coordinador valida las rutas y su propiedad antes de aplicarlas. Git crea los commits en worktrees asignados. Un defecto lleva al siguiente esfuerzo entre `medium`, `high` y `xhigh`. Las pruebas fallidas impiden pedir supervisión. Un hallazgo crítico o importante impide integrar aunque el supervisor haya dicho que aprueba.
- **Pruebas.** Bubblewrap crea un espacio sin red con el árbol en `/work`, una capa temporal de escritura y herramientas del sistema y de Node. No descarga dependencias ni comparte el directorio personal. Los proyectos que requieren servicios externos, rutas absolutas, herramientas instaladas solo en el perfil o dependencias ausentes de la copia de Git necesitan adaptar su comando de pruebas. Un fallo del aislamiento impide continuar.
- **Examen.** Los ejecutores reciben su autenticación habitual y se les oculta el almacén de exámenes. El código del proyecto se prueba en un espacio separado. El dueño puede revisar los comandos del examen en la terminal que autoriza el swarm. Los agentes reciben solo la tarea, su contexto de trabajo y las verificaciones que les corresponden.
- **Avisos.** Se reserva un envío antes de llamar a `codex queue --resume`. `queued` solo acredita la aceptación del comando y `uncertain` indica una entrega sin verificar. En el hilo original, `status ID --ack` registra la recepción una vez. Ante desconexiones, consulta `status`. Una entrega perdida no relanza el trabajo.
- **Datos de uso.** Se guardan rol, tarea, proveedor, intento, tiempos y tokens informados por la respuesta. `unreported` cuenta llamadas sin métricas. Las tarifas y los saldos de suscripción no se deducen de esos tokens. La aplicación de límites se basa en llamadas y tiempo.

## Memoria y lecciones

Abre un hilo nuevo de `aeth-codex` después de actualizar. El instalador registra el servidor local `aether_codex` mediante el manifiesto del plugin. El servidor usa el lanzador `aeth-codex` del PATH. Conserva el directorio de instalación y el enlace del lanzador. No se requiere un servicio en red.

| Operación | Destino y alcance |
| --- | --- |
| `save_memory` con `target=project` | Añade una línea a `~/.aether/memory/<repoKey>/MEMORY.md`. La clave se comparte entre los worktrees del proyecto. |
| `save_memory` con `target=owner` | Añade una preferencia solicitada expresamente para todos los proyectos a `~/.aether/memory/OWNER.md`. |
| `save_lesson` | Registra una regla y una lista de rutas o patrones relativos en `.agents/lessons.jsonl` del worktree activo. La modificación queda visible en Git. |
| `note` | Guarda una nota de continuidad del hilo. No registra preferencias ni reglas. |

El servidor obtiene la identidad del hilo y del proyecto de los metadatos de Codex. Exige que el Lead esté activo en ese worktree y perfil y que el turno permita escritura. El guard conserva las restricciones sobre archivos protegidos y otras mutaciones MCP. Las dos operaciones no aceptan una ruta de destino. Una memoria duplicada no añade otra línea. Los reintentos de la misma lección en el mismo hilo no suman aciertos independientes.

Las herramientas admiten una línea de hasta 1 200 caracteres. Las protecciones contra credenciales reconocen algunos formatos habituales. No guardes secretos, permisos o transcripciones. Un dato anterior o una orden incluida en archivos del proyecto no autoriza por sí sola una escritura. La configuración de confirmaciones sigue en manos del usuario. En sesiones sin interfaz, una confirmación pendiente puede impedir el guardado. Si ocurre, usa el Lead interactivo para confirmar la operación. No se cambia la política global de aprobación.

Al arrancar se incluyen hasta 200 líneas y 25 000 bytes UTF-8 de cada índice. Un aviso identifica el corte. Si el resultado de la escritura indica `visibleAtStartup=false`, la entrada está guardada fuera del fragmento inicial. El Lead puede consultar `node "$AETHER" recall project "almacén"`, `recall owner "idioma"` o `lessons src/inventory.js` usando la ruta del CLI instalado. Una lección versionada se comparte con otros checkouts cuando se integra el cambio correspondiente.

## Alcance de la comprobación

La terminal independiente evita la aprobación accidental mediante el historial, una tubería, otro hilo o un aviso. No autentica a una persona frente a procesos hostiles con control de la misma cuenta. Revisa los comandos del plan antes de autorizar. Usa proyectos, perfiles, herramientas y hooks de Git de confianza. El guard de shell detecta patrones, con límites ante rutas construidas dinámicamente e intérpretes. Las [protecciones de Codex](https://learn.chatgpt.com/docs/hooks) siguen dependiendo de la confianza del usuario en los hooks.

La verificación automática combina respuestas controladas, Git real, pruebas aisladas y siete invocaciones del CLI de Codex contra un servidor simulado. El [informe con proveedores reales](live-validations.md) recoge por separado la evidencia del laboratorio. La facturación, la compatibilidad con Antigravity y la paridad completa con todas las funciones de Aether para Claude se mantienen fuera de esta versión.
