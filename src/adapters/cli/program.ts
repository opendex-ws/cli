import { Command, Option } from "commander";
import { createInterface } from "node:readline/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { daemonRequest } from "../daemon/client.ts";
import { stdin as input, stdout as output } from "node:process";
import { catalog, commandById, commandSchema, schemaWithDefs, topicByIdOrTemplate } from "../../core/catalog.ts";
import { CommandError, exitCodeFor } from "../../core/errors.ts";
import { RestExecutor } from "../../core/rest-executor.ts";
import type { CommandDescriptor, CommandInput, CommandResult, OutputOptions, ParamDescriptor, WatchOptions } from "../../core/types.ts";
import { CLI_VERSION } from "../../generated/version.ts";
import { homeDir, loadConfig } from "../../config.ts";
import { defaultProfileName, ensureFreshToken, profileSuffix, readConfigFile, readStoredCredentials, writeConfigFile, writeStoredCredentials } from "../../profile-store.ts";
import { renderEvent, renderResult } from "./render.ts";
import { streamWatch, watchTargetForCommand, watchTargetForTopic } from "../../core/watch-engine.ts";
import { resolveSchema } from "../../core/validate.ts";

function parseDuration(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  return amount * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1000 : 1);
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function outputOptions(globals: Record<string, unknown>): OutputOptions {
  const raw = (globals.output ?? globals.format ?? "json") as string;
  const format = raw === "json" || raw === "jsonl" || raw === "table" || raw === "raw" ? raw : "json";
  return {
    format,
    outputFile: typeof globals.outputFile === "string" ? globals.outputFile : undefined,
    fields: typeof globals.fields === "string" ? globals.fields.split(",").map((item) => item.trim()).filter(Boolean) : undefined,
    each: Boolean(globals.each),
    pretty: Boolean(globals.pretty) || (Boolean(process.stdout.isTTY) && !globals.each),
    includeMeta: Boolean(globals.includeMeta),
    quiet: Boolean(globals.quiet)
  };
}

function parseValue(param: ParamDescriptor, value: unknown): unknown {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.map((item) => parseValue(param, item));
  if (param.type === "boolean") return value === true || value === "true";
  if (param.type === "integer" || param.type === "number") {
    if (param.format === "int64") return String(value);
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  return value;
}

function optionKey(name: string): string {
  const camel = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return camel.charAt(0).toLowerCase() + camel.slice(1);
}

function buildInput(command: CommandDescriptor, positionals: unknown[], options: Record<string, unknown>, store?: import("../../core/schema-store.ts").SchemaStore): CommandInput {
  const result: CommandInput = {};
  if (command.pathParams.length) {
    result.path = {};
    command.pathParams.forEach((parameter, index) => {
      result.path![parameter.name] = positionals[index];
    });
  }
  if (command.queryParams.length) {
    result.query = {};
    for (const parameter of command.queryParams) {
      const value = options[optionKey(parameter.name)];
      if (value === undefined) continue;
      result.query[parameter.name] = parseValue(parameter, value);
    }
  }
  if (command.headerParams.length) {
    result.headers = {};
    for (const parameter of command.headerParams) {
      const value = options[optionKey(parameter.name)];
      if (value === undefined) continue;
      result.headers[parameter.name] = value;
    }
  }
  if (command.body) {
    const body = parseBody(command, options, store);
    if (body !== undefined) result.body = body;
  }
  return result;
}

function readStdin(): string {
  return readFileSync(0, "utf8");
}

function setDeep(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".").filter(Boolean);
  let current = target;
  for (const segment of segments.slice(0, -1)) {
    if (current[segment] === null || typeof current[segment] !== "object" || Array.isArray(current[segment])) {
      current[segment] = {};
    }
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]!] = value;
}

function coerceSetValue(command: CommandDescriptor, path: string, raw: string, store: import("../../core/schema-store.ts").SchemaStore): unknown {
  const root = command.body?.schema;
  if (!root) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  const schema = resolveSchema(root, store);
  const segments = path.split(".");
  let current = schema as Record<string, unknown> | undefined;
  for (const segment of segments) {
    const properties = current?.properties as Record<string, Record<string, unknown>> | undefined;
    current = properties?.[segment];
    if (!current) break;
    const resolved = resolveSchema(current as Record<string, unknown>, store);
    current = resolved as Record<string, unknown>;
  }
  const type = current?.type;
  if (type === "string") return raw;
  if (type === "integer" || type === "number") {
    const number = Number(raw);
    return Number.isFinite(number) ? number : raw;
  }
  if (type === "boolean") return raw === "true" || raw === "1";
  if (type === "array" || type === "object") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function parseBody(command: CommandDescriptor, options: Record<string, unknown>, store?: import("../../core/schema-store.ts").SchemaStore): unknown {
  let body: unknown;
  const raw = options.body;
  if (typeof raw === "string") {
    const text = raw === "-" ? readStdin() : raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw new CommandError({
        code: "USAGE",
        message: `Invalid JSON body: ${(error as Error).message}`
      });
    }
  }
  const sets = Array.isArray(options.set) ? options.set as string[] : [];
  if (sets.length) {
    if (body === undefined) body = {};
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new CommandError({ code: "USAGE", message: "--set requires an object body" });
    }
    for (const entry of sets) {
      const index = entry.indexOf("=");
      if (index <= 0) throw new CommandError({ code: "USAGE", message: `Invalid --set ${entry}; use path=value` });
      const path = entry.slice(0, index);
      const value = entry.slice(index + 1);
      if (!store) throw new CommandError({ code: "INTERNAL", message: "schema store is not loaded" });
      setDeep(body as Record<string, unknown>, path, coerceSetValue(command, path, value, store));
    }
  }
  return body;
}

async function confirmDestructive(command: CommandDescriptor, options: Record<string, unknown>): Promise<void> {
  if (command.risk !== "destructive" || options.yes || options.dryRun) return;
  if (!process.stdin.isTTY) {
    throw new CommandError({
      code: "CONFIRMATION_REQUIRED",
      message: `${command.id} is destructive; pass --yes to run it non-interactively`
    });
  }
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question(`Run destructive command ${command.id}? Type "yes" to continue: `);
    if (answer.trim() !== "yes") {
      throw new CommandError({ code: "CONFIRMATION_REQUIRED", message: "cancelled" });
    }
  } finally {
    rl.close();
  }
}

