import { writeFileSync } from "node:fs";
import type { CommandResult, OutputOptions } from "../../core/types.ts";

function getPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".").filter(Boolean)) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function projectFields(value: unknown, fields: string[] | undefined): unknown {
  if (!fields || fields.length === 0) return value;
  if (Array.isArray(value)) return value.map((item) => projectFields(item, fields));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const projected = getPath(value, field);
    if (projected !== undefined) {
      const parts = field.split(".");
      let cursor = out;
      for (const part of parts.slice(0, -1)) {
        cursor[part] ??= {};
        cursor = cursor[part] as Record<string, unknown>;
      }
      cursor[parts[parts.length - 1]!] = projected;
    }
  }
  return out;
}

function writeJson(value: unknown, pretty: boolean): void {
  process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : 0)}\n`);
}

function renderTable(value: unknown, fields: string[] | undefined): void {
  const rows = Array.isArray(value) ? value : [value];
  if (!rows.length) {
    process.stdout.write("\n");
    return;
  }
  const objects = rows.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row));
  if (!objects.length) {
    writeJson(value, true);
    return;
  }
  const columns = fields && fields.length
    ? fields
    : Object.keys(objects[0]!).slice(0, 8);
  const widths = columns.map((column) =>
    Math.min(48, Math.max(column.length, ...objects.map((row) => String(getPath(row, column) ?? "").length)))
  );
  const line = (values: string[]) => values.map((value, index) => value.slice(0, widths[index]).padEnd(widths[index]!)).join("  ");
  process.stdout.write(`${line(columns)}\n`);
  process.stdout.write(`${line(widths.map((width) => "-".repeat(width)))}\n`);
  for (const row of objects) {
    process.stdout.write(`${line(columns.map((column) => String(getPath(row, column) ?? "")))}\n`);
  }
}

export function renderResult(result: CommandResult, options: OutputOptions): void {
  if (result.meta.dryRun) {
    if (!options.quiet) writeJson({ dryRun: true, ...result.meta }, options.pretty);
    return;
  }
  if (options.outputFile && (result.data instanceof Uint8Array || Buffer.isBuffer(result.data))) {
    writeFileSync(options.outputFile, result.data);
    if (!options.quiet) {
      writeJson({ path: options.outputFile, bytes: result.data.byteLength }, options.pretty);
    }
    return;
  }
  if (options.outputFile && typeof result.data === "string" && options.format === "raw") {
    writeFileSync(options.outputFile, result.data);
    if (!options.quiet) writeJson({ path: options.outputFile, bytes: Buffer.byteLength(result.data) }, options.pretty);
    return;
  }
  if (options.quiet) return;

  const value = projectFields(result.data, options.fields);
  if (options.includeMeta) {
    writeJson({ data: value, meta: result.meta }, options.pretty);
    return;
  }
  if (options.each && Array.isArray(value)) {
    for (const item of value) writeJson(item, false);
    return;
  }
  switch (options.format) {
    case "jsonl":
      if (Array.isArray(value)) for (const item of value) writeJson(item, false);
      else writeJson(value, false);
      return;
    case "table":
      renderTable(value, options.fields);
      return;
    case "raw":
      process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
      return;
    default:
      writeJson(value, options.pretty);
  }
}

export function renderEvent(event: unknown, options: OutputOptions): void {
  const value = projectFields(event, options.fields);
  process.stdout.write(`${JSON.stringify(value, null, options.pretty ? 2 : 0)}\n`);
}
