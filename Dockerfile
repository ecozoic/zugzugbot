# syntax = docker/dockerfile:1
ARG NODE_VERSION=20.15.0
FROM node:${NODE_VERSION}-slim AS base

LABEL fly_launch_runtime="Node.js"
WORKDIR /app
ENV NODE_ENV="production"

FROM base AS build
RUN apt-get update -qq && \
    apt-get install -y build-essential pkg-config python-is-python3
COPY --link package-lock.json package.json ./
RUN npm ci --include=dev
COPY --link . .
RUN npm run build

FROM base
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY --from=build /app/package.json /app/package.json
# Read at runtime, relative to /app: the /zz vector index (data/vectra,
# when built), and for /zzparse the talent index, WCL zones and the
# Blizzard item/spell cache (data/blizz) plus ability tooltips.
COPY --from=build /app/data /app/data
COPY --from=build /app/kb/wow/_abilities /app/kb/wow/_abilities
# /zzparse's WCL response cache. Writable but ephemeral: it starts empty
# on every deploy/restart unless a Fly volume is mounted here (README).
RUN mkdir -p /app/data/wcl-cache

CMD [ "node", "dist/index.js" ]