function addParamOption(command: Command, parameter: ParamDescriptor, global: boolean): void {
  const description = parameter.description ?? "";
  const key = optionKey(parameter.name);
  if (command.options.some((option) => option.attributeName() === key)) return;
  if (parameter.type === "boolean") {
    command.option(parameter.flag, description);
    command.option(`--no-${parameter.flag.slice(2)}`, `Disable ${parameter.flag}`);
    return;
  }
  if (parameter.type === "array") {
    command.option(`${parameter.flag} <value>`, description, collect, []);
    return;
  }
  const option = new Option(`${parameter.flag} <value>`, description);
  if (parameter.enum?.length) option.choices(parameter.enum);
  command.addOption(option);
}

function addGlobalOptions(program: Command): void {
  program
    .name("opendex")
    .description("OpenDex CLI and MCP command surface")
    .version(CLI_VERSION)
    .option("--profile <name>", "Configuration profile")
    .option("--base-url <url>", "REST base URL")
    .option("--ws-url <url>", "WebSocket URL")
    .option("--bearer <jwt>", "Bearer token")
    .option("--api-key <key>", "X-API-Key")
    .option("--header <key=value>", "Extra request header", collect, [])
    .option("--timeout <duration>", "Request timeout (for example 30s)")
    .option("--retries <count>", "Maximum retries")
    .option("--output <format>", "Output format: json, jsonl, table, raw")
    .option("--format <format>", "Alias for --output")
    .option("--output-file <path>", "Write binary output to a file")
    .option("--fields <fields>", "Comma-separated field projection")
    .option("--each", "Emit each list item as a JSON line")
    .option("--pretty", "Pretty-print JSON")
    .option("--include-meta", "Include response metadata")
    .option("--quiet", "Suppress non-data output")
    .option("--verbose", "Verbose stderr diagnostics")
    .option("--debug", "Debug stderr diagnostics")
    .option("--yes", "Confirm destructive operations")
    .option("--dry-run", "Print the request without sending it")
    .option("--example", "Print a valid example request")
    .option("--examples", "Alias for --example")
    .option("--json", "Shortcut for --output json");
}

async function makeContext(globals: Record<string, unknown>, options: { sdk?: boolean } = {}) {
  const config = loadConfig({
    profile: typeof globals.profile === "string" ? globals.profile : undefined,
    baseUrl: typeof globals.baseUrl === "string" ? globals.baseUrl : undefined,
    wsUrl: typeof globals.wsUrl === "string" ? globals.wsUrl : undefined,
    bearer: typeof globals.bearer === "string" ? globals.bearer : undefined,
    apiKey: typeof globals.apiKey === "string" ? globals.apiKey : undefined
  });
  await ensureFreshToken(config);
  const base = {
    config,
    output: outputOptions(globals),
    signal: new AbortController().signal,
    cwd: process.cwd(),
    env: process.env
  };
  if (options.sdk === false) {
    return {
      ...base,
      sdk: undefined,
      rest: {
        request: async () => {
          throw new CommandError({ code: "INTERNAL", message: "REST transport is unavailable in dry-run mode" });
        }
      },
      events: {
        open: async () => {
          throw new CommandError({ code: "INTERNAL", message: "realtime transport is unavailable in dry-run mode" });
        }
      }
    };
  }
  const { createSdk, SdkEventSource, SdkRestTransport } = await import("../sdk/sdk-client.ts");
  const sdk = createSdk(config);
  return {
    ...base,
    sdk,
    rest: new SdkRestTransport(sdk, config.baseUrl),
    events: new SdkEventSource(sdk, config)
  };
}

