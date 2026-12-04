# bambu-web

简体中文 | [English](README.en.md)

基于拓竹3D打印机的局域网协议客户端，支持Web网页控制与MCP服务

**适用对象**

- **网页用户** — 在电脑或手机浏览器中直接完成模型切片、AMS配置、参数调整与实时监控
- **AI Agent工具** — 接入Claude Code、Codex等AI Agent客户端或支持Streamable HTTP的MCP客户端，实现上传模型、切片、匹配料盘、发起打印与查看进度

---

## 界面预览

Web UI基于电脑端与手机端布局界面优化

### 设备监控与控制（电脑端 / 手机端）

<table>
  <tr>
    <td width="73%" valign="top">
      <img src="docs/images/desktop-monitor.png" alt="电脑端监控与控制" />
    </td>
    <td width="27%" valign="top">
      <img src="docs/images/mobile-monitor.png" alt="手机端监控与控制" />
    </td>
  </tr>
</table>

### 3D模型预览与切片参数（电脑端 / 手机端）

<table>
  <tr>
    <td width="73%" valign="top">
      <img src="docs/images/desktop-slicing.png" alt="电脑端3D预览与切片" />
    </td>
    <td width="27%" valign="top">
      <img src="docs/images/mobile-slicing.png" alt="手机端3D预览与切片" />
    </td>
  </tr>
</table>

### AMS料盘配置

<img src="docs/images/desktop-ams.png" alt="AMS槽位耗材设置" width="73%" />

---

## 功能

- **切片**：支持上传 `STL` / `OBJ` / `3MF` / `AMF` / `glTF` / `GLB` / `FBX` 并提供3D打印板预览；服务端Bambu Studio CLI切片，内置场景预设（快速草稿 / 标准 / 外观件 / 功能件 / 精细小件），支持快速打印
- **AMS**：实时显示各槽位材料、颜色、温湿度；支持第三方料盘编辑、进料/退料，以及自动料盘匹配与打印前预览
- **监控与控制**：实时显示打印进度、层数、预计耗时、温度、风扇与告警；支持摄像头实时画面与快照、暂停/继续/停止、跳过对象、调速、调温、灯光、延时摄影/录像、G-code、SD卡文件与打印历史
- **连接与安全**：支持极简/经典两套界面风格、局域网自动发现与密码登录认证（网页Cookie + `/mcp` Bearer），服务端单连接复用，避免多端连接冲突

---

## 部署方式

### 方式一：Docker Compose

镜像 `dahetao/bambu-web:latest` 已内置服务端、网页前端与Bambu Studio CLI

1. 一键启动：

```bash
curl -fsSL https://raw.githubusercontent.com/dahetaoa/bambu-web/main/docker-compose.yml -o docker-compose.yml && docker compose up -d
```

2. 手动创建 `docker-compose.yml`：

```yaml
services:
  bambu-web:
    image: dahetao/bambu-web:latest
    container_name: bambu-web
    restart: unless-stopped
    # Linux宿主机使用host网络以启用局域网自动发现
    network_mode: host
    environment:
      PORT: "8686"
      BAMBU_WEB_DATA_DIR: /data
      # 可选：设置管理员密码，默认无密码
      # BAMBU_ADMIN_PASSWORD: "change-this-password"
      # 可选：反代或公网访问时指定外部基址，供MCP生成上传/下载链接
      # BAMBU_PUBLIC_URL: "https://bambu.example.com"
    volumes:
      - ./data:/data
```

启动服务：

```bash
docker compose up -d
```

### 方式二：源码运行

需要 **Node.js 22+** 与 **pnpm 10+**，启用切片需在宿主机安装Bambu Studio并配置 `BAMBU_STUDIO_CLI`

