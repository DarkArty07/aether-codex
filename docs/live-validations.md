# Validación con modelos reales

**21 y 22 de diciembre de 2026 · Linux sobre WSL2.** Se probaron el paquete local 0.1.0 y su corrección 0.1.1 en perfiles temporales. El entorno usó Codex CLI 0.179.0 con `gpt-6.2-sol` y `gpt-6-luna`, Claude Code 2.1.354 con `claude-opus-5-6`, Node 22.23.2, Git 2.53.0 y Bubblewrap 0.11.1.

**Resultado.** El diseño quedó aprobado. Los dos proyectos integraron sus tareas en ramas aisladas y terminaron en `needs-review` por tres observaciones menores en total. Las copias ajustadas pasaron 10 y 62 pruebas respectivamente. Se preservan los dictámenes originales. Las copias ajustadas se comprobaron localmente y quedaron sin una segunda revisión de modelos.

## Método

Los proveedores recibieron tareas de dos proyectos Git desechables. Las solicitudes, comprobaciones, ediciones, pruebas, commits e integraciones pasaron por el código del plugin instalado. Las llamadas de los roles usaron los ejecutores reales. La autorización del usuario se limitó a esta validación. El banco de pruebas comprobó los identificadores, archivos, límites y huellas en la interfaz de integración del coordinador. Los registros de laboratorio se mantuvieron separados del proyecto y del perfil habitual.

La repetición del saludo y el diseño se ejecutaron durante el desarrollo de 0.1.1. Después se ajustó la detección de procesos interrumpidos. La activación del Lead y la implementación de la etiqueta se ejecutaron con la copia instalada que coincide con el código final del plugin.

## Tres tareas con dos proveedores

El banco de pruebas preparó el [plan de ejemplo](../plugins/aether-codex/examples/tasks.md) mediante la interfaz del coordinador. Claude escribió dos módulos independientes para normalizar el nombre y elegir la fórmula de saludo. Una tercera tarea debía usar ambos módulos. Codex supervisó cada entrega y revisó el conjunto. La activación de la skill desde un hilo real se probó en el segundo proyecto.

| Evidencia de la repetición con 0.1.1 | Resultado |
| --- | --- |
| Ejecución | `20261222-000424-1924` |
| Solapamiento de los dos primeros implementadores en worktrees distintos | 7,731 s |
| Corte controlado después del primer merge, antes de registrar su cierre | Cuatro llamadas contabilizadas. El estado local conservó `merging`. |
| Reanudación | Git acreditó el primer merge. La segunda unidad ya estaba aprobada. La siguiente llamada fue el tercer implementador. |
| Dependencias | El commit padre de la tercera unidad contenía los dos primeros merges. |
| Historial de la rama de laboratorio | Tres merges, en orden `b3918a92`, `c8fc9056` y `4d8e5915`. La rama inicial quedó limpia. |
| Llamadas de rol | Tres implementaciones de Claude, tres supervisiones de Codex y una revisión final de Codex. |
| Comprobación independiente | Pasaron 9 pruebas de Node y 35 aserciones adicionales con nombres vacíos, espacios, acentos, caracteres no latinos y ambos tratamientos. |

El revisor devolvió `ready-with-fixes` y el coordinador dejó `needs-review`. El ejemplo generado cubría los dos casos solicitados, pero omitía las combinaciones cruzadas. Además, una prueba exigía una forma adicional de importar `formula`. Se añadieron los dos casos y se retiraron el alias y su prueba en una copia separada. Pasaron 10 de 10 pruebas. El estado de la ejecución original conserva las dos observaciones menores.

El primer ensayo, `20261221-235545-1b87`, se interrumpió con 0.1.0 y se completó después de corregir la terminal del ejecutor. Pasaron 8 pruebas y las 35 aserciones independientes. Dos supervisores solo habían podido leer el diff incluido en el mensaje. Por eso se repitió el ejercicio completo después de la corrección.

## Diseño, activación y relevo a Codex

El segundo proyecto pedía una función de inventario que reduzca el espacio en blanco de JavaScript a un espacio interior y preserve el resto del texto Unicode. Se probaron el diseño y la ejecución como solicitudes independientes.

