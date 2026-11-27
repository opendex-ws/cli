import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { catalog, commandById, commandSchema, schemaWithDefs, searchCatalog, topicByIdOrTemplate } from "../../core/catalog.ts";
import { CommandError } from "../../core/errors.ts";
import { RestExecutor } from "../../core/rest-executor.ts";
import { collect, takeSnapshot, watchTargetForCommand, watchTargetForTopic } from "../../core/watch-engine.ts";
import type { CommandInput, ExecContext, OutputOptions } from "../../core/types.ts";
import { homeDir, loadConfig } from "../../config.ts";
import { defaultProfileName, ensureFreshToken, profileSuffix } from "../../profile-store.ts";
import { resolve } from "node:path";
import { DaemonEventSource, daemonRequest } from "../daemon/client.ts";
import { CLI_VERSION } from "../../generated/version.ts";

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false
});

function mcpSchema<T>(schema: Record<string, unknown>) {
  return fromJsonSchema<T>(schema as never);
}

const string = (description: string) => ({ type: "string", description });
const number = (description: string, minimum?: number, maximum?: number) => ({
  type: "number",
  description,
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum })
});
const boolean = (description: string) => ({ type: "boolean", description });

function daemonSocket(): string {
  if (process.env.OPENDEX_DAEMON_SOCKET) return process.env.OPENDEX_DAEMON_SOCKET;
  const profile = defaultProfileName();
  return resolve(homeDir(), "run", `daemon${profileSuffix(profile)}.sock`);
}

async function makeContext(): Promise<ExecContext> {
  const config = loadConfig({});
  await ensureFreshToken(config);
  const { createSdk, SdkEventSource, SdkRestTransport } = await import("../sdk/sdk-client.ts");
  const sdk = createSdk(config);
  const socket = daemonSocket();
  let events;
  try {
    await daemonRequest(socket, "status");
    events = new DaemonEventSource(socket);
  } catch {
    events = new SdkEventSource(sdk, config);
  }
  const output: OutputOptions = {
    format: "json",
    each: false,
    pretty: false,
    includeMeta: false,
    quiet: true
  };
  return {
    config,
    rest: new SdkRestTransport(sdk, config.baseUrl),
    events,
    output,
    signal: new AbortController().signal,
    cwd: process.cwd(),
    env: process.env
  };
}

function textResult(data: unknown, meta: unknown = {}) {
  const payload = { data, meta };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>
  };
}

function errorResult(error: unknown) {
  const payload = error instanceof CommandError
    ? error.toJSON()
    : { error: { code: "INTERNAL", message: error instanceof Error ? error.message : String(error) } };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>
  };
}

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};

const watchAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
};

