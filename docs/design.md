# Diseño revisado

El diseño parte de la intención del dueño y termina en documentos revisados y un examen de aceptación guardado fuera de Git. El flujo está en `plugins/aether-codex/lib/design.js`. Adapta `workflows/design.workflow.js` y los roles de Aether 1.0.0 al anfitrión Codex. La [guía de uso](usage.md) explica cómo prepararlo y autorizarlo desde el CLI.

## Contrato para el coordinador

```js
const { design } = require('./plugins/aether-codex/lib/design.js')
const result = await design({ cwd, intent, feature, invoke })
```

| Entrada | Significado |
| --- | --- |
| `cwd` | Ruta absoluta de la raíz de un worktree de Git con al menos un commit. |
| `intent` | Texto del dueño. Si la tarjeta existe, su contenido debe coincidir. Si falta, el coordinador la crea. |
| `feature` | Identificador como `001-demo`, sin el prefijo `specs/`. |
| `invoke` | Función asíncrona que ejecuta cada ronda y devuelve el objeto de respuesta del rol o lanza una excepción. |

Cada `invoke({ role, prompt, cwd, schema, readOnly })` recibe el worktree desechable de esa ronda, las instrucciones del rol y un esquema JSON estricto. El adaptador de Codex incorpora las reglas de transporte y recoge las propuestas de archivos en `edits`. Valida las rutas, aplica los cambios permitidos y devuelve al flujo los campos del esquema original. El Judge siempre recibe `readOnly` y carece de canal de edición.

Cada ronda admite una repetición de llamada cuando el error es recuperable y una corrección de respuesta cuando el resultado es inválido. Hay tres llamadas como máximo en una ronda. `retryable: false` detiene las repeticiones. El coordinador aplica también el presupuesto global.

## Decisiones del flujo

1. El Writer redacta `spec.md`. Si deja marcas `[NEEDS CLARIFICATION]`, la respuesta contiene las preguntas para el dueño.
2. El Judge revisa la especificación. Una aprobación con un hallazgo `blocking` o `major` exige revisar el texto. Un rechazo abre una disputa.
3. El Writer produce `plan.md` y `tasks.md` en una sola ronda. El compilador verifica ambos con los documentos aprobados en una copia limpia. Si falla devuelve los errores al Writer una vez.
4. El Judge revisa el plan y las tareas. Tanto la especificación como el conjunto de plan y tareas admiten hasta tres revisiones y dos correcciones.
5. El Examiner recibe intención, especificación y plan. Su copia omite `tasks.md`. Propone pruebas y `.aether/exam/exam.json`. El núcleo valida el inventario y guarda los archivos fuera del proyecto. Los comandos se ejecutan al cierre del swarm después de la autorización de su dueño.

Todos los worktrees de diseño parten del mismo commit bajo `.aether/worktrees/design/`. A cada ronda solo pasan los documentos que necesita. Se rechazan enlaces y cambios del Judge sobre los textos revisados. Si el dueño modificó un documento durante la ronda, se respeta su cambio y se detiene la publicación. Al terminar se retira el worktree temporal.

## Resultados

Con entradas válidas se devuelven `feature`, `base`, `documents` con la ruta y SHA-256 de cada documento, `verdicts` y `writerQuestions`. El campo `given` conserva el veredicto literal del Judge.

| Estado interno | Datos y tratamiento |
| --- | --- |
| `approved` | Incluye `proposals`, `complexity` y `exam`. La aprobación técnica requiere una autorización independiente antes de implementar. |
| `clarify` | Las `questions` permiten actualizar la intención y preparar otra solicitud. |
| `dispute` | Incluye documento, causa, hallazgos, postura del Writer y si todos los arreglos mayores son mecánicos. |
| `failed` | Devuelve el paso y una explicación. Los borradores publicados quedan disponibles. |

Si la revisión termina con éxito pero `exam.status` no es `stored`, el coordinador devuelve `needs-review`. El registro en `.aether/codex/designs/` impide asociar por accidente un examen antiguo a un diseño nuevo. El examen no se incluye en la salida del diseño ni en los mensajes de los demás roles. Los CLI trabajadores ven una carpeta vacía en el lugar del almacén de exámenes. La terminal del dueño muestra sus comandos al autorizar el swarm.

## Alcance y evidencia

El Writer prepara el plan y las tareas juntos y deja los commits al dueño. La versión local omite el diseño corto, el mapa de código, la búsqueda externa de skills y la dirección de arte. Si falla únicamente el examen se vuelve a preparar el diseño con sus borradores.

`tests/design.test.js` cubre las decisiones y los límites con agentes simulados. `tests/pipeline.test.js` conecta diseño, transporte de ediciones, aprobaciones simuladas, comprobación de documentos, compilación, Git y ejecución real de las pruebas de aceptación.
