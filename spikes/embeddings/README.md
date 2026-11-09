# Spike: modelo de embeddings

Objetivo: elegir entre Titan Text Embeddings v2 y Cohere Embed (y la dimensión) antes de crear el índice
vectorial en Atlas. Cambiarlos después obliga a re-embeber todo.

## Decisión

**Cohere Embed v4, 512 dimensiones.** Los posts se embeben con `input_type: search_document` y las
consultas de búsqueda con `search_query`.

- **Cohere sobre Titan.** En post ↔ post, que es lo que usa el feed, Cohere es mejor en todas las
  métricas y en 9 de los 10 temas: el vecino más cercano es del mismo tema en el 65% de los posts, contra
  57% de Titan 1024. En los posts difíciles le saca +38 puntos a TF-IDF, contra +24 de Titan. En consultas
  (Explorar) empatan.
- **512 sobre 1024.** Con Cohere, pasar de 512 a 1024 casi no cambia nada (vecino 65% en ambos, p@10 de
  48% a 51%) y ocupa el doble: ~2 KB contra ~4 KB por post. Con 30.000 posts por mes, 1024 dimensiones
  llenarían los 512 MB del tier Free de Atlas en unos 4 meses.
- **Limitaciones.** El dataset es sintético y chico (150 posts con tema), así que los intervalos son anchos
  y se pisan entre Cohere y Titan. La comparación con intervalos es contra TF-IDF, no Cohere contra Titan
  item por item. Lo que sostiene la decisión es que Cohere gana de forma consistente en casi todo.

### Caché de verificaciones: pendiente para el asistente

Ningún modelo sirve para la caché tal como está en la propuesta (similitud ≥ 0,92). Con todos, sólo 1 de 15
paráfrasis pasa 0,92 y hay 1 o 2 reusos indebidos (pares que cambian un dato, como la materia o el día).
No hay umbral que separe: el par distinto más parecido da ~0,94 y la paráfrasis menos parecida, ~0,55.
Un embedding mide de qué tema habla una frase, no si dos frases afirman lo mismo.

Se rediseña cuando se arme el asistente. La alternativa candidata: buscar candidatos con embeddings y un
umbral bajo, y que el LLM confirme si alguno es la misma afirmación. Esto afecta las secciones 2.D, 5 y 9
de la propuesta.

## Resultados

Corrida del 9/11/2026, con los inference profiles locales del grupo (`us-east-1`). El detalle por post,
consulta y par está en `results/results.json`.

### Posts (feed): ¿el vecino más cercano es del mismo tema?

| Config | Vecino | IC 95% | p@10 normales | p@10 difíciles | Ruido en top 10 |
|---|---|---|---|---|---|
| tfidf | 29% | 21–36 | 22% | 17% | 6% |
| titan-256 | 48% | 40–56 | 32% | 25% | 7% |
| titan-512 | 51% | 43–59 | 35% | 27% | 5% |
| titan-1024 | 57% | 49–65 | 43% | 33% | 3% |
| cohere-256 | 67% | 59–74 | 45% | 37% | 4% |
| **cohere-512** | **65%** | **57–72** | **48%** | **39%** | **4%** |
| cohere-1024 | 65% | 57–73 | 51% | 40% | 4% |

### Consultas (Explorar)

| Config | recall@5 | IC 95% | recall@10 | Separa sin respuesta |
|---|---|---|---|---|
| tfidf | 65% | 50–79 | 67% | 0,72 |
| titan-256 | 80% | 68–90 | 84% | 0,86 |
| titan-512 | 86% | 76–94 | 89% | 0,93 |
| titan-1024 | 85% | 75–94 | 92% | 0,91 |
| cohere-256 | 82% | 70–91 | 89% | 0,93 |
| **cohere-512** | **85%** | **78–92** | **93%** | **0,93** |
| cohere-1024 | 85% | 76–93 | 93% | 0,89 |

### Afirmaciones (caché de verificaciones, umbral 0,92)

