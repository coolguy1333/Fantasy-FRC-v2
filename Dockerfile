# better-sqlite3 is a native module - build it in a stage with a compiler,
# then copy just the result into a slim runtime image with no build tools.
FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# Listen where EXPOSE says (the app's own default is 3000). A platform that sets
# PORT itself still wins.
ENV PORT=8080
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public

# The build context can carry restrictive modes (e.g. a checkout made with a
# strict umask); make everything readable so the non-root user can load it.
RUN chmod -R a+rX /app \
    && mkdir -p /data \
    && chown node:node /data
USER node

EXPOSE 8080
CMD ["node", "server/index.js"]
