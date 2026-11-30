# bambu-web

Extracted and cleaned from Docker Hub image `dahetao/bambu-web:latest`.

## Structure

- `packages/core/` — Core Bambu Lab printer client (MQTT, FTP, camera, AMS matcher, presets, profiles, slicer) TypeScript source & tests
- `apps/server/` — Hono HTTP/WebSocket API and MCP server (`src/mcp/`) TypeScript source, tests, and mock fixtures
- `apps/web/dist/` — Pre-built Vite web frontend bundle extracted from the container image
- `deploy/bambu-cli` — Headless `xvfb-run` wrapper script for Bambu Studio CLI inside Docker

## Development

```bash
pnpm install
pnpm build
pnpm start
```
