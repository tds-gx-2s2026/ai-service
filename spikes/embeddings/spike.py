"""Spike de embeddings: compara TF-IDF (base), Titan v2 y Cohere sobre el dataset de data/.

Uso:
  python spike.py                                   # sólo TF-IDF, no llama a Bedrock
  python spike.py --models tfidf titan cohere       # todas las dimensiones por defecto
  python spike.py --models tfidf titan --dims 512

Variables de entorno (como en la guía de Bedrock):
  AWS_PROFILE, BEDROCK_REGION (default us-east-1)
  TITAN_MODEL_ID  (default amazon.titan-embed-text-v2:0)
  COHERE_MODEL_ID (default cohere.embed-multilingual-v3)
  COHERE_VERSION  v3 | v4 (se deduce del id; ponerla si el id es un ARN de inference profile)

Los embeddings de Bedrock se cachean en cache/, así que repetir la corrida no vuelve a llamar al modelo.
El resultado por post, consulta y par queda en results/results.json.
"""

import argparse
import hashlib
import json
import math
import os
import re
import unicodedata
from collections import Counter
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
DATA = HERE / "data"
CACHE = HERE / "cache"
RESULTS = HERE / "results"
NOISE = "ruido"
CACHE_THRESHOLD = 0.92  # umbral de reuso de la caché de verificaciones (propuesta, sección 2.D)
BOOTSTRAP_REPS = 2000
SEED = 0

# Cohere distingue documentos de consultas. Una afirmación se guarda en claim_checks y se busca
# con otra afirmación del mismo tipo, así que ambos lados del par usan el mismo input_type.
POST_TYPE, QUERY_TYPE, CLAIM_TYPE = "search_document", "search_query", "search_document"


def read_jsonl(name: str) -> list[dict]:
    lines = (DATA / name).read_text(encoding="utf-8").splitlines()
    return [json.loads(line) for line in lines if line.strip()]


