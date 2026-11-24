import { catalog, topicByIdOrTemplate } from "../../core/catalog.ts";
import { CommandError } from "../../core/errors.ts";
import { streamWatch, watchTargetForTopic } from "../../core/watch-engine.ts";
import type { OutputOptions, TopicDescriptor, WatchOptions } from "../../core/types.ts";
import { homeDir, loadConfig } from "../../config.ts";
import { defaultProfileName, profileSuffix } from "../../profile-store.ts";
import { resolve } from "node:path";
import { DaemonClient, DaemonEventSource, daemonRequest } from "../daemon/client.ts";
import { renderEvent, renderResult } from "./render.ts";
import { parseDuration } from "./program.ts";

const KNOWN_FLAGS = new Set([
  "help", "snapshot", "no-snapshot", "count", "duration", "event", "exclude-event",
  "topic", "fields", "format", "output", "pretty", "state-dir", "event-log",
  "direct", "daemon", "json", "raw", "param", "since", "last", "sub", "socket", "follow"
]);

function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();
}

function camel(name: string): string {
  const value = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return value.charAt(0).toLowerCase() + value.slice(1);
}

function outputOptions(flags: Record<string, unknown>): OutputOptions {
  const format = String(flags.output ?? flags.format ?? "json");
  return {
    format: format === "jsonl" || format === "table" || format === "raw" ? format : "json",
    fields: typeof flags.fields === "string" ? flags.fields.split(",").map((item) => item.trim()).filter(Boolean) : undefined,
    each: format === "jsonl",
    pretty: Boolean(flags.pretty) || (Boolean(process.stdout.isTTY) && format === "json"),
    includeMeta: false,
    quiet: false
  };
}

function schemaProperties(topic: TopicDescriptor): Record<string, Record<string, unknown>> {
  return (topic.paramsSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
}

function topicHelp(topic: TopicDescriptor): string {
  const lines = [
    `Topic: ${topic.id}`,
    `Template: ${topic.template}`,
    `Auth: ${topic.authRequired ? "required" : "none"}`,
    `Events: ${topic.receives.join(", ") || "(none)"}`,
    topic.snapshotOperationId ? `Snapshot: ${topic.snapshotOperationId}` : "Snapshot: none",
    "",
    "Flags:"
  ];
  for (const parameter of topic.topicParams) {
    lines.push(`  --${kebab(parameter.name)} <value>${parameter.required ? " (required)" : ""}`);
  }
  for (const [name, schema] of Object.entries(schemaProperties(topic))) {
    const type = Array.isArray(schema.anyOf) ? "value" : String(schema.type ?? "value");
    const enumValues = Array.isArray(schema.enum) ? ` (${schema.enum.join("|")})` : "";
    lines.push(`  --${kebab(name)} <${type}>${enumValues}`);
  }
  lines.push("  --snapshot", "  --count <n>", "  --duration <30s>", "  --event <EVENT,...>", "  --output json|jsonl");
  return lines.join("\n");
}

function parseTopicArgs(topic: TopicDescriptor, argv: string[]): { values: Record<string, unknown>; flags: Record<string, unknown> } {
  const values: Record<string, unknown> = {};
  const flags: Record<string, unknown> = {};
  const props = schemaProperties(topic);
  const topicPropNames = new Set(topic.topicParams.map((parameter) => parameter.name));

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new CommandError({ code: "USAGE", message: `unexpected argument ${arg}` });
    }
    const rawName = arg.slice(2);
    const equals = rawName.indexOf("=");
    const name = equals >= 0 ? rawName.slice(0, equals) : rawName;
    if (name === "no-snapshot") {
      flags.snapshot = false;
      continue;
    }
    const inline = equals >= 0 ? rawName.slice(equals + 1) : undefined;
    const next = () => inline ?? argv[++index];
    if (KNOWN_FLAGS.has(name)) {
      if (name === "help") {
        flags.help = true;
      } else if (name === "snapshot" || name === "direct" || name === "daemon" || name === "json" || name === "raw" || name === "pretty") {
        flags[name] = inline === undefined ? true : inline === "true";
      } else if (name === "param") {
        const entry = next();
        if (!entry) throw new CommandError({ code: "USAGE", message: "--param requires key=value" });
        const split = entry.indexOf("=");
        if (split <= 0) throw new CommandError({ code: "USAGE", message: "--param requires key=value" });
        const path = entry.slice(0, split);
        const value = entry.slice(split + 1);
        const segments = path.split(".");
        let cursor = values;
        for (const segment of segments.slice(0, -1)) {
          cursor[segment] ??= {};
          cursor = cursor[segment] as Record<string, unknown>;
        }
        cursor[segments[segments.length - 1]!] = value;
      } else {
        flags[name === "exclude-event" ? "excludeEvent" : camel(name)] = next();
      }
      continue;
    }
    const key = camel(name);
    const property = props[key];
    if (!topicPropNames.has(key) && !property) {
      throw new CommandError({ code: "USAGE", message: `unknown flag --${name}; run \`opendex ws describe ${topic.id}\`` });
    }
    const value = next();
    if (value === undefined) throw new CommandError({ code: "USAGE", message: `--${name} requires a value` });
    const schema = property ?? {};
    const type = Array.isArray(schema.anyOf) ? undefined : schema.type;
    if (type === "integer" || type === "number") {
      const number = Number(value);
      values[key] = Number.isFinite(number) ? number : value;
    } else if (type === "boolean") {
      values[key] = value === "true" || value === "1";
    } else if (type === "array" || type === "object") {
      try {
        values[key] = JSON.parse(value);
      } catch {
        values[key] = value;
      }
    } else {
      values[key] = value;
    }
  }
  return { values, flags };
}

