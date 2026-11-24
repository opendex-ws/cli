# OpenDex CLI + MCP + daemon

This is the generated product surface for the OpenDex API. It uses the frozen
TypeScript SDK in `../sdks/typescript` for REST and realtime; it does not
reimplement either client.

## Quick start

```bash
cd cli
npm install
npm run generate
npm run typecheck
npm test

export OPENDEX_BASE_URL=http://127.0.0.1:4317
export OPENDEX_WS_URL=ws://127.0.0.1:4318
export OPENDEX_TOKEN=spike-token

npx tsx src/apps/opendex.ts api scanner tokens --body '{"view":"new"}' --output json
npx tsx src/apps/opendex.ts api scanner tokens --body '{"view":"new"}' --watch --watch-count 2 --duration 5s
npx tsx src/apps/opendex.ts ws topics --auth none --output json
npx tsx src/apps/opendex.ts daemon start
npx tsx src/apps/opendex.ts daemon subscribe add scanner_tokens --param view=new --snapshot
npx tsx src/apps/opendex.ts ws subscribe scanner_tokens --daemon --count 2
npx tsx src/apps/opendex.ts daemon stop
```

The mock server is in `mock/server.ts`:

```bash
MOCK_PORT=4317 MOCK_WS_PORT=4318 npx tsx mock/server.ts
```

## Surface

- `opendex api <group> <name>`: all 236 REST operations from `sdk-gen/ir/openapi.ir.yml`.
- `opendex ws topics|describe|subscribe|session|events|state|rules`: all 90 realtime topics.
- `opendex daemon run|start|stop|status|health|subscribe|state`: persistent UDS daemon.
- `opendex commands --json`: machine-readable catalog.
- `opendex schema <id>`: generated JSON Schema.
- `opendex auth login|status|logout|refresh`: token lifecycle.
- `opendex config path|show|init`: local config.
- `opendex-mcp`: bounded MCP server with 15 tools.

## Architecture

```text
generated catalog (catalog.json + schemas.json)
        |
        v
core/ (CommandDef data, RestExecutor, WatchEngine, ports)
        |
        +-- adapters/sdk      -> createOpenDexSdk + RealtimeSession
        +-- adapters/cli      -> Commander
        +-- adapters/mcp      -> @modelcontextprotocol/server
        +-- adapters/daemon   -> Unix socket + NDJSON
```

No command handler talks to HTTP or WebSocket directly. REST goes through the
SDK passthrough (`sdk.rest.fetch`) and realtime goes through `RealtimeSession`.
The CLI and MCP consume the same command descriptors and watch plans.

## Generated inputs

`npm run generate` reads only:

- `../../sdk-gen/ir/openapi.ir.yml`
- `../../sdk-gen/ir/rest-operations.json`
- `../../sdk-gen/ir/realtime-types.ir.json`
- `../../sdk-gen/ir/ws-operation-links.json`
- `../../sdk-gen/ir/live-rules.json`

It emits `src/generated/catalog.json`, `schemas.json`, and `version.ts`.
`npm run check` fails if those files are stale.

## MCP tools

`opendex_search`, `opendex_describe`, `opendex_run_read`, `opendex_watch`,
`opendex_snapshot`, `opendex_state`, `opendex_daemon_status`, `opendex_trade_buy`.

`opendex_run_read` rejects non-read commands. `opendex_watch` is bounded by
`count` and `timeoutMs`; there is no streaming MCP tool. `opendex_trade_buy`
defaults to dry-run.

## Known limits in this build

- No service installation (`launchd`/`systemd`) yet.
- `daemon start` is a detached local process, not a supervisor.
- Daemon replay is an in-memory ring; daemon subscription specs persist in `state/state.json`, while reducer state is rebuilt from snapshot/live frames after restart.
- No `--select`/`--jq` projection yet; use `--fields`.
- Auth login supports pasted tokens and token files; wallet signer login is not wired.
- MCP uses stdio only.

## Tests

```bash
npm test
npm run typecheck
npm run check
npx tsup
```
