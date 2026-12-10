# Hosted Edge Desk MCP server (spec 029). Build from the repo root:
#   docker build -f deploy/hosted-mcp/Dockerfile -t edge-desk-mcp .
# No secrets in the image: settings and keys come from the host at run time (compose env_file).
FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && pnpm prune --prod

FROM node:22-slim
WORKDIR /repo
ENV NODE_ENV=production EDGE_MCP_BIND=0.0.0.0 EDGE_MCP_PORT=8787
COPY --from=build --chown=node:node /repo /repo
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/mcp/dist/http.js"]
