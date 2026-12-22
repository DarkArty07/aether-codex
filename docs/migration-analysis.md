# ¿Cuánto de Aether puede pasar de Claude Code a Codex?

**Análisis de portabilidad y decisión sobre el swarm · 19 de diciembre de 2026**

Referencia: Aether `0.56.0` (`fd0ff21`), Codex CLI `0.179.0`, Antigravity CLI `1.6.1`, port de agy `6a619d1`. Se usó la etiqueta de Aether, no el checkout local atrasado. Es una lectura de código, documentación y contratos de las CLI. No se ejecutaron pruebas con modelos ni un swarm de producción.

## Dictamen

**Codex puede ser el anfitrión principal.** Estimo una ruta técnica para conservar **18 de 20 capacidades centrales (90 %)** si Aether conserva el control del flujo. Para **14 de 20 (70 %)** basta reutilizar lógica o adaptar las interfaces de Codex. Las otras cuatro exigen orquestación por código. Dos garantías siguen abiertas: la procedencia de la aprobación del plan y la reactivación del Lead cuando está inactivo. Cualquiera de las dos puede impedir la autonomía completa aunque el porcentaje sea alto.

El objetivo no es construir otro Claude Code. Es que, dado el mismo plan y los mismos resultados, Aether tome las mismas decisiones de reintento, supervisión e integración, independientemente de la terminal desde la que se inició el trabajo.

## 1. Qué mide el porcentaje

El estudio anterior (`aether-agy/docs/migration-analysis.md:11–17`) estimó entre **90 y 95 % del valor funcional** para agy sobre Aether 0.52.0. No publicó un denominador ni pesos. Aquí conservo su alcance funcional y añado un inventario explícito. No es una comparación experimental entre proveedores.

Cada capacidad pesa un punto. Se cuenta si existe una vía identificable que no dependa de tener Claude Code instalado. No se da crédito por una simple instrucción al modelo cuando la función requiere que Aether imponga una regla. Los porcentajes no miden trabajo terminado, esfuerzo, líneas de código, fiabilidad ni velocidad. Un adaptador puede costar mucho más que otra capacidad con el mismo peso.

### A. Siete capacidades con lógica reutilizable · 7/20

1. **Metodología y documentos.** Conservar RADAR, las plantillas de Spec Kit y los contratos de roles. Adaptar los nombres de las herramientas, no la metodología.
2. **Memoria y reglas aprendidas.** Reutilizar `~/.aether/memory/`, las reglas de proyecto y el libro `.agents/lessons.jsonl`. La compatibilidad de escritura entre versiones se debe comprobar aparte.
3. **Compilación del plan.** Reutilizar `aether-plan` para validar dependencias, áreas y propiedad de archivos y preparar olas y briefs.
4. **Aislamiento del trabajo.** Reutilizar los worktrees y ramas de `aether-wt`. El directorio de trabajo debe ser el que Aether asignó; no crear una segunda copia por iniciativa de la CLI.
5. **Comprobación e integración de una unidad.** Reutilizar los controles de archivos, pruebas y operación de integración. Decidir *cuándo* puede integrarse una unidad pertenece al coordinador, no a esta operación.
6. **Examen oculto.** Reutilizar el almacenamiento y la ejecución de `aether-exam`. Mantener el examen fuera del contexto del implementador y respetar el aislamiento del rol.
7. **Regla de escalamiento.** Conservar el algoritmo de peldaños, veredictos, repeticiones y agotamiento. Cambiar el catálogo nativo y su configuración; no trasladar nombres de modelos de Claude como si fueran opciones de Codex.

### B. Siete capacidades que necesitan adaptación al anfitrión · 7/20

