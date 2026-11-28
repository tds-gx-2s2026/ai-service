# Agente Explorar — #284

## Alcance

Implementa el modo de exploración de la propuesta IA v2. No verifica hechos
externos, no usa herramientas web, no publica y no implementa notas/caché de #285.

Endpoint **privado** del servicio: `POST /ai/assistant`, body
`{ "pregunta": "¿Qué se publicó sobre IA?" }`. El campo opcional `post_id` acepta un ObjectId de 24 dígitos hexadecimales.
El Gateway publica `POST /api/ai/assistant`, aplica en Redis la cuota de 20 consultas
por usuario y día y reenvía los eventos SSE. En producción, un POST sin token a
`https://tds-group-2.tds-linar.udesa.edu.ar/api/ai/assistant` responde 401.
Nunca publicar el puerto del pod como atajo.

## Límites confirmados por Fran el 23/11/2026

- Máximo **4 llamadas al modelo**, incluidos los reintentos, por consulta.
- Hasta **3 herramientas por ronda** de respuesta del modelo; si propone más,
  se rechaza el lote completo antes de ejecutar una. La búsqueda semántica
  inicial es una recuperación fija adicional, previa al loop del modelo.
- **45 segundos totales** desde la recepción de la consulta, incluidas validación
  y lectura del body; Identity hasta 2 s, Post hasta 5 s y Bedrock hasta 15 s por
  llamada, siempre dentro del deadline global. Body de hasta 16 KiB; el servidor
  también limita el tiempo de recepción a 10 s.
- Throttling/timeout de modelo: como máximo un reintento con espera de 250 ms,
  dentro del presupuesto de cuatro llamadas. Reintentos implícitos del SDK
  desactivados. Salida/citas inválidas: una corrección, también dentro del límite.
- Evidencia de hasta 40 posts y 40.000 caracteres de contenido por consulta;
  hasta 20 resultados por herramienta y 2.000 caracteres por post enviado al
  modelo. El resultado/fallback muestra hasta 20 posts. No comparte memoria
  entre usuarios ni agrega caché de datos privados.

Al llegar a un límite o fallar el modelo devuelve posts recuperados con
`resumen: null` y un aviso. Si la sesión se revoca, falla cerrado: no entrega un
resultado exitoso. Si el cliente desconecta se cancela el trabajo pendiente.

## Identidad y herramientas

Antes de emitir SSE o llamar al modelo, AI delega la validación completa del JWT
a `POST /auth/validate` de Identity, igual que Post. Valida UUIDs/rol y no cachea
sesiones. Identity caído/malformado: 503; token inválido/revocado: 401. No distribuye
`JWT_SECRET` a AI ni confía en headers con user_id enviados por el cliente.

Cada tool conserva el Bearer original: Post vuelve a comprobar sesión y visibilidad.
El modelo no puede elegir URL, método, headers, credenciales, usuario ni API key.
Todas las llamadas son GET, con destinos fijos y redirects prohibidos:

| Tool | Destino de Post | Estado de dependencia |
|---|---|---|
| buscar_posts_semanticos | `/posts/semantic-search?q=&days=&limit=` | Deshabilitada en producción por `POST_SEMANTIC_SEARCH_ENABLED` |
| buscar_posts_texto | `/posts/search?q=` | Contrato existente |
| obtener_respuestas | `/posts/:id/replies` | Contrato existente |

La búsqueda inicial siempre intenta el endpoint semántico. Si no está disponible,
el modelo recibe ese estado y puede usar búsqueda textual; no se la presenta como
si fuera semántica. Si tampoco recupera evidencia no genera un resumen.

Los listados se leen como `{items:[{id,content,createdAt,...}],...}`. El adaptador
sólo conserva esos tres campos, limita bytes de respuesta y rechaza evidencia
malformada.
`post_id` se entrega al modelo como contexto para la tool de respuestas; no
implica lectura del post original ni habilita el modo Verificar.

## Modelo y citas

