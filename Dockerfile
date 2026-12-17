# Build stage: compile TypeScript with dev dependencies.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY tests ./tests
RUN npm run build

# Runtime stage: production dependencies and compiled output only.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist/src ./dist/src
# The compiled migrate script looks for SQL files in dist/migrations.
COPY migrations ./dist/migrations
RUN mkdir -p storage/logos && chown -R node:node storage
USER node
EXPOSE 3847
CMD ["sh", "-c", "node dist/src/db/migrate.js && exec node dist/src/index.js"]
