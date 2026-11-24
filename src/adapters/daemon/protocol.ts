export const DAEMON_PROTOCOL_VERSION = 1;

export interface DaemonError {
  code: string;
  message: string;
  retryable?: boolean;
  details?: unknown;
}

export interface DaemonRequest {
  v: number;
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface DaemonResponse {
  v: number;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: DaemonError;
}

export interface DaemonEvent {
  v: number;
  event: string;
  subscriptionId?: string;
  seq?: number;
  data?: unknown;
}

export type DaemonFrame = DaemonRequest | DaemonResponse | DaemonEvent;

export function isRequest(frame: DaemonFrame): frame is DaemonRequest {
  return typeof (frame as DaemonRequest).method === "string" && typeof (frame as DaemonRequest).id === "string";
}

export function isResponse(frame: DaemonFrame): frame is DaemonResponse {
  return typeof (frame as DaemonResponse).ok === "boolean" && typeof (frame as DaemonResponse).id === "string";
}

export function isEvent(frame: DaemonFrame): frame is DaemonEvent {
  return typeof (frame as DaemonEvent).event === "string";
}

export function errorFrame(id: string, code: string, message: string, details?: unknown): DaemonResponse {
  return { v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code, message, details } };
}

export function resultFrame(id: string, result: unknown): DaemonResponse {
  return { v: DAEMON_PROTOCOL_VERSION, id, ok: true, result };
}

export function eventFrame(event: string, data?: unknown, subscriptionId?: string, seq?: number): DaemonEvent {
  return { v: DAEMON_PROTOCOL_VERSION, event, ...(subscriptionId ? { subscriptionId } : {}), ...(seq ? { seq } : {}), ...(data === undefined ? {} : { data }) };
}