| Config | Paráfrasis mín | Distinta máx | Reusa a 0,92 | Reusos indebidos a 0,92 | Reusa sin errores |
|---|---|---|---|---|---|
| tfidf | 0,160 | 0,817 | 0/15 | 0 | 0/15 |
| titan-256 | 0,398 | 0,942 | 1/15 | 2 | 1/15 |
| titan-512 | 0,366 | 0,928 | 1/15 | 1 | 1/15 |
| titan-1024 | 0,342 | 0,929 | 1/15 | 2 | 1/15 |
| cohere-256 | 0,558 | 0,946 | 1/15 | 2 | 0/15 |
| cohere-512 | 0,562 | 0,943 | 1/15 | 2 | 1/15 |
| cohere-1024 | 0,548 | 0,947 | 1/15 | 1 | 0/15 |

### Diferencia contra TF-IDF, item por item (puntos porcentuales, IC 95% por bootstrap)

| Config | Vecino | Vecino (difíciles) | recall@5 |
|---|---|---|---|
| titan-256 | +19 [+10, +29] | +18 [+4, +34] | +15 [+2, +28] |
| titan-512 | +23 [+13, +32] | +16 [+0, +32] | +21 [+9, +33] |
| titan-1024 | +28 [+18, +37] | +24 [+8, +40] | +20 [+10, +32] |
| cohere-256 | +38 [+29, +47] | +40 [+22, +56] | +17 [+5, +30] |
| **cohere-512** | **+36 [+27, +45]** | **+38 [+22, +56]** | **+20 [+8, +34]** |
| cohere-1024 | +36 [+27, +45] | +34 [+16, +50] | +20 [+7, +33] |

### p@10 por tema

| Tema | tfidf | titan-256 | titan-512 | titan-1024 | cohere-256 | cohere-512 | cohere-1024 |
|---|---|---|---|---|---|---|---|
| comida | 20% | 33% | 33% | 44% | 32% | 33% | 37% |
| deportes | 13% | 16% | 20% | 27% | 33% | 31% | 33% |
| eventos | 24% | 29% | 30% | 40% | 39% | 39% | 43% |
| examenes | 18% | 37% | 39% | 43% | 46% | 51% | 52% |
| inscripcion_tramites | 27% | 27% | 31% | 43% | 43% | 45% | 47% |
| intercambios | 21% | 35% | 37% | 42% | 47% | 54% | 54% |
| programacion | 15% | 37% | 39% | 47% | 45% | 52% | 52% |
| trabajo_pasantias | 23% | 22% | 29% | 33% | 48% | 45% | 54% |
| transporte_sedes | 23% | 28% | 38% | 44% | 37% | 45% | 47% |
| vivienda | 20% | 31% | 30% | 33% | 53% | 57% | 57% |

## Dataset v2

El modelo se usa de tres formas en la propuesta, y el dataset tiene un archivo para cada una:

| Uso | Archivo | Qué mide |
|---|---|---|
| Feed «Para vos» (post ↔ post) | `data/posts.jsonl` | Si los vecinos de un post son de su mismo tema |
| Explorar (pregunta ↔ post) | `data/queries.jsonl` | Si la búsqueda trae los posts esperados, y si no trae nada cerca cuando no hay respuesta |
| Caché de verificaciones (afirmación ↔ afirmación) | `data/claims.jsonl` | Si el umbral 0,92 separa paráfrasis de afirmaciones casi iguales pero distintas |

### `posts.jsonl` (170)

| Campo | Descripción |
|---|---|
| `id` | `pNNN`, único |
| `topic` | Uno de los 10 temas (ver `validate_dataset.py`) o `ruido` |
| `text` | ≤ 280 caracteres (mismo límite que post-service) |
| `secondary_topic` | Opcional. Otro tema al que el post también pertenece. Un vecino de cualquiera de los dos temas cuenta como acierto |
| `hard` | Opcional. `true` si el post no usa las palabras obvias de su tema |

