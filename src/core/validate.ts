import type { JsonSchema } from "./types.ts";

export interface SchemaStore {
  $defs: Record<string, JsonSchema>;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

export function resolveSchema(schema: JsonSchema | undefined, store: SchemaStore, seen = new Set<string>()): JsonSchema {
  if (!schema || typeof schema !== "object") return {};
  const reference = schema.$ref;
  if (typeof reference === "string" && reference.startsWith("#/$defs/")) {
    const name = reference.slice("#/$defs/".length);
    if (seen.has(name)) return {};
    seen.add(name);
    return resolveSchema(store.$defs[name], store, seen);
  }
  return schema;
}

export function validateValue(
  schema: JsonSchema | undefined,
  value: unknown,
  path: string,
  store: SchemaStore,
  errors: string[],
  seen = new Set<string>()
): void {
  if (!schema) return;
  if (typeof schema.$ref === "string") {
    const reference = schema.$ref;
    if (reference.startsWith("#/$defs/")) {
      const name = reference.slice("#/$defs/".length);
      if (seen.has(name)) return;
      validateValue(store.$defs[name], value, path, store, errors, new Set([...seen, name]));
      return;
    }
    return;
  }

  if (Array.isArray(schema.allOf)) {
    for (const candidate of schema.allOf as JsonSchema[]) {
      validateValue(candidate, value, path, store, errors, seen);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const candidates = schema.anyOf as JsonSchema[];
    const okay = candidates.some((candidate) => {
      const local: string[] = [];
      validateValue(candidate, value, path, store, local, seen);
      return local.length === 0;
    });
    if (!okay) errors.push(`${path}: does not match any allowed shape`);
    return;
  }

  if (Array.isArray(schema.oneOf)) {
    const candidates = schema.oneOf as JsonSchema[];
    const matches = candidates.filter((candidate) => {
      const local: string[] = [];
      validateValue(candidate, value, path, store, local, seen);
      return local.length === 0;
    });
    if (matches.length !== 1) errors.push(`${path}: must match exactly one allowed shape`);
    return;
  }

  const type = schema.type;
  if (typeof type === "string" && !matchesType(type, value)) {
    errors.push(`${path}: expected ${type}, got ${typeOf(value)}`);
    return;
  }
  if (Array.isArray(type) && !type.some((item) => typeof item === "string" && matchesType(item, value))) {
    errors.push(`${path}: expected ${type.join(" or ")}`);
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: must be at least ${schema.minLength} characters`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => validateValue(schema.items as JsonSchema, item, `${path}[${index}]`, store, errors, seen));
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const required of (schema.required as string[] | undefined) ?? []) {
      if (!(required in object)) errors.push(`${path}.${required}: required`);
    }
    for (const [key, item] of Object.entries(object)) {
      if (properties[key]) {
        validateValue(properties[key], item, `${path}.${key}`, store, errors, seen);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: unknown property`);
      }
    }
  }
}

export function validateAgainst(schema: JsonSchema | undefined, value: unknown, store: SchemaStore, label = "$"): string[] {
  const errors: string[] = [];
  validateValue(schema, value, label, store, errors);
  return errors;
}
