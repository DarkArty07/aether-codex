# Tres módulos para un saludo

## Global Constraints

Usa módulos CommonJS de Node 22 sin dependencias. Cada unidad añade su propia prueba con node:test. Conserva el formato de los textos en español.

## Aether Execution

- Test command: `node --test`
- Max agents: 20

### Task 1: Formatear el nombre

**Aether:**
- Area: nombre
- Owns: `nombre.js`, `nombre.test.js`
- Depends on: none

Exporta la función `nombre(texto)` mediante `module.exports`. Recorta espacios al principio y al final. Para una cadena vacía devuelve `mundo`.

### Task 2: Elegir la fórmula

**Aether:**
- Area: formula
- Owns: `formula.js`, `formula.test.js`
- Depends on: none

Exporta una función `formula(formal)` mediante `module.exports` que devuelva `Buenos días` para true y `Hola` para false.

### Task 3: Componer el saludo

**Aether:**
- Area: saludo
- Owns: `saludo.js`, `saludo.test.js`
- Depends on: Task 1 — normaliza el nombre
- Depends on: Task 2 — elige la fórmula

Exporta `saludo(texto, formal)` mediante `module.exports`. Usa ambos módulos. Prueba que `saludo(' Ana ', true)` devuelve `Buenos días, Ana` y `saludo('', false)` devuelve `Hola, mundo`.
