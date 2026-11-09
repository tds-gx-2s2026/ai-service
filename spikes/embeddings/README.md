# Spike: modelo de embeddings

Objetivo: elegir entre Titan Text Embeddings v2 y Cohere Embed multilingüe (y la dimensión)
antes de crear el índice vectorial en Atlas. Cambiarlos después obliga a re-embeber todo.

El modelo se usa de tres formas en la propuesta, y el dataset tiene un archivo para cada una:

| Uso | Archivo | Qué mide |
|---|---|---|
| Feed «Para vos» (post ↔ post) | `data/posts.jsonl` | Si los vecinos de un post son de su mismo tema |
| Explorar (pregunta ↔ post) | `data/queries.jsonl` | Si la búsqueda trae los posts esperados, y si no trae nada cerca cuando no hay respuesta |
| Caché de verificaciones (afirmación ↔ afirmación) | `data/claims.jsonl` | Si el umbral 0,92 separa paráfrasis de afirmaciones casi iguales pero distintas |

## Dataset v2

### `posts.jsonl` (170)

| Campo | Descripción |
|---|---|
| `id` | `pNNN`, único |
| `topic` | Uno de los 10 temas (ver `validate_dataset.py`) o `ruido` |
| `text` | ≤ 280 caracteres (mismo límite que post-service) |
| `secondary_topic` | Opcional. Otro tema al que el post también pertenece. Un vecino de cualquiera de los dos temas cuenta como acierto |
| `hard` | Opcional. `true` si el post no usa las palabras obvias de su tema |

- p001–p100: los 100 posts de v1 (10 por tema). `confusable_with` pasó a llamarse `secondary_topic`.
- p101–p150: 5 posts difíciles por tema, sin las palabras obvias, con jerga, oraciones a medias o mezcla con inglés.
- p151–p170: 20 posts de `ruido` («buen día», «+1», emojis, links). No son vecinos correctos de nadie.
  Sirven para ver cuánto ensucian el vector de gustos y los resultados de búsqueda.

### `queries.jsonl` (40)

`{id, query, relevant: [post ids]}`. 30 consultas con posts esperados y 10 con `relevant: []`.
Las sin respuesta tienen trampas a propósito (p. ej. «biblioteca», «torneo», «cuota» aparecen en posts que
no responden la pregunta). Con Cohere, embeber las consultas con `input_type: search_query` y los posts con
`search_document`.

### `claims.jsonl` (36 pares)

`{id, kind, same, a, b}`:

- `paraphrase` (15, `same: true`): la misma afirmación dicha de otra forma. La caché debería reusarla.
- `near_miss` (18, `same: false`): cambia un solo dato (materia, día, sede, número, línea de tren,
  o el sentido de la afirmación). Reusar el resultado sería mostrar un veredicto equivocado.
- `unrelated` (3, `same: false`): control.

## Qué mide `spike.py`

| Uso | Métrica |
|---|---|
| Posts | % de posts cuyo vecino más cercano comparte tema (principal o secundario), y p@10 = % de los 10 vecinos que lo comparten, separado en normales y difíciles. El `ruido` queda en el pool como distractor, pero no se evalúa. También: % de `ruido` en el top 10 |
| Explorar | recall@5 y @10 en las 30 con respuesta, con recall@k = aciertos / mín(k, relevantes) para que una consulta con 7 relevantes pueda llegar a 1. Para las 10 sin respuesta: «separa sin respuesta», la probabilidad de que una consulta con respuesta tenga mejor similitud top-1 que una sin respuesta (0,5 = azar) |
| Afirmaciones | Similitud mínima de las paráfrasis, máxima de los pares distintos, cuántas paráfrasis se reusan y cuántos reusos indebidos hay a 0,92, y cuántas paráfrasis se reusarían con el umbral más bajo sin reusos indebidos |

Contra TF-IDF se compara item por item (el mismo post o consulta con los dos modelos), con intervalos de
95% por bootstrap. Si el intervalo de la diferencia no incluye 0, no se explica por qué posts tocaron.

### Base de comparación: TF-IDF

| Métrica | TF-IDF |
|---|---|
| Vecino del mismo tema | 29% (IC 21–36%), 43 de 150 |
| p@10 normales / difíciles | 22% / 17% |
| Explorar: recall@5 | 65% (IC 50–79%) |
| Separa sin respuesta | 0,72 |
| Afirmaciones: paráfrasis mín / distinta máx | 0,160 / 0,817 |

El vocabulario de TF-IDF sale de todos los textos del dataset. Si saliera sólo de los posts, en un
`near_miss` como «Mitre» / «Sarmiento» la palabra que cambia se descartaría y el par daría similitud 1.

## Cómo correrlo

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python spike.py                                   # sólo TF-IDF, sin Bedrock

aws login --remote --profile tds-group-2                    # ver la guía de Bedrock
AWS_PROFILE=tds-group-2 BEDROCK_REGION=us-east-1 \
  .venv/bin/python spike.py --models tfidf titan cohere     # 256, 512 y 1024 dimensiones
```

- Si el tutor da ARNs de inference profile para los modelos de embeddings, pasarlos en `TITAN_MODEL_ID` y
  `COHERE_MODEL_ID`. Con un ARN, indicar `COHERE_VERSION=v3` o `v4`, porque cambia el formato del request.
  Cohere v3 sólo devuelve 1024 dimensiones; v4 admite 256, 512 y 1024.
- Los embeddings se cachean en `cache/` (no se commitea). Repetir la corrida no vuelve a llamar a Bedrock.
  Una corrida completa son ~250 textos por configuración: bastante menos de un centavo de dólar.
- El resultado por post, consulta y par queda en `results/results.json`.

Todavía falta para la eval del feed de la sección 5: los usuarios sintéticos, fechas y likes en los posts
(para recencia y popularidad), y llegar a ~300 posts.

```bash
python3 validate_dataset.py
```
