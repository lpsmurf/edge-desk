# Edge Desk hosted MCP server (example; spec 029). Build from the repo root:
#   docker build -f deploy/hosted-mcp/Dockerfile -t edge-desk-mcp .
# The server binds 127.0.0.1 only (spec FR-004), so run it in the same network namespace as cloudflared:
#   docker run --network host --env-file /etc/edge-desk/hosted-mcp.env \
#     -v /var/lib/edge-desk:/var/lib/edge-desk edge-desk-mcp
# No secrets are baked into the image.
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && pnpm prune --prod

FROM node:22-slim
WORKDIR /app
# EDGE_DESK_URL (https) and EDGE_AUTHKIT_ISSUER are required and come from the env file.
ENV NODE_ENV=production \
    EDGE_MCP_PROFILE=hosted \
    EDGE_MCP_TRUST_CF=1 \
    EDGE_MCP_ALLOW_DIRECT=0 \
    EDGE_MCP_USAGE_DIR=/var/lib/edge-desk/hosted-usage \
    EDGE_MCP_BLOCKLIST_FILE=/var/lib/edge-desk/hosted-blocklist.json
COPY --from=build /app /app
RUN useradd --system --uid 10001 edgedesk && mkdir -p /var/lib/edge-desk && chown edgedesk /var/lib/edge-desk
USER edgedesk
CMD ["node", "apps/mcp/dist/http.js"]
