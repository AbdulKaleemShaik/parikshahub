# The whole platform in one container, for free single-container hosts (the
# public demo). Not how production runs (see docker-compose.yml and
# docs/operations.md): here Postgres, Redis, the S3 store and every service
# share one box, and demo data is seeded on boot.
#
#   docker build -f deploy/allinone/Dockerfile -t parikshahub-demo .
#   docker run -p 7860:7860 parikshahub-demo

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npx vite build --config web/vite.config.ts

FROM node:24-alpine
RUN apk add --no-cache postgresql18 redis curl
COPY --from=chrislusf/seaweedfs:latest /usr/bin/weed /usr/bin/weed
WORKDIR /app
COPY --from=build /app /app
RUN chmod +x deploy/allinone/start.sh && mkdir -p /data /run/postgresql && chown -R node:node /data /run/postgresql /app
# Free hosts usually run the container as uid 1000, which is "node" here.
USER node
ENV PORT=7860 DATA_DIR=/data
EXPOSE 7860
CMD ["deploy/allinone/start.sh"]
