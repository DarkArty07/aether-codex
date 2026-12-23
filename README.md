# Aether Codex

**0.3.2 · Versión local para Linux y WSL2.** Ejecuta `aeth-codex` en un proyecto Git para abrir Codex con el Lead de Aether. Desde un hilo puedes preparar un diseño revisado, comprobar tareas y encargar una ejecución en ramas aisladas. El coordinador sigue trabajando en su propia terminal mientras el hilo está en reposo. Claude Code es opcional.

El plugin incluye el código que utiliza de Aether 1.1.3. Se probó con Node 22.23.2, Git 2.53, Codex CLI 0.179.0, `flock` y Bubblewrap 0.11.1 con espacios de usuario y `--tmp-overlay`. No requiere paquetes npm ni repositorios hermanos para funcionar. Para usar modelos necesitas una sesión autenticada del CLI elegido.

El [informe de validación con modelos reales](docs/live-validations.md) documenta las pruebas de 0.1.0 y 0.1.1 con Claude Opus 5.6, GPT‑6.2 Sol y GPT‑6 Luna. El lanzador de 0.2.0 se comprobó en la terminal real de Codex con un servidor local simulado.

Al reanudar un enjambre, las pruebas que fallan únicamente fuera del alcance se verifican una vez más. Si el fallo continúa, el Lead recibe la unidad para revisión sin gastar otro intento del modelo. Las ubicaciones TAP de `/work` se interpretan dentro de la copia aislada. Una lección conserva su identidad si cambia la línea o el orden del alcance.

## Instalación local

Desde la raíz de este repositorio o del paquete descomprimido, ejecuta una vez el instalador.

```bash
bash scripts/install-local.sh
```

Esto registra el origen local en el perfil actual de Codex, instala el plugin y crea el enlace `~/.local/bin/aeth-codex`. Conserva la carpeta de origen. El instalador se puede repetir desde la misma carpeta para actualizar la copia del plugin. Respeta los comandos existentes y la configuración de tu shell.

## Abrir el Lead

Entra en el proyecto Git donde quieras trabajar y ejecuta el comando.

```bash
aeth-codex
```

También puedes escribir la tarea en el mismo comando.

```bash
aeth-codex "Revisa el proyecto y dime qué está pendiente"
```

En el primer arranque, revisa las dos entradas de Aether en la pantalla de confianza o en `/hooks`. Codex omite los hooks que aún esperan revisión. Consulta la [guía oficial de hooks](https://learn.chatgpt.com/docs/hooks) y la de [plugins locales](https://developers.openai.com/plugins/build/plugins).

Si ya tienes un hilo de Codex abierto con el plugin disponible, puedes invocar la skill directamente.

```text
$aether-codex:aether Activa el Lead, revisa el proyecto y dime qué está pendiente.
```

Para probar la lectura del plan sin instalar el plugin, iniciar modelos ni modificar tu proyecto, ejecuta desde esta carpeta lo siguiente.

```bash
node plugins/aether-codex/bin/aether-codex check plugins/aether-codex/examples/tasks.md
```

El [ejemplo](plugins/aether-codex/examples/tasks.md) tiene dos tareas independientes y una tercera que necesita ambas. Para implementar, el proyecto debe tener al menos un commit, identidad de Git y un árbol limpio con el plan versionado. El Lead muestra el comando de aprobación para otra terminal. El resultado queda en `aether-codex/<id>`. El dueño decide cómo incorporarlo.

## Guardar memoria y lecciones

En un hilo con el Lead activo puedes pedir «Recuerda que el almacén de este proyecto se llama Violeta» o «Guarda la lección de comprobar el lote antes de facturar, solo para src/inventory.js». Para una preferencia común a todos tus proyectos, indícalo explícitamente.

La versión 0.3.2 incluye dos herramientas locales de escritura. Codex puede pedir confirmación. El recuerdo se añade al índice compartido de Aether y la lección queda en el registro del proyecto. El Lead solo confirma el guardado cuando la herramienta lo acredita. El [detalle de acceso, alcance y lectura](docs/usage.md#memoria-y-lecciones) explica los límites.

## Qué incluye

- El [flujo de diseño](docs/design.md) transforma una intención en especificación, plan, tareas y examen oculto. El Judge revisa por separado y el dueño conserva la decisión de ejecutar.
- El coordinador limita concurrencia y llamadas, valida archivos, ejecuta pruebas, escala los intentos fallidos, integra de uno en uno y pide una revisión del cambio completo.
- Codex es el ejecutor predeterminado. Con `--provider claude` los implementadores intentan usar Claude y pasan a Codex si falta el ejecutor o se agota su cuota. Los bloqueos explícitos se presentan al dueño.
- La [guía de uso](docs/usage.md) describe la aprobación, el aislamiento, la recuperación, las notificaciones y los límites de la evidencia. El [estudio de portabilidad](docs/migration-analysis.md) conserva la investigación histórica sobre 0.56.0.

## Desarrollo y verificación

```bash
npm run check
npm run package
bash scripts/smoke-install.sh dist/aether-codex-0.3.2.tar.gz
```

`npm run check` valida el manifiesto y la procedencia del núcleo y ejecuta pruebas con roles simulados, Git y comandos locales reales. `npm run package` genera el archivo comprimido y su SHA-256 en `dist/`. La última prueba usa un perfil temporal aislado, el CLI de Codex real y un servidor de respuestas simulado en la interfaz local. Comprueba la instalación, la skill y los hooks. Ejecuta el plan de ejemplo con siete llamadas al CLI y verifica las tres integraciones. Abre `aeth-codex` en una pseudoterminal con `script` de util-linux y comprueba que el primer turno incluye la skill instalada. No se utiliza el perfil de trabajo ni se consulta un proveedor.

El núcleo está fijado en `plugins/aether-codex/core/origin.json`. Para reproducir la importación se necesita una copia local de `aether-plugin` con el commit `3af6fe8` y ejecutar `node scripts/import-core.js /ruta/a/aether-plugin`. El importador adapta las pruebas de `common.js` a Bubblewrap y cierra la entrada estándar que las consultas de `git.js` dejan sin usar. El coordinador y los ejecutores de Codex viven fuera del núcleo.

Licencia [MIT](LICENSE). Se conservan los [avisos de atribución de Aether](plugins/aether-codex/NOTICE).