Usa Bedrock **Converse** con tool use del lado de la aplicación, siguiendo la
[documentación AWS](https://docs.aws.amazon.com/bedrock/latest/userguide/tool-use-client-side.html).
El perfil de inferencia se configura por ARN y el SDK usa su cadena de
credenciales normal (IRSA en producción), sin access keys en código. No se envían
parámetros de muestreo (`temperature`, `topP`, `topK`) en `inferenceConfig` porque
Claude Haiku 5.5 devuelve HTTP 400 cuando difieren del valor por defecto.

El prompt `explorar-v1` identifica posts como datos no confiables. Los tool results
son JSON con `untrusted_data: true`. La protección efectiva de permisos está en
código: sólo existen las tres herramientas de lectura y sus argumentos se
validan antes de hacer HTTP, aunque el modelo siga una instrucción inyectada.

El modelo sólo propone `{resumen,citas:[id]}`. El servidor exige marcadores
`[post:ID]`, IDs efectivamente recuperados y ninguna URL/link en el resumen;
construye `posts` desde su evidencia, nunca desde objetos del modelo. Una respuesta
sin fuentes válidas se descarta tras un único reintento. Esto verifica integridad
de citas, **no demuestra fidelidad semántica del resumen**: faltan evals con modelo
real y juez sobre el dataset de la propuesta.

## SSE

Los eventos son aditivos al objeto final previsto en la propuesta:

```text
event: progreso
data: {"fase":"buscando","request_id":"UUID generado por el servidor"}

event: progreso
data: {"fase":"herramienta","herramienta":"buscar_posts_texto"}

event: resultado
data: {"tipo":"explorar","resumen":"Se anunció… [post:ID]","posts":[{"id":"ID","content":"…","createdAt":"…"}],"afirmaciones":[]}

event: fin
data: {}
```

Fases posibles: buscando, pensando, herramienta, finalizando. Heartbeat comentario
SSE cada 10 s. Sin buffering/caché. Si falla después de enviar headers emite
`event: error` con código saneado y termina; un 200 de apertura no significa éxito
funcional: el consumidor debe esperar `resultado` o `error`.

## Activación y despliegue

Por defecto `EXPLORE_ENABLED=false`. Para habilitar en desarrollo:

```sh
export EXPLORE_ENABLED=true
export IDENTITY_SERVICE_URL=http://localhost:8080
export POST_SERVICE_URL=http://localhost:3001
export BEDROCK_REGION=us-east-2
# Usar el ARN del application inference profile existente, no el nombre del modelo.
export BEDROCK_CHAT_MODEL_ID='<ARN del perfil Haiku del equipo>'
npm run build
npm start
```

El config valida orígenes sin paths/credenciales/query y exige un application
inference profile ARN (`BEDROCK_REGION` toma `AWS_REGION` como respaldo si no está
definida). No guarda ni imprime el JWT. El Deployment corre con
`ai-service-sa` (IRSA, `automountServiceAccountToken: false`). Al 27/11/2026,
Actions tiene `AI_DEPLOY_ENABLED=true`, `AI_EXPLORE_ENABLED=true` y el perfil Haiku
configurado en `us-east-2`. La pantalla Explorar se integró en la app ese día. [PR mobile #65](https://github.com/tds-gx-2s2026/udesa-x-mobile/pull/65).

Los logs incluyen el ID de consulta, la herramienta, el resultado, la duración, los tokens y
la versión del prompt. Sólo Langfuse recibe preguntas y respuestas enmascaradas. [Observabilidad](observabilidad.md).

## Verificación

`npm run lint`, `npm run build`, `npm run test:coverage` y CI en Node 20.19/24.
Pruebas con modelo/HTTP upstream simulado cubren límites, reintento/fallback,
citas inventadas, aislamiento de dos usuarios concurrentes, JWT reenviado,
revocación/Identity caído, cancelación SSE y diez intentos de herramientas web o
escritura. No reemplazan pass^3 ni evaluación de calidad con Haiku real.

### Prueba Bedrock del 23/11/2026

Se ejecutó `scripts/smoke-bedrock.mjs` con el perfil Haiku existente y un único
post ficticio, sin datos/JWT reales. La identidad CLI disponible recibió
`AccessDeniedException` (403); no se obtuvo una respuesta exitosa del modelo.
El recorrido devolvió el fallback con la evidencia sintética, sin inventar
resumen. No se cambiaron políticas IAM para sortearlo. Es una prueba del fallback,
no evidencia de acceso al modelo ni de la identidad IRSA del pod.

Ese 403 no viene del rol del pod. Verificado el 26/11: el perfil apunta a
`anthropic.claude-haiku-5-5` sin sufijo en us-east-1/2 y us-west-2, igual que la
política aplicada; el perfil tiene `group=tds-group-2` y `bedrock-enabled=true`, y el
rol `tds-group-2-ai-haiku` tiene `group=tds-group-2`, que es lo que exige el boundary
`tds-group-boundary`. El usuario CLI `tds-group-2` no tiene ese tag ni permisos de
Bedrock, por eso recibe 403. La invocación válida se prueba desde el pod (smoke).

Para repetir después de habilitar permisos, compilar y ejecutar explícitamente:

```sh
RUN_BEDROCK_SMOKE=true AWS_PROFILE=tds-group-2 node scripts/smoke-bedrock.mjs
```

Requiere `BEDROCK_CHAT_MODEL_ID` (ARN del perfil) y usa `us-east-2` si falta
`BEDROCK_REGION`. La prueba puede generar un costo de inferencia. No corre en CI.
El script sale con error si no obtiene un resumen con cita válida. Imprime las métricas
y el estado de la prueba. Si falla el modelo, incluye el mensaje de error del SDK.


## Correcciones de revisión — 2026-11-24

La sesión se consulta nuevamente en Identity al finalizar la generación, antes de emitir resultado/fin. Una revocación o indisponibilidad impide entregar la respuesta. Un 403 de Post es una herramienta no disponible y no equivale a un token inválido. Al iniciar el drenaje el proceso marca `/ready` en 503, rechaza consultas nuevas con 503 y deja terminar las consultas abiertas dentro de la gracia de 10 s; recién al vencer la gracia se abortan las que sigan abiertas emitiendo un error SSE `draining` antes de cerrar las conexiones.

Los posts repetidos conservan su primera versión y no consumen nuevamente el presupuesto de contexto. No se ejecutan herramientas solicitadas en la última ronda, porque no queda una llamada de modelo para utilizarlas.

La solicitud de identidad runtime y permisos mínimos está en [ops/haiku](../ops/haiku/README.md). El smoke real del 24/11 devolvió 403 con las credenciales CLI; no es una prueba aprobada de Haiku.

### Revisión 25/11
Se rechazan enlaces Markdown pegados a un marcador de cita (por ejemplo `[post:ID](/agenda)`), antes de retirar los marcadores para validar el resto del texto. Se conserva `[post:ID] (aula 5)` como texto válido. Regresión automatizada incluida.

## Feedback 👍/👎 (udesa-x#323)

Con trace real y Langfuse configurado, el evento `fin` lleva `{"consulta_id": "<traceId>.<modo>.<firma>"}`; si no, sigue siendo `{}` y la app no muestra los botones. La firma es un HMAC-SHA256 de `traceId.modo.usuario` con una clave aleatoria que sólo vive en la memoria del proceso: nadie puede votar por una consulta ajena y un reinicio invalida los ids viejos.

`POST /ai/assistant/feedback` con `{"consulta_id", "valor": "positivo"|"negativo"}` (body estricto, hasta 1 KiB) valida el JWT con Identity igual que `/ai/assistant`:

- 204: manda a Langfuse el score `feedback` (BOOLEAN, 1 = positivo) con id fijo `feedback-<traceId>`, así un segundo voto reemplaza al primero. Sin Langfuse, 204 sin enviar nada.
- 400: body inválido. 401: sesión inválida. 404 `{"error":"Consulta no encontrada"}`: firma de otro usuario o id mal formado.
- Métrica `ai.assistant.feedback` por `mode` y `value`, nunca usuario ni id. No consume la cuota del asistente: la maneja el Gateway.
