# bambu-web

English | [简体中文](README.zh-CN.md)

LAN-protocol client for Bambu Lab 3D printers with a Web UI and MCP server

**Who this is for**

- **Web users** — Slice models, manage AMS slots, adjust printer settings, and monitor prints from desktop or mobile browsers
- **AI Agent tools** — Connect Claude Code, Codex, or any Streamable HTTP MCP client to upload models, slice, match AMS slots, start prints, and track progress

---

## Screenshots

Web UI optimized for desktop and mobile layouts

### Device Monitoring & Controls (Desktop / Mobile)

<table>
  <tr>
    <td width="73%" valign="top">
      <img src="docs/images/desktop-monitor.png" alt="Desktop monitor and controls" />
    </td>
    <td width="27%" valign="top">
      <img src="docs/images/mobile-monitor.png" alt="Mobile monitor and controls" />
    </td>
  </tr>
</table>

### 3D Model Preview & Slicing (Desktop / Mobile)

<table>
  <tr>
    <td width="73%" valign="top">
      <img src="docs/images/desktop-slicing.png" alt="Desktop 3D preview and slicing" />
    </td>
    <td width="27%" valign="top">
      <img src="docs/images/mobile-slicing.png" alt="Mobile 3D preview and slicing" />
    </td>
  </tr>
</table>

### AMS Filament Slot Editor

<img src="docs/images/desktop-ams.png" alt="AMS slot filament configuration" width="73%" />

---

## Features

- **Slicing**: Upload `STL` / `OBJ` / `3MF` / `AMF` / `glTF` / `GLB` / `FBX` with 3D build-plate preview; server-side Bambu Studio CLI slicing with scenario presets (`draft`, `standard`, `visual`, `strength`, `miniature`) for quick printing
- **AMS**: Live slot material, color, temperature, and humidity status; third-party spool editing, filament load/unload, automatic slot matching, and pre-print preview
- **Monitoring & Control**: Live print progress, layers, ETA, temperatures, fans, and alerts; real-time camera stream and snapshots, pause/resume/stop, skip objects, speed, temperature, light, timelapse/recording toggles, G-code, SD card files, and print history
- **Access & Architecture**: Minimal and Classic web themes, LAN auto-discovery, password auth (Web cookie + `/mcp` Bearer), and single-connection reuse per printer to avoid client slot conflicts

---

## Deployment

### Option 1: Docker Compose

The image `dahetao/bambu-web:latest` bundles the server, Web UI, and Bambu Studio CLI

1. Quick start:

```bash
curl -fsSL https://raw.githubusercontent.com/dahetaoa/bambu-web/main/docker-compose.yml -o docker-compose.yml && docker compose up -d
```

2. Or create `docker-compose.yml` manually:

```yaml
services:
  bambu-web:
    image: dahetao/bambu-web:latest
    container_name: bambu-web
    restart: unless-stopped
    # Use host networking on Linux for LAN auto-discovery
    network_mode: host
    environment:
      PORT: "8686"
      BAMBU_WEB_DATA_DIR: /data
      # Optional: set an admin password (no password by default)
      # BAMBU_ADMIN_PASSWORD: "change-this-password"
      # Optional: external base URL for MCP upload/download links
      # BAMBU_PUBLIC_URL: "https://bambu.example.com"
    volumes:
      - ./data:/data
```

Start the container:

```bash
docker compose up -d
```

### Option 2: Run from Source

Requires **Node.js 22+** and **pnpm 10+**. Slicing requires Bambu Studio installed locally with `BAMBU_STUDIO_CLI` set