function registerCommand(group: Command, descriptor: CommandDescriptor): void {
  const command = group.command(descriptor.name).description(descriptor.summary || descriptor.description.split("\n")[0] || descriptor.id);
  for (const parameter of descriptor.pathParams) {
    command.argument(`<${parameter.name}>`, parameter.description ?? parameter.name);
  }
  for (const parameter of descriptor.queryParams) addParamOption(command, parameter, true);
  for (const parameter of descriptor.headerParams) addParamOption(command, parameter, true);
  if (descriptor.body) {
    command.option("--body <json|@file|->", "JSON body, @file, or - for stdin");
    command.option("--set <path=value>", "Set a body field (repeatable)", collect, []);
  }
  command.option("--all", "Follow cursor pagination");
  command.option("--max-items <count>", "Maximum items for --all (0 = unlimited)", (value) => Number(value), 1000);
  if (descriptor.watchPlanId) {
    command.option("--watch", "Follow the linked WebSocket topics");
    command.option("--snapshot", "Bootstrap watched topics from REST");
    command.option("--watch-count <count>", "Stop after N events", (value) => Number(value));
    command.option("--duration <duration>", "Stop after a duration");
    command.option("--event <events>", "Only emit these event types");
    command.option("--topic <topics>", "Only emit these topics");
    command.option("--state-dir <path>", "Persist watched state");
    command.option("--event-log <path>", "Append events to a JSONL file");
    const plan = catalog.watchPlans[descriptor.watchPlanId];
    for (const parameter of plan?.requiredWatchParams ?? []) {
      const suffix = parameter.replace(/^watch/, "").replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).replace(/^-/, "");
      command.option(`--watch-${suffix} <value>`, `Watch-only value for ${parameter}`);
    }
  }

  const pathExample = descriptor.pathParams.map((parameter) => `<${parameter.name}>`).join(" ");
  const requiredQuery = descriptor.queryParams
    .filter((parameter) => parameter.required)
    .map((parameter) => `--${parameter.name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} <value>`)
    .join(" ");
  const baseExample = `opendex api ${descriptor.group} ${descriptor.name} ${pathExample} ${requiredQuery}`.trim();
  const bodySample = descriptor.body?.fields?.length
    ? Object.fromEntries(
        descriptor.body.fields
          .filter((field) => field.required)
          .map((field) => [
            field.name,
            field.enum?.[0] ??
              (field.type === "number" || field.type === "integer" ? 1 : field.type === "boolean" ? true : field.type === "array" ? [] : "string")
          ])
      )
    : {};
  const bodyExample = descriptor.body ? ` --body '${JSON.stringify(bodySample)}'` : "";
  const examples = [
    `${baseExample}${bodyExample}${descriptor.risk === "destructive" ? " --dry-run" : ""}`,
    ...(descriptor.watchPlanId ? [`${baseExample}${bodyExample} --watch --watch-count 10`] : [])
  ];
  const bodyHelp = descriptor.body
    ? descriptor.body.fields.length
      ? `\nBody fields:\n${descriptor.body.fields.map((field) => `  --set ${field.name}=<${field.type}>${field.required ? " (required)" : ""}${field.description ? `  ${field.description}` : ""}`).join("\n")}`
      : "\nBody is a union; run `opendex schema " + descriptor.id + "` or use `--body @file` / `--set path=value`."
    : "";
  const plan = descriptor.watchPlanId ? catalog.watchPlans[descriptor.watchPlanId] : undefined;
  const watchHelp = plan
    ? `\nWatch:\n${plan.topics.map((topic) => {
        const info = catalog.topics.find((candidate) => candidate.id === topic.id);
        const events = info?.receives ?? [];
        const shown = events.slice(0, 4).join(", ");
        return `  ${info?.template ?? topic.id}  ${shown}${events.length > 4 ? ` +${events.length - 4} more` : ""}`;
      }).join("\n")}\n  Use --watch --watch-count N --snapshot; run \`opendex ws describe <topic>\` for params.`
    : "";
  command.addHelpText("after", `\nExamples:\n${examples.map((example) => `  ${example}`).join("\n")}${bodyHelp}${watchHelp}`);
  command.action(async (...args: unknown[]) => {
    const commandObject = args.pop() as Command;
    const options = args.pop() as Record<string, unknown>;
    const positionals = args;
    const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
    if (globals.example || globals.examples) {
      const { exampleRequest } = await import("../../core/examples.ts");
      renderResult({ data: await exampleRequest(descriptor), meta: {} }, outputOptions({ output: "json", pretty: true }));
      return;
    }
    await confirmDestructive(descriptor, globals);

    const ctx = await makeContext(globals, { sdk: Boolean(options.watch) || !globals.dryRun });
    const store = descriptor.body ? (await import("../../core/schema-store.ts")).schemas : undefined;
    const input = buildInput(descriptor, positionals, { ...globals, ...options }, store);
    const extraHeaders = Array.isArray(globals.header) ? globals.header as string[] : [];
    if (extraHeaders.length) {
      input.headers = { ...(input.headers ?? {}) };
      for (const header of extraHeaders) {
        const index = header.indexOf("=");
        if (index <= 0) throw new CommandError({ code: "USAGE", message: `Invalid --header ${header}; use key=value` });
        input.headers[header.slice(0, index)] = header.slice(index + 1);
      }
    }

    if (options.watch) {
      if (!descriptor.watchPlanId) {
        throw new CommandError({ code: "NO_WATCH", message: `${descriptor.id} has no linked topics` });
      }
      const watchParams: Record<string, unknown> = {};
      for (const parameter of catalog.watchPlans[descriptor.watchPlanId]?.requiredWatchParams ?? []) {
        const value = options[parameter];
        if (value !== undefined) watchParams[parameter] = value;
      }
      const watchOptions: WatchOptions = {
        watchParams,
        count: typeof options.watchCount === "number" ? Number(options.watchCount) : undefined,
        timeoutMs: parseDuration(typeof (options.watchDuration ?? options.duration) === "string" ? String(options.watchDuration ?? options.duration) : undefined),
        event: typeof (options.watchEvent ?? options.event) === "string" ? String(options.watchEvent ?? options.event) : undefined,
        topic: typeof (options.watchTopic ?? options.topic) === "string" ? String(options.watchTopic ?? options.topic) : undefined,
        snapshot: Boolean(options.watchSnapshot ?? options.snapshot),
        stateDir: typeof (options.watchStateDir ?? options.stateDir) === "string" ? String(options.watchStateDir ?? options.stateDir) : undefined,
        eventLog: typeof (options.watchEventLog ?? options.eventLog) === "string" ? String(options.watchEventLog ?? options.eventLog) : undefined
      };
      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.once("SIGINT", onSigint);
      try {
        const target = watchTargetForCommand(descriptor, input, ctx, watchOptions);
        await streamWatch(
          ctx,
          target,
          { ...watchOptions, signal: controller.signal },
          (states) => {
            const out = { type: "snapshot", states };
            process.stdout.write(`${JSON.stringify(out)}\n`);
          },
          (event) => renderEvent(event, ctx.output)
        );
      } finally {
        process.removeListener("SIGINT", onSigint);
      }
      return;
    }

    const executor = new RestExecutor(ctx.rest);
    if (options.all && globals.each && !globals.dryRun) {
      for await (const item of executor.iterateItems(descriptor, input, {
        all: true,
        maxItems: typeof options.maxItems === "number" ? options.maxItems : 1000,
        retries: typeof globals.retries === "string" ? Number(globals.retries) : undefined,
        timeoutMs: parseDuration(typeof globals.timeout === "string" ? globals.timeout : undefined)
      })) {
        renderResult({ data: item, meta: {} }, { ...ctx.output, format: "jsonl", each: false });
      }
      return;
    }
    const result = await executor.execute(descriptor, input, {
      dryRun: Boolean(globals.dryRun),
      all: Boolean(options.all),
      maxItems: typeof options.maxItems === "number" ? options.maxItems : 1000,
      each: Boolean(globals.each),
      retries: typeof globals.retries === "string" ? Number(globals.retries) : undefined,
      timeoutMs: parseDuration(typeof globals.timeout === "string" ? globals.timeout : undefined),
      includeHeaders: Boolean(globals.includeMeta)
    });
    renderResult(result, ctx.output);
  });
}


function runSigner(command: string, message: string): Promise<string> {
  return new Promise((resolveSigner, rejectSigner) => {
    const child = spawn(command, [], { stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectSigner(new CommandError({ code: "AUTH_FAILED", message: "signer command timed out" }));
    }, 60_000);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectSigner(new CommandError({ code: "AUTH_FAILED", message: `signer failed: ${error.message}` }));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        rejectSigner(new CommandError({ code: "AUTH_FAILED", message: `signer exited ${code}${detail ? `: ${detail}` : ""}` }));
        return;
      }
      const signature = Buffer.concat(stdout).toString("utf8").trim();
      if (!signature) {
        rejectSigner(new CommandError({ code: "AUTH_FAILED", message: "signer returned an empty signature" }));
        return;
      }
      resolveSigner(signature);
    });
    child.stdin.end(message);
  });
}

