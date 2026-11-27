# Observabilidad de ai-service

## Grafana

El servicio continúa el contexto W3C del Gateway. El span SERVER `POST /ai/assistant` dura hasta `finish` o `close` del stream. Un cierre anticipado cuenta como HTTP 499. Los spans CLIENT se llaman `Identity POST`, `Post GET`, `Bedrock Converse` y `Tavily POST`. Identity, Post y Bedrock reciben el contexto. Tanto la búsqueda como la lectura web usan Tavily y salen sin contexto de traza.

Pino escribe JSON a stdout y, con OTEL activo, también a Loki por OTLP. El registro HTTP incluye ruta plantilla, método, status, duración en ms, UUID de request, `trace_id`, `span_id` y `trace_sampled`. Los recursos llevan `service.name=ai-service`, `service.version=APP_VERSION` y `deployment.environment.name`. Se excluyen `/health` y `/ready`. Los errores previos a identificar un modo sólo cuentan como tráfico HTTP.

| Instrumento OTel | Etiquetas y valores |
| --- | --- |
| `http.server.requests`, `http.server.request.duration` (histograma, s) | `http.request.method` GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS o _OTHER. `http.route` /ai/assistant o unmatched. `http.response.status_code` entero. |
| `ai.assistant.requests`, `ai.assistant.duration` (histograma, s) | `mode` explorar o verificar. `outcome` ok, sin_resumen, sin_afirmaciones, parcial, no_verificado, rejected, error o cancelled. |
| `ai.model.calls` | `mode` explorar, verificar o judge. `model` nombre base configurado. `outcome` ok, throttled (429 o ThrottlingException), timeout o error. Incluye reintentos. |
| `ai.model.tokens` | `mode`, `model`, `type` input u output. Suma los tokens informados por Bedrock. |
| `ai.tool.calls` | `mode`, `tool` buscar_posts_semanticos, buscar_posts_texto, obtener_respuestas, verificar, web_search, web_fetch o rejected. `outcome` ok, error, invalid, limit, budget, rejected, cached o empty. |
| `ai.assistant.tool_calls` (histograma) | `mode` explorar o verificar. Una muestra por consulta, incluida la búsqueda inicial, el despacho de cada worker y las herramientas intentadas. |
| `ai.verify.verdicts` | `verdict` verdadero, falso, enganoso, sin_evidencia o no_verificado. Cuenta los veredictos entregados. |
| `ai.citations.invalid` | `mode` explorar o verificar. Una unidad por resultado con alguna cita o fuente descartada, incluso si un reintento la corrigió. |
| `ai.langfuse.scores` | `name` citas_validas o fidelidad. `outcome` ok o error. Incluye fallas de evaluación y de envío. |

La duración del asistente va desde la pregunta autenticada y validada hasta el resultado o error, incluida la revalidación de sesión. Explorar sin resumen produce `sin_resumen`. Verificar distingue una lista vacía (`sin_afirmaciones`) y los fallos de algunos o todos los workers (`parcial` o `no_verificado`). Un rechazo de aplicación 4xx cuenta como `rejected`, un corte del cliente o del drain como `cancelled` y un fallo restante como `error`.

## Langfuse

Un segundo BatchSpanProcessor exporta sólo las observaciones del asistente a `/api/public/otel/v1/traces`, con Basic del proyecto. Comparte el sampler parent-based y el ID de traza con Tempo. Este ejemplo muestra las dos ramas que puede tomar una consulta.

```text
invoke_agent asistente
  execute_tool buscar_posts_semanticos        (inicio de Explorar)
  chat <modelo>
    execute_tool buscar_posts_texto           (si lo pidió esa generación)
    execute_tool verificar                     (por afirmación del extractor)
      invoke_agent verificador
        chat <modelo>
          web_search                          (o web_fetch)
  evaluar fidelidad                           (después de fin, si fue muestreada)
    chat <modelo>
```

La raíz contiene modo, pregunta y resultado final. Cada generación lleva el sistema y los mensajes, la respuesta, el nombre base del modelo, los tokens informados, la duración del span y `metadata.prompt_version` (`explorar-v1`, `verificar-extractor-v1`, `verificar-worker-v1` o `juez-fidelidad-v1`). Las tools muestran argumentos, resultado y estado. Se enmascaran emails como `[email]` y menciones como `@usuario` antes de recortar cada texto a 500 caracteres. Entrada y salida tienen hasta 7 KiB cada una para que la observación con sus metadatos entre en 16 KiB. El JWT y los headers de transporte quedan fuera. Grafana recibe el nombre del span del asistente, `gen_ai.operation.name` y, en generaciones, `gen_ai.request.model`.

Con Langfuse activo se intenta enviar `citas_validas` (BOOLEAN) por cada resultado entregado. Vale 0 si el validador descartó una cita de post, una fuente o su fragmento, o si el worker intentó leer una URL que su búsqueda no ofreció. Vale 1 también cuando no se propusieron citas. Después de emitir `fin`, la muestra del juez evalúa el resumen o los veredictos contra los posts o fragmentos citados. Omite resultados vacíos y los que sólo contienen `no_verificado`. El juez usa el mismo perfil, sin tools ni reintentos, con 15 s fuera del presupuesto de la consulta. Una salida JSON válida produce `fidelidad` (NUMERIC, entero de 1 a 5) con motivo enmascarado de hasta 200 caracteres.

Los scores se envían en segundo plano a `/api/public/scores` con timeout de 3 s. Reducir el muestreo de trazas puede dejar scores sin una traza visible. Langfuse calcula el costo según el modelo y sus tokens. Si hace falta, el precio se configura en **Project Settings → Models**.

## Exportación y cierre

Cada destino de trazas y logs tiene cola de 512, lotes de 64, intervalo de 1 s y timeout de 3 s. Las métricas salen cada 60 s. El drain cancela jueces, deja terminar los streams dentro de la gracia existente y vacía scores y SDK dentro del tiempo del pod. Los flags y credenciales de despliegue se describen en el [README](../README.md#observabilidad).