8. **Arranque del Lead y roles.** Un plugin de Codex puede exponer skills, MCP y hooks. Usar un arranque explícito para Aether; no activar automáticamente sus reglas en toda sesión normal. Los perfiles de agentes de Codex no son los archivos Markdown de Claude.
9. **Identidad y continuidad.** Asociar identificadores de hilo y tarea a `harness + sesión + corrida`; consumir las notas comunes y adaptar el formato de mensajes. Continuar un proyecto no significa importar el historial privado de otro proveedor ni heredar su autorización de sesión.
10. **Skills de proyecto y revisión.** Conservar descubrimiento, reglas de confianza y revisión. Sustituir la invocación directa de Claude en `plugins/aether/lib/skill-auto.js:86`; poner un archivo de instrucciones en Codex no sustituye al revisor.
11. **Delegación y destinos externos.** Ya existe un ejecutor de Codex en `plugins/aether/lib/harness/codex.js:79–161`. Para convertirlo en anfitrión, adaptar el despacho, el registro del delegado y el regreso al ejecutor nativo. Evitar que Codex se seleccione como su propio proveedor alternativo o inicie otro Lead recursivamente. `lib/pairs.js:13` y `hooks/delegate.mjs:1–10` muestran dependencias específicas de Claude.
12. **Protección de archivos y comandos.** Traducir `Bash`, `apply_patch` y llamadas MCP al contrato del guard. En parches, identificar todas las rutas de creación, modificación, borrado y traslado. Validar la protección tanto en el hilo principal como en los trabajadores. Los hooks de bloqueo deben actuar antes del efecto, no como observadores asíncronos.
13. **Uso, costos y trazabilidad.** Codex proporciona eventos de hilos, turnos y uso; Aether debe relacionarlos con cada intento y no sumar dos veces las llamadas que constan también en los ejecutores externos. Una estimación a precio de lista no es la factura ni la cuota.
14. **Límites y pausa.** Conservar topes de tiempo y costo, adaptar lectura de cuota y suspender nuevos trabajos cuando corresponda. Reanudar automáticamente una sesión inactiva es otro requisito, el 20.

### C. Cuatro capacidades que requieren control de flujo programado · 4/20

15. **Diseño revisado.** Secuenciar escritura, juicio independiente, revisiones acotadas y examen. Un conjunto de roles disponibles no impone el orden ni limita las rondas.
16. **Olas del swarm.** Despachar las unidades independientes en paralelo y no habilitar a sus dependientes por el simple hecho de que terminó un agente.
17. **Supervisión y reintento.** Separar fallas del entorno de un defecto del trabajo, exigir veredicto, sustituir un proveedor indisponible y aplicar la escalera solo cuando corresponda.
18. **Integración, recuperación y cierre.** Serializar las integraciones, comprobar la base efectiva al retomar un trabajo, reconstruir lo ya incorporado y ejecutar la revisión final del conjunto completo una sola vez cuando corresponda.

Estas cuatro pueden implementarse en un coordinador exclusivo de Codex o en uno común. Ambos caminos requieren escribir o reutilizar código de orquestación. El motor común evita mantener otro port de las reglas en cada versión.

### D. Dos garantías no acreditadas · 2/20

19. **Aprobación comprobable del plan.** Leer texto del usuario no equivale a demostrar que aprobó ese plan. `plugins/aether/lib/autonomy.js:105–136,676` reconoce señales de Claude y agy. Para Codex hay que vincular una confirmación auténtica al plan, sesión y corrida. Un resultado de herramienta, mensaje de agente o turno automático no debe valer como consentimiento.
20. **Reactivación desatendida del Lead.** La finalización de un trabajo y la reanudación de un hilo son eventos distintos. Las pruebas oficiales de Codex 0.179.0 muestran que un hook asíncrono terminado en reposo puede esperar al turno siguiente. Hace falta comprobar la entrega efectiva, incluso después de una pausa de cuota, desconexión o reinicio. Reintentar una entrega no debe ejecutar dos veces el trabajo.

Si se demuestra una de las dos garantías, la misma escala daría **19/20 (95 %)**. No la cuento de antemano. Quedan fuera `aether-ext`, la estética, paneles idénticos, atajos, comandos exactos y las herramientas internas de desarrollo específicas de Claude.

## 2. Qué ofrece Codex y qué no conviene atribuirle

- **Plugin y subagentes:** sirven para exponer el método y dividir trabajo. El manifiesto de la versión inspeccionada declara skills, MCP, apps y hooks. No encontré allí un componente para ejecutar directamente `run.workflow.js` con las primitivas de Claude. Eso no impide lanzar un coordinador desde el plugin.
- **`codex exec`:** vía inicial para ejecutar una unidad con directorio y modelo específicos, eventos JSONL y salida final restringida por esquema. Ya hay un adaptador en Aether. No confiar en que una ejecución no interactiva vaya a resolver una solicitud de aprobación humana.
- **`app-server`:** permite iniciar y reanudar hilos, iniciar turnos con `cwd`, `model`, `effort`, `outputSchema` y políticas de aprobación, e interrumpir un turno. Resulta útil si el primer prototipo necesita control bidireccional. No obligaría a mantener un servicio permanente para el primer port.
- **Antigravity:** `run_workflow` permite programar tareas en Python, ejecutar agentes en paralelo y recoger resultados estructurados. No lo confundas con el Orchestrator de selección de modelos ni con `/swarm` de Google. En la interfaz de `agent(...)` publicada no aparece un parámetro independiente de esfuerzo. La CLI instalada sí expone `--model`, `--effort`, `--json-schema` y `--conversation` para procesos independientes. Conviene verificar el modelo y esfuerzo efectivos, no deducirlos del nombre de una tarea.

