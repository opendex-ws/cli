export type Risk = "read" | "write" | "destructive";
export type AuthMode = "none" | "optional" | "required";

export interface ParamDescriptor {
  name: string;
  flag: string;
  in: "path" | "query" | "header";
  type: string;
  format?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  required: boolean;
  description?: string;
  itemsType?: string;
}

export interface BodyFieldDescriptor {
  name: string;
  type: string;
  format?: string;
  enum?: string[];
  required: boolean;
  description?: string;
}

export interface BodyDescriptor {
  required: boolean;
  contentType: string;
  schema: JsonSchema;
  kind: string;
  fields: BodyFieldDescriptor[];
}

export interface PaginationDescriptor {
  cursorParam: string;
  cursorIn: "query" | "body";
  nextCursorPath: string;
  prevCursorPath: string | null;
  resultsPath: string;
}

export interface IdempotencyDescriptor {
  in: "header";
  name: string;
  required: boolean;
}

export interface CommandDescriptor {
  id: string;
  group: string;
  name: string;
  aliases: string[];
  operationId: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  auth: AuthMode;
  risk: Risk;
  idempotency: IdempotencyDescriptor | null;
  pathParams: ParamDescriptor[];
  queryParams: ParamDescriptor[];
  headerParams: ParamDescriptor[];
  body: BodyDescriptor | null;
  response: {
    schema: JsonSchema;
    contentTypes: string[];
    binary: boolean;
    statusCodes: number[];
  };
  pagination: PaginationDescriptor | null;
  topics: string[];
  events: string[];
  watchPlanId: string | null;
}

export interface TopicParamDescriptor {
  name: string;
  required: boolean;
  type: JsonSchema;
  description?: string;
}

export interface TopicDescriptor {
  id: string;
  template: string;
  authRequired: boolean;
  paramsRequired: boolean;
  paramsAllowed: boolean;
  topicParams: TopicParamDescriptor[];
  paramsSchema: JsonSchema;
  receives: string[];
  autoSubscribedBy: string | null;
  ruleId: string | null;
  snapshotOperationId: string | null;
}

export interface EventDescriptor {
  name: string;
  dataSchemaRef: string | null;
}

export interface WatchTopicSpec {
  id: string;
  paramsFrom: Record<string, string>;
  constants?: Record<string, unknown>;
  snapshot: boolean;
  autoUser: boolean;
}

export interface WatchPlan {
  operationId: string;
  topics: WatchTopicSpec[];
  requiredWatchParams?: string[];
  defaultCount: number;
  maxCount: number;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
}

export interface Catalog {
  version: number;
  generatedBy: string;
  source: Record<string, string>;
  hashes: Record<string, string>;
  groups: Array<{ id: string; title: string; aliases: string[] }>;
  commands: CommandDescriptor[];
  topics: TopicDescriptor[];
  events: EventDescriptor[];
  watchPlans: Record<string, WatchPlan>;
}

export type JsonSchema = Record<string, unknown>;

export interface CommandInput {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  body?: unknown;
}

export interface CommandMeta {
  dryRun?: boolean;
  status?: number;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  request?: unknown;
  pagination?: { pages: number; items: number; capped: boolean };
  watch?: { command: string; topics: Array<{ id: string; topic: string }> };
}

export interface CommandResult<T = unknown> {
  data: T;
  meta: CommandMeta;
  warnings?: string[];
}

export interface CliConfig {
  baseUrl: string;
  wsUrl: string;
  token?: string;
  apiKey?: string;
  profile: string;
  home: string;
}

export interface OutputOptions {
  format: "json" | "jsonl" | "table" | "raw";
  outputFile?: string;
  fields?: string[];
  each: boolean;
  pretty: boolean;
  includeMeta: boolean;
  quiet: boolean;
}

export interface ExecContext {
  rest: import("./ports.ts").RestTransport;
  events: import("./ports.ts").EventSource;
  config: CliConfig;
  output: OutputOptions;
  signal: AbortSignal;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface WatchOptions {
  count?: number;
  timeoutMs?: number;
  event?: string;
  topic?: string;
  snapshot?: boolean;
  stateDir?: string;
  eventLog?: string;
  watchParams?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface BoundedResult {
  command: string;
  topics: Array<{ id: string; topic: string }>;
  events: unknown[];
  count: number;
  truncated: boolean;
  reason: "count" | "timeout" | "abort" | "closed";
  states: Record<string, unknown>;
}

export function isCommandDescriptor(value: unknown): value is CommandDescriptor {
  return Boolean(value && typeof value === "object" && typeof (value as CommandDescriptor).id === "string");
}
