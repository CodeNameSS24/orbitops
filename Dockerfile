FROM node:24-slim AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    ORBITOPS_DB_PATH=/app/data/orbitops.sqlite

WORKDIR /app

COPY package.json ./
COPY server ./server
COPY src ./src
COPY worker ./worker
COPY index.html styles.css ./

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4173/readyz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.mjs"]