def normalize(matrix: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    return matrix / np.where(norms == 0, 1, norms)


# --- modelos ---------------------------------------------------------------------------------


def tokenize(text: str) -> list[str]:
    text = unicodedata.normalize("NFKD", text.casefold())
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.findall(r"\w+", text)


class TfIdf:
    """Base de comparación: TF sublineal × IDF suavizado.

    Se ajusta con todos los textos del dataset (posts, consultas y afirmaciones). Si se ajustara sólo con
    los posts, las palabras que cambian en un near_miss («Mitre» / «Sarmiento») se descartarían y el par
    daría similitud 1.
    """

    name = "tfidf"

    def __init__(self, corpus: list[str]):
        docs = [Counter(tokenize(text)) for text in corpus]
        df = Counter(word for doc in docs for word in doc)
        words = sorted(df)
        self.vocab = {word: i for i, word in enumerate(words)}
        self.idf = np.array([math.log((1 + len(docs)) / (1 + df[w])) + 1 for w in words])

    def embed(self, texts: list[str], input_type: str) -> np.ndarray:
        matrix = np.zeros((len(texts), len(self.vocab)))
        for row, text in enumerate(texts):
            for word, count in Counter(tokenize(text)).items():
                if word in self.vocab:
                    matrix[row, self.vocab[word]] = 1 + math.log(count)
        return matrix * self.idf


def bedrock_client():
    import boto3
    from botocore.config import Config

    # Reintentos acotados con backoff del SDK, nunca en loop (regla 2 de la guía).
    config = Config(retries={"max_attempts": 4, "mode": "adaptive"})
    return boto3.client("bedrock-runtime", region_name=os.environ.get("BEDROCK_REGION", "us-east-1"), config=config)


def invoke(client, model_id: str, body: dict) -> dict:
    response = client.invoke_model(
        modelId=model_id, body=json.dumps(body), contentType="application/json", accept="application/json"
    )
    return json.loads(response["body"].read())


class Titan:
    def __init__(self, client, dim: int):
        self.client, self.dim = client, dim
        self.model_id = os.environ.get("TITAN_MODEL_ID", "amazon.titan-embed-text-v2:0")
        self.name = f"titan-{dim}"

    def embed(self, texts: list[str], input_type: str) -> np.ndarray:
        # Titan v2 recibe un texto por llamada y no distingue documento de consulta.
        body = {"dimensions": self.dim, "normalize": True}
        return np.array([invoke(self.client, self.model_id, {"inputText": t, **body})["embedding"] for t in texts])


class Cohere:
    BATCH = 96  # máximo de textos por llamada

    def __init__(self, client, dim: int):
        self.client, self.dim = client, dim
        self.model_id = os.environ.get("COHERE_MODEL_ID", "cohere.embed-multilingual-v3")
        default_version = "v4" if "embed-v4" in self.model_id else "v3"
        self.v4 = os.environ.get("COHERE_VERSION", default_version) == "v4"
        self.name = f"cohere-{dim}"

    def supports(self, dim: int) -> bool:
        return self.v4 or dim == 1024  # v3 sólo devuelve 1024 dimensiones

    def embed(self, texts: list[str], input_type: str) -> np.ndarray:
        vectors = []
        for start in range(0, len(texts), self.BATCH):
            body = {"texts": texts[start : start + self.BATCH], "input_type": input_type, "truncate": "NONE"}
            if self.v4:
                body |= {"output_dimension": self.dim, "embedding_types": ["float"]}
            embeddings = invoke(self.client, self.model_id, body)["embeddings"]
            vectors.extend(embeddings["float"] if isinstance(embeddings, dict) else embeddings)
        return np.array(vectors)


class Cached:
    """Guarda en disco cada embedding de Bedrock, por modelo, dimensión, tipo y texto."""

    def __init__(self, inner):
        self.inner, self.name = inner, inner.name
        model_hash = hashlib.sha256(inner.model_id.encode()).hexdigest()[:8]
        self.path = CACHE / f"{inner.name}-{model_hash}.json"
        self.store = json.loads(self.path.read_text()) if self.path.exists() else {}

    def embed(self, texts: list[str], input_type: str) -> np.ndarray:
        keys = [hashlib.sha256(f"{input_type}\n{t}".encode()).hexdigest() for t in texts]
        missing = {k: t for k, t in zip(keys, texts) if k not in self.store}
        if missing:
            vectors = self.inner.embed(list(missing.values()), input_type)
            self.store.update({k: v.tolist() for k, v in zip(missing, vectors)})
            CACHE.mkdir(exist_ok=True)
            self.path.write_text(json.dumps(self.store))
        return np.array([self.store[k] for k in keys])


# --- métricas --------------------------------------------------------------------------------


def topics_of(post: dict) -> set[str]:
    return {post["topic"], post.get("secondary_topic")} - {None}


def posts_metrics(posts: list[dict], vectors: np.ndarray) -> dict:
    """Vecinos post ↔ post. Un vecino acierta si comparte tema principal o secundario."""
    sims = vectors @ vectors.T
    np.fill_diagonal(sims, -np.inf)
    rows = {}
    for i, post in enumerate(posts):
        if post["topic"] == NOISE:
            continue  # el ruido queda en el pool como distractor, pero no se evalúa
        order = np.argsort(-sims[i])[:10]
        hits = [bool(topics_of(post) & topics_of(posts[j])) for j in order]
        rows[post["id"]] = {
            "topic": post["topic"],
            "hard": post.get("hard", False),
            "nn": hits[0],
            "p5": sum(hits[:5]) / 5,
            "p10": sum(hits) / 10,
            "noise10": sum(posts[j]["topic"] == NOISE for j in order) / 10,
        }
    return rows


def queries_metrics(queries: list[dict], query_vectors: np.ndarray, posts: list[dict], post_vectors: np.ndarray) -> dict:
    """Explorar. recall@k = aciertos / mín(k, relevantes), para que una consulta con 7 relevantes pueda dar 1."""
    sims = query_vectors @ post_vectors.T
    rows = {}
    for i, query in enumerate(queries):
        order = np.argsort(-sims[i])
        ranked = [posts[j]["id"] for j in order]
        relevant = set(query["relevant"])
        row = {"answerable": bool(relevant), "top1_sim": float(sims[i, order[0]])}
        if relevant:
            for k in (5, 10):
                row[f"r{k}"] = len(relevant & set(ranked[:k])) / min(k, len(relevant))
        rows[query["id"]] = row
    return rows


def claims_metrics(claims: list[dict], a_vectors: np.ndarray, b_vectors: np.ndarray) -> dict:
    sims = np.sum(a_vectors * b_vectors, axis=1)
    return {c["id"]: {"kind": c["kind"], "same": c["same"], "sim": float(s)} for c, s in zip(claims, sims)}


def separation(answerable: list[float], unanswerable: list[float]) -> float:
    """Probabilidad de que una consulta con respuesta tenga mejor top-1 que una sin respuesta (AUC)."""
    wins = sum((a > u) + 0.5 * (a == u) for a in answerable for u in unanswerable)
    return wins / (len(answerable) * len(unanswerable))


def bootstrap_ci(values, rng) -> tuple[float, float]:
    values = np.asarray(values, dtype=float)
    means = values[rng.integers(0, len(values), (BOOTSTRAP_REPS, len(values)))].mean(axis=1)
    low, high = np.percentile(means, [2.5, 97.5])
    return float(low), float(high)


def summarize(result: dict, rng) -> dict:
    posts = result["posts"].values()
    normal = [r for r in posts if not r["hard"]]
    hard = [r for r in posts if r["hard"]]
    answerable = [r for r in result["queries"].values() if r["answerable"]]
    unanswerable = [r for r in result["queries"].values() if not r["answerable"]]
    claims = list(result["claims"].values())
    paraphrases = [c["sim"] for c in claims if c["same"]]
    different = [c["sim"] for c in claims if not c["same"]]
    # Umbral más bajo que no reusa ningún par distinto, y cuántas paráfrasis reusaría.
    safe_threshold = max(different)
    nn = [r["nn"] for r in posts]
    r5 = [r["r5"] for r in answerable]
    return {
        "nn": float(np.mean(nn)),
        "nn_ci": bootstrap_ci(nn, rng),
        "p10_normal": float(np.mean([r["p10"] for r in normal])),
        "p10_hard": float(np.mean([r["p10"] for r in hard])),
        "noise10": float(np.mean([r["noise10"] for r in posts])),
        "r5": float(np.mean(r5)),
        "r5_ci": bootstrap_ci(r5, rng),
        "r10": float(np.mean([r["r10"] for r in answerable])),
        "separation": separation([r["top1_sim"] for r in answerable], [r["top1_sim"] for r in unanswerable]),
        "paraphrase_min": min(paraphrases),
        "different_max": safe_threshold,
        "reused_at_092": sum(s >= CACHE_THRESHOLD for s in paraphrases),
        "wrong_at_092": sum(s >= CACHE_THRESHOLD for s in different),
        "reused_at_safe": sum(s > safe_threshold for s in paraphrases),
        "paraphrases": len(paraphrases),
    }


def paired_diff(result: dict, base: dict, section: str, metric: str, rng, only=None) -> tuple[float, float, float]:
    """Diferencia contra la base, item por item, con intervalo por bootstrap."""
    ids = [i for i, r in base[section].items() if only is None or only(r)]
    diffs = [float(result[section][i][metric]) - float(base[section][i][metric]) for i in ids]
    return (float(np.mean(diffs)), *bootstrap_ci(diffs, rng))


# --- reporte ---------------------------------------------------------------------------------


def table(headers: list[str], rows: list[list[str]]) -> str:
    widths = [max(len(str(x)) for x in col) for col in zip(headers, *rows)]
    line = lambda cells: "  ".join(str(c).ljust(w) if i == 0 else str(c).rjust(w) for i, (c, w) in enumerate(zip(cells, widths)))
    return "\n".join([line(headers), line(["-" * w for w in widths]), *(line(r) for r in rows)])


def pct(x: float) -> str:
    return f"{100 * x:.0f}%"


def ci(pair: tuple[float, float]) -> str:
    return f"[{100 * pair[0]:.0f}–{100 * pair[1]:.0f}]"


def report(results: dict[str, dict], posts: list[dict], rng) -> None:
    summaries = {name: summarize(r, rng) for name, r in results.items()}

    print("\nPosts (feed): ¿el vecino más cercano es del mismo tema?")
    print(table(
        ["config", "vecino", "IC 95%", "p@10 normales", "p@10 difíciles", "ruido en top 10"],
        [[n, pct(s["nn"]), ci(s["nn_ci"]), pct(s["p10_normal"]), pct(s["p10_hard"]), pct(s["noise10"])] for n, s in summaries.items()],
    ))

    print("\nConsultas (Explorar)")
    print(table(
        ["config", "recall@5", "IC 95%", "recall@10", "separa sin respuesta"],
        [[n, pct(s["r5"]), ci(s["r5_ci"]), pct(s["r10"]), f"{s['separation']:.2f}"] for n, s in summaries.items()],
    ))
    print("  «separa sin respuesta»: probabilidad de que una consulta con respuesta tenga un mejor top-1 que una sin")
    print("  respuesta. 0,5 es azar, 1 es separación perfecta.")

    print(f"\nAfirmaciones (caché de verificaciones, umbral {CACHE_THRESHOLD})")
    print(table(
        ["config", "paráfrasis mín", "distinta máx", f"reusa a {CACHE_THRESHOLD}", f"reusos indebidos a {CACHE_THRESHOLD}", "reusa sin errores"],
        [[n, f"{s['paraphrase_min']:.3f}", f"{s['different_max']:.3f}", f"{s['reused_at_092']}/{s['paraphrases']}",
          str(s["wrong_at_092"]), f"{s['reused_at_safe']}/{s['paraphrases']}"] for n, s in summaries.items()],
    ))
    print("  «reusa sin errores»: paráfrasis que se reusarían con el umbral más bajo que no reusa ningún par distinto")
    print("  (por encima de «distinta máx»). La escala de similitud cambia con cada modelo.")

    if "tfidf" in results and len(results) > 1:
        base = results["tfidf"]
        print("\nDiferencia contra TF-IDF, item por item (puntos porcentuales, IC 95% por bootstrap)")
        rows = []
        for name, result in results.items():
            if name == "tfidf":
                continue
            cells = [name]
            for section, metric, only in [
                ("posts", "nn", None),
                ("posts", "nn", lambda r: r["hard"]),
                ("queries", "r5", lambda r: r["answerable"]),
            ]:
                mean, low, high = paired_diff(result, base, section, metric, rng, only)
                cells.append(f"{100 * mean:+.0f} [{100 * low:+.0f}, {100 * high:+.0f}]")
            rows.append(cells)
        print(table(["config", "vecino", "vecino (difíciles)", "recall@5"], rows))
        print("  Si el intervalo no incluye 0, la diferencia no se explica por qué posts tocaron en el dataset.")

    topics = sorted({p["topic"] for p in posts} - {NOISE})
    print("\np@10 por tema")
    print(table(
        ["tema", *results],
        [[t, *(pct(np.mean([r["p10"] for r in res["posts"].values() if r["topic"] == t])) for res in results.values())] for t in topics],
    ))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--models", nargs="+", choices=["tfidf", "titan", "cohere"], default=["tfidf"])
    parser.add_argument("--dims", nargs="+", type=int, choices=[256, 512, 1024], default=[256, 512, 1024])
    args = parser.parse_args()

    posts, queries, claims = read_jsonl("posts.jsonl"), read_jsonl("queries.jsonl"), read_jsonl("claims.jsonl")
    embedders = []
    client = None
    for model in args.models:
        if model == "tfidf":
            corpus = [p["text"] for p in posts] + [q["query"] for q in queries]
            embedders.append(TfIdf(corpus + [c["a"] for c in claims] + [c["b"] for c in claims]))
            continue
        client = client or bedrock_client()
        for dim in args.dims:
            embedder = (Titan if model == "titan" else Cohere)(client, dim)
            if isinstance(embedder, Cohere) and not embedder.supports(dim):
                print(f"salteo {embedder.name}: Cohere v3 sólo devuelve 1024 dimensiones")
                continue
            embedders.append(Cached(embedder))

    results = {}
    for embedder in embedders:
        print(f"embebiendo con {embedder.name}…")
        post_vectors = normalize(embedder.embed([p["text"] for p in posts], POST_TYPE))
        query_vectors = normalize(embedder.embed([q["query"] for q in queries], QUERY_TYPE))
        claim_vectors = normalize(embedder.embed([c["a"] for c in claims] + [c["b"] for c in claims], CLAIM_TYPE))
        results[embedder.name] = {
            "posts": posts_metrics(posts, post_vectors),
            "queries": queries_metrics(queries, query_vectors, posts, post_vectors),
            "claims": claims_metrics(claims, claim_vectors[: len(claims)], claim_vectors[len(claims) :]),
        }

    report(results, posts, np.random.default_rng(SEED))
    RESULTS.mkdir(exist_ok=True)
    (RESULTS / "results.json").write_text(json.dumps(results, indent=1, ensure_ascii=False))
    print(f"\ndetalle por item en {(RESULTS / 'results.json').relative_to(HERE)}")


if __name__ == "__main__":
    main()