```bash
git clone https://github.com/dahetaoa/bambu-web.git
cd bambu-web
pnpm install
pnpm build

BAMBU_ADMIN_PASSWORD="change-this-password" \
BAMBU_WEB_DATA_DIR=./data \
pnpm start
```

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8686` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `BAMBU_WEB_DATA_DIR` | `./data` | 数据目录（数据库、`printers.json`、模型与切片文件） |
| `BAMBU_ADMIN_PASSWORD` | — | 管理员密码，用于网页登录与MCP Bearer认证 |
| `BAMBU_ADMIN_PASSWORD_RESET` | `0` | 设为 `1` 时重置管理员密码并注销现有会话 |
| `BAMBU_AUTH` | `1` | 设为 `0` 关闭认证（仅限局域网调试） |
| `BAMBU_STUDIO_CLI` | 自动探测 | Bambu Studio CLI可执行文件路径 |
| `BAMBU_PUBLIC_URL` | 自动推断 | MCP上传/下载链接使用的外部基址 |
| `BAMBU_TRUST_PROXY` | `0` | 位于反向代理后设为 `1` |
| `BAMBU_DISCOVERY` | `1` | 设为 `0` 关闭局域网自动发现 |
| `BAMBU_UPLOAD_MAX_MB` | `200` | 单个模型最大上传体积（MB） |
| `MOCK` | `0` | 设为 `1` 启用模拟打印机与本地模拟SD卡 |

---

## 使用方式

### 1. 网页控制台

浏览器访问 `http://<服务器IP>:8686`，输入 `BAMBU_ADMIN_PASSWORD` 登录，默认无密码

- **打印（`/print`）**：上传模型、3D预览、选择AMS耗材与打印场景，一键切片并打印
- **设备（`/device`）**：查看打印进度、实时画面、温控、风扇与AMS槽位，调整速度、灯光、延时摄影、录像与耗材配置
- **影像 / 历史 / 设置**：管理SD卡文件、查看打印记录、切换极简/经典界面风格

### 2. 接入AI Agent工具（MCP）

服务在以下地址提供 **Streamable HTTP** MCP端点，使用 `Authorization: Bearer <BAMBU_ADMIN_PASSWORD>` 鉴权：

```text
http://<服务器IP>:8686/mcp
```

#### Claude Code

命令行添加：

```bash
claude mcp add --transport http bambu-web http://<服务器IP>:8686/mcp \
  --header "Authorization: Bearer <你的管理员密码>"
```

或在 `.mcp.json` / `~/.claude.json` 中配置：

```json
{
  "mcpServers": {
    "bambu-web": {
      "type": "http",
      "url": "http://<服务器IP>:8686/mcp",
      "headers": {
        "Authorization": "Bearer <你的管理员密码>"
      }
    }
  }
}
```

#### Codex CLI

命令行添加（从环境变量 `BAMBU_ADMIN_PASSWORD` 读取令牌）：

```bash
export BAMBU_ADMIN_PASSWORD="<你的管理员密码>"
codex mcp add bambu-web --url http://<服务器IP>:8686/mcp --bearer-token-env-var BAMBU_ADMIN_PASSWORD
```

或写入 `~/.codex/config.toml`：

```toml
[mcp_servers.bambu-web]
url = "http://<服务器IP>:8686/mcp"
bearer_token_env_var = "BAMBU_ADMIN_PASSWORD"
```

#### 其他MCP客户端

支持Streamable HTTP的客户端通用配置：

```json
{
  "mcpServers": {
    "bambu-web": {
      "type": "http",
      "url": "http://<服务器IP>:8686/mcp",
      "headers": {
        "Authorization": "Bearer <你的管理员密码>"
      }
    }
  }
}
```

#### MCP工具列表（31）

| 分类 | 工具 |
| --- | --- |
| 设备与监控 | `list_printers`、`get_status`、`get_version`、`reconnect_printer`、`get_camera_snapshot` |
| 控制与参数 | `pause_print`、`resume_print`、`stop_print`、`skip_objects`、`set_speed`、`set_light`、`set_temperature`、`send_gcode`、`set_timelapse`、`set_recording`、`load_filament`、`unload_filament` |
| 模型库与历史 | `request_upload`、`list_models`、`inspect_model`、`get_download`、`list_history` |
| 切片 | `list_slicer_profiles`、`slicer_setting_docs`、`slice_model`、`get_slice_job` |
| 打印与AMS | `plan_print`、`start_print`、`print_sd_file` |
| SD卡 | `list_sd_files`、`delete_sd_file` |

---

## 目录结构

- `packages/core/` — 拓竹局域网核心客户端（MQTT、FTPS、摄像头、3MF解析、AMS匹配与切片CLI封装）
- `apps/server/` — HTTP/WebSocket API、SQLite存储、局域网发现与MCP服务（`src/mcp/`）
- `apps/web/dist/` — 预构建网页前端
- `deploy/bambu-cli` — Docker内Bambu Studio CLI启动包装脚本