function credentialsPath(home: string): string {
  return resolve(home, "credentials.json");
}

function readCredentials(home: string, profile: string): { token?: string; apiKey?: string } {
  const path = credentialsPath(home);
  if (!existsSync(path)) return {};
  try {
    const file = JSON.parse(readFileSync(path, "utf8")) as { profiles?: Record<string, { token?: string; apiKey?: string }> };
    return file.profiles?.[profile] ?? {};
  } catch {
    return {};
  }
}

function writeCredentials(home: string, profile: string, update: { token?: string | null; apiKey?: string | null }): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = credentialsPath(home);
  let file: { version?: number; profiles?: Record<string, { token?: string; apiKey?: string }> } = { version: 1, profiles: {} };
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      file = { version: 1, profiles: {} };
    }
  }
  file.version = 1;
  file.profiles ??= {};
  const current = file.profiles[profile] ?? {};
  if (update.token === null) delete current.token;
  else if (update.token !== undefined) current.token = update.token;
  if (update.apiKey === null) delete current.apiKey;
  else if (update.apiKey !== undefined) current.apiKey = update.apiKey;
  file.profiles[profile] = current;
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function decodeJwt(token: string | undefined): { userId?: string; expiresAt?: string; expired?: boolean } {
  if (!token) return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as {
      sub?: string;
      userId?: string;
      exp?: number;
    };
    return {
      userId: payload.sub ?? payload.userId,
      ...(payload.exp ? { expiresAt: new Date(payload.exp * 1000).toISOString(), expired: payload.exp * 1000 <= Date.now() } : {})
    };
  } catch {
    return {};
  }
}