1. **Diseño `20261222-000919-cc9c`.** GPT‑6 Luna retomó los borradores de una ejecución interrumpida. En siete llamadas, el redactor y el juez aprobaron la especificación, corrigieron dos observaciones del plan y obtuvieron la aprobación del plan y las tareas. El examinador guardó seis pruebas ocultas. Antes del siguiente paso se comprobaron las huellas del examen y de los cuatro documentos y se versionaron los documentos en el proyecto temporal.
2. **Lead en Codex.** Un hilo real de GPT‑6.2 Sol abrió la skill instalada `$aether-codex:aether` con permisos `workspace-write`. Ejecutó `doctor`, `start`, `check` y `prepare`. El plan compiló sin avisos. La solicitud `20261222-001402-16b5` quedó en `pending` y se comprobó que correspondía al hilo de origen.
3. **Relevo.** Para esta solicitud se eligió Claude y se excluyó su ejecutable del `PATH` temporal. El primer intento devolvió `UNAVAILABLE`. El coordinador pasó la misma tarea a GPT‑6.2 Sol sin pedir una nueva solicitud. El intento fallido contó para el límite de cinco llamadas.
4. **Corrección.** La primera implementación superó las 60 pruebas públicas. El supervisor pidió corregir un efecto secundario. Tras ejecutar `/(seed)/.test('seed')` y después `etiqueta('A  B')`, cambiaban `RegExp.lastMatch` y `RegExp.input`. Se reprodujo el fallo de forma independiente. El coordinador elevó el esfuerzo del implementador de `medium` a `high`. La segunda versión recorre el texto y usa `trim()` para reconocer los espacios. Incluye una prueba de regresión.
5. **Presupuesto.** El supervisor aprobó el segundo intento y el coordinador integró el cambio una vez, en `41f99a2`. La ejecución se detuvo en `paused` al alcanzar las cinco llamadas. Para validar la recuperación, el banco de pruebas amplió el límite total a seis dentro del máximo de siete del plan. Al reanudar, la siguiente llamada fue la revisión del conjunto.
6. **Revisión y examen.** El revisor devolvió `ready-with-fixes` por una omisión en las pruebas de U+180E. El commit integrado pasó 61 pruebas públicas y las 6 pruebas ocultas al primer intento. El estado quedó en `needs-review`. La implementación ya preservaba U+180E. En una copia se añadió únicamente el caso de regresión y pasaron 62 pruebas. El historial del primer commit no permite determinar si las pruebas se escribieron antes que la función.
7. **Aviso al Lead.** El hilo de origen había terminado su turno antes de arrancar el trabajo. Con un servidor local de Codex en el perfil temporal, `--notify` reactivó ese mismo hilo. Se observaron dos turnos completados en total, el de preparación y el de recepción. El segundo hizo una consulta `status ID --ack`. El estado pasó de `queued` a `acknowledged`, con un único acuse y sin otra ejecución. Esta prueba cubre una entrega con el servidor disponible.

Una comprobación independiente de la etiqueta superó 37 aserciones de exportación, normalización, repetición e idempotencia. También se comprobó la conservación del estado de `RegExp` y el tratamiento individual de los 1 114 112 puntos de código de U+0000 a U+10FFFF entre las letras A y B frente a `/\s/` de JavaScript. La rama inicial de ambos proyectos se mantuvo limpia.

## Problemas encontrados durante la validación

- **Terminal del ejecutor.** El montaje inicial de Bubblewrap impedía abrir `/dev/ptmx`. Un Writer no pudo leer la tarjeta de intención. La versión corregida crea un `/dev` privado y conserva el montaje del proyecto de solo lectura. El adaptador también detiene una respuesta si todos los intentos de abrir la terminal fallaron por ese error.
- **Activación del Lead.** Bajo `workspace-write`, el proceso de Node podía informar `EPERM` al cerrar la entrada de Git y perder la salida del subproceso del compilador. Las consultas de Git ahora omiten la entrada estándar y `check` usa el compilador dentro del mismo proceso. La prueba de instalación ejecuta `start`, `check` y `prepare` dentro del sandbox real de Codex.
- **Presupuesto.** Un primer diseño consumió sus nueve llamadas durante las correcciones. El Judge había propuesto bajar `Max agents` a dos para una tarea, dejando el cierre sin presupuesto. El compilador de 0.1.1 exige al menos dos llamadas por unidad y una revisión final. El Writer y el Judge reciben la misma regla.
- **Interrupción real.** El proceso de la siguiente prueba de diseño terminó por señal durante una revisión. El registro conservó siete respuestas y una llamada sin confirmar. Originalmente se seguía mostrando como activo. Ahora `status` comprueba el bloqueo de proceso y muestra `interrupted` y `unknown` sin alterar el historial. Se verificó en el mismo directorio mientras una nueva solicitud de diseño sí aparecía activa.

## Cómo repetir las comprobaciones sin gastar cuota

Descomprime `validacion-aether-codex-0.1.1.tar.gz` y ejecuta `node verificar.js` dentro de la carpeta extraída con Node 22. El archivo incluye los ejemplos sintéticos, sus pruebas y un resumen de las tres ejecuciones principales en `ejecuciones.json`. El verificador comprueba el código y la coherencia del resumen. Para repetir las pruebas del plugin, ejecuta `npm run check` desde el paquete del plugin.

La entrega omite los exámenes ocultos, los perfiles, las credenciales y las transcripciones. Las cifras de uso proceden de las respuestas de cada rol. Excluyen los ensayos previos y el propio hilo del Lead. No equivalen a una factura.

## Límites

Se verificó la indisponibilidad de Claude en un entorno controlado. El error por agotamiento de cuota y la distinción entre bloqueo explícito, tiempo agotado e indisponibilidad se probaron con respuestas simuladas. No se agotó una suscripción. Quedan fuera la confirmación manual en una segunda terminal, la comparación con Antigravity y la paridad completa con Aether para Claude Code.

