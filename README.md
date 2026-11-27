# ai-service — UdeSA-X

Base desplegable de #284 (Sprint 13). El servicio de IA acordado en la propuesta
v2 vivirá acá; `spikes/embeddings/` conserva la investigación previa.

## Estado y alcance

Sobre la base operativa se agrega el [agente Explorar](docs/explorar.md), con
Bedrock Converse, tres tools read-only, validación delegada a Identity, citas
validadas y SSE privado. Queda **apagado por defecto**. No implementa verificación
web, caché ni notas. No cierra #284/#279: falta evidencia productiva (invocación
Haiku desde el pod y E2E por el Gateway). Health declara `capabilities: []` si no está
configurado o `["explorar"]` cuando el runtime del agente está habilitado.

TypeScript/Node, como los servicios existentes del equipo. La base HTTP usa
la biblioteca estándar; el agente agrega el SDK Bedrock. Con el agente apagado
no se requieren credenciales. El spike Python sigue independiente.

## Desarrollo y verificación

Node >=20.19; CI verifica 20.19 y 24. Imagen de producción: Node 24.

```sh
npm ci
npm run lint
npm run build
npm run test:coverage
npm start
curl --fail http://localhost:3000/ready
```

Gate: 85% en statements, branches, functions y lines. Los tests ejercitan HTTP
real, drenaje, apagado acotado y render del manifiesto usado por CD. `main.ts`
es el único archivo excluido de cobertura; su arranque/SIGTERM se verifica con
el contenedor real en CI. CI construye el runtime sin secretos ni permisos AWS,
lo prueba con filesystem de sólo lectura y verifica que sale con código 0.

Variables: `PORT` (3000 por defecto; entero 1–65535) y `APP_VERSION` (`local` por
defecto). En Kubernetes, la versión viene de la etiqueta del pod con el SHA.
No se registran requests, JWT, prompts ni variables de entorno; se registran
contadores de tokens del modelo sin su contenido.

- `GET /health`: proceso vivo.
- `GET /ready`: proceso listo; 503 durante el drenaje.
- `HEAD` sobre probes también funciona. `POST /ai/assistant` sólo existe al habilitar
  el agente. Es privado: la ruta pública del Gateway sigue pendiente.
- `SIGTERM`/`SIGINT` llaman a `drain()` (`/ready` pasa a 503 `draining` y nuevas
  consultas reciben 503), dejan de aceptar conexiones y dan hasta 10 segundos a los
  streams activos para terminar normalmente (dentro de los 20 segundos de
  terminación del pod); recién al vencer esa gracia se abortan las consultas que
  sigan abiertas emitiendo `event: error` (`draining`) antes de cerrar las conexiones.

## Imagen

```sh
docker build --target runtime -t ai-service:local .
docker run --rm --read-only --cap-drop ALL -p 3000:3000 ai-service:local
```

El runtime corre como usuario 1000 sin paquetes de desarrollo ni credenciales
AWS embebidas. En EKS el pod siempre corre con `ai-service-sa` (IRSA dedicado al
perfil Haiku) y `automountServiceAccountToken: false`: el webhook de IRSA monta su
propio token OIDC proyectado (`aws-iam-token`) que el SDK canjea en STS por credenciales temporales, sin exponer el
token de la API de Kubernetes.

Las pruebas del agente y sus límites están descriptas en [Explorar](docs/explorar.md).
El modo de verificación de afirmaciones (#285) está en [Verificar](docs/verificar.md).
El contenedor y la matriz Node 20.19/24 se verifican en CI.

## Despliegue y rollback

Ver [runbook de infraestructura](docs/deployment.md). CI no despliega PRs.
Después de revisar y mergear, CD puede construir/publicar `:<sha>` y aplicar
ConfigMap, Deployment y Service del mismo commit a `tds-group-2`. No aplica
Namespace, Ingress, ServiceAccount ni IAM. No expone un LoadBalancer.

**CD está desactivado por defecto** (`AI_DEPLOY_ENABLED` ausente o distinto de
`true`). Hay que verificar configuración/permisos y habilitarlo explícitamente;
mergear esta base no crea recursos cloud ni habilita el asistente.

## Pendientes funcionales de la propuesta

- #281: contrato de búsqueda semántica en Post como dependencia de las tools.
- #284: integrar esta implementación privada con IRSA/Haiku y Gateway (rutas,
  cuotas diarias y SSE), y validar contra el entorno desplegado.
- #285: proveedor web, workers lógicos (no pods separados), caché y notas.
- #286: interfaz y confirmación de publicación.
- #294: trazas de IA, evaluación, costos, privacidad y acceso del tutor.

Fran confirmó para Explorar 4 llamadas de modelo, hasta 3 tools por ronda y
45 segundos. Antes de usar web/caché faltan acuerdos sobre proveedor, presupuesto
y reutilización segura de verificaciones. El spike invalida usar sólo
el umbral 0,92 como garantía de equivalencia. No se fijan esas decisiones acá.

### Revisión de despliegue — 25/11
Las releases nuevas exigen CI exitoso del SHA exacto y que siga siendo HEAD de main; una imagen anterior sólo se permite con rollback explícito. Cada secreto requerido se valida separadamente. La imagen base Node queda fijada por digest y preStop da cinco segundos a Kubernetes para retirar el endpoint antes del SIGTERM. APP_VERSION vacío usa local en lugar de impedir el arranque.