function topicList(flags: Record<string, unknown>): TopicDescriptor[] {
  let topics = catalog.topics;
  if (typeof flags.auth === "string") {
    topics = topics.filter((topic) => (flags.auth === "required" ? topic.authRequired : !topic.authRequired));
  }
  if (typeof flags.group === "string") {
    topics = topics.filter((topic) => topic.id.startsWith(`${flags.group}_`) || topic.id.startsWith(`${flags.group}:`));
  }
  if (typeof flags.search === "string") {
    const needle = flags.search.toLowerCase();
    topics = topics.filter((topic) => `${topic.id} ${topic.template} ${topic.receives.join(" ")}`.toLowerCase().includes(needle));
  }
  return topics;
}

function topicSummary(topic: TopicDescriptor) {
  return {
    id: topic.id,
    template: topic.template,
    auth: topic.authRequired ? "required" : "none",
    params: topic.paramsAllowed,
    events: topic.receives,
    snapshot: topic.snapshotOperationId,
    autoSubscribedBy: topic.autoSubscribedBy
  };
}

export async function runWs(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "help") {
    process.stdout.write(`opendex ws

Commands:
  topics [--auth none|required] [--group <prefix>] [--search <text>] [--output json]
  describe <topic-id|template> [--output json]
  subscribe <topic-id|template> [topic flags] [--snapshot] [--count N] [--duration 30s]
  session [--output json]
  state|events|rules|send   (require the daemon; not implemented in this build)

Examples:
  opendex ws topics --auth none
  opendex ws describe token_swaps
  opendex ws subscribe token_swaps --chain SOL --address <mint> --min-usd 1000 --snapshot
`);
    return 0;
  }

  const flags: Record<string, unknown> = {};
  const booleanFlags = new Set(["follow", "json", "pretty", "raw", "help"]);
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    if (booleanFlags.has(name)) {
      flags[camel(name)] = true;
      continue;
    }
    flags[camel(name)] = rest[++index];
  }

  if (subcommand === "topics") {
    const topics = topicList(flags);
    const data = topics.map(topicSummary);
    renderResult({ data, meta: {} }, outputOptions(flags));
    return 0;
  }

  if (subcommand === "describe") {
    const target = rest[0];
    if (!target || target.startsWith("--")) {
      throw new CommandError({ code: "USAGE", message: "ws describe requires a topic id or template" });
    }
    const topic = topicByIdOrTemplate(target);
    if (!topic) {
      throw new CommandError({ code: "TOPIC_UNKNOWN", message: `unknown topic ${target}` });
    }
    renderResult({
      data: {
        ...topicSummary(topic),
        topicParams: topic.topicParams,
        paramsSchema: topic.paramsSchema,
        ruleId: topic.ruleId
      },
      meta: {}
    }, outputOptions(flags));
    return 0;
  }

  if (subcommand === "session") {
    const config = loadConfig({}, env);
    renderResult({
      data: {
        mode: "direct",
        baseUrl: config.baseUrl,
        wsUrl: config.wsUrl,
        profile: config.profile,
        authenticated: Boolean(config.token)
      },
      meta: {}
    }, outputOptions(flags));
    return 0;
  }

  if (subcommand === "subscribe") {
    const target = rest[0];
    if (!target || target.startsWith("--")) {
      throw new CommandError({ code: "USAGE", message: "ws subscribe requires a topic id or template" });
    }
    const topic = topicByIdOrTemplate(target);
    if (!topic) {
      throw new CommandError({ code: "TOPIC_UNKNOWN", message: `unknown topic ${target}; run \`opendex ws topics\`` });
    }
    const parsed = parseTopicArgs(topic, rest.slice(1));
    if (parsed.flags.help) {
      process.stdout.write(`${topicHelp(topic)}\n`);
      return 0;
    }
    const options: WatchOptions = {
      count: parsed.flags.count !== undefined ? Number(parsed.flags.count) : undefined,
      timeoutMs: parseDuration(typeof parsed.flags.duration === "string" ? parsed.flags.duration : undefined),
      event: typeof parsed.flags.event === "string" ? parsed.flags.event : undefined,
      topic: typeof parsed.flags.topic === "string" ? parsed.flags.topic : undefined,
      snapshot: parsed.flags.snapshot === true,
      stateDir: typeof parsed.flags.stateDir === "string" ? parsed.flags.stateDir : undefined,
      eventLog: typeof parsed.flags.eventLog === "string" ? parsed.flags.eventLog : undefined
    };
    const config = loadConfig({}, env);
    const { createSdk, SdkEventSource } = await import("../sdk/sdk-client.ts");
    const sdk = createSdk(config);
    const useDaemon = parsed.flags.daemon === true;
    const socket = typeof parsed.flags.socket === "string"
      ? parsed.flags.socket
      : env.OPENDEX_DAEMON_SOCKET ?? resolve(homeDir(env), "run", `daemon${profileSuffix(defaultProfileName(env))}.sock`);
    const ctx = {
      config,
      rest: undefined as never,
      events: useDaemon ? new DaemonEventSource(socket) : new SdkEventSource(sdk, config),
      output: outputOptions(parsed.flags),
      signal: new AbortController().signal,
      cwd: process.cwd(),
      env
    };
    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.once("SIGINT", onSigint);
    try {
      const watchTarget = watchTargetForTopic(topic, parsed.values, options);
      await streamWatch(
        ctx,
        watchTarget,
        { ...options, signal: controller.signal },
        (states) => {
          process.stdout.write(`${JSON.stringify({ type: "snapshot", states })}\n`);
        },
        (event) => renderEvent(event, ctx.output)
      );
    } finally {
      process.removeListener("SIGINT", onSigint);
    }
    return 0;
  }

  if (subcommand === "rules") {
    const data = catalog.topics.map((topic) => ({ topic: topic.id, ruleId: topic.ruleId, snapshotOperationId: topic.snapshotOperationId }));
    renderResult({ data, meta: {} }, outputOptions(flags));
    return 0;
  }

  if (subcommand === "state") {
    const socket = typeof flags.socket === "string"
      ? flags.socket
      : env.OPENDEX_DAEMON_SOCKET ?? resolve(homeDir(env), "run", `daemon${profileSuffix(defaultProfileName(env))}.sock`);
    const data = await daemonRequest(socket, "state.get", {
      subscriptionId: typeof flags.sub === "string" ? flags.sub : undefined
    });
    renderResult({ data, meta: {} }, outputOptions(flags));
    return 0;
  }

  if (subcommand === "events") {
    const socket = typeof flags.socket === "string"
      ? flags.socket
      : env.OPENDEX_DAEMON_SOCKET ?? resolve(homeDir(env), "run", `daemon${profileSuffix(defaultProfileName(env))}.sock`);
    const since = flags.since !== undefined ? Number(flags.since) : 0;
    const limit = flags.last !== undefined ? Number(flags.last) : 100;
    if (flags.follow) {
      const client = new DaemonClient({ socketPath: socket });
      await client.connect();
      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.once("SIGINT", onSigint);
      try {
        client.onEvent((event) => {
          if (event.event !== "batch" && event.event !== "state") return;
          process.stdout.write(`${JSON.stringify(event)}\n`);
          if (controller.signal.aborted) void client.close();
        });
        await client.request("events.follow", {
          subscriptionId: typeof flags.sub === "string" ? flags.sub : undefined,
          since
        });
        await new Promise<void>((resolveWait) => {
          controller.signal.addEventListener("abort", () => resolveWait(), { once: true });
          setTimeout(() => resolveWait(), 30_000).unref();
        });
      } finally {
        process.removeListener("SIGINT", onSigint);
        await client.close().catch(() => undefined);
      }
      return 0;
    }
    const data = await daemonRequest(socket, "events.read", {
      subscriptionId: typeof flags.sub === "string" ? flags.sub : undefined,
      since,
      limit,
      ...(flags.last !== undefined ? { last: Number(flags.last) } : {})
    });
    renderResult({ data, meta: {} }, outputOptions(flags));
    return 0;
  }

  if (subcommand === "send") {
    throw new CommandError({
      code: "DAEMON_UNAVAILABLE",
      message: "ws send is not implemented; use daemon subscriptions or direct ws subscribe"
    });
  }

  throw new CommandError({ code: "USAGE", message: `unknown ws command ${subcommand}` });
}
