# ai-service — UdeSA-X

Base desplegable de #284 (Sprint 13). El servicio de IA acordado en la propuesta
v2 vivirá acá; `spikes/embeddings/` conserva la investigación previa.

## Estado y alcance

Esta entrega implementa **solamente la base operativa**: HTTP, probes, cierre
controlado, imagen, CI y CD. No implementa el asistente, SSE, acceso a Bedrock,
tools, verificación web, caché ni notas. No cierra #284 ni #279. La respuesta de
health declara `capabilities: []` para no confundir un pod sano con una feature
terminada. El Gateway no agrega rutas públicas en esta entrega.

TypeScript/Node, como los servicios existentes del equipo. La base HTTP usa
solamente la biblioteca estándar y no necesita credenciales ni dependencias de
producción. El spike Python sigue independiente.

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
No se registran requests, tokens, prompts ni variables de entorno.

- `GET /health`: proceso vivo.
- `GET /ready`: proceso listo; 503 durante el drenaje.
- `HEAD` sobre probes también funciona. Otras rutas no existen.
- SIGTERM/SIGINT dejan de aceptar conexiones y dan hasta 10 segundos a las
  conexiones activas, dentro de los 20 segundos de terminación del pod.

## Imagen

```sh
docker build --target runtime -t ai-service:local .
docker run --rm --read-only --cap-drop ALL -p 3000:3000 ai-service:local
```

El runtime corre como usuario 1000 sin paquetes de desarrollo ni tokens AWS.

Evidencia local del 23/11/2026: lint y build aprobados; 23 tests en verde;
100% statements/lines/functions y 96,66% branches. La verificación del
contenedor y de Node 20.19/24 se realiza en CI, no con el Docker local.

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
- #284: Bedrock con IRSA dedicado, JWT validado por el backend, tools read-only,
  asistente SSE, límites diarios en Gateway y fallbacks.
- #285: proveedor web, workers lógicos (no pods separados), caché y notas.
- #286: interfaz y confirmación de publicación.
- #294: trazas de IA, evaluación, costos, privacidad y acceso del tutor.

Antes de usar web/caché faltan acuerdos sobre proveedor, presupuesto, máximo de
vueltas y reutilización segura de verificaciones. El spike invalida usar sólo
el umbral 0,92 como garantía de equivalencia. No se fijan esas decisiones acá.

### Revisión de despliegue — 25/11
Las releases nuevas exigen CI exitoso del SHA exacto y que siga siendo HEAD de main; una imagen anterior sólo se permite con rollback explícito. Cada secreto requerido se valida separadamente. La imagen base Node queda fijada por digest y preStop da cinco segundos a Kubernetes para retirar el endpoint antes del SIGTERM. APP_VERSION vacío usa local en lugar de impedir el arranque.
