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
- Sin montaje de token de ServiceAccount; la base no llama AWS.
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
2. Pedir al operador con permisos que aplique la ServiceAccount revisada. Nuestra
   cuenta no puede crear ServiceAccounts. Cambiar el Deployment para usarla y
   habilitar los tokens requeridos por IRSA; verificar identidad desde el pod.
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
