FROM node:22.16.0-alpine
WORKDIR /app
COPY --chown=node:node package*.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV HOST=0.0.0.0 PORT=8080 DB_PATH=/app/data/factorypulse.sqlite
EXPOSE 8080
CMD ["node","src/server.mjs"]