```bash
git clone https://github.com/dahetaoa/bambu-web.git
cd bambu-web
pnpm install
pnpm build

BAMBU_ADMIN_PASSWORD="change-this-password" \
BAMBU_WEB_DATA_DIR=./data \
pnpm start
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8686` | Server listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `BAMBU_WEB_DATA_DIR` | `./data` | Data directory (SQLite DB, `printers.json`, models, slices) |
| `BAMBU_ADMIN_PASSWORD` | — | Admin password for web login and MCP Bearer auth |
| `BAMBU_ADMIN_PASSWORD_RESET` | `0` | Set `1` to reset stored password and revoke existing sessions |
| `BAMBU_AUTH` | `1` | Set `0` to disable auth (LAN debugging only) |
| `BAMBU_STUDIO_CLI` | auto | Path to Bambu Studio CLI binary |
| `BAMBU_PUBLIC_URL` | auto | External base URL for MCP upload/download links |
| `BAMBU_TRUST_PROXY` | `0` | Set `1` when running behind a reverse proxy |
| `BAMBU_DISCOVERY` | `1` | Set `0` to disable LAN auto-discovery |
| `BAMBU_UPLOAD_MAX_MB` | `200` | Maximum model upload size in MB |
| `MOCK` | `0` | Set `1` to run with a simulated printer and local mock SD card |

---

## Usage

### 1. Web Console

Open `http://<server-ip>:8686` in your browser and sign in with `BAMBU_ADMIN_PASSWORD` (no password by default)

- **Print (`/print`)**: Upload models, preview in 3D, select AMS filament and preset, slice and print
- **Device (`/device`)**: Monitor progress, live camera, temperatures, fans, and AMS slots; adjust speed, light, timelapse, recording, and spool settings
- **Files / History / Settings**: Manage SD card files, view print history, and switch between Minimal and Classic UI themes

### 2. AI Agent Tools (MCP)

Exposes a **Streamable HTTP** MCP endpoint authenticated with `Authorization: Bearer <BAMBU_ADMIN_PASSWORD>`:

```text
http://<server-ip>:8686/mcp
```

#### Claude Code

Add via CLI:

```bash
claude mcp add --transport http bambu-web http://<server-ip>:8686/mcp \
  --header "Authorization: Bearer <your-admin-password>"
```

Or add to `.mcp.json` / `~/.claude.json`:

```json
{
  "mcpServers": {
    "bambu-web": {
      "type": "http",
      "url": "http://<server-ip>:8686/mcp",
      "headers": {
        "Authorization": "Bearer <your-admin-password>"
      }
    }
  }
}
```

#### Codex CLI

Add via CLI (reads the token from `BAMBU_ADMIN_PASSWORD`):

```bash
export BAMBU_ADMIN_PASSWORD="<your-admin-password>"
codex mcp add bambu-web --url http://<server-ip>:8686/mcp --bearer-token-env-var BAMBU_ADMIN_PASSWORD
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.bambu-web]
url = "http://<server-ip>:8686/mcp"
bearer_token_env_var = "BAMBU_ADMIN_PASSWORD"
```

#### Other MCP Clients

Generic Streamable HTTP MCP client config:

```json
{
  "mcpServers": {
    "bambu-web": {
      "type": "http",
      "url": "http://<server-ip>:8686/mcp",
      "headers": {
        "Authorization": "Bearer <your-admin-password>"
      }
    }
  }
}
```

#### MCP Tools (31)

| Category | Tools |
| --- | --- |
| Printer & Monitoring | `list_printers`, `get_status`, `get_version`, `reconnect_printer`, `get_camera_snapshot` |
| Control & Parameters | `pause_print`, `resume_print`, `stop_print`, `skip_objects`, `set_speed`, `set_light`, `set_temperature`, `send_gcode`, `set_timelapse`, `set_recording`, `load_filament`, `unload_filament` |
| Model Library & History | `request_upload`, `list_models`, `inspect_model`, `get_download`, `list_history` |
| Slicing | `list_slicer_profiles`, `slicer_setting_docs`, `slice_model`, `get_slice_job` |
| Printing & AMS | `plan_print`, `start_print`, `print_sd_file` |
| SD Card | `list_sd_files`, `delete_sd_file` |

---

## Project Structure

- `packages/core/` — Bambu Lab LAN client (MQTT, FTPS, camera, 3MF parser, AMS matcher, slicer CLI wrapper)
- `apps/server/` — HTTP/WebSocket API, SQLite storage, LAN discovery, and MCP server (`src/mcp/`)
- `apps/web/dist/` — Pre-built web frontend
- `deploy/bambu-cli` — Bambu Studio CLI wrapper script for Docker
