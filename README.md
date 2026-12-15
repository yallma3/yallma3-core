# yallma3-core

yallma3-core is the core engine that executes AI agents and workflows. It exposes an HTTP/WebSocket API for interacting with agents.

## Related Projects

| Project | Description |
|---------|-------------|
| [yallma3-cli](https://github.com/yallma3/yallma3-cli) | CLI frontend to interact with the core |
| [studio](https://github.com/yallma3/studio) | GUI frontend to interact with the core |

## Prerequisites

### Required

- **[Bun](https://bun.sh)** v1.2.21 or higher

Bun is used as the runtime, package manager, and TypeScript executor.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `YALLMA3_AGENT_PORT` | `3001` (auto-increment if busy) | Server port. If set, fails if port unavailable. Can be overridden by `--port` CLI option. |
| `YALLMA3_AGENT_HOST` | `localhost` | Server host |
| `OLLAMA_URL` | (unset) | Comma-separated Ollama base URLs for model discovery at startup. |
| `MAIN_AGENT_VERSION` | `1.0.0` | Default main agent version when not specified. |
| `YALLMA3_OUTPUT_JSON` | (unset) | When `1` or `true`, write a structured JSON sidecar file alongside the text Output file. |
| `YALLMA3_OUTPUT_TOKEN_TTL` | `10m` | Expiration time for output download/preview capability tokens. Accepts duration strings (`10m`, `1h`, `300s`, `1d`) or raw seconds/milliseconds. Min 5s, max 7d. Can be overridden by `--output-token-ttl`. |
| `YALLMA3_OUTPUT_TOKEN_MAX_USES` | `5` | Maximum number of download/preview requests allowed per capability token before it is invalidated. |

### Command Line Options

| Option | Description |
|--------|-------------|
| `-h`, `--help` | Show help message |
| `-v`, `--version` | Show version number |
| `--port <port>` | Server port (default: 3001, auto-increment if busy). Takes precedence over `YALLMA3_AGENT_PORT`. |
| `--instance-id <id>` | Unique identifier for this instance (creates binding file). Also serves as API key for authentication. |
| `--bind-file <path>` | Path where the binding file should be written. Default: `yallma3-bind.<instance-id>` in cwd (or `yallma3-bind` if only --bind-file is specified). |
| `--output-token-ttl <duration>` | Default expiration time for output artifact capability tokens (e.g., `30m`, `3600`). Takes precedence over `YALLMA3_OUTPUT_TOKEN_TTL`. |

### Authentication

When `--instance-id` is specified, all HTTP and WebSocket requests must include the `x-api-key` header with the instance ID as the value:

```bash
# Authorized request example
curl -H "x-api-key: myinstance" http://localhost:3001/health
```

If `--instance-id` is not specified, the server accepts requests without authentication.

## Getting Started

### 1. Install Dependencies

```bash
# Install Bun
curl -fsSL https://bun.sh/install | bash

# Install dependencies
bun install
```

### 2. Development Mode

```bash
bun run start
```

### 3. Production Mode

```bash
# Build the server
bun run build

# Run with default settings (localhost:3001)
bun run serve

# Or specify custom host/port via environment variable
YALLMA3_AGENT_HOST=0.0.0.0 YALLMA3_AGENT_PORT=8080 bun run serve

# Or specify port via command line (takes precedence over env var)
bun run serve --port=8080
```

### 4. Run Tests

```bash
# Run tests
bun run test

# Run tests with coverage
bun run test:coverage
```

### 5. Instance Binding File

When running as a child process, use `--instance-id` to create a binding file that contains the host and port:

```bash
bun run serve --instance-id=abc
# Creates: yallma3-bind.abc with {"host":"localhost","port":3001}
```

You can also specify a custom path for the binding file:

```bash
bun run serve --instance-id=abc --bind-file=/var/run/yallma3-bind.abc
# Creates: /var/run/yallma3-bind.abc

# Or without instance-id (for non-authenticated mode):
bun run serve --bind-file=/tmp/yallma3-bind
# Creates: /tmp/yallma3-bind
```

The file is created in the current working directory (or custom path) and is automatically removed on process exit.

## Server Information

The application starts an HTTP server with WebSocket support. The host and port are determined by the environment variables (see above).

- **Health Check**: `GET http://<host>:<port>/health`

### Available Endpoints

- `GET /health` - Health check endpoint
- `POST /broadcast` - Trigger WebSocket broadcast
- `/webhook/:workspaceId` - Webhook trigger endpoint
- `/telegram/:workspaceId` - Telegram bot webhook endpoint
- `/telegram/bots` - List all registered Telegram bots
- `/telegram/queue/status` - Get Telegram queue status
- `/webhooks` - List all registered webhooks
- `/workflow/*` - Workflow management routes
- `/llm/*` - LLM management routes
- `/mcp/*` - MCP server routes

### Abort / User Interrupt (WebSocket)

Cancel an in-flight run. **One workspace at a time.** Send:

```json
{ "type": "abort_workspace", "requestId": "..." }
```

Optionally include `"workspaceId"` (or `data.workspaceId`) to target the active workspace:

```json
{ "type": "abort_workspace", "requestId": "...", "workspaceId": "ws-1" }
```

- Aborts the active workspace/workflow(s) via `AbortController`/`AbortSignal` (R2); cancellation propagates to sub-agents and all LLM providers.
- On success replies `{ "type": "workspace_aborted", ... }`.
- **No active workspace → graceful no-op** (no `workspace_aborted`).
- **Malformed payload** or **`workspaceId` not matching the active workspace** → `{ "type": "error", "code": "VALIDATION_ERROR", ... }`, nothing aborted.
- Access control is **connection-level**: when `--instance-id` is set, `verifyClient` requires `x-api-key` (or `sec-websocket-protocol`) == instance id before any message (including `abort_workspace`); no additional per-action permission check.
- For per-workflow cancel use `{ "type": "stop_workflow", "data": { "workflowId": "..." } }`.

## Project Structure

```
├── Agent/           # Agent system and main agents
├── LLM/             # LLM providers and runners
├── Models/          # TypeScript models/interfaces
├── Routes/          # Express.js routes
├── Task/            # Task management and interpretation
├── Trigger/         # Trigger handlers
├── Utils/           # Utility functions and MCP clients
├── Websocket/       # WebSocket server setup
├── Workflow/        # Workflow system and nodes
├── tests/           # Test files
└── index.ts         # Main application entry point
```

## Seed Data Attribution

The LLM capability registry (`LLM/models-capabilities.json`) is seeded with data from the following MIT-licensed sources:

| Source | License | Data Used |
|--------|---------|-----------|
| [anomalyco/models.dev](https://github.com/anomalyco/models.dev) | MIT | Model IDs, names, descriptions |
| [llmring/registry](https://github.com/llmring/registry) | MIT | Capability flags (function-calling, vision, audio, etc.) |

Run `bun run seed:capabilities` to refresh the data.

## Build & Test

```bash
# Install dependencies
bun install

# Build the binary
bun run build

# Run the binary
./bin/yallma3

# Run tests
bun run test

# Run tests with coverage
bun run test:coverage
```

## CI/CD

- **Build CI** (`.github/workflows/build.yml`): Runs on push/PR to `main` — installs deps, lints, runs tests with coverage, builds binary.
- **Release** (`.github/workflows/release.yml`): On tag push matching `v<major>.<minor>.<patch>` (semver) — cross-compiles for darwin-arm64, darwin-x64, linux-x64, windows-x64, then creates a GitHub Release with artifacts.

## Deployment Model

yallma3-core is designed primarily as an **embedded/child process** — frontends (CLI or GUI) spawn it as a subprocess and communicate via the binding file mechanism. The binding file (`yallma3-bind.<instance-id>`) contains the host and port for connection, and is automatically cleaned up on process exit. This pattern enables seamless integration without service discovery or configuration sharing.
