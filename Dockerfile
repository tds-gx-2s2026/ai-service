FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runtime
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node scripts/smoke-bedrock.mjs ./scripts/smoke-bedrock.mjs
COPY --chown=node:node scripts/smoke-verify.mjs ./scripts/smoke-verify.mjs
COPY --chown=node:node scripts/smoke-notes.mjs ./scripts/smoke-notes.mjs
COPY --chown=node:node evals/verify ./evals/verify
COPY --chown=node:node evals/notes ./evals/notes
COPY --chown=node:node evals/explore ./evals/explore
# El dataset de Explorar reutiliza el corpus del spike de embeddings (sólo los datos).
COPY --chown=node:node spikes/embeddings/data ./spikes/embeddings/data
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
