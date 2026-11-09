"""Valida el dataset del spike (data/): posts, consultas de Explorar y pares de afirmaciones.

Uso: python3 validate_dataset.py [directorio_data]
"""

import json
import sys
from collections import Counter
from pathlib import Path

TOPICS = {
    "examenes",
    "inscripcion_tramites",
    "transporte_sedes",
    "comida",
    "deportes",
    "eventos",
    "trabajo_pasantias",
    "programacion",
    "vivienda",
    "intercambios",
}
NOISE = "ruido"  # posts sin tema; no cuentan para las métricas por tema
MAX_LENGTH = 280  # igual que MAX_CONTENT_LENGTH en post-service
CLAIM_KINDS = {"paraphrase": True, "near_miss": False, "unrelated": False}

data_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent / "data"
errors: list[str] = []


def read_jsonl(name: str) -> list[tuple[str, dict]]:
    rows = []
    for number, line in enumerate((data_dir / name).read_text(encoding="utf-8").splitlines(), start=1):
        if line.strip():
            row = json.loads(line)
            rows.append((f"{name}:{number} ({row.get('id')})", row))
    return rows


def check_unique_ids(rows: list[tuple[str, dict]]) -> set[str]:
    seen: set[str] = set()
    for where, row in rows:
        if row["id"] in seen:
            errors.append(f"{where}: id repetido")
        seen.add(row["id"])
    return seen


# --- posts ---
posts = read_jsonl("posts.jsonl")
post_ids = check_unique_ids(posts)
texts: set[str] = set()
per_topic: Counter[str] = Counter()
secondary: Counter[str] = Counter()
hard: Counter[str] = Counter()

for where, post in posts:
    topic = post["topic"]
    if topic not in TOPICS and topic != NOISE:
        errors.append(f"{where}: tema desconocido {topic!r}")
    other = post.get("secondary_topic")
    if other is not None and (other not in TOPICS or other == topic or topic == NOISE):
        errors.append(f"{where}: secondary_topic inválido {other!r}")
    if "hard" in post and (post["hard"] is not True or topic == NOISE):
        errors.append(f"{where}: hard sólo puede ser true y no aplica a {NOISE}")
    text = post["text"].strip()
    if not text or len(text) > MAX_LENGTH:
        errors.append(f"{where}: largo {len(text)} fuera de 1..{MAX_LENGTH}")
    if text.casefold() in texts:
        errors.append(f"{where}: texto duplicado")
    texts.add(text.casefold())
    per_topic[topic] += 1
    secondary[topic] += other is not None
    hard[topic] += post.get("hard", False)

print("posts")
for topic in sorted(TOPICS):
    print(f"  {topic:22} {per_topic[topic]:3}  ({secondary[topic]} con 2.º tema, {hard[topic]} difíciles)")
print(f"  {NOISE:22} {per_topic[NOISE]:3}")
print(f"  {'total':22} {sum(per_topic.values()):3}")
missing = sorted(t for t in TOPICS if per_topic[t] == 0)
if missing:
    errors.append(f"temas sin posts: {missing}")
if len({per_topic[t] for t in TOPICS}) > 1:
    print("  aviso: los temas no tienen la misma cantidad de posts")

# --- consultas de Explorar ---
queries = read_jsonl("queries.jsonl")
check_unique_ids(queries)
for where, query in queries:
    if not query["query"].strip():
        errors.append(f"{where}: consulta vacía")
    for post_id in query["relevant"]:
        if post_id not in post_ids:
            errors.append(f"{where}: post relevante inexistente {post_id}")
    if len(set(query["relevant"])) != len(query["relevant"]):
        errors.append(f"{where}: posts relevantes repetidos")
unanswerable = sum(not q["relevant"] for _, q in queries)
print(f"consultas: {len(queries)} ({len(queries) - unanswerable} con respuesta, {unanswerable} sin respuesta)")

# --- pares de afirmaciones (caché de verificaciones) ---
claims = read_jsonl("claims.jsonl")
check_unique_ids(claims)
pairs: set[frozenset[str]] = set()
for where, claim in claims:
    kind = claim["kind"]
    if kind not in CLAIM_KINDS:
        errors.append(f"{where}: kind desconocido {kind!r}")
    elif claim["same"] is not CLAIM_KINDS[kind]:
        errors.append(f"{where}: same={claim['same']} no corresponde a {kind}")
    pair = frozenset((claim["a"].casefold(), claim["b"].casefold()))
    if len(pair) < 2:
        errors.append(f"{where}: a y b son iguales")
    if pair in pairs:
        errors.append(f"{where}: par repetido")
    pairs.add(pair)
kinds = Counter(c["kind"] for _, c in claims)
print(f"afirmaciones: {len(claims)} pares ({', '.join(f'{k} {n}' for k, n in sorted(kinds.items()))})")

if errors:
    print("\n".join(["", "ERRORES:", *errors]))
    sys.exit(1)
print("ok")
