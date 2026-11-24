import schemasJson from "../generated/schemas.json" with { type: "json" };
import type { JsonSchema } from "./types.ts";

export interface SchemaStore {
  version: number;
  $defs: Record<string, JsonSchema>;
  commands: Record<string, { input: JsonSchema; output: JsonSchema }>;
  topics: Record<string, JsonSchema>;
}

export const schemas = schemasJson as unknown as SchemaStore;
