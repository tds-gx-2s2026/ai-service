# Solicitud al operador: identidad del agente Explorar

Estos archivos son una propuesta revisable; no se aplican desde CD ni crean recursos automáticamente.

1. Confirmar el perfil Haiku existente y sus modelos regionales con `bedrock get-inference-profile`.
2. Completar `AWS_ACCOUNT_ID`, `OIDC_ISSUER` (sin `https://`) y `HAIKU_PROFILE_ID` en los templates mediante `envsubst`. Inspeccionar el resultado antes de aplicarlo.
3. Crear el rol dedicado `tds-group-2-ai-haiku`, con el boundary `arn:aws:iam::<cuenta>:policy/tds-group-boundary` y la confianza exacta de `trust.template.json`.
4. Crear y adjuntar exclusivamente la política de `policy.template.json`. No adjuntar políticas S3, SQS, embeddings ni permisos de administración. Converse usa `InvokeModel`; el SSE de nuestra API no necesita `InvokeModelWithResponseStream`.
5. Aplicar `serviceaccount.template.yaml` dentro de `tds-group-2` con una identidad autorizada para crear ServiceAccounts.
6. Con revisión del equipo, configurar el Deployment con `serviceAccountName: ai-service-sa` y `automountServiceAccountToken: false` (el webhook de IRSA inyecta su propio token proyectado `aws-iam-token`), y configurar el perfil/región junto a Identity/Post. No habilitar el endpoint público hasta verificar auth, herramientas y cuotas.
7. Desde un pod de prueba con esa ServiceAccount, comprobar la identidad y ejecutar `scripts/smoke-bedrock.mjs` con posts sintéticos. Una prueba con el usuario IAM local no demuestra permisos del rol runtime.

No ampliar el rol de Post ni el compartido S3. La ServiceAccount `post-service-sa`, ya creada por la cátedra, es independiente.

Auditoría inicial 2026-11-24: no existía `ai-service-sa` ni el rol dedicado; el perfil Haiku está ACTIVE, pero el smoke con el perfil CLI del grupo devuelve AccessDeniedException (403). Falta comprobar la invocación con la futura identidad runtime. Los templates no contienen credenciales y no otorgan acceso hasta que el operador los apruebe y aplique.


Actualización 24/11, tras autorización explícita de Fran: se creó el rol `tds-group-2-ai-haiku` con el boundary y la confianza exactos de estos templates. Se creó y adjuntó únicamente `tds-group-2-ai-haiku-invoke`; lectura posterior confirmó un solo adjunto, sin S3/SQS/administración. La ServiceAccount todavía debe aplicarla el operador. No recrear el rol/política ya existentes; verificar su documento antes de cambios. La política no demuestra permiso efectivo del boundary ni invocación runtime: falta el smoke desde un pod con ai-service-sa.

Actualización 25/11, informada por la cátedra: ai-service-sa ya está creada y vinculada al rol. Ambos roles, `tds-group-2-ai-haiku` y `tds-group-2-post-embeddings`, necesitan el tag IAM `group=tds-group-2`. Al crear un rol usar `--tags Key=group,Value=tds-group-2`; para los existentes usar TagRole y verificar ListRoleTags. Sesión renovada el 25/11: TagRole aplicado y ListRoleTags confirmó group=tds-group-2 en ambos roles. Se verificó ai-service-sa con la anotación al rol correcto. La identidad CLI no puede crear Jobs/Deployments de prueba y todavía no existe ai-service desplegado; no se acredita invocación Haiku hasta el smoke desde EKS tras la integración revisada.
