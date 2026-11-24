import { commandSchema } from "./catalog.ts";
import { RestExecutor } from "./rest-executor.ts";
import { schemas } from "./schema-store.ts";
import type { CommandDescriptor, CommandInput, JsonSchema } from "./types.ts";

function sample(schema: JsonSchema | undefined, depth = 0): unknown {
  if (!schema || depth > 12) return {};
  const reference = typeof schema.$ref === "string" && schema.$ref.startsWith("#/$defs/")
    ? schemas.$defs[schema.$ref.slice("#/$defs/".length)]
    : schema;
  if (!reference) return {};
  if (reference.example !== undefined) return reference.example;
  if (Array.isArray(reference.allOf)) {
    const merged: Record<string, unknown> = {};
    for (const item of reference.allOf as JsonSchema[]) {
      const value = sample(item, depth + 1);
      if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(merged, value);
    }
    return merged;
  }
  if (Array.isArray(reference.oneOf)) {
    const candidate = (reference.oneOf as JsonSchema[]).find((item) => item.type !== "null");
    return sample(candidate, depth + 1);
  }
  if (Array.isArray(reference.anyOf)) {
    const candidate = (reference.anyOf as JsonSchema[]).find((item) => item.type !== "null");
    return sample(candidate, depth + 1);
  }
  if (Array.isArray(reference.enum)) return reference.enum[0];
  const type = Array.isArray(reference.type) ? reference.type.find((item) => item !== "null") : reference.type;
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const key of (reference.required as string[] | undefined) ?? []) {
        out[key] = sample((reference.properties as Record<string, JsonSchema> | undefined)?.[key], depth + 1);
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
      if (reference.format === "uuid") return "00000000-0000-4000-8000-000000000000";
      if (reference.format === "date-time") return "2026-01-01T00:00:00Z";
      return "string";
    default:
      return {};
  }
}

function sampleParam(command: CommandDescriptor, name: string, type: string, format?: string, enumValues?: string[]): unknown {
  if (enumValues?.length) return enumValues[0];
  if (format === "uuid") return "00000000-0000-4000-8000-000000000000";
  if (type === "integer" || type === "number") return 1;
  if (type === "boolean") return true;
  if (type === "array") return [];
  if (name === "chain") return "SOL";
  if (name === "timeframe") return "1m";
  if (name === "timeFrame") return "1H";
  if (name === "address" || name === "token" || name === "wallet" || name === "walletAddress" || name === "tokenAddress") {
    return "11111111111111111111111111111111";
  }
  return "string";
}

export function sampleInput(command: CommandDescriptor): CommandInput {
  const input: CommandInput = {};
  if (command.pathParams.length) {
    input.path = {};
    for (const parameter of command.pathParams) {
      input.path[parameter.name] = sampleParam(command, parameter.name, parameter.type, parameter.format, parameter.enum);
    }
  }
  if (command.queryParams.some((parameter) => parameter.required)) {
    input.query = {};
    for (const parameter of command.queryParams) {
      if (!parameter.required) continue;
      input.query[parameter.name] = sampleParam(command, parameter.name, parameter.type, parameter.format, parameter.enum);
    }
  }
  if (command.body?.required) {
    input.body = sample(command.body.schema);
  }
  return input;
}

export async function exampleRequest(command: CommandDescriptor): Promise<{
  command: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  body?: unknown;
  watch?: string;
}> {
  const executor = new RestExecutor({ request: async () => { throw new Error("not executed"); } }, schemas);
  const input = sampleInput(command);
  let built;
  try {
    built = executor.build(command, input);
  } catch {
    built = executor.build(command, { ...input, body: command.body ? {} : undefined });
  }
  await commandSchema(command.id);
  return {
    command: command.id,
    method: built.request.method,
    path: built.request.path,
    query: built.request.query ?? {},
    ...(built.request.body === undefined ? {} : { body: built.request.body }),
    ...(command.watchPlanId ? { watch: `opendex api ${command.group} ${command.name} ... --watch --watch-count 10` } : {})
  };
}
