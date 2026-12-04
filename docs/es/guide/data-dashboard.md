---
title: Panel de Datos
description: Explora conjuntos de datos, ejecuta consultas de solo lectura y crea tableros — todo desde el Crow's Nest.
---

# Panel de Datos

El Panel de Datos es un complemento (bundle) que convierte a Crow en una plataforma ligera de exploración de datos. Navega las tablas de un conjunto de datos, ejecuta SQL de solo lectura y crea tableros que Crow renderiza como una página que abres y actualizas cuando la necesitas.

## Visión General

Instala el complemento del Panel de Datos para obtener un nuevo panel en el Crow's Nest con tres pestañas:

| Pestaña | Propósito |
|---|---|
| **Datos** | Elige un conjunto de datos, mira sus tablas y sus recuentos de filas, y ejecuta una consulta de solo lectura tras el interruptor del SQL |
| **Nuevo tablero** | Crea un tablero a partir de un origen, una tabla y unos bloques, y guárdalo |
| **Mis tableros** | Abre, edita, actualiza, aprueba o elimina tus tableros |

## Primeros Pasos

Instala el complemento:

```
"Instala el panel de datos"
```

O por CLI:

```bash
crow bundle install data-dashboard
crow bundle start data-dashboard
```

El Panel de Datos aparece en la barra lateral del Nest después de la instalación.

## Datos

La pestaña Datos lista cada base de datos registrada como [backend de datos](/es/guide/data-backends). Elige una con el menú **Conjunto de datos**.

Después la pestaña muestra las **Tablas** del conjunto de datos con sus recuentos de filas. Selecciona el nombre de una tabla para ejecutar `SELECT * FROM … LIMIT 100` sobre ella, o abre **Mostrar el SQL** y escribe tu propia instrucción.

Una consulta es de solo lectura, una sola instrucción, y se detiene a los 10 segundos. La tabla de resultados muestra las primeras 100 filas. Tres respuestas cubren todo lo que puede salir mal:

- la instrucción se rechaza (más de una instrucción, o cualquier cosa que cambiaría los datos);
- la consulta tardó más de 10 segundos y se detuvo;
- la consulta no se pudo ejecutar — revisa los nombres de las tablas y columnas.

```sql
SELECT county, COUNT(*) as filings
FROM tax_returns
WHERE year = 2025
GROUP BY county
ORDER BY filings DESC
LIMIT 20;
```

## Nuevo tablero

Un tablero es una página hecha con un origen y los bloques que coloques en ella. Nunca se envía por correo ni se programa: lo abres y lo actualizas cuando quieres ver los números.

1. Ponle un **Nombre del tablero**.
2. Elige **De dónde vienen los datos**: un conjunto de datos, un archivo del espacio de trabajo del proyecto (CSV o JSON), un archivo CSV en la web, JSON de una dirección web, un canal de noticias (RSS) o alertas de tu correo.
3. Para un conjunto de datos, elige su **Tabla** y sus **Columnas**, añade un filtro si lo necesitas, elige por qué columna **Ordenar por** y el límite de filas. **Mostrar el SQL** muestra la instrucción que producen tus elecciones.
4. Añade bloques: **Añadir un gráfico** (barras, barras agrupadas, líneas, dispersión o circular), **Añadir una tabla**, **Añadir un mapa coloreado**, **Añadir texto**. Usa **Subir**, **Bajar** y **Quitar** para ordenarlos.
5. **Vista previa** guarda un borrador y muestra el tablero tal como se verá. **Guardar tablero** lo escribe.

Un tablero puede tener como máximo 40 gráficos y mapas. Una vez guardados los bloques, el tablero es un borrador: aparece como **Esperando tu aprobación** en la pestaña **Mis tableros** hasta que lo apruebas.

## Mis tableros

La pestaña Mis tableros lista los tableros que te pertenecen, cada uno con su estado en palabras.

- **Abrir** abre la página renderizada más reciente del tablero.
- **Editar** vuelve a abrir el constructor en ese tablero; guardar escribe una versión nueva.
- **Actualizar ahora** ejecuta el tablero otra vez y renderiza una versión nueva.
- **Esperando tu aprobación** y **Aprobar y publicar** publican el tablero después de una vista previa de la versión actual.
- **Eliminar** borra el tablero y sus versiones guardadas, después de preguntar.

## Modelo de Seguridad

- **Solo lectura** — Los conjuntos de datos se abren en solo lectura: una sentencia por consulta (`SELECT`, `WITH`, `EXPLAIN`, `PRAGMA`, `VALUES`), y el propio SQLite rechaza cualquier cambio. Crow no escribe en los conjuntos de datos; `crow_data_write` está desactivada. Carga los datos con tus propias herramientas.
- **Restricción de rutas** — Un conjunto de datos debe estar en la carpeta `datasets/` de la carpeta de datos o en la carpeta `databases/` de un proyecto. Las bases de datos propias de Crow (`crow.db`, `tasks.db`) se rechazan, también mediante enlaces simbólicos o duros.
- **Límites de filas, tamaño y tiempo** — Una consulta devuelve como máximo 5.000 filas (8 MB), contadas a medida que se leen, y se detiene a los 10 segundos.
- **Un tablero guardado lee solo lo que aprobaste** — el origen de un tablero, su consulta y los bloques que la leen forman parte de lo que Crow sella cuando lo apruebas. Cambiar cualquiera de ellos significa aprobarlo de nuevo.

## Próximos Pasos

- [Backends de Datos](/es/guide/data-backends) — Registra bases de datos externas
- [Compartir Datos](./data-sharing) — Comparte bases de datos con otros usuarios de Crow
- [Arquitectura del Panel de Datos](/es/architecture/data-dashboard) — Análisis técnico profundo
- [Extender el Dashboard](/es/developers/data-dashboard) — Agrega tipos de gráficos y exportadores