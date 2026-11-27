# Base de infraestructura de ai-service (#284)

## Recursos existentes y verificación pendiente

Auditoría 23/11/2026: el ECR `tds-group-2/ai-service` existe, sin imágenes; el perfil
Bedrock `tds-group-2-haiku-55-eks` figura ACTIVE. No hace falta recrearlos. Esto no
prueba una invocación real desde un pod: faltan identidad runtime y permisos.

La confianza del rol de deploy actual admite los repos del grupo sobre main.
Verificar también su política ECR y el acceso EKS; no crear otro proveedor OIDC
ni ampliar el rol compartido como parte de esta base.

No se observaron secrets/variables de repositorio en la auditoría; verificar si
se heredan de la organización. Nunca copiar credenciales a Git o logs.

## Configurar GitHub Actions

Secrets existentes del equipo, disponibles para este repo:

- `AWS_REGION`
- `AWS_ACCOUNT_ID`
- `AWS_ROLE_ARN`: rol de Actions con OIDC, no el futuro rol runtime de Bedrock.
- `EKS_CLUSTER_NAME`

Variable de repositorio: `AI_DEPLOY_ENABLED=true` sólo cuando se quiera desplegar
la base revisada. No configurar credenciales de acceso AWS estáticas.

Un CI exitoso de push a main dispara CD del **head_sha de ese CI**. Si falla CI,
no despliega. Toda imagen nueva, también por dispatch manual, requiere el último
CI de push a main exitoso del SHA exacto. Un dispatch sólo se admite desde main;
un CI pendiente/fallido, de PR o de otro SHA no habilita publicación. El gate
corre antes de checkout del release y de obtener credenciales AWS. Un PR, aunque esté verde, tampoco despliega. Actions usa OIDC,
publica la imagen sólo si el tag SHA no existe y aplica manifests de ese mismo
commit. Un checksum del ConfigMap provoca reinicio si cambia la configuración.

Rollback: Actions → Deploy → Run workflow sobre main → SHA completo de una
imagen ya publicada. No reconstruye imágenes faltantes. Sólo volver a commits
que ya contengan este workflow y sus manifests compatibles.

## Alcance Kubernetes y quota

- Namespace fijo: `tds-group-2`.
- Un Deployment, una réplica, estrategia Recreate como el resto del equipo.
- Un Service **ClusterIP**. Sin cambios al Ingress ni al Gateway.
- Un ConfigMap; sin Secret vacío ni secretos innecesarios.
- Requests: 100m CPU / 128Mi; limits: 500m / 512Mi.
- ServiceAccount `ai-service-sa` con `automountServiceAccountToken: false` (el webhook
  de IRSA monta su propio token proyectado `aws-iam-token`, sin exponer el token de
  la API de Kubernetes): el pod recibe credenciales temporales del rol
  `tds-group-2-ai-haiku`, que sólo puede invocar el perfil Haiku.
- Usuario no root, filesystem read-only, sin capabilities, seccomp RuntimeDefault.

En la auditoría había 6/8 pods y límites libres de 1 CPU / 1Gi. Esta base cabe;
revisar la quota de nuevo antes de habilitar CD porque el cluster es compartido.
Recreate evita un pod de surge, pero introduce un intervalo sin servicio durante
cada despliegue. Los recursos de esta base NO prueban capacidad del futuro
orquestador: medir carga antes de dar por válido su dimensionamiento.

```sh
kubectl get resourcequota -n tds-group-2
kubectl get deployment,service,pods -n tds-group-2
kubectl rollout status deployment/ai-service -n tds-group-2 --timeout=300s
kubectl port-forward -n tds-group-2 service/ai-service 3000:3000
# Otra terminal:
curl --fail http://localhost:3000/ready
```

Comparar `version` de la respuesta con el SHA del workflow; comprobar que el pod
corre la imagen `:<sha>`. `capabilities: []` es el resultado esperado de esta base.
No agregar una ruta pública al asistente hasta implementar autorización y cuotas.

## Integración posterior de IA (no aplicada)

Antes de habilitar Bedrock:

1. Preparar y revisar un rol runtime dedicado con boundary del curso, confianza
   restringida al namespace/ServiceAccount de AI y sólo el perfil Haiku acordado.
   El rol de embeddings Titan/Cohere no permite Haiku. No reutilizar ni ampliar
   por comodidad el rol compartido S3.
2. Hecho: la cátedra aplicó `ai-service-sa` y el Deployment la usa con el token
   proyectado por el webhook de IRSA (`automountServiceAccountToken: false`). Falta verificar la identidad desde el pod (smoke del workflow).
3. Configurar el ARN del perfil existente y hacer una invocación mínima controlada;
   ACTIVE en el catálogo no es evidencia de acceso runtime ni de costo real.
4. Agregar Langfuse/OTEL y sus secrets cuando exista código que los consuma;
   enmascarar datos sensibles antes de enviar trazas.
5. Implementar y probar Gateway SSE, límites, JWT backend y tools read-only antes
   de exponer `/api/ai/assistant`.

La cola de embeddings de Post es otra identidad: su `post-service-sa` pendiente
no se reemplaza por esta base ni por el futuro rol de AI. No recrear SQS/DLQ.

## Evidencia necesaria para cerrar el despliegue de #284

CI y prueba real del contenedor en verde; revisión de otro integrante; imagen
ECR; rollout sano; probe con SHA correcto. Para cerrar **todo #284** también
faltan los criterios funcionales de exploración/SSE, auth, cuotas y fallbacks.


## Preparación runtime de Explorar — 25/11

El Deployment del agente usa ai-service-sa, creada por la cátedra, con IRSA dedicado. El renderer completa el ConfigMap desde AI_EXPLORE_ENABLED (default false), BEDROCK_REGION (opcional, con respaldo AWS_REGION) y BEDROCK_CHAT_MODEL_ID; su hash reinicia el pod al cambiar configuración. Valida perfil/región antes de aplicar. Las URL de Identity/Post son internas. No aplica ServiceAccounts ni amplía roles IAM.

Los cuatro Secrets de despliegue del repo AI y el ARN del perfil fueron configurados a partir de la identidad/cluster/ECR verificados. AI_DEPLOY_ENABLED y AI_EXPLORE_ENABLED permanecen false. El rol CI existente ya confía en repos del grupo en main; no se modificó su confianza. Antes de activar: revisión de otro integrante, CI verde, merge y prueba runtime. El flag público del Gateway también sigue false.

Tras revisión/merge, habilitar sólo AI_DEPLOY_ENABLED para desplegar el pod privado, manteniendo AI_EXPLORE_ENABLED y el flag público apagados. El workflow manual permite bedrock_smoke=true: ejecuta dentro del pod el smoke opt-in con un post/JWT ficticios; cobra una invocación mínima y no consulta datos reales. Verifica primero Haiku/IRSA sin abrir el endpoint de consultas. Sólo después de pasar permisos, Post y E2E se evalúa activar Explore y la UI. La imagen incluye el script, pero nunca se ejecuta durante build ni por defecto.

Al 27/11/2026 el asistente está abierto: `AI_DEPLOY_ENABLED` y `AI_EXPLORE_ENABLED` están en `true` en este repo, y `ASSISTANT_ENABLED` en `true` en udesa-x. Verificar sigue apagado (`AI_VERIFY_ENABLED` y `ASSISTANT_VERIFY_ENABLED` sin definir).
