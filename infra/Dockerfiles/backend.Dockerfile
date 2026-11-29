FROM node:22.22.2-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
RUN npm ci --ignore-scripts
RUN npm exec -- tsc && npm prune --omit=dev --ignore-scripts

FROM node:22.22.2-alpine
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node db/migrations ./db/migrations
USER node
CMD ["node", "dist/apps/api/src/main.js"]