interface SearchArgs {
  query: string;
  kind?: "command" | "topic";
  limit?: number;
}
interface DescribeArgs { id: string; }
interface RunReadArgs { command: string; input?: Record<string, unknown>; }
interface RunWriteArgs { command: string; input?: Record<string, unknown>; dryRun?: boolean; confirm?: boolean; }
interface WatchArgs {
  command?: string;
  topic?: string;
  input?: Record<string, unknown>;
  params?: Record<string, unknown>;
  count?: number;
  timeoutMs?: number;
  snapshot?: boolean;
  event?: string;
  stateDir?: string;
  eventLog?: string;
  watch?: Record<string, unknown>;
}
interface SnapshotArgs {
  command?: string;
  topic?: string;
  input?: Record<string, unknown>;
  params?: Record<string, unknown>;
}
interface TradeBuyArgs {
  chain?: "SOL" | "RH";
  token: string;
  preset?: "S1" | "S2" | "S3";
  amountUsd?: number;
  dryRun?: boolean;
}

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "opendex",
    version: CLI_VERSION
  }, {
    instructions: "OpenDex command and realtime surface. Use opendex_search and opendex_describe to discover commands. opendex_run_read executes only read-risk commands. opendex_watch is bounded by count and timeout."
  });

  const searchSchema = object({
    query: string("Name, path, summary, topic template, or event"),
    kind: { type: "string", enum: ["command", "topic"], description: "Restrict results to commands or topics" },
    limit: number("Maximum results", 1, 50)
  }, ["query"]);

  server.registerTool(
    "opendex_search",
    {
      title: "Search OpenDex commands and topics",
      description: "Search the generated command/topic catalog. Returns ids usable with opendex_describe and opendex_run_read.",
      inputSchema: mcpSchema<SearchArgs>(searchSchema),
      annotations: readAnnotations
    },
    async (args) => {
      const { query, kind, limit } = args;
      const matches = searchCatalog(query, limit ?? 20).filter((match) => !kind || match.kind === kind);
      return textResult({ matches });
    }
  );

  const describeSchema = object({ id: string("Command id like scanner.tokens, or topic id like scanner_tokens") }, ["id"]);

  server.registerTool(
    "opendex_describe",
    {
      title: "Describe a command or topic",
      description: "Return the input/output schema, risk, auth, and linked watch topics for a command or topic.",
      inputSchema: mcpSchema<DescribeArgs>(describeSchema),
      annotations: readAnnotations
    },
    async ({ id }) => {
      const command = commandById(id);
      if (command) {
        const schema = await commandSchema(command.id);
        return textResult({
          id: command.id,
          kind: "command",
          path: `opendex api ${command.group} ${command.name}`,
          summary: command.summary,
          risk: command.risk,
          auth: command.auth,
          input: await schemaWithDefs(schema?.input),
          output: await schemaWithDefs(schema?.output),
          watch: command.watchPlanId ? catalog.watchPlans[command.watchPlanId] : null
        });
      }
      const topic = topicByIdOrTemplate(id);
      if (topic) {
        return textResult({
          id: topic.id,
          kind: "topic",
          path: `opendex ws subscribe ${topic.id}`,
          summary: topic.template,
          auth: topic.authRequired ? "required" : "none",
          input: await schemaWithDefs(topic.paramsSchema),
          events: topic.receives,
          snapshot: topic.snapshotOperationId
        });
      }
      return errorResult(new CommandError({ code: "NOT_FOUND", message: `unknown id ${id}` }));
    }
  );

  const runReadSchema = object({
    command: string("Command id such as scanner.tokens"),
    input: { type: "object", description: "Grouped command input: {path, query, headers, body}", additionalProperties: true }
  }, ["command"]);

  server.registerTool(
    "opendex_run_read",
    {
      title: "Run a read-only OpenDex command",
      description: "Execute any catalog command whose risk is read. Writes are rejected; use curated write tools instead.",
      inputSchema: mcpSchema<RunReadArgs>(runReadSchema),
      annotations: readAnnotations
    },
    async ({ command, input }) => {
      try {
        const descriptor = commandById(command);
        if (!descriptor) throw new CommandError({ code: "NOT_FOUND", message: `unknown command ${command}` });
        if (descriptor.risk !== "read") {
          throw new CommandError({ code: "FORBIDDEN", message: `${command} is ${descriptor.risk}; use opendex_run_write` });
        }
        const ctx = await makeContext();
        const executor = new RestExecutor(ctx.rest);
        const result = await executor.execute(descriptor, (input ?? {}) as CommandInput);
        return textResult(result.data, result.meta);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  const runWriteSchema = object({
    command: string("Command id such as bots.create"),
    input: { type: "object", description: "Grouped command input: {path, query, headers, body}", additionalProperties: true },
    dryRun: boolean("Build the request without sending it (default true)"),
    confirm: boolean("Required, together with dryRun=false, to execute the write")
  }, ["command"]);

  server.registerTool(
    "opendex_run_write",
    {
      title: "Run any write OpenDex command",
      description:
        "Execute any catalog command whose risk is not read. Dry-run by default; set dryRun=false and confirm=true to send. Covers every write endpoint, including ones added after this build.",
      inputSchema: mcpSchema<RunWriteArgs>(runWriteSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ command, input, dryRun, confirm }) => {
      try {
        const descriptor = commandById(command);
        if (!descriptor) throw new CommandError({ code: "NOT_FOUND", message: `unknown command ${command}` });
        if (descriptor.risk === "read") {
          throw new CommandError({ code: "FORBIDDEN", message: `${command} is read-only; use opendex_run_read` });
        }
        const live = dryRun === false;
        if (live && confirm !== true) {
          throw new CommandError({ code: "CONFIRMATION_REQUIRED", message: "Set confirm=true to execute a live write" });
        }
        const ctx = await makeContext();
        const executor = new RestExecutor(ctx.rest);
        const result = await executor.execute(descriptor, (input ?? {}) as CommandInput, { dryRun: !live });
        return textResult(result.data, result.meta);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  const watchSchema = object({
    command: string("Command id; watches its linked topics"),
    topic: string("Topic id when not watching a command"),
    input: { type: "object", description: "Grouped command input", additionalProperties: true },
    params: { type: "object", description: "Topic params when using topic", additionalProperties: true },
    count: number("Events to collect", 1, 100),
    timeoutMs: number("Maximum wait in milliseconds", 250, 30000),
    snapshot: boolean("Bootstrap topics from REST"),
    event: string("Only these event types, comma separated"),
    stateDir: string("Write canonical state to this directory"),
    eventLog: string("Append emitted events to this JSONL file"),
    watch: { type: "object", description: "Watch-only values for commands with curated required watch params", additionalProperties: true }
  });

  server.registerTool(
    "opendex_watch",
    {
      title: "Collect bounded realtime events",
      description: "Collect up to count events or wait up to timeoutMs, then return. Never holds the call open indefinitely.",
      inputSchema: mcpSchema<WatchArgs>(watchSchema),
      annotations: watchAnnotations
    },
    async ({ command, topic, input, params, count, timeoutMs, snapshot, event, stateDir, eventLog, watch }) => {
      try {
        const ctx = await makeContext();
        let target;
        if (command) {
          const descriptor = commandById(command);
          if (!descriptor) throw new CommandError({ code: "NOT_FOUND", message: `unknown command ${command}` });
          target = watchTargetForCommand(descriptor, (input ?? {}) as CommandInput, ctx, { snapshot, watchParams: watch });
        } else if (topic) {
          const descriptor = topicByIdOrTemplate(topic);
          if (!descriptor) throw new CommandError({ code: "TOPIC_UNKNOWN", message: `unknown topic ${topic}` });
          target = watchTargetForTopic(descriptor, params ?? {}, { snapshot });
        } else {
          throw new CommandError({ code: "USAGE", message: "pass command or topic" });
        }
        const result = await collect(ctx, target, { count, timeoutMs, snapshot, event, stateDir, eventLog, watchParams: watch }, { maxCount: 100, maxTimeoutMs: 30000 });
        return textResult(result);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  const snapshotSchema = object({
    command: string("Command id"),
    topic: string("Topic id"),
    input: { type: "object", additionalProperties: true },
    params: { type: "object", additionalProperties: true }
  });

  server.registerTool(
    "opendex_snapshot",
    {
      title: "Read a realtime snapshot",
      description: "Open the linked topics with REST bootstrap, read the canonical reducer state, and close.",
      inputSchema: mcpSchema<SnapshotArgs>(snapshotSchema),
      annotations: readAnnotations
    },
    async ({ command, topic, input, params }) => {
      try {
        const ctx = await makeContext();
        let target;
        if (command) {
          const descriptor = commandById(command);
          if (!descriptor) throw new CommandError({ code: "NOT_FOUND", message: `unknown command ${command}` });
          target = watchTargetForCommand(descriptor, (input ?? {}) as CommandInput, ctx, { snapshot: true });
        } else if (topic) {
          const descriptor = topicByIdOrTemplate(topic);
          if (!descriptor) throw new CommandError({ code: "TOPIC_UNKNOWN", message: `unknown topic ${topic}` });
          target = watchTargetForTopic(descriptor, params ?? {}, { snapshot: true });
        } else {
          throw new CommandError({ code: "USAGE", message: "pass command or topic" });
        }
        return textResult(await takeSnapshot(ctx, target));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  const stateSchema = object({
    command: string("Command id"),
    topic: string("Topic id"),
    stateDir: string("State directory written by the CLI")
  });

  server.registerTool(
    "opendex_state",
    {
      title: "Read persisted OpenDex state",
      description: "Read a state snapshot previously written by the CLI. This build has no daemon state store yet.",
      inputSchema: mcpSchema<{ command?: string; topic?: string; stateDir?: string }>(stateSchema),
      annotations: readAnnotations
    },
    async ({ command, topic, stateDir }) => {
      if (stateDir) {
        return textResult({ command: command ?? null, topic: topic ?? null, stateDir, available: false, reason: "read state files is not enabled in this build" });
      }
      try {
        const socket = daemonSocket();
        const listed = await daemonRequest(socket, "subscriptions.list") as { subscriptions?: Array<{ id: string; topic: string }> };
        let match: { id: string } | undefined;
        if (topic) {
          const descriptor = topicByIdOrTemplate(topic);
          match = (listed.subscriptions ?? []).find((item) => item.id === topic || item.topic === topic || (descriptor ? item.topic === descriptor.template : false));
        } else if (command) {
          const descriptor = commandById(command);
          const prefixes = (descriptor?.topics ?? []).map((id) => topicByIdOrTemplate(id)?.template.split("{")[0] ?? id);
          match = (listed.subscriptions ?? []).find((item) => prefixes.some((prefix) => item.topic.startsWith(prefix)));
        }
        if (!match && (command || topic)) {
          return textResult({ command: command ?? null, topic: topic ?? null, available: false, reason: "no matching daemon subscription" });
        }
        return textResult(await daemonRequest(socket, "state.get", { subscriptionId: match?.id }));
      } catch {
        return textResult({ command: command ?? null, topic: topic ?? null, available: false, reason: "daemon is not running" });
      }
    }
  );

  server.registerTool(
    "opendex_daemon_status",
    {
      title: "OpenDex daemon status",
      description: "Report whether the local realtime daemon is available.",
      inputSchema: mcpSchema<Record<string, never>>(object({})),
      annotations: readAnnotations
    },
    async () => {
      try {
        return textResult(await daemonRequest(daemonSocket(), "status"));
      } catch {
        return textResult({ running: false, socket: daemonSocket() });
      }
    }
  );

  const tradeBuySchema = object({
    chain: { type: "string", enum: ["SOL", "RH"], default: "SOL" },
    token: string("Token address"),
    preset: { type: "string", enum: ["S1", "S2", "S3"] },
    amountUsd: number("USD amount", 0),
    dryRun: { type: "boolean", description: "Do not send the order", default: true }
  }, ["token"]);

  server.registerTool(
    "opendex_trade_buy",
    {
      title: "Buy a token",
      description: "Create a buy through the generated OpenDex SDK. Dry-run by default; pass dry_run=false only when safe.",
      inputSchema: mcpSchema<TradeBuyArgs>(tradeBuySchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ chain, token, preset, amountUsd, dryRun }) => {
      try {
        const descriptor = commandById("trade.buy");
        if (!descriptor) throw new CommandError({ code: "NOT_FOUND", message: "trade.buy missing from catalog" });
        const ctx = await makeContext();
        const body = amountUsd !== undefined
          ? { amount: { type: "USD", value: amountUsd }, strategy: { type: "MARKET" } }
          : { preset: preset ?? "S1" };
        const executor = new RestExecutor(ctx.rest);
        const result = await executor.execute(descriptor, {
          path: { chain: chain ?? "SOL", token },
          body
        }, { dryRun: dryRun !== false });
        return textResult(result.data, result.meta);
      } catch (error) {
        return errorResult(error);
      }
    }
  );


  const writeSchema = object({
    confirm: boolean("Set true to execute a live write"),
    dryRun: boolean("Build the request without sending it")
  });

  const curatedWrites: Array<{
    name: string;
    commandId: string;
    title: string;
    description: string;
    schema: Record<string, unknown>;
    build: (args: Record<string, unknown>) => { input: CommandInput; dryRun?: boolean };
    annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  }> = [
    {
      name: "opendex_trade_sell",
      commandId: "trade.sell",
      title: "Sell a token",
      description: "Sell a position through the generated SDK. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({
        chain: { type: "string", enum: ["SOL", "RH"], default: "SOL" },
        token: string("Token address"),
        body: { type: "object", additionalProperties: true },
        confirm: boolean("Execute live"),
        dryRun: boolean("Dry run")
      }, ["token", "body"]),
      build: (args) => ({ input: { path: { chain: args.chain ?? "SOL", token: args.token }, body: args.body }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    {
      name: "opendex_bot_create",
      commandId: "bots.create",
      title: "Create a bot",
      description: "Create a bot. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({ body: { type: "object", additionalProperties: true }, confirm: boolean("Execute live"), dryRun: boolean("Dry run") }, ["body"]),
      build: (args) => ({ input: { body: args.body }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    {
      name: "opendex_bot_update",
      commandId: "bots.update",
      title: "Update a bot",
      description: "Update a bot. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({ id: string("Bot id"), body: { type: "object", additionalProperties: true }, confirm: boolean("Execute live"), dryRun: boolean("Dry run") }, ["id", "body"]),
      build: (args) => ({ input: { path: { id: args.id }, body: args.body }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    {
      name: "opendex_bot_delete",
      commandId: "bots.delete",
      title: "Delete a bot",
      description: "Delete a bot. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({ id: string("Bot id"), confirm: boolean("Execute live"), dryRun: boolean("Dry run") }, ["id"]),
      build: (args) => ({ input: { path: { id: args.id } }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    {
      name: "opendex_referral_withdraw",
      commandId: "referral.withdraw",
      title: "Withdraw referral rewards",
      description: "Create a referral withdrawal. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({ body: { type: "object", additionalProperties: true }, confirm: boolean("Execute live"), dryRun: boolean("Dry run") }),
      build: (args) => ({ input: { body: args.body ?? {} }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    {
      name: "opendex_polymarket_order",
      commandId: "polymarket.place-order",
      title: "Place a Polymarket order",
      description: "Place an order. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({ body: { type: "object", additionalProperties: true }, idempotencyKey: string("Idempotency-Key"), confirm: boolean("Execute live"), dryRun: boolean("Dry run") }, ["body"]),
      build: (args) => ({ input: { body: args.body, ...(args.idempotencyKey ? { headers: { "Idempotency-Key": args.idempotencyKey } } : {}) }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    {
      name: "opendex_polymarket_cancel",
      commandId: "polymarket.cancel-order",
      title: "Cancel a Polymarket order",
      description: "Cancel an order. Dry-run by default; set dryRun=false and confirm=true to send.",
      schema: object({ orderId: string("Order id"), confirm: boolean("Execute live"), dryRun: boolean("Dry run") }, ["orderId"]),
      build: (args) => ({ input: { path: { order_id: args.orderId } }, dryRun: args.dryRun !== false }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    }
  ];

  for (const entry of curatedWrites) {
    server.registerTool(
      entry.name,
      {
        title: entry.title,
        description: entry.description,
        inputSchema: mcpSchema<Record<string, unknown>>(entry.schema),
        annotations: entry.annotations
      },
      async (args) => {
        try {
          const built = entry.build(args as Record<string, unknown>);
          const live = built.dryRun === false;
          if (live && (args as Record<string, unknown>).confirm !== true) {
            throw new CommandError({ code: "CONFIRMATION_REQUIRED", message: "Set confirm=true to execute a live write" });
          }
          const descriptor = commandById(entry.commandId);
          if (!descriptor) throw new CommandError({ code: "NOT_FOUND", message: `${entry.commandId} missing from catalog` });
          const ctx = await makeContext();
          const executor = new RestExecutor(ctx.rest);
          const result = await executor.execute(descriptor, built.input, { dryRun: built.dryRun !== false });
          return textResult(result.data, result.meta);
        } catch (error) {
          return errorResult(error);
        }
      }
    );
  }

  return server;
}

export async function runMcpServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`${JSON.stringify({ level: "info", msg: "opendex mcp server started", version: CLI_VERSION, tools: 15 })}\n`);
}
