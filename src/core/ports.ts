export interface RestRequest {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface RestResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  text?: string;
  raw?: Response;
}

export interface RestTransport {
  request(request: RestRequest): Promise<RestResponse>;
}

export interface SubscriptionSpec {
  id: string;
  topic: string;
  keyParams?: Record<string, unknown>;
  params?: Record<string, unknown>;
  snapshot: boolean;
  operationId?: string;
  snapshotParams?: Record<string, unknown>;
  persistent?: boolean;
}

export interface NormalizedEvent {
  topic?: string;
  event?: string;
  data?: unknown;
  meta?: unknown;
  raw?: unknown;
}

export interface Batch {
  id: string;
  subscriptionId: string;
  topic: string;
  events: NormalizedEvent[];
  state?: unknown;
  subId?: string;
}

export interface EventStream {
  snapshots(): Record<string, unknown>;
  batches(): AsyncIterable<Batch>;
  diagnostics(): unknown;
  close(): Promise<void>;
}

export interface IncrementalEventStream extends EventStream {
  add(spec: SubscriptionSpec): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface EventSource {
  open(specs: SubscriptionSpec[], options?: { signal?: AbortSignal }): Promise<EventStream>;
}

export function isIncrementalEventStream(stream: EventStream): stream is IncrementalEventStream {
  const candidate = stream as IncrementalEventStream;
  return typeof candidate.add === "function" && typeof candidate.remove === "function";
}
