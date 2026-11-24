import { randomUUID } from "node:crypto";
import type { SchemaStore } from "./schema-store.ts";
import { CommandError, mapStatus } from "./errors.ts";
import type { CommandDescriptor, CommandInput, CommandResult } from "./types.ts";
import type { RestRequest, RestResponse, RestTransport } from "./ports.ts";
import { validateAgainst } from "./validate.ts";

export interface ExecuteOptions {
  dryRun?: boolean;
  all?: boolean;
  maxItems?: number;
  each?: boolean;
  retries?: number;
  retryUnsafe?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  includeHeaders?: boolean;
}

interface BuiltRequest {
  request: RestRequest;
  idempotencyKey?: string;
}

function getPath(root: unknown, path: string): unknown {
  let current = root;
  for (const segment of path.replace(/^\$\.?/, "").split(".").filter(Boolean)) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.replace(/^\$\.?/, "").split(".").filter(Boolean);
  if (!segments.length) return;
  let current: Record<string, unknown> = root;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      current[segment] = {};
    }
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]!] = value;
}

function parseRetryAfter(headers: Record<string, string>): number | undefined {
  const value = headers["retry-after"];
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CommandError({ code: "NETWORK", message: "request aborted" }));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new CommandError({ code: "NETWORK", message: "request aborted" }));
    }, { once: true });
  });
}