export function createProgram(): Command {
  const program = new Command();
  addGlobalOptions(program);
  const api = program.command("api").description("Generated REST command surface (236 operations)");
  const groups = new Map(catalog.groups.map((group) => [group.id, group]));
  const groupCommands = new Map<string, Command>();
  for (const group of catalog.groups) {
    groupCommands.set(group.id, api.command(group.id).description(group.title));
  }
  for (const descriptor of catalog.commands) {
    const group = groupCommands.get(descriptor.group) ?? api.command(descriptor.group);
    registerCommand(group, descriptor);
  }
  // Ensure groups exist even when no commands (should not happen).
  void groups;

  program.command("commands")
    .description("List generated commands and topics")
    .option("--group <group>", "Restrict to one group")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const group = typeof options.group === "string" ? options.group : undefined;
      const commands = catalog.commands
        .filter((descriptor) => !group || descriptor.group === group)
        .map((descriptor) => ({
          id: descriptor.id,
          group: descriptor.group,
          name: descriptor.name,
          operationId: descriptor.operationId,
          method: descriptor.method,
          path: descriptor.path,
          summary: descriptor.summary,
          risk: descriptor.risk,
          auth: descriptor.auth,
          paginated: Boolean(descriptor.pagination),
          watch: Boolean(descriptor.watchPlanId),
          topics: descriptor.topics
        }));
      const topics = catalog.topics.map((topic) => ({
        id: topic.id,
        template: topic.template,
        auth: topic.authRequired ? "required" : "none",
        events: topic.receives,
        snapshot: topic.snapshotOperationId
      }));
      renderResult({
        data: {
          version: catalog.version,
          hashes: catalog.hashes,
          counts: { commands: catalog.commands.length, topics: catalog.topics.length, events: catalog.events.length },
          groups: catalog.groups,
          commands,
          topics
        },
        meta: {}
      }, outputOptions({ ...globals, output: "json" }));
    });

  program.command("schema")
    .description("Print JSON Schema for a command or topic")
    .argument("<id>", "Command id (scanner.tokens) or topic id (scanner_tokens)")
    .action(async (id: string) => {
      const command = commandById(id);
      if (command) {
        const schema = await commandSchema(command.id);
        renderResult({
          data: {
            id: command.id,
            operationId: command.operationId,
            input: await schemaWithDefs(schema?.input),
            output: await schemaWithDefs(schema?.output)
          },
          meta: {}
        }, outputOptions({ output: "json", pretty: true }));
        return;
      }
      const topic = (await import("../../core/catalog.ts")).topicByIdOrTemplate(id);
      if (topic) {
        renderResult({ data: { ...topic, paramsSchema: await schemaWithDefs(topic.paramsSchema) }, meta: {} }, outputOptions({ output: "json", pretty: true }));
        return;
      }
      throw new CommandError({ code: "NOT_FOUND", message: `unknown command or topic ${id}` });
    });

  program.command("doctor")
    .description("Validate local configuration and environment")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      void commandObject;
      const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
      checks.push({ name: "node", ok: Number(process.versions.node.split(".")[0]) >= 22, detail: process.versions.node });
      let config: ReturnType<typeof loadConfig> | undefined;
      try {
        config = loadConfig({});
        checks.push({ name: "baseUrl", ok: true, detail: config.baseUrl });
        checks.push({ name: "wsUrl", ok: true, detail: config.wsUrl });
        checks.push({ name: "token", ok: Boolean(config.token), detail: config.token ? "configured" : "missing" });
        checks.push({ name: "apiKey", ok: true, detail: config.apiKey ? "configured" : "optional" });
      } catch (error) {
        checks.push({ name: "config", ok: false, detail: error instanceof Error ? error.message : String(error) });
      }
      renderResult({ data: { ok: checks.every((check) => check.ok), checks, config: config ? { baseUrl: config.baseUrl, wsUrl: config.wsUrl, profile: config.profile } : null }, meta: {} }, outputOptions({ output: "json", pretty: true }));
      if (!checks.every((check) => check.ok)) process.exitCode = 1;
    });

  program.command("instructions")
    .description("Print the agent guide")
    .action(() => {
      process.stdout.write(`OpenDex CLI agent guide

Discover:
  opendex commands --json
  opendex api --help
  opendex schema scanner.tokens
  opendex ws topics --output json

REST:
  opendex api <group> <name> [path params] [query flags]
  opendex api scanner tokens --body '{"view":"new"}' --output json
  opendex api scanner tokens --body '{"view":"new"}' --all --each
  Mutating commands require --yes when not interactive; --dry-run sends nothing.

Realtime:
  opendex ws describe <topic-id>
  opendex ws subscribe <topic-id> [topic flags] --snapshot --count 10
  opendex api <linked-command> ... --watch --count 10

MCP:
  opendex mcp serve
  Tools: opendex_search, opendex_describe, opendex_run_read, opendex_watch,
         opendex_snapshot, opendex_state, opendex_daemon_status, opendex_trade_buy
`);
    });

  program.command("mcp")
    .description("Run the MCP server over stdio")
    .command("serve")
    .description("Serve MCP on stdin/stdout")
    .action(async () => {
      const { runMcpServer } = await import("../mcp/server.ts");
      await runMcpServer();
    });

  const daemonSocket = (options: Record<string, unknown>): string => {
    if (typeof options.socket === "string") return options.socket;
    if (process.env.OPENDEX_DAEMON_SOCKET) return process.env.OPENDEX_DAEMON_SOCKET;
    const profile = typeof options.profile === "string" ? options.profile : defaultProfileName();
    return resolve(homeDir(), "run", `daemon${profileSuffix(profile)}.sock`);
  };

  const daemon = program.command("daemon").description("Local realtime daemon");

  daemon.command("run")
    .description("Run the daemon in the foreground")
    .option("--foreground", "Run in the foreground")
    .option("--socket <path>", "Unix socket path")
    .option("--state-dir <path>", "State directory")
    .option("--profile <name>", "Configuration profile")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const { runDaemon } = await import("../daemon/run.ts");
      await runDaemon({
        socketPath: daemonSocket({ ...globals, ...options }),
        stateDir: typeof options.stateDir === "string" ? options.stateDir : undefined,
        profile: typeof options.profile === "string" ? options.profile : (typeof globals.profile === "string" ? globals.profile : undefined)
      });
    });

  daemon.command("start")
    .description("Start the daemon in the background")
    .option("--socket <path>", "Unix socket path")
    .option("--state-dir <path>", "State directory")
    .option("--profile <name>", "Configuration profile")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const socket = daemonSocket({ ...globals, ...options });
      const entry = process.argv[1]!;
      const childArgs = ["daemon", "run", "--foreground", "--socket", socket];
      if (typeof options.stateDir === "string") childArgs.push("--state-dir", options.stateDir);
      if (typeof options.profile === "string") childArgs.push("--profile", options.profile);
      const child = entry.endsWith(".ts")
        ? spawn("npx", ["tsx", entry, ...childArgs], { detached: true, stdio: "ignore", env: process.env })
        : spawn(process.execPath, [entry, ...childArgs], { detached: true, stdio: "ignore", env: process.env });
      child.unref();
      for (let attempt = 0; attempt < 50; attempt++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        try {
          const status = await daemonRequest(socket, "status");
          renderResult({ data: status, meta: {} }, outputOptions({ output: "json", pretty: true }));
          return;
        } catch {
          // keep waiting
        }
      }
      throw new CommandError({ code: "DAEMON_UNAVAILABLE", message: `daemon did not start at ${socket}` });
    });

  daemon.command("stop")
    .description("Stop the daemon")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const socket = daemonSocket({ ...globals, ...options });
      try {
        const result = await daemonRequest(socket, "shutdown");
        renderResult({ data: { running: false, ...(result as object) }, meta: {} }, outputOptions({ output: "json", pretty: true }));
      } catch {
        renderResult({ data: { running: false }, meta: {} }, outputOptions({ output: "json", pretty: true }));
      }
    });

  daemon.command("status")
    .description("Show daemon status")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const socket = daemonSocket({ ...globals, ...options });
      try {
        renderResult({ data: await daemonRequest(socket, "status"), meta: {} }, outputOptions({ output: "json", pretty: true }));
      } catch {
        renderResult({ data: { running: false, socket }, meta: {} }, outputOptions({ output: "json", pretty: true }));
      }
    });

  daemon.command("metrics")
    .description("Show daemon metrics")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      renderResult({ data: await daemonRequest(daemonSocket({ ...globals, ...options }), "metrics"), meta: {} }, outputOptions({ output: "json", pretty: true }));
    });

  daemon.command("health")
    .description("Check daemon health")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const socket = daemonSocket({ ...globals, ...options });
      try {
        const health = await daemonRequest(socket, "health");
        renderResult({ data: health, meta: {} }, outputOptions({ output: "json", pretty: true }));
      } catch (error) {
        renderResult({ data: { ok: false, running: false, error: error instanceof Error ? error.message : String(error) }, meta: {} }, outputOptions({ output: "json", pretty: true }));
        process.exitCode = 1;
      }
    });

  const subscribe = daemon.command("subscribe").description("Manage daemon-owned subscriptions");
  subscribe.command("add")
    .description("Add a persistent subscription")
    .argument("<topic>", "Topic id or literal topic")
    .option("--param <key=value>", "Topic param (repeatable)", collect, [])
    .option("--snapshot", "Bootstrap from REST")
    .option("--id <id>", "Explicit subscription id")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const topic = args[0] as string;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const socket = daemonSocket({ ...globals, ...options });
      const params: Record<string, unknown> = {};
      for (const entry of (options.param as string[] | undefined) ?? []) {
        const index = entry.indexOf("=");
        if (index <= 0) throw new CommandError({ code: "USAGE", message: `invalid --param ${entry}` });
        params[entry.slice(0, index)] = entry.slice(index + 1);
      }
      const topicDescriptor = topicByIdOrTemplate(topic);
      if (!topicDescriptor) throw new CommandError({ code: "TOPIC_UNKNOWN", message: `unknown topic ${topic}` });
      const target = watchTargetForTopic(topicDescriptor, params, { snapshot: Boolean(options.snapshot) });
      const results: unknown[] = [];
      for (const spec of target.specs) {
        results.push(await daemonRequest(socket, "subscriptions.add", {
          topic: spec.topic,
          params: spec.params,
          keyParams: spec.keyParams,
          snapshot: spec.snapshot,
          operationId: spec.operationId,
          persistent: true,
          id: typeof options.id === "string" ? options.id : undefined
        }));
      }
      renderResult({ data: results.length === 1 ? results[0] : results, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  subscribe.command("list")
    .description("List daemon subscriptions")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      renderResult({ data: await daemonRequest(daemonSocket({ ...globals, ...options }), "subscriptions.list"), meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  subscribe.command("remove")
    .description("Remove a daemon subscription")
    .argument("<id>", "Subscription id")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const id = args[0] as string;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      renderResult({ data: await daemonRequest(daemonSocket({ ...globals, ...options }), "subscriptions.remove", { id }), meta: {} }, outputOptions({ output: "json", pretty: true }));
    });

  const state = daemon.command("state").description("Daemon state");
  state.command("get")
    .description("Read current canonical state")
    .option("--sub <id>", "Subscription id")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      renderResult({ data: await daemonRequest(daemonSocket({ ...globals, ...options }), "state.get", { subscriptionId: options.sub }), meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  state.command("export")
    .description("Write current state to a file or stdout")
    .option("--sub <id>", "Subscription id")
    .option("--out <path>", "Output file")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const data = await daemonRequest(daemonSocket({ ...globals, ...options }), "state.get", { subscriptionId: options.sub });
      if (typeof options.out === "string") {
        writeFileSync(options.out, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
        renderResult({ data: { path: options.out }, meta: {} }, outputOptions({ output: "json", pretty: true }));
      } else {
        renderResult({ data, meta: {} }, outputOptions({ output: "json", pretty: true }));
      }
    });
  state.command("reset")
    .description("Remove all daemon subscriptions and state")
    .option("--socket <path>", "Unix socket path")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const socket = daemonSocket({ ...globals, ...options });
      const listed = await daemonRequest(socket, "subscriptions.list") as { subscriptions?: Array<{ id: string }> };
      for (const subscription of listed.subscriptions ?? []) {
        await daemonRequest(socket, "subscriptions.remove", { id: subscription.id });
      }
      renderResult({ data: { removed: listed.subscriptions?.length ?? 0 }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });

  daemon.command("logs").description("Daemon logs are written to stderr").action(() => {
    renderResult({ data: { available: false, reason: "foreground daemon logs to stderr" }, meta: {} }, outputOptions({ output: "json", pretty: true }));
  });
  daemon.command("install-service")
    .description("Install a launchd/systemd user service")
    .option("--socket <path>", "Unix socket path")
    .option("--state-dir <path>", "State directory")
    .option("--profile <name>", "Configuration profile")
    .option("--exec-path <path>", "Node/Bun executable")
    .option("--entry <path>", "opendex entry point")
    .option("--dry-run", "Do not write or enable the service")
    .option("--print", "Print the unit/plist and exit")
    .option("--force", "Overwrite an existing service file")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const { installService } = await import("../daemon/service.ts");
      const plan = installService({
        socketPath: daemonSocket({ ...globals, ...options }),
        stateDir: typeof options.stateDir === "string" ? options.stateDir : undefined,
        profile: typeof options.profile === "string" ? options.profile : undefined,
        execPath: typeof options.execPath === "string" ? options.execPath : undefined,
        entry: typeof options.entry === "string" ? options.entry : undefined,
        dryRun: Boolean(options.dryRun),
        print: Boolean(options.print),
        force: Boolean(options.force)
      });
      if (options.print || options.dryRun) {
        process.stdout.write(plan.content);
      } else {
        renderResult({ data: { installed: true, path: plan.path, platform: plan.platform }, meta: {} }, outputOptions({ output: "json", pretty: true }));
      }
    });
  daemon.command("uninstall-service")
    .description("Remove the launchd/systemd user service")
    .option("--socket <path>", "Unix socket path")
    .option("--dry-run", "Do not remove or disable the service")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const { uninstallService } = await import("../daemon/service.ts");
      const plan = uninstallService({
        socketPath: daemonSocket({ ...globals, ...options }),
        dryRun: Boolean(options.dryRun)
      });
      renderResult({ data: { removed: !options.dryRun, path: plan.path, platform: plan.platform }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });


  const profiles = program.command("profile").description("Manage configuration profiles");
  profiles.command("list").description("List profiles").action(() => {
    const home = homeDir();
    const file = readConfigFile(home);
    const data = Object.keys(file.profiles ?? {}).map((name) => {
      const credentials = readStoredCredentials(home, name);
      return {
        name,
        default: (file.defaultProfile ?? "default") === name,
        baseUrl: file.profiles?.[name]?.baseUrl ?? file.baseUrl ?? null,
        wsUrl: file.profiles?.[name]?.wsUrl ?? file.wsUrl ?? null,
        authenticated: Boolean(credentials.token),
        apiKey: Boolean(credentials.apiKey)
      };
    });
    renderResult({ data, meta: {} }, outputOptions({ output: "json", pretty: true }));
  });
  profiles.command("create")
    .description("Create or update a profile")
    .argument("<name>", "Profile name")
    .option("--base-url <url>", "REST base URL")
    .option("--ws-url <url>", "WebSocket URL")
    .option("--use", "Set as default profile")
    .option("--force", "Overwrite an existing profile")
    .action((...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const name = args[0] as string;
      const home = homeDir();
      const file = readConfigFile(home);
      file.profiles ??= {};
      if (file.profiles[name] && !options.force) {
        throw new CommandError({ code: "CONFLICT", message: `profile ${name} already exists; pass --force` });
      }
      const baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : globals.baseUrl;
      const wsUrl = typeof options.wsUrl === "string" ? options.wsUrl : globals.wsUrl;
      if (typeof baseUrl !== "string") {
        throw new CommandError({ code: "USAGE", message: "--base-url is required" });
      }
      file.profiles[name] = {
        ...file.profiles[name],
        baseUrl,
        ...(typeof wsUrl === "string" ? { wsUrl } : {})
      };
      if (options.use) file.defaultProfile = name;
      writeConfigFile(file, home);
      renderResult({ data: { name, baseUrl, default: file.defaultProfile === name }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  profiles.command("show")
    .description("Show one profile")
    .argument("[name]", "Profile name")
    .action((...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const name = (args[0] as string | undefined) ?? (typeof globals.profile === "string" ? globals.profile : process.env.OPENDEX_PROFILE ?? "default");
      const home = homeDir();
      const file = readConfigFile(home);
      const credentials = readStoredCredentials(home, name);
      renderResult({
        data: {
          name,
          default: (file.defaultProfile ?? "default") === name,
          baseUrl: file.profiles?.[name]?.baseUrl ?? file.baseUrl ?? null,
          wsUrl: file.profiles?.[name]?.wsUrl ?? file.wsUrl ?? null,
          authenticated: Boolean(credentials.token),
          apiKey: Boolean(credentials.apiKey)
        },
        meta: {}
      }, outputOptions({ output: "json", pretty: true }));
    });
  profiles.command("use")
    .description("Set the default profile")
    .argument("<name>", "Profile name")
    .action((name: string) => {
      const home = homeDir();
      const file = readConfigFile(home);
      if (!file.profiles?.[name]) throw new CommandError({ code: "NOT_FOUND", message: `profile ${name} does not exist` });
      file.defaultProfile = name;
      writeConfigFile(file, home);
      renderResult({ data: { defaultProfile: name }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  profiles.command("remove")
    .description("Remove a profile and its stored credentials")
    .argument("<name>", "Profile name")
    .action((name: string) => {
      const home = homeDir();
      const file = readConfigFile(home);
      if (file.profiles?.[name]) delete file.profiles[name];
      if (file.defaultProfile === name) file.defaultProfile = "default";
      writeConfigFile(file, home);
      writeStoredCredentials(home, name, { token: null, apiKey: null });
      renderResult({ data: { removed: name }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });

  const auth = program.command("auth").description("Authentication and token lifecycle");
  auth.command("status")
    .description("Show local authentication state")
    .action((...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const home = homeDir();
      const profile = typeof globals.profile === "string" ? globals.profile : process.env.OPENDEX_PROFILE ?? "default";
      const stored = readStoredCredentials(home, profile);
      const token = stored.token ?? process.env.OPENDEX_TOKEN;
      const jwt = decodeJwt(token);
      renderResult({
        data: {
          authenticated: Boolean(token),
          profile,
          userId: jwt.userId ?? null,
          expiresAt: jwt.expiresAt ?? null,
          expired: jwt.expired ?? null,
          apiKeyConfigured: Boolean(stored.apiKey ?? process.env.OPENDEX_API_KEY)
        },
        meta: {}
      }, outputOptions({ output: "json", pretty: true }));
    });
  auth.command("login")
    .description("Store a bearer token from stdin or a file")
    .option("--token-stdin", "Read the token from stdin")
    .option("--token-file <path>", "Read the token from a file")
    .option("--sign-command <command>", "Sign a Web3 challenge using an external command")
    .option("--chain <chain>", "SOL or RH", "SOL")
    .option("--address <address>", "Wallet address for challenge sign-in")
    .option("--protocol <protocol>", "solana_legacy or evm_personal_sign")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const home = homeDir();
      const profile = typeof globals.profile === "string" ? globals.profile : process.env.OPENDEX_PROFILE ?? "default";
      let token: string | undefined;
      if (typeof options.tokenFile === "string") token = readFileSync(options.tokenFile, "utf8").trim();
      else if (options.tokenStdin) token = readFileSync(0, "utf8").trim();
      else if (typeof globals.bearer === "string") token = globals.bearer;
      if (!token && typeof options.signCommand === "string") {
        const chain = options.chain === "RH" ? "RH" : "SOL";
        const address = typeof options.address === "string" ? options.address : undefined;
        if (!address) throw new CommandError({ code: "USAGE", message: "--sign-command requires --address" });
        const protocol = typeof options.protocol === "string"
          ? options.protocol
          : chain === "RH" ? "evm_personal_sign" : "solana_legacy";
        const config = loadConfig({
          profile,
          baseUrl: typeof globals.baseUrl === "string" ? globals.baseUrl : undefined,
          wsUrl: typeof globals.wsUrl === "string" ? globals.wsUrl : undefined
        });
        const { createSdk, SdkRestTransport } = await import("../sdk/sdk-client.ts");
        const sdk = createSdk(config);
        const executor = new RestExecutor(new SdkRestTransport(sdk, config.baseUrl));
        const challengeCommand = commandById("auth.challenge");
        const signinCommand = commandById("auth.signin");
        if (!challengeCommand || !signinCommand) throw new CommandError({ code: "INTERNAL", message: "auth commands missing from catalog" });
        const challengeResult = await executor.execute(challengeCommand, {
          body: { method: "web3", web3: { address, chain, signatureProtocol: protocol } }
        });
        const challenge = challengeResult.data as Record<string, unknown>;
        if (typeof challenge.message !== "string") throw new CommandError({ code: "AUTH_FAILED", message: "challenge did not contain a message" });
        const signature = await runSigner(options.signCommand, challenge.message);
        const signinResult = await executor.execute(signinCommand, {
          body: {
            method: "web3",
            web3: {
              address: challenge.address ?? address,
              chain,
              chainId: challenge.chainId,
              challengeId: challenge.challengeId ?? "",
              domain: challenge.domain,
              message: challenge.message,
              signature,
              signatureProtocol: protocol
            }
          }
        });
        const data = signinResult.data as Record<string, unknown>;
        token = typeof data.token === "string" ? data.token : undefined;
        if (!token) throw new CommandError({ code: "AUTH_FAILED", message: "sign-in response did not contain a token" });
      }
      if (!token) {
        throw new CommandError({ code: "USAGE", message: "Pass --token-stdin, --token-file, --sign-command, or --bearer" });
      }
      writeCredentials(home, profile, { token });
      renderResult({ data: { authenticated: true, profile }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  auth.command("logout")
    .description("Remove the stored bearer token")
    .action((...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const home = homeDir();
      const profile = typeof globals.profile === "string" ? globals.profile : process.env.OPENDEX_PROFILE ?? "default";
      writeCredentials(home, profile, { token: null });
      renderResult({ data: { authenticated: false, profile }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  auth.command("refresh")
    .description("Refresh the bearer token and store it")
    .action(async (...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const config = loadConfig({ profile: typeof globals.profile === "string" ? globals.profile : undefined });
      const { createSdk, SdkEventSource, SdkRestTransport } = await import("../sdk/sdk-client.ts");
      const sdk = createSdk(config);
      const ctx = {
        rest: new SdkRestTransport(sdk, config.baseUrl),
        events: new SdkEventSource(sdk, config),
        config,
        output: outputOptions({ output: "json" }),
        signal: new AbortController().signal,
        cwd: process.cwd(),
        env: process.env
      };
      const descriptor = commandById("auth.refresh");
      if (!descriptor) throw new CommandError({ code: "INTERNAL", message: "auth.refresh missing from catalog" });
      const result = await new RestExecutor(ctx.rest).execute(descriptor, {});
      const token = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>).token : undefined;
      if (typeof token !== "string" || !token) {
        throw new CommandError({ code: "AUTH_REQUIRED", message: "refresh response did not include a token" });
      }
      writeCredentials(config.home, config.profile, { token });
      renderResult({ data: { authenticated: true, profile: config.profile, expiresAt: decodeJwt(token).expiresAt ?? null }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });
  auth.command("pair")
    .description("Mobile-connect pairing (requires an existing token)")
    .action(() => {
      throw new CommandError({ code: "DAEMON_UNAVAILABLE", message: "mobile pairing is not implemented in this build; use `opendex api auth mobile-connect-init`" });
    });

  const configCommand = program.command("config").description("Configuration files");
  configCommand.command("path").description("Print the config directory").action(() => {
    const home = homeDir();
    renderResult({ data: { home, config: resolve(home, "config.json"), credentials: resolve(home, "credentials.json") }, meta: {} }, outputOptions({ output: "json", pretty: true }));
  });
  configCommand.command("show").description("Show effective non-secret configuration").action((...args: unknown[]) => {
    const commandObject = args.pop() as Command;
    const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
    const config = loadConfig({ profile: typeof globals.profile === "string" ? globals.profile : undefined });
    renderResult({ data: { profile: config.profile, baseUrl: config.baseUrl, wsUrl: config.wsUrl, tokenConfigured: Boolean(config.token), apiKeyConfigured: Boolean(config.apiKey) }, meta: {} }, outputOptions({ output: "json", pretty: true }));
  });
  configCommand.command("init")
    .description("Write a minimal config file from flags or environment")
    .option("--base-url <url>", "REST base URL")
    .option("--ws-url <url>", "WebSocket URL")
    .action((...args: unknown[]) => {
      const commandObject = args.pop() as Command;
      const options = args.pop() as Record<string, unknown>;
      const globals = commandObject.optsWithGlobals() as Record<string, unknown>;
      const home = homeDir();
      const baseUrl = typeof options.baseUrl === "string"
        ? options.baseUrl
        : typeof globals.baseUrl === "string"
          ? globals.baseUrl
          : process.env.OPENDEX_BASE_URL;
      if (!baseUrl) throw new CommandError({ code: "USAGE", message: "Pass --base-url or set OPENDEX_BASE_URL" });
      const wsUrl = typeof options.wsUrl === "string"
        ? options.wsUrl
        : typeof globals.wsUrl === "string"
          ? globals.wsUrl
          : process.env.OPENDEX_WS_URL;
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const config = {
        version: 1,
        defaultProfile: "default",
        profiles: { default: { baseUrl, ...(wsUrl ? { wsUrl } : {}) } }
      };
      const path = resolve(home, "config.json");
      writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      renderResult({ data: { path, baseUrl, wsUrl: wsUrl ?? null }, meta: {} }, outputOptions({ output: "json", pretty: true }));
    });


  program.command("completion")
    .description("Print shell completion")
    .argument("<shell>", "bash, zsh, or fish")
    .action((shell: string) => {
      const top = ["api", "ws", "daemon", "auth", "config", "commands", "schema", "instructions", "completion", "doctor", "version"];
      const groupMap = Object.fromEntries(
        catalog.groups.map((group) => [group.id, catalog.commands.filter((command) => command.group === group.id).map((command) => command.name)])
      );
      const topics = catalog.topics.map((topic) => topic.id);
      if (shell === "bash") {
        process.stdout.write(`_opendex() {
  local cur prev words
  cur="\${COMP_WORDS[COMP_CWORD]}"
  if [[ \${COMP_WORDS[1]} == "api" && -n \${COMP_WORDS[2]} ]]; then
    case "\${COMP_WORDS[2]}" in
${Object.entries(groupMap).map(([group, names]) => `      ${group}) COMPREPLY=( $(compgen -W "${names.join(" ")}" -- "$cur") ); return ;;`).join("\n")}
    esac
  fi
  if [[ \${COMP_WORDS[1]} == "ws" && \${COMP_WORDS[2]} == "subscribe" ]]; then
    COMPREPLY=( $(compgen -W "${topics.join(" ")}" -- "$cur") ); return
  fi
  COMPREPLY=( $(compgen -W "${top.join(" ")} ${catalog.groups.map((group) => group.id).join(" ")}" -- "$cur") )
}
complete -F _opendex opendex
`);
        return;
      }
      if (shell === "zsh") {
        process.stdout.write(`#compdef opendex
_opendex() {
  local -a commands
  commands=(${top.map((value) => `'${value}'`).join(" ")})
  _describe 'command' commands
}
_opendex "$@"
`);
        return;
      }
      if (shell === "fish") {
        process.stdout.write(`${top.map((value) => `complete -c opendex -f -a "${value}"`).join("\n")}\n`);
        return;
      }
      throw new CommandError({ code: "USAGE", message: "shell must be bash, zsh, or fish" });
    });

  program.configureHelp({ showGlobalOptions: true });
  return program;
}

export async function runProgram(argv = process.argv): Promise<void> {
  if (argv.includes("--example") || argv.includes("--examples")) {
    const apiIndex = argv.indexOf("api");
    if (apiIndex >= 0) {
      const group = argv[apiIndex + 1];
      const name = argv[apiIndex + 2];
      const descriptor = catalog.commands.find((command) => command.group === group && command.name === name);
      if (descriptor) {
        const { exampleRequest } = await import("../../core/examples.ts");
        renderResult({ data: await exampleRequest(descriptor), meta: {} }, outputOptions({ output: "json", pretty: true }));
        return;
      }
    }
  }
  const program = createProgram();
  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof CommandError) {
      process.stderr.write(`${JSON.stringify(error.toJSON())}\n`);
      process.exitCode = exitCodeFor(error);
      return;
    }
    if (error instanceof Error && "exitCode" in error) {
      process.exitCode = Number((error as { exitCode?: number }).exitCode ?? 1);
      return;
    }
    process.stderr.write(`${JSON.stringify({ error: { code: "INTERNAL", message: error instanceof Error ? error.message : String(error) } })}\n`);
    process.exitCode = 1;
  }
}

export { parseDuration, buildInput, outputOptions };
