/**
 * Local REST + WebSocket mock for the OpenDex CLI spike.
 *
 * It speaks just enough of the OpenDex contract for the real generated SDK and
 * RealtimeSession reducers to run unchanged. It is not a product component.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer, WebSocket } from "ws";

const REST_PORT = Number(process.env.MOCK_PORT ?? 4317);
const WS_PORT = Number(process.env.MOCK_WS_PORT ?? 4318);
const WS_MODE = process.env.MOCK_WS_MODE ?? "normal";

type Json = Record<string, unknown>;

function log(kind: string, message: string): void {
  process.stderr.write(`[mock] ${kind} ${message}\n`);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "access-control-allow-origin": "*"
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const platforms = ["PUMPFUN", "RAYDIUM", "METEORA_DYN"] as const;

function scannerToken(index: number, price: number): Json {
  const symbol = `MOCK${index}`;
  return {
    chain: "SOL",
    pairAddress: `mock-pair-${index}`,
    tokenAddress: `mock-token-${index}`,
    tokenSymbol: symbol,
    tokenName: `Mock Token ${index}`,
    tokenDecimals: 6,
    platformName: platforms[index % platforms.length],
    platformAddress: `mock-platform-${index}`,
    platformType: platforms[index % platforms.length],
    quoteTokenSymbol: "SOL",
    rugged: false,
    audit: {},
    calls: index,
    capability: null,
    correctionVersion: null,
    createdAtAgeSeconds: 60 + index,
    createdAtTimestamp: 1_700_000_000 + index,
    createdAtTimestampStr: "2026-11-24T00:00:00Z",
    executionProtocol: platforms[index % platforms.length],
    holders: {},
    isFavourited: false,
    launchOrigin: null,
    launchPad: null,
    poolAssessment: null,
    quote: {
      priceUsdStr: price.toFixed(4),
      priceUsd: price,
      marketCapUsd: 1_000_000 + index * 1_000,
      liquidityUsd: 50_000 + index * 100,
      volume24hUsd: 10_000 + index * 10
    },
    stats: { swaps: index * 3 },
    theses: 0,
    tweets: 0,
    devAddress: null,
    sparkline: []
  };
}

const scannerRows: Json[] = Array.from({ length: 8 }, (_, i) =>
  scannerToken(i + 1, 0.01 * (i + 1))
);

const botRows: Json[] = [
  {
    id: "bot-1",
    status: "ACTIVE",
    createdAt: "2026-11-01T00:00:00Z",
    chainConfigs: { SOL: {} },
    source: { kind: "MANUAL" },
    stats: { boughtUsd: 100, soldUsd: 120, feesUsd: 1, profitUsd: 19, trades: 4, wins: 3, losses: 1 }
  }
];

let logSeq = 0;
const botLogs: Json[] = [
  {
    id: "log-1",
    botId: "bot-1",
    category: "SYSTEM",
    status: "SUCCESS",
    message: "bot started",
    createdAt: "2026-11-24T00:00:00Z"
  }
];

const activeTrades: Json[] = [
  {
    id: 1,
    tradeId: 1,
    chain: "SOL",
    token: "mock-token-1",
    tokenSymbol: "MOCK1",
    status: "OPEN",
    side: "BUY",
    amountUsd: 25
  }
];

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const method = req.method ?? "GET";
  log("REST", `${method} ${url.pathname}`);
  if (method === "OPTIONS") return sendJson(res, 204, {});

  if (method === "POST" && url.pathname === "/v2/scanner/tokens") {
    const body = await readBody(req);
    const offset = Number(body.offset ?? 0);
    const limit = Number(body.limit ?? 8);
    const tokens = scannerRows.slice(offset, offset + limit);
    return sendJson(res, 200, {
      stats: { total: scannerRows.length },
      tokens,
      cursor: "cursor-1",
      nextCursor: offset + limit < scannerRows.length ? `cursor-${offset + limit}` : undefined
    });
  }

  if (method === "GET" && url.pathname === "/v2/bots") {
    return sendJson(res, 200, { cursor: "bots-1", bots: botRows, totalCount: botRows.length });
  }

  if (method === "GET" && url.pathname === "/v2/bots/stats") {
    return sendJson(res, 200, {
      boughtUsd: 100,
      soldUsd: 120,
      feesUsd: 1,
      profitUsd: 19,
      trades: 4,
      wins: 3,
      losses: 1
    });
  }

  if (method === "GET" && url.pathname === "/v2/bots/logs") {
    return sendJson(res, 200, { cursor: "logs-1", logs: botLogs });
  }

  const botMatch = /^\/v2\/bots\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && botMatch) {
    const id = decodeURIComponent(botMatch[1]!);
    const bot = botRows.find((row) => row.id === id);
    if (!bot) return sendJson(res, 404, { error: "not found" });
    return sendJson(res, 200, bot);
  }

  if (method === "GET" && /^\/v2\/bots\/[^/]+\/logs$/.test(url.pathname)) {
    return sendJson(res, 200, { cursor: "logs-1", logs: botLogs });
  }

  if (method === "GET" && url.pathname === "/v2/trades/active") {
    return sendJson(res, 200, { cursor: "trades-1", trades: activeTrades });
  }

  const buyMatch = /^\/v2\/trade\/([^/]+)\/([^/]+)\/buy$/.exec(url.pathname);
  if (method === "POST" && buyMatch) {
    const body = await readBody(req);
    log("REST", `buy body ${JSON.stringify(body)}`);
    return sendJson(res, 200, {
      tradeId: 1001,
      status: "PENDING",
      swapIds: [2001],
      dryRun: false
    });
  }

  if (method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 200, {});
});

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

type Client = {
  socket: WebSocket;
  subscriptions: Map<string, { topic: string; params: Json; timer: NodeJS.Timeout }>;
  tick: number;
  id: number;
};

const wss = new WebSocketServer({ port: WS_PORT });
const clients = new Set<Client>();
let connectionSeq = 0;

function frame(client: Client, topic: string, event: string, data: unknown): void {
  if (client.socket.readyState !== WebSocket.OPEN) return;
  client.socket.send(
    JSON.stringify({
      topic,
      event,
      data,
      meta: { windowId: `win-${topic}`, serverTimeMs: Date.now() }
    })
  );
}

function nextLog(): Json {
  logSeq += 1;
  const entry = {
    id: `log-${logSeq + 1}`,
    botId: "bot-1",
    category: "EXECUTION",
    status: logSeq % 4 === 0 ? "ERROR" : "SUCCESS",
    message: `mock cycle ${logSeq}`,
    createdAt: new Date().toISOString()
  };
  botLogs.unshift(entry);
  if (botLogs.length > 20) botLogs.pop();
  return entry;
}

function tick(client: Client): void {
  client.tick += 1;
  const n = client.tick;
  for (const [subId, sub] of client.subscriptions) {
    switch (sub.topic) {
      case "scanner:tokens": {
        if (n === 1) {
          frame(client, sub.topic, "SCANNER_TOKENS", {
            stats: { total: scannerRows.length },
            tokens: scannerRows,
            cursor: "cursor-1"
          });
          break;
        }
        const row = scannerToken(((n - 1) % 4) + 1, 0.01 * (((n - 1) % 4) + 1) + n * 0.001);
        const tokens: Json[] = [row];
        if (n === 3) {
          const inserted = scannerToken(100 + client.id, 0.42);
          inserted.pairAddress = `mock-pair-new-${client.id}`;
          inserted.tokenAddress = `mock-token-new-${client.id}`;
          inserted.tokenSymbol = `NEW${client.id}`;
          tokens.push(inserted);
        }
        frame(client, sub.topic, "SCANNER_UPDATE", { tokens });
        break;
      }
      case "bots:list": {
        botRows[0]!.stats = {
          ...(botRows[0]!.stats as Json),
          profitUsd: 19 + n,
          trades: 4 + n
        };
        frame(client, sub.topic, "BOTS", { cursor: "bots-1", bots: botRows });
        break;
      }
      case "bots:stats": {
        frame(client, sub.topic, "BOTS_STATS", {
          boughtUsd: 100,
          soldUsd: 120 + n,
          feesUsd: 1,
          profitUsd: 19 + n,
          trades: 4 + n,
          wins: 3,
          losses: 1
        });
        break;
      }
      case "bots:logs": {
        nextLog();
        frame(client, sub.topic, "BOTS_LOGS", { cursor: "logs-1", logs: botLogs });
        break;
      }
      case "trades:active": {
        if (n === 1) {
          frame(client, sub.topic, "USER_TRADES", { cursor: "trades-1", trades: activeTrades });
        } else {
          const trade = {
            ...activeTrades[0]!,
            id: n % 2 === 0 ? 1 : 2,
            tradeId: n % 2 === 0 ? 1 : 2,
            tokenSymbol: n % 2 === 0 ? "MOCK1" : "MOCK2",
            status: n % 2 === 0 ? "OPEN" : "FILLED",
            amountUsd: 25 + n
          };
          frame(client, sub.topic, "USER_TRADES_UPDATE", { trades: [trade] });
        }
        break;
      }
      case "trades:completed": {
        frame(client, sub.topic, "USER_TRADES", {
          cursor: "completed-1",
          trades: [{ ...activeTrades[0]!, id: 77, tradeId: 77, status: "FILLED" }]
        });
        break;
      }
      default: {
        if (sub.topic.startsWith("user:")) {
          frame(client, sub.topic, "USER_TRADE_UPDATE", {
            trade: { ...activeTrades[0]!, id: 1000 + n, status: "FILLED" },
            detail: { action: "BUY" }
          });
        }
        break;
      }
    }
    void subId;
  }
  if (WS_MODE === "flaky" && n === 4) {
    log("WS", "flaky mode: closing socket to force reconnect");
    client.socket.close(1011, "mock flake");
  }
}

wss.on("connection", (socket) => {
  const client: Client = { socket, subscriptions: new Map(), tick: 0, id: ++connectionSeq };
  clients.add(client);
  log("WS", "client connected");
  const interval = setInterval(() => tick(client), 900);

  socket.on("message", (raw) => {
    let message: Json;
    try {
      message = JSON.parse(String(raw)) as Json;
    } catch {
      return;
    }
    const type = message.type;
    if (type === "subscribe") {
      const topic = String(message.topic ?? "");
      const subId = `sub-${client.subscriptions.size + 1}`;
      const params = (message.params ?? {}) as Json;
      const timer = setTimeout(() => tick(client), 150);
      client.subscriptions.set(subId, { topic, params, timer });
      log("WS", `subscribe ${topic} ${JSON.stringify(params)}`);
      socket.send(
        JSON.stringify({
          type: "subscribed",
          requestId: message.requestId,
          subId,
          windows: { [topic]: { windowId: `win-${topic}`, mode: "live" } }
        })
      );
      // Snapshot-backed subscriptions fetch REST themselves. A small head
      // start avoids racing that fetch; the runtime buffers and replays.
      return;
    }
    if (type === "unsubscribe") {
      const entry = client.subscriptions.get(String(message.subId));
      if (entry) {
        clearTimeout(entry.timer);
        client.subscriptions.delete(String(message.subId));
      }
      socket.send(JSON.stringify({ type: "unsubscribed", requestId: message.requestId }));
      return;
    }
    if (type === "update_params") {
      socket.send(JSON.stringify({ type: "params_updated", requestId: message.requestId }));
      return;
    }
    if (type === "auth") {
      socket.send(
        JSON.stringify({
          type: "auth_success",
          userId: "mock-user",
          requestId: message.requestId
        })
      );
      return;
    }
    if (type === "unauth") {
      socket.send(JSON.stringify({ type: "unauth_success", requestId: message.requestId }));
      return;
    }
    if (type === "ping") {
      socket.send(
        JSON.stringify({
          type: "pong",
          requestId: message.requestId,
          serverTimestampMs: Date.now()
        })
      );
    }
  });

  socket.on("close", () => {
    clearInterval(interval);
    for (const sub of client.subscriptions.values()) clearTimeout(sub.timer);
    clients.delete(client);
    log("WS", "client disconnected");
  });
});

server.listen(REST_PORT, "127.0.0.1", () => {
  log("REST", `listening on http://127.0.0.1:${REST_PORT}`);
});
wss.on("listening", () => {
  log("WS", `listening on ws://127.0.0.1:${WS_PORT}`);
});

const shutdown = (): void => {
  log("mock", "shutting down");
  for (const client of clients) client.socket.close();
  wss.close();
  server.close();
  setTimeout(() => process.exit(0), 100).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