- p001–p100: 10 posts por tema.
- p101–p150: 5 posts difíciles por tema, sin las palabras obvias, con jerga, oraciones a medias o mezcla con inglés.
- p151–p170: 20 posts de `ruido` («buen día», «+1», emojis, links). No son vecinos correctos de nadie.
  Sirven para ver cuánto ensucian el vector de gustos y los resultados de búsqueda.

### `queries.jsonl` (40)

`{id, query, relevant: [post ids]}`. 30 consultas con posts esperados y 10 con `relevant: []`.
Las sin respuesta tienen trampas a propósito (p. ej. «biblioteca», «torneo», «cuota» aparecen en posts que
no responden la pregunta).

### `claims.jsonl` (36 pares)

`{id, kind, same, a, b}`:

- `paraphrase` (15, `same: true`): la misma afirmación dicha de otra forma. La caché debería reusarla.
- `near_miss` (18, `same: false`): cambia un solo dato (materia, día, sede, número, línea de tren,
  o el sentido de la afirmación). Reusar el resultado sería mostrar un veredicto equivocado.
- `unrelated` (3, `same: false`): control.

```bash
python3 validate_dataset.py   # ids únicos, temas válidos, largo ≤ 280, relevantes existentes
```

Todavía falta para la eval del feed de la sección 5: los usuarios sintéticos, fechas y likes en los posts
(para recencia y popularidad), y llegar a ~300 posts.

## Qué mide `spike.py`

| Uso | Métrica |
|---|---|
| Posts | % de posts cuyo vecino más cercano comparte tema (principal o secundario), y p@10 = % de los 10 vecinos que lo comparten, separado en normales y difíciles. El `ruido` queda en el pool como distractor, pero no se evalúa. También: % de `ruido` en el top 10 |
| Explorar | recall@5 y @10 en las 30 con respuesta, con recall@k = aciertos / mín(k, relevantes) para que una consulta con 7 relevantes pueda llegar a 1. Para las 10 sin respuesta: «separa sin respuesta», la probabilidad de que una consulta con respuesta tenga mejor similitud top-1 que una sin respuesta (0,5 = azar) |
| Afirmaciones | Similitud mínima de las paráfrasis, máxima de los pares distintos, cuántas paráfrasis se reusan y cuántos reusos indebidos hay a 0,92, y cuántas paráfrasis se reusarían con el umbral más bajo sin reusos indebidos |

Contra TF-IDF se compara item por item (el mismo post o consulta con los dos modelos), con intervalos de
95% por bootstrap. Si el intervalo de la diferencia no incluye 0, no se explica por qué posts tocaron.

El vocabulario de TF-IDF sale de todos los textos del dataset. Si saliera sólo de los posts, en un
`near_miss` como «Mitre» / «Sarmiento» la palabra que cambia se descartaría y el par daría similitud 1.

## Cómo correrlo

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python spike.py                                   # sólo TF-IDF, sin Bedrock

aws login --remote --profile tds-group-2                    # ver la guía de Bedrock
AWS_PROFILE=tds-group-2 \
BEDROCK_REGION=us-east-1 \
TITAN_MODEL_ID=<ARN local de Titan> \
COHERE_MODEL_ID=<ARN local de Cohere> \
COHERE_VERSION=v4 \
  .venv/bin/python spike.py --models tfidf titan cohere     # 256, 512 y 1024 dimensiones
```

- El modelId es siempre el ARN del inference profile del grupo (lo da el tutor). Invocar el modelo directo
  da `AccessDenied`. Local va con `us-east-1`; EKS, con `us-east-2` y otros ARN.
- `COHERE_VERSION` hace falta porque el script no puede deducir la versión de un ARN, y v3 y v4 usan
  requests distintos. Cohere v3 sólo devuelve 1024 dimensiones; v4 admite 256, 512 y 1024.
- Los embeddings se cachean en `cache/` (no se commitea). Repetir la corrida no vuelve a llamar a Bedrock.
  Una corrida completa son ~250 textos por configuración: bastante menos de un centavo de dólar.
- El resultado por post, consulta y par queda en `results/results.json`.
