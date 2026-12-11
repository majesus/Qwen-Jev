# Qwen-Jev Screening

Aplicación web para **clasificar registros tabulares** (por ejemplo, referencias bibliográficas en un cribado de revisión sistemática) mediante el modelo [`novyn/Qwen4-35B-A3B-Decision-Model`](https://huggingface.co/novyn/Qwen4-35B-A3B-Decision-Model). El usuario carga un CSV o XLSX, edita las preguntas y criterios de clasificación, ejecuta el proceso y exporta los resultados.

> **Nota de interpretación.** La petición original mencionaba una aplicación «estilo mediaESS». Se ha interpretado como una herramienta de cribado y clasificación de registros, similar a los asistentes de revisión sistemática. Si se refería a otra cosa, indíquelo y se ajustará.

## Inicio rápido (sin GPU)

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Abra <http://localhost:8000>, pulse **Usar dataset de ejemplo**, continúe a **Criterios** y pulse **Clasificar dataset**. Por defecto se utiliza el motor *demo*, una heurística léxica determinista pensada solo para probar la interfaz: **sus resultados no tienen valor clasificatorio**.

## Versión estática en GitHub Pages

La misma interfaz funciona **sin servidor**: la lectura de CSV/XLSX, el motor demo, las llamadas a la API y la exportación se ejecutan en el navegador. Limitaciones: el **modelo local no está disponible** y el endpoint OpenAI debe permitir CORS desde el dominio de Pages (en Ollama, `OLLAMA_ORIGINS=*`; en vLLM, `--allowed-origins`) y servirse por HTTPS. La clave de API quedaría visible en el navegador: no use claves con permisos amplios.

Para publicarla, una vez fusionado en `main`, active **Settings → Pages → Source: GitHub Actions**; el flujo `.github/workflows/pages.yml` ejecuta las pruebas y despliega el sitio en `https://<usuario>.github.io/Qwen-Jev/`. Para probarla en local: `python -m http.server` sobre una carpeta que contenga `index.html`, `static/` y `data/` como los genera ese flujo.

## Flujo de uso

1. **Datos.** Arrastre un CSV/TSV/XLSX (hasta 20 000 filas, primera fila con encabezados) o use el dataset de ejemplo (`data/sample_dataset.csv`, 24 registros). Seleccione qué columnas lee el modelo; se concatenan como `columna: valor`.
2. **Criterios.** Cada pregunta es de uno de tres tipos, que corresponden a los métodos del modelo:
   - **Elección entre opciones** (`choice`): 2–255 etiquetas con su descripción; devuelve la etiqueta y una distribución de probabilidad.
   - **Sí / No** (`noul`): un criterio afirmativo y otro negativo; devuelve la probabilidad de que se cumpla el primero, con umbral configurable.
   - **Escala ordenada** (`score`): niveles de menor a mayor; devuelve la puntuación esperada y el nivel más próximo.

   Los cambios se guardan automáticamente en el navegador. Los criterios pueden **exportarse e importarse** como JSON (`criterios.json`) para reutilizarlos o compartirlos. El conjunto inicial está en `data/default_config.json`.
3. **Resultados.** Progreso en vivo, resumen por pregunta (pulse una barra para filtrar), búsqueda de texto, filtro de baja confianza y panel de detalle por registro con todas las probabilidades. Exportación a **CSV** y **XLSX** con las columnas originales más etiqueta, confianza, puntuación y probabilidades de cada pregunta.

## Motores de inferencia

Se configuran desde el botón **Motor** de la cabecera.

| Motor | Uso | Observaciones |
|---|---|---|
| **Demo** | Probar la interfaz sin GPU | Heurística léxica; no es el modelo. |
| **Modelo local** | Uso real del Decision Model | Carga `qwen4_decision.Decider` desde la carpeta indicada. |
| **API compatible con OpenAI** | vLLM, Ollama, LM Studio, OpenAI… | Cualquier endpoint `/chat/completions`. |

### Modelo local (recomendado para resultados reales)

Según la model card, el Decision Model **no genera texto**: sustituye la capa de salida por una cabeza de decisión y devuelve probabilidades en un único paso hacia delante. No se publica como un modelo de `transformers` ni como servidor OpenAI, por lo que debe cargarse con su cargador propio. Requisitos indicados por el autor: Python 3.12, descarga del modelo base de unos 114 GB en el primer uso, y una GPU de 96 GiB con 128 GiB de RAM (configuración probada). Los registros de más de 16 384 tokens son rechazados, no truncados (la aplicación recorta el texto de forma conservadora a unos 48 000 caracteres).

```bash
hf download novyn/Qwen4-35B-A3B-Decision-Model --local-dir qwen4-decision
pip install -r qwen4-decision/requirements.txt
uvicorn app.main:app
```

En el diálogo del motor elija **Modelo local** e indique `qwen4-decision`. El modelo se carga una sola vez y se procesa en serie.

### API compatible con OpenAI

Útil si dispone de un endpoint con un LLM generalista. Se indican URL base (por ejemplo `http://localhost:8000/v1` para vLLM o `http://localhost:11434/v1` para Ollama), nombre del modelo y, si procede, la clave. **Advertencia:** este modo no accede a la cabeza de decisión; se solicita al LLM una respuesta JSON, por lo que las probabilidades son *autoinformadas* y no equivalen a las del Decision Model. La clave se guarda en el `localStorage` del navegador y se envía al servidor de la aplicación en cada ejecución; no la use en un servidor ajeno.

## Estructura

```
app/engines.py     motores demo, local y OpenAI
app/tabular.py     lectura de CSV/XLSX y exportación
app/main.py        API FastAPI (trabajos en segundo plano con progreso)
app/static/        interfaz (HTML/CSS/JS); static-backend.js es el backend en el navegador; vendor/ incluye SheetJS (Apache-2.0)
.github/workflows/ despliegue en GitHub Pages
data/              dataset de prueba y criterios de ejemplo
tests/             pruebas (pytest)
```

## Pruebas

```bash
pytest
```

## Limitaciones conocidas

- El estado de los trabajos se guarda en memoria: se pierde al reiniciar el servidor.
- La integración con el motor *local* sigue el ejemplo de la model card (`Decider.from_folder`, `choice`, `noul`, `score`) pero **no se ha podido ejecutar** con el modelo real por falta de GPU en el entorno de desarrollo.
- No hay autenticación: pensada para uso personal o en red local.