La encuesta de archivos es distinta del porcentaje funcional. En la etiqueta 0.56.0 hay **180 archivos** en `lib/`, `bin/` y `config/` (148 + 17 + 15). Un barrido de indicios de rutas, variables, hooks, transcripciones y cuotas marcó 58 para revisión y dejó 122 sin coincidencia. Es una estimación de dónde mirar: incluye señales comunes a varios proveedores y no ve dependencias indirectas. No significa que 122 archivos se puedan copiar sin cambios.

## 3. Qué pasa realmente con el swarm

**El port de agy sí es un swarm:** ejecuta por olas, trabaja con directorios separados por unidad, contempla delegación externa, invoca supervisores y serializa las integraciones. La limitación documentada del Orchestrator de Google con un agente principal personalizado no deshabilita `run_workflow`. La cuestión es si se toman las mismas decisiones, especialmente cuando falla algo.

Comparé `plugins/aether-agy/workflows/run.py` en `6a619d1` con `plugins/aether/workflows/run.workflow.js` en `fd0ff21`. No atribuyo cada diferencia a un defecto de Google: varias son decisiones de las dos implementaciones, basadas en versiones distintas.

1. **Pruebas fallidas.** En JavaScript, un control determinista con `pass: false` se trata antes de llamar al supervisor (`run.workflow.js:1569–1592`). En Python, el resultado va al supervisor como parte de su mensaje (`run.py:584–606`). Se puede consumir otra llamada para juzgar algo que las pruebas ya rechazaron.
2. **Aprobación contradictoria.** Si el supervisor aprueba pero informa un problema bloqueante, JavaScript convierte la aprobación en reintento (`run.workflow.js:1619–1625`). Python recoge los hallazgos y, si recibe `approve`, solicita la integración (`run.py:611–628`). Esto no implica que Git acepte el cambio: subsisten otros controles. La decisión previa sí es distinta.
3. **Resultados del proveedor.** JavaScript distingue `violation` y `blocked` de un fallo de infraestructura (`run.workflow.js:685–692`). En el tramo de resultados de Python solo se retorna directamente un `ok` válido y el resto cae en la ruta de sustitución (`run.py:423–429`). No se debe tratar una violación del alcance como falta de cuota.
4. **Escalera real.** En la rama de agente nativo, agy traduce las combinaciones de modelo y esfuerzo a `pro`, `flash` o `inherit` (`run.py:105–110,436–448`). Cambiar de peldaño no garantiza cambiar de esfuerzo. La ruta de proceso independiente conserva más control. Además, el flujo de referencia tiene en cuenta el mínimo de revisión pedido por la tarea (`run.workflow.js:1240`), mientras que Python toma la configuración de la vista (`run.py:585–587`).
5. **Recuperación y revisión.** La referencia incorpora tratamiento de dependencias atascadas y revisión dividida por alcance (`run.workflow.js:1750–1893,1915–1975`). El flujo de agy hace una revisión del conjunto con otra selección (`run.py:690–729`). No daría por equivalente la recuperación de corridas largas.

