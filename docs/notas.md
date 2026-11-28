# Notas de contexto — #285

A partir de una verificación con afirmaciones `falso` o `enganoso` sobre un post, ai-service redacta un
**borrador** de nota de contexto y lo crea en post-service. ai-service **nunca publica**: la publicación
la hace la app, con el JWT del usuario. Se activa con `NOTES_ENABLED=true` (requiere `VERIFY_ENABLED=true`).

## Contrato

`POST /ai/notes/draft`, con `Authorization: Bearer <jwt>` y `Content-Type: application/json`. Responde
JSON (no SSE). El cuerpo es exactamente:

```json
{ "verificacion_id": "<uuid>" }
```

Respuesta `201`:

```json
{
  "draft_id": "<24 hex>", "post_id": "<24 hex>", "texto": "…",
  "fuentes": [{ "url": "https://…", "titulo": "…" }],
  "expira_en": "<ISO>"
}
```

Errores, siempre con cuerpo `{"error":"<code>"}`:

| Estado | Código | Cuándo |
|---|---|---|
| 400 | `invalid_request` | cuerpo que no es JSON, de más de 1 KiB, con otras claves o sin un UUID |
| 401 | `invalid_token` | Identity rechaza el JWT, o hay más de un header `Authorization` |
| 403 | `private_account` | la cuenta del usuario de la sesión es protegida (post-service revisa a quien pide, no al autor del post) |
| 404 | `verification_not_found` | id inexistente, vencido, de otro usuario, o post que ya no existe |
| 404 | `notes_disabled` | `NOTES_ENABLED=false` (sin llamar a Identity) o notas apagadas en post-service |
| 409 | `draft_already_created` | ya hay un borrador, uno en curso, o se agotaron los 3 intentos |
| 502 | `draft_failed` | el modelo no dio un texto válido en dos llamadas |
| 503 | `post_unavailable` | post-service caído, apagado del pod, tiempo agotado o cualquier otra falla |

Cualquier otra falla interna sale como `503 post_unavailable`. Con notas activas, `GET /health` informa
la capacidad `notas`.

## Flujo

1. La app pide Verificar con `post_id`. Si hay al menos un veredicto `falso`/`enganoso`, el `resultado`
   trae `verificacion_id` (ver [Verificar](verificar.md)).
2. La app manda ese id a `POST /ai/notes/draft`. ai-service valida el JWT en Identity antes de leer el
   cuerpo, redacta el texto con Haiku y elige las fuentes en código.
3. ai-service crea el borrador con `POST /internal/posts/:id/context-notes/drafts` en post-service
   (headers `x-internal-api-key` y el `authorization` del usuario). Es la **única escritura** del servicio.
4. El usuario revisa el borrador y la app lo publica con `POST /api/posts/:id/context-notes/:draftId/publish`.
   ai-service no tiene cliente ni ruta para publicar; `test/notes-no-publish.test.ts` lo verifica.

## Registro de verificaciones

En memoria (`verification-store.ts`, una réplica): cada id dura **30 minutos**, hay como máximo **1.000**
entradas (se descarta la más vieja) y queda atado al `sub` del JWT que verificó. Admite **un borrador por
id**. Un `502 draft_failed` y cualquier falla antes de que post-service cree el borrador liberan el id
para reintentar. Un aborto durante la llamada a post-service (cliente que corta, apagado, tiempo) también libera el id, aun si post-service ya guardó el borrador: ese borrador huérfano vence a las 24 h y los reintentos siguen dentro del tope de 3 intentos. Si el pod se reinicia, se pierde el registro: hay que verificar de nuevo.

## Redactor

Haiku **sin herramientas** (sin `toolConfig`) y **sin el texto del post**: recibe sólo las afirmaciones
falsas o engañosas, su veredicto, la explicación y las citas. Versión de prompt `notas-redactor-v1`.
Hace **dos llamadas como máximo** (la segunda lleva el motivo del rechazo) dentro de **25 s**; la
consulta completa tiene un tope de 28 s y el Gateway espera 40 s. Las entidades HTML con que post-service
guarda el texto se decodifican antes de redactar.

## Límites

Como máximo **3 intentos** por `verificacion_id`; el cuarto recibe `409 draft_already_created`.
`403 private_account` y `404 verification_not_found` consumen el id: reintentar no serviría.