function requiredMissing(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

export class RestExecutor {
  private store: SchemaStore | undefined;

  constructor(private readonly transport: RestTransport, store?: SchemaStore) {
    this.store = store;
  }

  build(command: CommandDescriptor, input: CommandInput, options: ExecuteOptions = {}): BuiltRequest {
    if (!this.store) throw new CommandError({ code: "INTERNAL", message: "schema store is not loaded" });
    const schema = this.store.commands[command.id]?.input;
    const errors = validateAgainst(schema, input, this.store, "$");
    if (errors.length) {
      throw new CommandError({
        code: "VALIDATION",
        message: `Invalid input for ${command.id}`,
        details: errors
      });
    }

    let path = command.path;
    for (const parameter of command.pathParams) {
      const value = input.path?.[parameter.name];
      if (requiredMissing(value)) {
        throw new CommandError({
          code: "VALIDATION",
          message: `${command.id}: missing path param ${parameter.name}`
        });
      }
      path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(value)));
    }

    const query: Record<string, unknown> = {};
    for (const parameter of command.queryParams) {
      const value = input.query?.[parameter.name];
      if (requiredMissing(value)) {
        if (parameter.required) {
          throw new CommandError({
            code: "VALIDATION",
            message: `${command.id}: missing required query param --${parameter.name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
          });
        }
        continue;
      }
      query[parameter.name] = value;
    }

    const headers: Record<string, string> = {};
    for (const parameter of command.headerParams) {
      const value = input.headers?.[parameter.name];
      if (requiredMissing(value)) continue;
      headers[parameter.name] = String(value);
    }
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      if (value === undefined || value === null) continue;
      if (!(name in headers)) headers[name] = String(value);
    }

    let idempotencyKey: string | undefined;
    if (command.idempotency) {
      const existingKey = Object.keys(input.headers ?? {}).find(
        (key) => key.toLowerCase() === command.idempotency!.name.toLowerCase()
      );
      const existing = existingKey ? input.headers?.[existingKey] : undefined;
      if (existing !== undefined && existing !== null && existing !== "") {
        idempotencyKey = String(existing);
      } else {
        idempotencyKey = randomUUID();
      }
      headers[command.idempotency.name] = idempotencyKey;
    }

    const body = command.body ? input.body : undefined;
    if (command.body?.required && body === undefined) {
      throw new CommandError({
        code: "VALIDATION",
        message: `${command.id}: missing request body (use --body or --set)`
      });
    }

    return {
      request: {
        method: command.method,
        path,
        query,
        headers,
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 60_000
      },
      idempotencyKey
    };
  }

  async execute(command: CommandDescriptor, input: CommandInput, options: ExecuteOptions = {}): Promise<CommandResult> {
    if (!this.store) {
      this.store = (await import("./schema-store.ts")).schemas;
    }
    const built = this.build(command, input, options);
    if (options.dryRun) {
      return {
        data: null,
        meta: {
          dryRun: true,
          idempotencyKey: built.idempotencyKey,
          request: {
            method: built.request.method,
            path: built.request.path,
            query: built.request.query,
            headers: built.request.headers,
            body: built.request.body
          }
        }
      };
    }

    if (!options.all) {
      const response = await this.executePage(command, built.request, options);
      return {
        data: response.status === 304 ? { notModified: true } : response.body ?? null,
        meta: {
          status: response.status,
          ...(options.includeHeaders ? { headers: response.headers } : {}),
          idempotencyKey: built.idempotencyKey
        }
      };
    }

    const pagination = command.pagination;
    if (!pagination) {
      throw new CommandError({
        code: "NOT_PAGINATED",
        message: `${command.id} does not support --all`
      });
    }

    const maxItems = options.maxItems ?? 1000;
    const limit = maxItems === 0 ? Number.POSITIVE_INFINITY : maxItems;
    let request = built.request;
    let pages = 0;
    let items: unknown[] = [];
    let firstEnvelope: unknown = undefined;
    let capped = false;
    const seenCursors = new Set<string>();

    while (true) {
      const response = await this.executePage(command, request, options);
      pages += 1;
      if (response.status === 304) break;
      const body = response.body;
      if (pages === 1) firstEnvelope = body;
      const pageItems = getPath(body, pagination.resultsPath);
      if (Array.isArray(pageItems)) {
        items = items.concat(pageItems);
      }
      const nextCursor = getPath(body, pagination.nextCursorPath);
      if (items.length >= limit) {
        if (pageItems && items.length > limit) items = items.slice(0, limit);
        capped = Number.isFinite(limit);
        break;
      }
      if (typeof nextCursor !== "string" || nextCursor.length === 0) break;
      if (seenCursors.has(nextCursor)) {
        throw new CommandError({ code: "PAGINATION_LOOP", message: `${command.id}: repeated cursor` });
      }
      seenCursors.add(nextCursor);
      if (pages >= 1000) {
        capped = true;
        break;
      }
      if (pagination.cursorIn === "query") {
        request = {
          ...request,
          query: { ...(request.query ?? {}), [pagination.cursorParam]: nextCursor }
        };
      } else {
        const bodyObject = request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? { ...(request.body as Record<string, unknown>) }
          : {};
        bodyObject[pagination.cursorParam] = nextCursor;
        request = { ...request, body: bodyObject };
      }
    }

    const meta = {
      status: 200,
      idempotencyKey: built.idempotencyKey,
      pagination: { pages, items: items.length, capped }
    };

    if (options.each) {
      return { data: items, meta };
    }

    const envelope =
      firstEnvelope && typeof firstEnvelope === "object" && !Array.isArray(firstEnvelope)
        ? { ...(firstEnvelope as Record<string, unknown>) }
        : {};
    setPath(envelope, pagination.resultsPath, items);
    setPath(envelope, pagination.nextCursorPath, null);
    return { data: envelope, meta };
  }


  async *iterateItems(command: CommandDescriptor, input: CommandInput, options: ExecuteOptions = {}): AsyncGenerator<unknown> {
    const pagination = command.pagination;
    if (!pagination) {
      throw new CommandError({ code: "NOT_PAGINATED", message: `${command.id} does not support --all` });
    }
    if (!this.store) this.store = (await import("./schema-store.ts")).schemas;
    const built = this.build(command, input, options);
    let request = built.request;
    const maxItems = options.maxItems ?? 1000;
    const limit = maxItems === 0 ? Number.POSITIVE_INFINITY : maxItems;
    const seenCursors = new Set<string>();
    let emitted = 0;
    let pages = 0;
    while (true) {
      const response = await this.executePage(command, request, options);
      pages += 1;
      if (response.status === 304) return;
      const pageItems = getPath(response.body, pagination.resultsPath);
      if (Array.isArray(pageItems)) {
        for (const item of pageItems) {
          if (emitted >= limit) return;
          yield item;
          emitted += 1;
        }
      }
      if (emitted >= limit || pages >= 1000) return;
      const nextCursor = getPath(response.body, pagination.nextCursorPath);
      if (typeof nextCursor !== "string" || !nextCursor) return;
      if (seenCursors.has(nextCursor)) {
        throw new CommandError({ code: "PAGINATION_LOOP", message: `${command.id}: repeated cursor` });
      }
      seenCursors.add(nextCursor);
      if (pagination.cursorIn === "query") {
        request = { ...request, query: { ...(request.query ?? {}), [pagination.cursorParam]: nextCursor } };
      } else {
        const bodyObject = request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? { ...(request.body as Record<string, unknown>) }
          : {};
        bodyObject[pagination.cursorParam] = nextCursor;
        request = { ...request, body: bodyObject };
      }
    }
  }

  private async executePage(command: CommandDescriptor, request: RestRequest, options: ExecuteOptions): Promise<RestResponse> {
    const retries = options.retries ?? 2;
    const safe = request.method === "GET" || request.method === "HEAD" || Boolean(request.headers?.["Idempotency-Key"]) || Boolean(request.headers?.["idempotency-key"]);
    const canRetry = safe || Boolean(options.retryUnsafe);
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await this.transport.request({ ...request, maxRetries: 0 });
        if (response.status >= 200 && response.status < 300) return response;
        if (response.status === 304) return response;
        const error = mapStatus(response.status, response.body, response.headers);
        if (!isRetryableStatus(response.status) || !canRetry || attempt === retries) throw error;
        lastError = error;
        const retryAfter = parseRetryAfter(response.headers);
        const delay = retryAfter ?? Math.min(30_000, 500 * 2 ** attempt);
        await sleep(delay, request.signal);
      } catch (error) {
        if (error instanceof CommandError && !isRetryableStatus(error.status ?? 0) && error.code !== "NETWORK") throw error;
        lastError = error;
        if (!canRetry || attempt === retries) {
          if (error instanceof CommandError) throw error;
          throw new CommandError({
            code: "NETWORK",
            message: error instanceof Error ? error.message : "network request failed",
            retryable: true,
            details: error
          });
        }
        await sleep(Math.min(30_000, 500 * 2 ** attempt), request.signal);
      }
    }
    if (lastError instanceof CommandError) throw lastError;
    throw new CommandError({ code: "NETWORK", message: "request failed", details: lastError });
  }
}
