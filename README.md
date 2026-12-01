# OpenDEX CLI, MCP server, and daemon

`@opendex-ws/cli` is the command-line surface for the OpenDEX API. It ships the
`opendex` command, the `opendex-mcp` MCP server, and the `opendexd` realtime
daemon.

The command catalog is generated from the OpenDEX OpenAPI + AsyncAPI documents,
so every REST operation and realtime topic is reachable without waiting for a
new CLI release.

## Install

```bash
npm install -g @opendex-ws/cli
```

## CLI

```bash
opendex commands --json            # machine-readable catalog
opendex scanner tokens --help      # any operation, generated args
opendex scanner tokens --time-frame 1H --json
opendex watch scanner_tokens --count 5
```

Writes are dry-run by default; pass `--yes` to execute.

## MCP

The MCP server exposes the same catalog to any MCP client:

```bash
opendex-mcp            # stdio transport
```

Tools:

- `opendex_search`, `opendex_describe` — discover commands and topics
- `opendex_run_read` — run any read command
- `opendex_run_write` — run any write command (dry-run by default, `confirm: true` to send)
- `opendex_watch`, `opendex_snapshot`, `opendex_state`, `opendex_daemon_status`
- curated wrappers: `opendex_trade_buy`, `opendex_trade_sell`, `opendex_bot_*`, `opendex_referral_withdraw`, `opendex_polymarket_*`

## Daemon

```bash
opendexd
```

Maintains realtime subscriptions, applies the standard rule packs, and serves
bounded `watch`/`snapshot`/`state` calls.

## Configuration

Authentication uses the same flows as the SDKs: an API key, a bearer token, or
the challenge/sign-in flow (`opendex auth ...`). See
<https://portal.opendex.ws/docs/tools/cli>.

## Notes

This repository is generated from `drakula-trade/sdk-tools` and mirrored here for
publishing. Do not open pull requests against it — they will be overwritten.

MIT licensed.
