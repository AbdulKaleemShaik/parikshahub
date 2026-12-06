# One image for every backend process (services, workers, simulators, seed,
# tests); a second, tiny nginx image is the gateway that also serves the web app.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS web
COPY web web
COPY src/common/reference.ts src/common/reference.ts
RUN npx vite build --config web/vite.config.ts

FROM node:24-alpine AS app
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json tsconfig.json vitest.config.ts ./
COPY src src
COPY scenarios scenarios
COPY tests tests
COPY loadtest loadtest
COPY scripts scripts
COPY --from=web /app/web/dist web/dist
ENV PORT=3000
EXPOSE 3000
CMD ["node", "--import", "tsx", "src/main.ts"]

FROM nginx:1.27-alpine AS gateway
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web /app/web/dist /usr/share/nginx/html
