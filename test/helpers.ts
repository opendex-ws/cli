import { schemas } from "../src/core/schema-store.ts";
import type { CommandDescriptor, CommandInput, JsonSchema } from "../src/core/types.ts";
import type { Batch, EventStream, IncrementalEventStream, RestRequest, RestResponse, RestTransport, SubscriptionSpec } from "../src/core/ports.ts";

function ref(schema: JsonSchema): JsonSchema {
  const reference = schema.$ref;
  if (typeof reference === "string" && reference.startsWith("#/$defs/")) {
    return schemas.$defs[reference.slice("#/$defs/".length)] ?? {};
  }
  return schema;
}

function mergeAllOf(schemasToMerge: JsonSchema[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required = new Set<string>();
  for (const raw of schemasToMerge) {
    const schema = ref(raw);
    for (const [key, value] of Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>)) {
      properties[key] = value;
    }
    for (const key of (schema.required as string[] | undefined) ?? []) required.add(key);
  }
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

export function sample(schema: JsonSchema, depth = 0): unknown {
  if (!schema || depth > 20) return {};
  const resolved = ref(schema);
  if (resolved.$ref) return sample(resolved, depth + 1);
  if (Array.isArray(resolved.allOf)) return sample(mergeAllOf(resolved.allOf as JsonSchema[]), depth + 1);
  if (Array.isArray(resolved.oneOf)) {
    const candidates = (resolved.oneOf as JsonSchema[])
      .map(ref)
      .filter((candidate) => candidate.type !== "null")
      .sort((left, right) => {
        const leftRequired = ((left.required as string[] | undefined) ?? []).length;
        const rightRequired = ((right.required as string[] | undefined) ?? []).length;
        return leftRequired - rightRequired;
      });
    return candidates.length ? sample(candidates[0]!, depth + 1) : null;
  }
  if (Array.isArray(resolved.anyOf)) {
    const candidate = (resolved.anyOf as JsonSchema[]).map(ref).find((item) => item.type !== "null") ?? { type: "null" };
    return sample(candidate, depth + 1);
  }
  if (Array.isArray(resolved.enum)) return resolved.enum[0];
  const type = Array.isArray(resolved.type) ? resolved.type.find((item) => item !== "null") : resolved.type;
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      const properties = (resolved.properties ?? {}) as Record<string, JsonSchema>;
      for (const key of (resolved.required as string[] | undefined) ?? []) {
        out[key] = sample(properties[key] ?? {}, depth + 1);
      }
      return out;
    }
    case "array":
      return [];
    case "integer":
    case "number":
      return 1;
    case "boolean":
      return true;
    case "null":
      return null;
    case "string":
      if (resolved.format === "uuid") return "00000000-0000-4000-8000-000000000000";
      if (resolved.format === "date-time") return "2026-01-01T00:00:00Z";
      return "x";
    default:
      return {};
  }
}

export function sampleInput(command: CommandDescriptor): CommandInput {
  const input: CommandInput = {};
  if (command.pathParams.length) {
    input.path = {};
    for (const parameter of command.pathParams) {
      input.path[parameter.name] = parameter.format === "uuid"
        ? "00000000-0000-4000-8000-000000000000"
        : parameter.type === "integer"
          ? "1"
          : "x";
    }
  }
  if (command.queryParams.some((parameter) => parameter.required)) {
    input.query = {};
    for (const parameter of command.queryParams) {
      if (!parameter.required) continue;
      input.query[parameter.name] =
        parameter.enum?.[0] ??
        (parameter.type === "integer" || parameter.type === "number"
          ? parameter.format === "int64"
            ? "1"
            : 1
          : parameter.type === "boolean"
            ? true
            : parameter.type === "array"
              ? []
              : parameter.type === "object"
                ? {}
                : "x");
    }
  }
  if (command.headerParams.some((parameter) => parameter.required && parameter.name.toLowerCase() !== "idempotency-key")) {
    input.headers = {};
    for (const parameter of command.headerParams) {
      if (!parameter.required || parameter.name.toLowerCase() === "idempotency-key") continue;
      input.headers[parameter.name] = "x";
    }
  }
  if (command.body?.required) {
    input.body = sample(command.body.schema);
  }
  return input;
}

export class FakeRestTransport implements RestTransport {
  readonly calls: RestRequest[] = [];
  constructor(private readonly responder: (request: RestRequest, call: number) => RestResponse | Promise<RestResponse>) {}

  async request(request: RestRequest): Promise<RestResponse> {
    this.calls.push(request);
    return this.responder(request, this.calls.length);
  }
}

export function jsonResponse(body: unknown, status = 200): RestResponse {
  return { status, headers: {}, body };
}

export class HangingEventStream implements EventStream {
  snapshots(): Record<string, unknown> {
    return {};
  }
  diagnostics(): unknown {
    return {};
  }
  async *batches(): AsyncIterable<Batch> {
    await new Promise(() => undefined);
  }
  async close(): Promise<void> {
    // no-op
  }
}

export class FakeEventStream implements IncrementalEventStream {
  private readonly queue: Batch[];
  readonly added: SubscriptionSpec[] = [];
  readonly removed: string[] = [];
  private closed = false;
  constructor(batches: Batch[], private readonly states: Record<string, unknown> = {}) {
    this.queue = [...batches];
  }
  snapshots(): Record<string, unknown> {
    return this.states;
  }
  diagnostics(): unknown {
    return {};
  }
  async *batches(): AsyncIterable<Batch> {
    while (!this.closed && this.queue.length) yield this.queue.shift()!;
  }
  async add(spec: SubscriptionSpec): Promise<void> {
    this.added.push(spec);
  }
  async remove(id: string): Promise<void> {
    this.removed.push(id);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}
