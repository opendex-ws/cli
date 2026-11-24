import { appendFileSync, chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { topicByIdOrTemplate, watchPlanFor } from "./catalog.ts";
import { CommandError } from "./errors.ts";
import type {
  BoundedResult,
  CommandDescriptor,
  CommandInput,
  ExecContext,
  TopicDescriptor,
  WatchOptions
} from "./types.ts";
import type { Batch, NormalizedEvent, SubscriptionSpec } from "./ports.ts";

const CURSOR_FIELDS = new Set(["cursor", "startCursor", "endCursor", "nextCursor", "prevCursor"]);

function writeEventLog(path: string | undefined, event: Record<string, unknown>): void {
  if (!path) return;
  const file = resolve(path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

function writeWatchState(dir: string | undefined, target: WatchTarget, states: Record<string, unknown>): void {
  if (!dir) return;
  const directory = resolve(dir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = resolve(directory, "state.json");
  const temporary = `${path}.tmp`;
  const payload = {
    version: 1,
    command: target.command,
    topics: target.topics,
    states,
    updatedAt: new Date().toISOString()
  };
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}



export interface WatchTarget {
  command: string;
  planId?: string;
  specs: SubscriptionSpec[];
  topics: Array<{ id: string; topic: string }>;
}

function flattenInput(input: CommandInput): Record<string, unknown> {
  return {
    ...(input.path ?? {}),
    ...(input.query ?? {}),
    ...(input.headers ?? {}),
    ...(input.body && typeof input.body === "object" && !Array.isArray(input.body)
      ? (input.body as Record<string, unknown>)
      : {})
  };
}

function userIdFromToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as {
      sub?: string;
      userId?: string;
    };
    return payload.sub ?? payload.userId;
  } catch {
    return undefined;
  }
}

function renderTopic(topic: TopicDescriptor, values: Record<string, unknown>): string {
  let rendered = topic.template;
  for (const parameter of topic.topicParams) {
    const value = values[parameter.name];
    if (value === undefined || value === null || value === "") {
      if (parameter.required) {
        throw new CommandError({
          code: "VALIDATION",
          message: `topic ${topic.id} requires --${parameter.name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
        });
      }
      continue;
    }
    rendered = rendered.replace(`{${parameter.name}}`, encodeURIComponent(String(value)));
  }
  if (rendered.includes("{")) {
    throw new CommandError({ code: "VALIDATION", message: `unresolved topic template ${rendered}` });
  }
  return rendered;
}

function topicParams(topic: TopicDescriptor, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const allowed = new Set(Object.keys((topic.paramsSchema.properties as Record<string, unknown> | undefined) ?? {}));
  for (const [key, value] of Object.entries(values)) {
    if (allowed.has(key) && !CURSOR_FIELDS.has(key)) out[key] = value;
  }
  return out;
}

function buildSpec(
  id: string,
  topic: TopicDescriptor,
  values: Record<string, unknown>,
  snapshot: boolean
): SubscriptionSpec {
  const rendered = renderTopic(topic, values);
  for (const required of (topic.paramsSchema.required as string[] | undefined) ?? []) {
    if (values[required] === undefined || values[required] === null || values[required] === "") {
      throw new CommandError({
        code: "VALIDATION",
        message: `topic ${topic.id} requires --${required.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
      });
    }
  }
  const params = topicParams(topic, values);
  const keyParams: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (CURSOR_FIELDS.has(key)) continue;
    if (topic.topicParams.some((parameter) => parameter.name === key)) keyParams[key] = value;
  }
  return {
    id,
    topic: rendered,
    keyParams,
    params,
    snapshot: snapshot && Boolean(topic.snapshotOperationId),
    operationId: topic.snapshotOperationId ?? undefined,
    snapshotParams: params
  };
}

export function watchTargetForCommand(
  command: CommandDescriptor,
  input: CommandInput,
  ctx: ExecContext,
  options: WatchOptions = {}
): WatchTarget {
  const plan = watchPlanFor(command);
  if (!plan) {
    throw new CommandError({
      code: "NO_WATCH",
      message: `${command.id} has no linked WebSocket topics`
    });
  }
  const values = { ...flattenInput(input), ...(options.watchParams ?? {}) };
  const specs: SubscriptionSpec[] = [];
  const topics: Array<{ id: string; topic: string }> = [];
  let index = 0;
  for (const topicSpec of plan.topics) {
    const topic = topicByIdOrTemplate(topicSpec.id);
    if (!topic) continue;
    if (topicSpec.autoUser) {
      const userId = userIdFromToken(ctx.config.token) ?? (typeof values.userId === "string" ? values.userId : undefined);
      if (!userId) continue;
      const spec = buildSpec(`${topic.id}:${index++}`, topic, { ...values, userId }, options.snapshot === true);
      specs.push(spec);
      topics.push({ id: topic.id, topic: spec.topic });
      continue;
    }
    const mapped: Record<string, unknown> = { ...(topicSpec.constants ?? {}) };
    for (const [target, source] of Object.entries(topicSpec.paramsFrom)) {
      const value = values[source];
      if (value !== undefined) mapped[target] = value;
    }
    const spec = buildSpec(`${topic.id}:${index++}`, topic, mapped, options.snapshot === true);
    specs.push(spec);
    topics.push({ id: topic.id, topic: spec.topic });
  }
  if (!specs.length) {
    throw new CommandError({ code: "NO_WATCH", message: `${command.id} has no subscribable topics` });
  }
  return { command: command.id, planId: command.watchPlanId ?? undefined, specs, topics };
}

export function watchTargetForTopic(
  topic: TopicDescriptor,
  values: Record<string, unknown>,
  options: WatchOptions = {}
): WatchTarget {
  const spec = buildSpec(topic.id, topic, values, options.snapshot === true);
  return {
    command: `ws.${topic.id}`,
    specs: [spec],
    topics: [{ id: topic.id, topic: spec.topic }]
  };
}

function matchesFilters(event: NormalizedEvent, options: WatchOptions, topic: string): boolean {
  if (options.event) {
    const allowed = new Set(options.event.split(",").map((value) => value.trim()).filter(Boolean));
    if (!allowed.has(event.event ?? "")) return false;
  }
  if (options.topic) {
    const allowed = new Set(options.topic.split(",").map((value) => value.trim()).filter(Boolean));
    if (!allowed.has(topic) && !allowed.has(topic.split(":").pop() ?? "")) return false;
  }
  return true;
}

function envelope(event: NormalizedEvent, topic: string): Record<string, unknown> {
  return {
    type: "event",
    topic: event.topic ?? topic,
    event: event.event,
    data: event.data,
    meta: event.meta,
    ts: new Date().toISOString()
  };
}

function timeoutPromise(ms: number, signal?: AbortSignal): { promise: Promise<"timeout" | "abort">; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let abortHandler: (() => void) | undefined;
  const promise = new Promise<"timeout" | "abort">((resolve) => {
    if (signal?.aborted) {
      resolve("abort");
      return;
    }
    timer = setTimeout(() => resolve("timeout"), ms);
    if (signal) {
      abortHandler = () => resolve("abort");
      signal.addEventListener("abort", abortHandler, { once: true });
    }
  });
  return {
    promise,
    cancel: () => {
      if (timer) clearTimeout(timer);
      if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
    }
  };
}

export async function collect(
  ctx: ExecContext,
  target: WatchTarget,
  options: WatchOptions = {},
  limits: { maxCount?: number; maxTimeoutMs?: number } = {}
): Promise<BoundedResult> {
  const count = Math.max(1, Math.min(options.count ?? 10, limits.maxCount ?? 100));
  const timeoutMs = Math.max(250, Math.min(options.timeoutMs ?? 8000, limits.maxTimeoutMs ?? 30000));
  const stream = await ctx.events.open(target.specs, { signal: options.signal });
  const iterator = stream.batches()[Symbol.asyncIterator]();
  const timer = timeoutPromise(timeoutMs, options.signal);
  const events: Array<Record<string, unknown>> = [];
  let reason: BoundedResult["reason"] = "timeout";
  try {
    while (events.length < count) {
      const next = await Promise.race([
        iterator.next(),
        timer.promise
      ]);
      if (next === "timeout") {
        reason = "timeout";
        break;
      }
      if (next === "abort") {
        reason = "abort";
        break;
      }
      if (next.done) {
        reason = "closed";
        break;
      }
      const batch: Batch = next.value;
      for (const event of batch.events) {
        if (!matchesFilters(event, options, batch.topic)) continue;
        const item = envelope(event, batch.topic);
        events.push(item);
        writeEventLog(options.eventLog, item);
        if (events.length >= count) {
          reason = "count";
          break;
        }
      }
    }
  } finally {
    timer.cancel();
  }
  const states = stream.snapshots();
  writeWatchState(options.stateDir, target, states);
  await stream.close().catch(() => undefined);
  return {
    command: target.command,
    topics: target.topics,
    events,
    count: events.length,
    truncated: reason === "count",
    reason,
    states
  };
}

export async function takeSnapshot(
  ctx: ExecContext,
  target: WatchTarget,
  options: WatchOptions = {}
): Promise<{ command: string; topics: Array<{ id: string; topic: string }>; states: Record<string, unknown>; diagnostics: unknown }> {
  const stream = await ctx.events.open(target.specs, { signal: options.signal });
  try {
    const states = stream.snapshots();
    writeWatchState(options.stateDir, target, states);
    return {
      command: target.command,
      topics: target.topics,
      states,
      diagnostics: stream.diagnostics()
    };
  } finally {
    await stream.close().catch(() => undefined);
  }
}

export async function streamWatch(
  ctx: ExecContext,
  target: WatchTarget,
  options: WatchOptions,
  onSnapshot: (states: Record<string, unknown>) => void,
  onEvent: (event: Record<string, unknown>) => void
): Promise<BoundedResult["reason"]> {
  const count = options.count && options.count > 0 ? options.count : undefined;
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : undefined;
  const stream = await ctx.events.open(target.specs, { signal: options.signal });
  if (options.snapshot) {
    const states = stream.snapshots();
    onSnapshot(states);
    writeWatchState(options.stateDir, target, states);
  }
  const iterator = stream.batches()[Symbol.asyncIterator]();
  const timer = timeoutMs ? timeoutPromise(timeoutMs, options.signal) : undefined;
  let emitted = 0;
  let reason: BoundedResult["reason"] = "closed";
  try {
    while (true) {
      const next = timer
        ? await Promise.race([iterator.next(), timer.promise])
        : await iterator.next();
      if (next === "timeout") {
        reason = "timeout";
        break;
      }
      if (next === "abort") {
        reason = "abort";
        break;
      }
      if (next.done) {
        reason = "closed";
        break;
      }
      const batch: Batch = next.value;
      for (const event of batch.events) {
        if (!matchesFilters(event, options, batch.topic)) continue;
        const item = envelope(event, batch.topic);
        onEvent(item);
        writeEventLog(options.eventLog, item);
        emitted += 1;
        if (count && emitted >= count) {
          reason = "count";
          break;
        }
      }
      if (count && emitted >= count) break;
    }
  } finally {
    timer?.cancel();
    writeWatchState(options.stateDir, target, stream.snapshots());
    await stream.close().catch(() => undefined);
  }
  return reason;
}
