# Tu Historia (tulibrito.tech) — imagem de produção para a VPS
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_FILE=/app/data/pedidos.json
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js xpag.js stripe.js ./
COPY public ./public
# pedidos ficam num volume (sobrevivem a atualizações do container)
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:3000/config >/dev/null || exit 1
CMD ["node", "server.js"]
