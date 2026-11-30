# CarryBrain: one program, one data folder.
# Build:  docker build -t carrybrain app/
# Run:    docker run -p 7411:7411 -v carrybrain-data:/data -e ADMIN_PASSWORD=... -e PUBLIC_URL=https://brain.example.com carrybrain
# ADMIN_PASSWORD must be at least 12 characters (HOST is 0.0.0.0 here). Sign-in limits need the real client IP:
#   proxied Cloudflare (orange cloud): -e TRUST_PROXY=cloudflare  (uses CF-Connecting-IP; firewall the origin's
#     80/443 to Cloudflare's IP ranges, https://www.cloudflare.com/ips/, or direct hits can spoof the header)
#   your own reverse proxy (Coolify/Traefik, Caddy, nginx): -e TRUST_PROXY=1  (rightmost X-Forwarded-For entry;
#     -e TRUST_PROXY_HOPS=N for the Nth from the right when N proxies append)
# Leave it unset when the port is exposed directly: forwarded headers are then client-controlled.

FROM node:22-bookworm-slim AS build
WORKDIR /app
# better-sqlite3 uses a prebuilt binary when one exists; these tools are the fallback to compile it.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=7411 \
    CARRYBRAIN_MODE=self-host
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY web ./web
COPY skills ./skills
COPY LICENSE README.md ./
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7411
# The server refuses to listen on 0.0.0.0 without ADMIN_PASSWORD, so a missing password fails fast.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7411)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/cli.js", "serve"]
