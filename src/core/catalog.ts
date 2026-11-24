import catalogJson from "../generated/catalog.json" with { type: "json" };
import type { Catalog, CommandDescriptor, JsonSchema, TopicDescriptor, WatchPlan } from "./types.ts";

export const catalog = catalogJson as unknown as Catalog;
const byId = new Map<string, CommandDescriptor>();
const byOperationId = new Map<string, CommandDescriptor>();
for (const command of catalog.commands) {
  byId.set(command.id, command);
  byOperationId.set(command.operationId, command);
  for (const alias of command.aliases) byId.set(alias, command);
}

const topicById = new Map<string, TopicDescriptor>();
const topicByTemplate = new Map<string, TopicDescriptor>();
for (const topic of catalog.topics) {
  topicById.set(topic.id, topic);
  topicByTemplate.set(topic.template, topic);
}

export function commandById(id: string): CommandDescriptor | undefined {
  return byId.get(id);
}

export function commandByOperationId(id: string): CommandDescriptor | undefined {
  return byOperationId.get(id);
}

export function commandsInGroup(group: string): CommandDescriptor[] {
  return catalog.commands.filter((command) => command.group === group);
}

export function topicByIdOrTemplate(idOrTemplate: string): TopicDescriptor | undefined {
  return topicById.get(idOrTemplate) ?? topicByTemplate.get(idOrTemplate);
}

export function watchPlanFor(command: CommandDescriptor | string): WatchPlan | undefined {
  const id = typeof command === "string" ? command : command.watchPlanId;
  if (!id) return undefined;
  return catalog.watchPlans[id];
}

export async function commandSchema(id: string): Promise<{ input: JsonSchema; output: JsonSchema } | undefined> {
  const { schemas } = await import("./schema-store.ts");
  return schemas.commands[id];
}

export async function topicSchema(id: string): Promise<JsonSchema | undefined> {
  const { schemas } = await import("./schema-store.ts");
  return schemas.topics[id];
}

export async function schemaWithDefs(schema: JsonSchema | undefined): Promise<JsonSchema | undefined> {
  if (!schema) return undefined;
  const { schemas } = await import("./schema-store.ts");
  const defs: Record<string, JsonSchema> = {};
  const seen = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (typeof object.$ref === "string" && object.$ref.startsWith("#/$defs/")) {
      const name = object.$ref.slice("#/$defs/".length);
      if (!seen.has(name)) {
        seen.add(name);
        const def = schemas.$defs[name];
        if (def) {
          defs[name] = def;
          walk(def);
        }
      }
    }
    for (const item of Object.values(object)) walk(item);
  };
  walk(schema);
  return { ...schema, $defs: defs };
}

export function allGroups(): Catalog["groups"] {
  return catalog.groups;
}

export function allTopics(): TopicDescriptor[] {
  return catalog.topics;
}

export function allEvents(): Catalog["events"] {
  return catalog.events;
}

export function searchCatalog(query: string, limit = 20): Array<{
  id: string;
  kind: "command" | "topic";
  path: string;
  summary: string;
  risk?: string;
  auth?: string;
}> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const scored: Array<{ score: number; item: ReturnType<typeof searchCatalog>[number] }> = [];
  for (const command of catalog.commands) {
    const haystack = `${command.id} ${command.operationId} ${command.summary} ${command.description}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    const score =
      command.id === needle ? 0 :
      command.id.startsWith(needle) ? 1 :
      command.name === needle ? 2 :
      command.operationId === needle ? 3 :
      haystack.indexOf(needle) < 40 ? 4 : 5;
    scored.push({
      score,
      item: {
        id: command.id,
        kind: "command",
        path: `opendex api ${command.group} ${command.name}`,
        summary: command.summary,
        risk: command.risk,
        auth: command.auth
      }
    });
  }
  for (const topic of catalog.topics) {
    const haystack = `${topic.id} ${topic.template} ${topic.receives.join(" ")}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    scored.push({
      score: topic.id === needle ? 0 : 3,
      item: {
        id: topic.id,
        kind: "topic",
        path: `opendex ws subscribe ${topic.id}`,
        summary: topic.template,
        auth: topic.authRequired ? "required" : "none"
      }
    });
  }
  return scored
    .sort((left, right) => left.score - right.score || left.item.id.localeCompare(right.item.id))
    .slice(0, Math.max(1, Math.min(limit, 50)))
    .map((entry) => entry.item);
}
