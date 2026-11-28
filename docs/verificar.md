# Modo Verificar — #285

Primera entrega (MVP) del modo Verificar de la Propuesta IA v2. Decisiones en
[ADR 0014](https://github.com/tds-gx-2s2026/udesa-x/blob/main/docs/adr/0014-verificar-con-modo-explicito-y-workers-aislados.md).
Fuera de alcance: resumen y caché de verificaciones (`claim_checks`).

## Contrato

Mismo endpoint privado que Explorar: `POST /ai/assistant`, ahora con `modo` opcional.

```json
{ "pregunta": "¿Es verdad que se suspendió el parcial?", "post_id": "opcional", "modo": "verificar" }
```

Con `post_id`, las afirmaciones se extraen **sólo del texto del post**: la `pregunta` no agrega afirmaciones. Sin `post_id`, se extraen de la `pregunta`.

Sin `modo` (o con `"explorar"`) el comportamiento de Explorar no cambia. Con `"verificar"` y la
función apagada, responde `404 {"error":"verify_disabled"}` antes de abrir el stream.

El stream SSE emite `progreso` (`buscando`, `pensando`, `verificando`, `finalizando`), un
`resultado` y `fin`:

```json
{
  "tipo": "verificar", "resumen": null,
  "posts": [{ "id": "…", "content": "…", "createdAt": "…" }],
  "afirmaciones": [{
    "afirmacion": "…",
    "veredicto": "verdadero | falso | enganoso | sin_evidencia | no_verificado",
    "explicacion": "texto plano, sin URLs, dominios, mails ni teléfonos",
    "fuentes": [{ "url": "https://…", "titulo": "…", "cita": "fragmento textual de la página" }]
  }],
  "aviso": "opcional",
  "verificacion_id": "opcional"
}
```

`no_verificado` lo pone el código, nunca el modelo: worker caído o sin tiempo, salida inválida dos
veces, o la web no estuvo disponible (tope agotado o Tavily caído). Hay `aviso` cuando alguna o todas
las afirmaciones quedan sin verificar, cuando el post es de una cuenta protegida, no existe, no tiene
afirmaciones verificables o se agotó el tope diario.

`verificacion_id` (UUID) aparece sólo con `post_id`, `NOTES_ENABLED=true` y al menos un veredicto `falso`/`enganoso`; sirve para pedir una nota de contexto (ver [Notas](notas.md)) durante 30 minutos, sólo con el mismo usuario.

## Flujo y aislamiento (regla de dos)

1. Con `post_id`, `post-source.ts` lee el post con el JWT del usuario y exige que el autor sea una
   cuenta pública (`GET /profiles/:id` → `isPrivate: false`). Si no, nada sale a la web.
2. El extractor (una llamada a Haiku **sin herramientas**) devuelve hasta 3 afirmaciones. Con `post_id` recibe **sólo el texto del post**: la `pregunta` no agrega afirmaciones. Sin `post_id`, recibe la `pregunta`.
3. Un worker por afirmación, en paralelo. Cada worker recibe **sólo** `{afirmacion, fecha_actual}` y
   tiene `web_search` y `web_fetch`. `web_fetch` acepta únicamente URLs de un `web_search` del mismo
   worker. Cada URL se valida contra la allowlist en código (`allowlist.ts`).
4. El veredicto se valida: fuentes leídas por el worker, una por URL, con cita textual de 20 a 300
   caracteres presente en el contenido; explicación sin destinos ni contactos; al menos una búsqueda
   exitosa.

Límites: 4 llamadas al modelo, 2 herramientas por ronda, 2 búsquedas y 2 lecturas por worker; 25 s
por worker y 40 s por consulta. Tope global de `VERIFY_DAILY_SEARCHES` (200) búsquedas + lecturas por
día argentino, en memoria (una réplica; se resetea al reiniciar el pod). Con el tope agotado la
consulta responde con aviso sin llamar al modelo.

## Configuración

| Variable | Dónde | Valor |
|---|---|---|
| `VERIFY_ENABLED` | ConfigMap (variable de repo `AI_VERIFY_ENABLED`) | `false` por defecto; requiere `EXPLORE_ENABLED=true` |
| `VERIFY_DAILY_SEARCHES` | ConfigMap (variable `AI_VERIFY_DAILY_SEARCHES`) | `200` |
| `TAVILY_API_KEY` | Secret `ai-service-tavily`, clave `api-key` | desde el secret de GitHub `TAVILY_API_KEY` |

El deploy sincroniza el Secret desde un archivo temporal (nunca por argumentos ni ConfigMap) y falla si
`AI_VERIFY_ENABLED=true` sin el secret. El pod lee la key al arrancar: **rotarla requiere reiniciar el
pod** (`kubectl rollout restart deployment/ai-service -n tds-group-2`), y borrar el secret de GitHub no
borra el Secret de Kubernetes.

## Prueba con Haiku y Tavily reales

La identidad CLI no tiene permiso de Bedrock: la prueba real corre en el pod. Con la key cargada y
`AI_VERIFY_ENABLED` todavía en `false`, lanzar el workflow de deploy a mano con `verify_smoke: true`.
`scripts/smoke-verify.mjs` verifica dos afirmaciones sintéticas (una verdadera con fuente oficial y una
inventada) e informa veredictos, tiempos, tokens y herramientas usadas. Recién si pasa, activar
`AI_VERIFY_ENABLED=true`.

Si una afirmación sale `no_verificado` sin errores de modelo, el smoke lista en `rechazos` por qué el
worker descartó cada salida de Haiku (sólo la categoría, nunca el contenido): `prose_around_json`,
`explicacion_too_long`, `explicacion_unsafe`, `cita_not_found`, etc. El worker emite el mismo motivo en
su auditoría (`event: "validation"`).

## Evals

61 casos (`verify-regression-v2`) sobre páginas grabadas (verificables, sin evidencia, inyecciones y aislamiento de la pregunta), puntuados en CI y corridos
con Haiku real desde el pod con el workflow `verify-evals-live.yml`. Correrlas después del smoke y antes
de activar `AI_VERIFY_ENABLED`. Detalle en [`evals/verify/README.md`](../evals/verify/README.md).

## Pendiente

Caché de verificaciones, observabilidad en Langfuse, y la app (#286).