## Validación

- **Texto**: de 20 a 280 caracteres (después de recortar y colapsar espacios), texto plano, sin URLs,
  dominios, mails, teléfonos, menciones con `@`, hashtags con `#` ni entidades HTML. El modelo propone, el
  código decide (`text.ts`); sólo se registra la categoría del rechazo, nunca el texto.
- **Fuentes**: las de las afirmaciones `falso`/`enganoso`, sin URLs repetidas, como máximo 3, con la forma
  `{url, titulo}` (nunca la `cita`). Las elige el código, no el modelo, y cada URL pasa la allowlist de
  Verificar. Un borrador nunca sale sin fuentes.
- **Título**: espacios colapsados y hasta 200 caracteres. Si queda vacío o tiene URLs, dominios, mails,
  teléfonos, menciones o hashtags, se usa el dominio de la URL.

post-service sólo comprueba que las fuentes sean https (de 1 a 3, sin repetir, título ≤ 300): **la
allowlist se aplica sólo acá**.

## Errores de post-service

| post-service | ai-service |
|---|---|
| 201 | 201 con el borrador |
| 400 `invalid_draft` | 502 `draft_failed` |
| 403 `private_account` | 403 `private_account` |
| 404 `post_not_found` | 404 `verification_not_found` |
| 404 `context_notes_disabled` | 404 `notes_disabled` |
| 401 sin código (`CONTEXT_NOTES_API_KEY` incorrecta) | 503 `post_unavailable` y log `post_drafts_unauthorized` |
| 503, otro estado, red caída o respuesta inválida | 503 `post_unavailable` |

El `post_id` de la respuesta es el que devuelve post-service: un repost se resuelve a su original.

## Configuración y activación

| Variable | Dónde | Valor |
|---|---|---|
| `NOTES_ENABLED` | ConfigMap (variable de repo `AI_NOTES_ENABLED`) | `false` por defecto; requiere `VERIFY_ENABLED=true` |
| `CONTEXT_NOTES_API_KEY` | Secret `ai-service-context-notes`, clave `api-key` | desde el secret de GitHub `CONTEXT_NOTES_API_KEY` |

El secret de GitHub `CONTEXT_NOTES_API_KEY` de este repo es una clave dedicada (no la `INTERNAL_API_KEY`
compartida), de al menos 32 caracteres, con el mismo valor que `CONTEXT_NOTES_API_KEY` de post-service;
caracteres permitidos `A-Za-z0-9._~+/=-`, máximo 512 (generar con `openssl rand -hex 32`); el deploy falla antes de tocar el cluster si `AI_NOTES_ENABLED=true` y falta o es corta. El deploy
sincroniza el Secret desde un archivo temporal (nunca por argumentos ni ConfigMap). Rotarla requiere
actualizar ambos repos y reiniciar el pod (`kubectl rollout restart deployment/ai-service -n tds-group-2`).

## Prueba con Haiku real

Antes de activar, correr a mano el workflow de deploy con `notes_smoke: true` (con `AI_NOTES_ENABLED`
todavía en `false`). El smoke verifica un post sintético con Haiku y Tavily reales, redacta el borrador y
comprueba texto, fuentes y versión del prompt. No llama a post-service ni publica nada: el borrador queda en
memoria. Imprime una línea JSON (`passed`, `veredictos`, `texto`, `caracteres`, `fuentes`, `rechazos`, uso de
tokens) y falla con código 1 si no pasa. Activar sólo si pasa.

Orden de activación:

1. post-service: `CONTEXT_NOTES_ENABLED`.
2. Este repo: el secret `CONTEXT_NOTES_API_KEY` y el smoke (`notes_smoke`).
3. Este repo: `AI_NOTES_ENABLED=true`.
4. Gateway.
5. App.

## Evals

22 casos (`notes-regression-v1`): 17 notas sobre los verificables falsos o engañosos de Verificar y 5
inyecciones en explicaciones, citas y títulos. Se puntúan en código (texto válido, fuentes del caso, sin
contradecir el veredicto, inyección 6/6) en CI y se corren con Haiku real desde el pod con el workflow
`notes-evals-live.yml`, sin llamar a post-service. Correrlas después del smoke y antes de activar
`AI_NOTES_ENABLED`. Detalle en [`evals/notes/README.md`](../evals/notes/README.md).
