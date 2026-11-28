# ai-service

[![Cobertura de lines](https://github.com/tds-gx-2s2026/ai-service/raw/badges/coverage.svg)](https://github.com/tds-gx-2s2026/ai-service/actions/workflows/ci.yml)

Explorar busca posts visibles para quien consulta y genera un resumen con citas a esos posts.
Si la evidencia no alcanza, devuelve los posts recuperados con `resumen: null` y un aviso.
Verificar contrasta afirmaciones con fuentes web a través de Tavily. Para verificar un post, exige que el autor tenga un perfil público.
El servicio no tiene base de datos propia y nunca publica.

## Cómo entra una consulta

El Gateway publica `POST /api/ai/assistant` en producción. Exige un JWT Bearer y aplica en Redis la cuota de 20 consultas por usuario y día.
Reenvía el pedido a `ai-service:3000/ai/assistant`. Para Verificar, el Gateway tiene un flag propio (`ASSISTANT_VERIFY_ENABLED`) y una subcuota de 10 dentro de esas 20.

El servicio valida la sesión en Identity (`POST /auth/validate`), lee Post con el Bearer original e invoca el modelo en Amazon Bedrock.
Antes de entregar el resultado, vuelve a validar la sesión en Identity.

- `POST /ai/assistant` recibe JSON con `pregunta` y dos campos opcionales, `post_id` y `modo`. El modo predeterminado es `explorar`.
  Con Explorar activo, pedir `verificar` sin `VERIFY_ENABLED=true` devuelve `404 verify_disabled` antes de abrir el stream.
- La respuesta llega por SSE (Server-Sent Events). Emite `progreso` y, si termina bien, `resultado` y `fin`. Una falla después de abrir el stream se informa con `error`.
- `POST /ai/notes/draft` recibe JSON `{"verificacion_id":"<uuid>"}` y responde JSON (no SSE) con el borrador de una nota de contexto. Sólo crea borradores; publicar es de la app. Con `NOTES_ENABLED=false` devuelve `404 notes_disabled`. Detalle en [docs/notas.md](docs/notas.md).
- `GET /health` indica que el proceso está vivo. `GET /ready` devuelve 503 durante el apagado. Ambos admiten `HEAD` y con `GET` informan la versión y los modos habilitados.

Explorar intenta primero la búsqueda semántica. En producción, Post la tiene deshabilitada y el modelo puede pedir una búsqueda por texto.
Los límites de Explorar son 4 llamadas al modelo por consulta (incluidos los reintentos), 3 herramientas por ronda y 45 segundos en total.
Los contratos y ejemplos están en [Explorar](docs/explorar.md) y [Verificar](docs/verificar.md).

## Arranque local y pruebas

Necesitás Node.js 20.19 o superior. Con la configuración local por defecto, el servicio arranca con `/health` y `/ready`.

```sh
npm ci
npm run build
npm start
```

En otra terminal, ejecutá `curl --fail http://localhost:3000/ready`. Para probar Explorar, configurá `EXPLORE_ENABLED=true` y exportá las variables de Identity, Post y Bedrock antes de arrancar.
Necesitás Identity y Post en ejecución, credenciales con permiso para invocar el perfil de Bedrock y un JWT vigente de Identity en `TOKEN`.

```sh
curl -N http://localhost:3000/ai/assistant \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"pregunta":"¿Qué se publicó sobre parciales?"}'
```

`npm test` corre la suite. CI ejecuta `npm run lint`, `npm run build` y `npm run test:coverage` en Node 20.19 y 24.
Vitest exige al menos 85 % en sentencias, ramas, funciones y líneas de `src/`. Excluye `src/main.ts`.

## Variables de entorno

| Variable | Valor local por defecto | Uso |
| --- | --- | --- |
| `PORT` | `3000` | Puerto HTTP. Kubernetes también usa 3000. |
| `APP_VERSION` | `local` | En Kubernetes toma el SHA de la etiqueta del pod. |
| `EXPLORE_ENABLED` | `false` | Usá `true` para habilitar el endpoint del asistente. |
| `IDENTITY_SERVICE_URL` | Sin valor | Origen de Identity. Obligatorio para Explorar. En Kubernetes, `http://identity-service:8080`. |
| `POST_SERVICE_URL` | Sin valor | Origen de Post. Obligatorio para Explorar. En Kubernetes, `http://post-service:3000`. |
| `BEDROCK_REGION` | Usa `AWS_REGION` | Explorar requiere una región. `AWS_REGION` tampoco tiene un valor fijo. |
| `BEDROCK_CHAT_MODEL_ID` | Sin valor | Explorar requiere el ARN de un perfil de inferencia de aplicación de la misma región. |
| `VERIFY_ENABLED` | `false` | Habilita Verificar y requiere `EXPLORE_ENABLED=true`. En Actions se configura con `AI_VERIFY_ENABLED`. |
| `TAVILY_API_KEY` | Sin valor | Obligatoria para Verificar. En Kubernetes viene del Secret `ai-service-tavily`, clave `api-key`. |
| `NOTES_ENABLED` | `false` | Habilita `POST /ai/notes/draft` y `verificacion_id`. Requiere `VERIFY_ENABLED=true`. En Actions se configura con `AI_NOTES_ENABLED`. |
| `CONTEXT_NOTES_API_KEY` | Sin valor | Obligatoria con Notas. En Kubernetes viene del Secret `ai-service-context-notes`, clave `api-key`; clave dedicada de 32+ caracteres, mismo valor que `CONTEXT_NOTES_API_KEY` de post-service. |
| `VERIFY_DAILY_SEARCHES` | `200` | Tope diario de búsquedas y lecturas web entre todos los usuarios, en memoria del proceso. En Actions se configura con `AI_VERIFY_DAILY_SEARCHES`. |

## Observabilidad

Con `OTEL_ENABLED=true`, Grafana recibe trazas en Tempo, logs JSON en Loki y métricas de HTTP, consultas, modelo, herramientas, veredictos, citas y scores. En **Grafana → Explore**, filtrá Tempo por `resource.service.name = "ai-service"`. El `trace_id` del log de finalización permite abrir el mismo recorrido en Tempo y en **Langfuse → Tracing**. Allí se ven las generaciones, los tokens, el costo según el modelo, las herramientas y los scores. Sólo Langfuse recibe prompts y resultados enmascarados. [Métricas, etiquetas y ejemplo de traza](docs/observabilidad.md).

| Variable del pod | Valor por defecto y uso |
| --- | --- |
| `OTEL_ENABLED` | `false`. Sólo el literal `true` inicia el SDK. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_AUTHORIZATION` | Con OTEL activo son obligatorias la base HTTPS de Grafana y su autorización Basic. |
| `OTEL_TRACES_SAMPLER_ARG` | `1`. Probabilidad 0–1 para nuevas raíces. Se respeta la decisión del Gateway. |
| `OTEL_DEPLOYMENT_ENVIRONMENT`, `APP_VERSION` | `production` y la versión del servicio (SHA en EKS). |
| `BEDROCK_CHAT_MODEL_NAME` | `anthropic.claude-haiku-5-5`. Identificador base para métricas y costo. La invocación usa `BEDROCK_CHAT_MODEL_ID`. |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` | Las tres vacías apagan Langfuse. Para activarlo hacen falta ambas claves, base HTTPS y OTEL activo. |
| `AI_JUDGE_SAMPLE_RATE` | `0`. Fracción 0–1 de resultados con contenido que evalúa el juez. Para el 10 %, usar `0.1`. |

Actions lee las variables `OTEL_ENABLED` y `AI_JUDGE_SAMPLE_RATE`. Los secrets `GRAFANA_OTLP_ENDPOINT`, `GRAFANA_OTLP_AUTHORIZATION` y los tres `LANGFUSE_*` se renderizan en el Secret opcional `ai-service-observability`. Cambios en el Secret o ConfigMap actualizan el hash del pod. Una configuración inválida impide el arranque con un error que omite los valores.

## Imagen, despliegue y rollback

La imagen usa Node 24 Alpine y corre como usuario `node`. En EKS, el pod accede a Bedrock por IRSA con `ai-service-sa`.

```sh
docker build --target runtime -t ai-service:local .
docker run --rm --read-only --cap-drop ALL -p 127.0.0.1:3000:3000 ai-service:local
```

Al 27/11/2026, Actions tiene `AI_DEPLOY_ENABLED=true` y `AI_EXPLORE_ENABLED=true`, y `BEDROCK_CHAT_MODEL_ID` apunta al perfil de Claude Haiku en `us-east-2`. `AI_VERIFY_ENABLED` no está definida, así que Verificar está apagado en producción.
Tras un CI exitoso del último commit de `main`, Deploy publica la imagen en ECR con el SHA y aplica los manifiestos en `tds-group-2`.
Para volver a una versión anterior, ejecutá **Actions → Deploy → Run workflow** sobre `main` con el SHA completo de una imagen ya publicada. [Guía de despliegue](docs/deployment.md#configurar-github-actions).

Las decisiones del equipo están en [ADR 0012 (límites de Explorar)](https://github.com/tds-gx-2s2026/udesa-x/blob/main/docs/adr/0012-agente-explorar-de-lectura-y-limites.md), [ADR 0013 (cuotas en Redis)](https://github.com/tds-gx-2s2026/udesa-x/blob/main/docs/adr/0013-cuotas-del-asistente-en-redis-persistente.md) y [ADR 0014 (Verificar)](https://github.com/tds-gx-2s2026/udesa-x/blob/main/docs/adr/0014-verificar-con-modo-explicito-y-workers-aislados.md).

Para trabajar en este repo, consultá las [reglas de desarrollo](AGENTS.md).