El escenario de integración de `aether-agy/tests/workflows.test.js:203–369` usa Git y herramientas de Aether con agentes simulados y compila con `--no-lanes`. Sirve para el camino básico; no demuestra cómo se comportan varios proveedores reales en esos cinco casos. La base de Claude tampoco se debe traducir a ciegas: hay incidencias abiertas sobre repeticiones de la revisión final (#361), la base de unidades relanzadas (#363) y fallas del entorno de Codex (#385, #396).

**Conclusión:** en agy hay un port funcional pero no equivalente. En Codex es posible ejecutar y supervisar el trabajo a través de sus interfaces. No encontré una garantía nativa de que la combinación de subagentes reproduzca las decisiones de Aether. La capacidad de lanzar tareas en paralelo no es lo que falta.

## 4. Motor propuesto: extraer, no reescribir

Un coordinador local y sin modelo por corrida, con el flujo en Node.js. El plugin del anfitrión inicia, consulta y presenta el trabajo. Los ejecutores de cada CLI hacen tareas concretas y devuelven resultados. **La CLI que habla con el usuario y la que implementa una tarea son dos decisiones independientes.**

- **Reutilizar:** compilador, reglas de escalamiento, selección por cuota, worktrees, validaciones, registro de resultados, exámenes y revisión. Separar una sola vez las decisiones hoy incrustadas en el workflow de JavaScript.
- **Hacer explícito:** trabajo listo, intento en marcha, validación, revisión, integración, bloqueo y cierre. Reservar presupuesto antes de lanzar cada intento. Registrar identificador, base, resultado y evidencia para que reanudar no implique repetir un efecto ya hecho.
- **Adaptar por proveedor:** arrancar, esperar, cancelar y recuperar el resultado; validar el esquema y anotar el modelo y el esfuerzo efectivos si el proveedor los devuelve. Separar recuperación del trabajo y reactivación de la interfaz del Lead.
- **No construir:** otro chat, un SDK general de agentes, una nueva infraestructura de memoria o un servicio central permanente por defecto. El precio de salir del mecanismo nativo es que los procesos externos quizá no aparezcan como subagentes en la interfaz de cada proveedor.

**Por qué es una vía corta:** `tests/workflow-harness.js:35–39,344–347` ya ejecuta bajo Node el cuerpo JavaScript sustituyendo `agent`, `parallel`, `phase`, `log` y otras entradas del entorno. Es evidencia de una frontera aprovechable, no de un motor listo: `pipeline` está prohibido en ese simulador y los agentes son dobles de prueba. Extraería las decisiones a un módulo compartido, sin evaluar scripts arbitrarios ni convertir el simulador en producción.

**Para respetar la política de versiones:** fijar el mismo contrato y la versión exacta del motor en cada paquete. Codex avanza en las minors. Claude Code y agy conservan su versión probada hasta la siguiente major, salvo correcciones críticas. No enlazar los tres plugins a una copia global que cambie con cada minor. Los datos compartidos deben seguir siendo legibles y no perder campos al escribir desde una versión anterior.

## 5. Prueba decisiva antes de ampliar el port

Usaría un solo plan de tres unidades: A y B son independientes; C necesita que ambas estén integradas. Ejecutarlo primero con respuestas controladas y después, con autorización, con Codex como Lead y al menos un trabajador externo. Repetir con agy como Lead usando las mismas entradas. La referencia es la secuencia de decisiones, no que los modelos redacten lo mismo.

1. A y B coinciden en el tiempo, escriben en worktrees distintos y respetan sus archivos. C no arranca antes de la integración de ambas.
2. Si A falla sus pruebas, no se consulta al supervisor. Si una revisión de B aprueba con un defecto crítico, no se intenta integrar.
3. Provocar indisponibilidad antes de iniciar, bloqueo explícito y escritura fuera del alcance. Solo el primero debe sustituir al proveedor automáticamente por esa causa.
4. Interrumpir tras integrar A y antes de registrar el cierre. Al retomar, no duplicar la integración, el gasto ni la revisión final. Comprobar que C ve los dos cambios.
5. Con Claude Code ausente, demostrar que un trabajador puede terminar con el Lead en reposo y que el resultado reactiva el flujo una sola vez. Un turno automático no debe aprobar el plan ni heredar permisos de otra sesión.

**Criterio de decisión:** si Codex y agy pueden completar esta prueba con el mismo coordinador, no hace falta mantener dos traducciones del swarm. Si solo falla la notificación al Lead, corregir el adaptador del anfitrión, no reescribir el motor. El estudio no certifica que hoy se superen estas pruebas.

## Fuentes primarias

- Aether `aether--v0.56.0` y `aether-agy` `6a619d1`: archivos y líneas citados. Base del estudio anterior: `aether-agy/docs/migration-analysis.md:11–17,73–87` y `docs/live-validations.md:73–99` de ese repositorio.
- OpenAI: [Plugins](https://developers.openai.com/plugins/build/plugins), [hooks](https://developers.openai.com/codex/hooks), [subagentes](https://developers.openai.com/codex/subagents), [ejecución no interactiva](https://developers.openai.com/codex/noninteractive) y [App Server](https://developers.openai.com/codex/app-server).
- Codex `rust-v0.179.0`: [manifiesto](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/plugin/src/manifest.rs#L17-L25), [argumentos de turnos](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server-protocol/schema/json/v2/TurnStartParams.json), [subagentes](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L650-L735) y [prueba de un hook que termina en reposo](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/tests/suite/hooks.rs#L2052-L2144).
- Google: [Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows/), [subagentes](https://antigravity.google/docs/subagents/) y [ejecución no interactiva](https://antigravity.google/docs/cli/headless/). Las páginas son documentación viva; las opciones de invocación se contrastaron con la ayuda de agy 1.6.1. Las pruebas históricas del port corresponden a agy 1.5.30–1.5.31.
