#!/usr/bin/env node
/**
 * Generate the OpenDex CLI/MCP catalog from the sdk-gen IR.
 *
 * Inputs are treated as frozen:
 *   ../sdk-gen/openapi.yml
 *   ../sdk-gen/ir/openapi.ir.yml
 *   ../sdk-gen/ir/rest-operations.json
 *   ../sdk-gen/ir/realtime-types.ir.json
 *   ../sdk-gen/ir/ws-operation-links.json
 *   ../sdk-gen/ir/live-rules.json
 *
 * Outputs:
 *   src/generated/catalog.json
 *   src/generated/schemas.json
 *   src/generated/version.ts
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = resolve(HERE, "..");
const SDK_GEN = resolve(CLI_ROOT, "..");
const OUT_DIR = resolve(CLI_ROOT, "src", "generated");
const CHECK = process.argv.includes("--check");

const read = (relative) => readFileSync(resolve(SDK_GEN, relative), "utf8");
const readJson = (relative) => JSON.parse(read(relative));

const spec = parseYaml(read("ir/openapi.ir.yml"));
const realtime = readJson("ir/realtime-types.ir.json");
const links = readJson("ir/ws-operation-links.json");
const rules = readJson("ir/live-rules.json");
const restOperations = readJson("ir/rest-operations.json");

const OVERRIDES = {
  version: 1,
  groups: {
    "Trader Analytics v2": { slug: "traders", aliases: ["trader-analytics"] },
    "Custom signals v2": { slug: "signals" },
    "Venue funding v2": { slug: "venue" }
  },
  commands: {
    all: { name: "collections" },
    by_category: { name: "collections-by-category" },
    browse: { name: "lists" },
    detail: { name: "lists-get" },
    get_feed: { name: "lists-feed" },
    saved: { name: "lists-saved" },
    subscribe: { name: "lists-subscribe" },
    publish: { name: "lists-publish" },
    avatar: { name: "get" },
    venue_funding_operation: { name: "operation-get" },
    venue_funding_machine: { name: "state" },
    trade_create_buy: { name: "buy", risk: "destructive" },
    trade_create_sell: { name: "sell", risk: "destructive" },
    trade_cancel: { name: "cancel", risk: "destructive" },
    trade_list_active: { name: "active" },
    trade_list_completed: { name: "completed" },
    trade_get_presets: { name: "presets" },
    trade_get_fee_estimate: { name: "fee-estimate" },
    trade_get_token_active: { name: "token-active" },
    trade_list_token_completed: { name: "token-completed" },
    trade_update_pending_buy_trigger: { name: "pending-buy-trigger", risk: "destructive" },
    trade_update_settings: { name: "settings-update", risk: "destructive" },
    trade_add_target: { name: "target-add", risk: "destructive" },
    trade_remove_target: { name: "target-remove", risk: "destructive" },
    trade_update_target: { name: "target-update", risk: "destructive" },
    user_get_profile: { name: "profile" },
    user_get_settings: { name: "settings" },
    user_update_settings: { name: "settings-update", risk: "destructive" },
    user_get_wallets: { name: "wallets" },
    user_get_stats: { name: "stats" },
    user_get_pnl: { name: "pnl" },
    user_get_favourites: { name: "favourites" },
    user_add_favourite: { name: "favourite-add", risk: "write" },
    user_remove_favourite: { name: "favourite-remove", risk: "destructive" },
    user_follow: { name: "follow", risk: "write" },
    user_unfollow: { name: "unfollow", risk: "destructive" },
    user_set_username: { name: "username-set", risk: "write" },
    user_upload_profile_picture: { name: "picture-upload", risk: "write" },
    user_wallet_sell: { name: "wallet-sell", risk: "destructive" }
  },
  watchExtra: {
    bots_get: ["bots_stats", "bots_logs"]
  },
  watchAliases: {
    botId: ["id", "botId"],
    wallet: ["walletAddress", "wallet"],
    token: ["tokenAddress", "token"],
    callerId: ["callerId", "id"],
    integrationId: ["integrationId"],
    id: ["id", "listId", "walletId"],
    filterId: ["filterId"],
    chatId: ["chatId"]
  },
  watchOverrides: {
    token_multi: {
      topics: [{ id: "token_price", paramsFrom: { chain: "watchChain", address: "watchAddress" } }],
      requiredWatchParams: ["watchChain", "watchAddress"]
    },
    get_integration_caller_feed: {
      topics: [{ id: "watchlist_integrations_id_caller", paramsFrom: { integrationId: "watchIntegrationId", callerId: "callerId" } }],
      requiredWatchParams: ["watchIntegrationId"]
    }
  },
  watchConst: {
    scanner_trenches_graduated: { scanner_trenches: { phase: "graduated" } },
    scanner_trenches_graduating: { scanner_trenches: { phase: "graduating" } },
    scanner_trenches_new: { scanner_trenches: { phase: "new" } },
    token_candles: { token_candle: { mode: "price" } },
    pages_memepool: { scanner_trenches: { phase: "new" } }
  },
  readOperations: [
    "scanner_tokens",
    "scanner_new_tokens",
    "scanner_top_gainers_tokens",
    "scanner_top_volume_tokens",
    "scanner_trending_tokens",
    "scanner_tokens_by_timeframe",
    "scanner_trenches_graduated",
    "scanner_trenches_graduating",
    "scanner_trenches_new",
    "pages_bots",
    "pages_memepool",
    "pages_scanner",
    "pages_search",
    "pages_terminal",
    "pages_trading",
    "pages_user",
    "pages_wallet",
    "pages_watchlist",
    "polymarket_funding_quote",
    "polymarket_withdrawal_quote",
    "hyperliquid_withdraw_quote",
    "trade_quote"
  ],
  destructive: [
    "referral_withdraw",
    "referral_cashback",
    "referral_create_withdrawal",
    "referral_set_referrer",
    "bots_delete",
    "bots_create",
    "bots_update",
    "bots_status",
    "managed_transfer",
    "call_managed_wallet_contract",
    "prepare_wallet_withdrawal",
    "confirm_wallet_withdrawal",
    "user_wallet_sell",
    "user_remove_favourite",
    "user_unfollow",
    "user_update_settings",
    "user_set_username",
    "user_upload_profile_picture",
    "polymarket_activate",
    "polymarket_place_order",
    "polymarket_cancel_order",
    "polymarket_convert_positions",
    "polymarket_merge_positions",
    "polymarket_redeem_positions",
    "polymarket_split_position",
    "polymarket_deploy",
    "polymarket_withdraw",
    "polymarket_withdrawal_confirm",
    "venue_funding_submit_source",
    "venue_funding_recovery",
    "hyperliquid_withdraw_confirm",
    "twitter_subscribe",
    "twitter_unsubscribe",
    "wallets_subscribe",
    "wallets_unsubscribe",
    "create_custom_signal_call",
    "enable_chats_bulk",
    "disable_chat",
    "enable_chat",
    "sync_chats",
    "login_complete",
    "logout",
    "create_list",
    "delete_list",
    "update_list",
    "create_wallet",
    "create_wallets_bulk",
    "delete_wallet",
    "trade_create_buy",
    "trade_create_sell",
    "trade_cancel",
    "trade_update_pending_buy_trigger",
    "trade_update_settings",
    "trade_add_target",
    "trade_remove_target",
    "trade_update_target"
  ]
};

function sha(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function slug(value) {
  return String(value)
    .replace(/\s+v\d+$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function kebab(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase();
}

function isMethod(value) {
  return ["get", "post", "put", "patch", "delete", "head"].includes(value);
}

function localRef(root, reference) {
  if (!reference || !reference.startsWith("#/")) return reference;
  let value = root;
  for (const part of reference.slice(2).split("/")) {
    value = value?.[part];
  }
  return value;
}

function deref(root, value, seen = 0) {
  if (!value || typeof value !== "object" || seen > 20) return value;
  if (typeof value.$ref === "string") {
    const target = localRef(root, value.$ref);
    if (target === undefined) return value;
    return deref(root, target, seen + 1);
  }
  return value;
}

function schemaInfo(root, schema) {
  const value = deref(root, schema) ?? {};
  const type = Array.isArray(value.type)
    ? value.type.find((item) => item !== "null")
    : value.type;
  return {
    type: type ?? (value.oneOf ? "union" : value.anyOf ? "union" : "unknown"),
    format: value.format,
    enum: value.enum,
    minimum: value.minimum,
    maximum: value.maximum,
    items: value.items,
    nullable: Array.isArray(value.type) && value.type.includes("null")
  };
}

function collectParams(pathItem, operation) {
  const combined = [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])];
  const byKey = new Map();
  for (const raw of combined) {
    const parameter = deref(spec, raw);
    if (!parameter || typeof parameter.name !== "string" || typeof parameter.in !== "string") continue;
    byKey.set(`${parameter.in}:${parameter.name}`, parameter);
  }
  return [...byKey.values()];
}

const PARAM_DESCRIPTIONS = {
  chain: "Chain symbol, for example SOL or RH",
  address: "Token or pair address",
  token: "Token address",
  wallet: "Wallet address",
  walletAddress: "Wallet address",
  id: "Resource id",
  userId: "User id",
  botId: "Bot id",
  listId: "List id",
  integrationId: "Integration id",
  callerId: "Caller id",
  orderId: "Order id",
  order_id: "Order id",
  timeframe: "Timeframe, for example 1m, 5m, or 1h",
  timeFrame: "Timeframe, for example 1H or 24H",
  pairingId: "Pairing id",
  photoId: "Image id",
  venue: "Venue name",
  handle: "Profile handle",
  source: "Source name",
  slot: "Preset slot, for example S1"
};

function describeParameter(parameter) {
  const raw = typeof parameter.description === "string" ? parameter.description.trim() : "";
  if (raw.length > 4 && raw.toLowerCase() !== parameter.name.toLowerCase()) return raw;
  return PARAM_DESCRIPTIONS[parameter.name] ?? parameter.name;
}

function bodyFieldsFor(root, schema) {
  if (!schema) return [];
  const resolved = deref(root, schema);
  if (!resolved || resolved.oneOf || resolved.anyOf) return [];
  const objects = resolved.allOf ? resolved.allOf.map((item) => deref(root, item)) : [resolved];
  const fields = new Map();
  for (const object of objects) {
    for (const [name, property] of Object.entries(object?.properties ?? {})) {
      const info = schemaInfo(root, property);
      fields.set(name, {
        name,
        type: info.type,
        format: info.format,
        enum: info.enum,
        required: Boolean(object.required?.includes(name)),
        description: typeof property.description === "string" ? property.description : undefined
      });
    }
  }
  return [...fields.values()];
}

function paramDescriptor(root, parameter) {
  const info = schemaInfo(root, parameter.schema);
  return {
    name: parameter.name,
    flag: `--${kebab(parameter.name)}`,
    in: parameter.in,
    type: info.type,
    format: info.format,
    enum: info.enum,
    minimum: info.minimum,
    maximum: info.maximum,
    required: Boolean(parameter.required),
    description: describeParameter(parameter),
    itemsType: info.items ? schemaInfo(root, info.items).type : undefined
  };
}

function securityFor(operation) {
  const security = operation.security ?? spec.security ?? [];
  if (!Array.isArray(security) || security.length === 0) return "none";
  const needsBearer = (entry) => Boolean(entry && typeof entry === "object" && entry.bearer);
  if (security.some((entry) => Object.keys(entry ?? {}).length === 0)) {
    return security.some(needsBearer) ? "optional" : "none";
  }
  return security.some(needsBearer) ? "required" : "optional";
}

function paginationFor(operation, bodySchema) {
  const raw = operation["x-fern-pagination"];
  if (!raw || typeof raw !== "object") return null;
  const cursor = typeof raw.cursor === "string" ? raw.cursor.replace(/^\$request\./, "") : "cursor";
  const nextCursor = typeof raw.next_cursor === "string" ? raw.next_cursor.replace(/^\$response\./, "") : undefined;
  const prevCursor = typeof raw.previous_cursor === "string" ? raw.previous_cursor.replace(/^\$response\./, "") : undefined;
  const results = typeof raw.results === "string" ? raw.results.replace(/^\$response\./, "") : undefined;
  if (!nextCursor || !results) return null;
  const bodyProps = deref(spec, bodySchema)?.properties;
  const cursorIn = bodyProps && Object.prototype.hasOwnProperty.call(bodyProps, cursor) ? "body" : "query";
  return { cursorParam: cursor, cursorIn, nextCursorPath: `$.${nextCursor}`, prevCursorPath: prevCursor ? `$.${prevCursor}` : null, resultsPath: `$.${results}` };
}

function idempotencyFor(params) {
  const header = params.find((parameter) => parameter.in === "header" && parameter.name.toLowerCase() === "idempotency-key");
  if (!header) return null;
  return { in: "header", name: header.name, required: Boolean(header.required) };
}

function groupFor(tag) {
  const override = OVERRIDES.groups[tag];
  return { id: override?.slug ?? slug(tag), title: tag, aliases: override?.aliases ?? [] };
}

function stripGroupPrefix(operationId, group) {
  const candidates = new Set([
    group.replace(/-/g, "_") + "_",
    group.replace(/-/g, "") + "_"
  ]);
  if (group === "traders") {
    candidates.add("trader_");
    candidates.add("traders_");
  }
  for (const prefix of candidates) {
    if (operationId.startsWith(prefix)) return operationId.slice(prefix.length);
  }
  return operationId;
}

function riskFor(operationId, method) {
  const override = OVERRIDES.commands[operationId];
  if (override?.risk) return override.risk;
  if (method === "DELETE") return "destructive";
  if (method === "GET" || method === "HEAD") return "read";
  if (OVERRIDES.readOperations.includes(operationId)) return "read";
  if (OVERRIDES.destructive.includes(operationId)) return "destructive";
  return "write";
}

function normalizeSchemaRefs(value, schemaNameMap) {
  if (Array.isArray(value)) return value.map((item) => normalizeSchemaRefs(item, schemaNameMap));
  if (!value || typeof value !== "object") return value;
  if (typeof value.$ref === "string" && value.$ref.startsWith("#/components/schemas/")) {
    const remainder = value.$ref.slice("#/components/schemas/".length);
    if (remainder.includes("/")) {
      return normalizeSchemaRefs(localRef(spec, value.$ref), schemaNameMap);
    }
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "$ref" && typeof item === "string" && item.startsWith("#/components/schemas/")) {
      out[key] = `#/$defs/${item.slice("#/components/schemas/".length)}`;
    } else {
      out[key] = normalizeSchemaRefs(item, schemaNameMap);
    }
  }
  return out;
}

function irTypeToJsonSchema(type, types, defs, nameHint = "Type") {
  if (!type || typeof type !== "object") return {};
  switch (type.kind) {
    case "string":
      return { type: "string", ...(type.format ? { format: type.format } : {}) };
    case "integer":
      return { type: "integer", ...(type.format ? { format: type.format } : {}) };
    case "number":
      return { type: "number", ...(type.format ? { format: type.format } : {}) };
    case "boolean":
      return { type: "boolean" };
    case "null":
      return { type: "null" };
    case "unknown":
    case "any":
      return {};
    case "enum":
      return { type: "string", enum: [...type.values] };
    case "array":
      return { type: "array", items: irTypeToJsonSchema(type.items, types, defs, `${nameHint}Item`) };
    case "map":
      return { type: "object", additionalProperties: irTypeToJsonSchema(type.values, types, defs, `${nameHint}Value`) };
    case "object": {
      const properties = {};
      const required = [];
      for (const [field, fieldType] of Object.entries(type.fields ?? {})) {
        properties[field] = irTypeToJsonSchema(fieldType.type, types, defs, `${nameHint}_${field}`);
        if (!fieldType.optional) required.push(field);
      }
      return {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
        ...(type.additional === true ? {} : { additionalProperties: false })
      };
    }
    case "union": {
      const variants = type.types.map((item) => irTypeToJsonSchema(item, types, defs, nameHint));
      return variants.length === 1 ? variants[0] : { anyOf: variants };
    }
    case "ref": {
      const name = type.name;
      if (!defs[name]) {
        defs[name] = {};
        defs[name] = irTypeToJsonSchema(types[name], types, defs, name);
      }
      return { $ref: `#/$defs/${name}` };
    }
    default:
      return {};
  }
}

function collectOpenApiDefs(value, defs, seen = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectOpenApiDefs(item, defs, seen);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof value.$ref === "string" && value.$ref.startsWith("#/components/schemas/")) {
    const name = value.$ref.slice("#/components/schemas/".length);
    if (!seen.has(name)) {
      seen.add(name);
      const schema = normalizeSchemaRefs(spec.components.schemas?.[name], {});
      defs[name] = schema;
      collectOpenApiDefs(schema, defs, seen);
    }
  }
  for (const item of Object.values(value)) collectOpenApiDefs(item, defs, seen);
}

function outputSchemaFor(operation) {
  const responses = operation.responses ?? {};
  const code = ["200", "201", "202"].find((candidate) => responses[candidate]) ?? Object.keys(responses)[0];
  const response = deref(spec, responses[code]);
  const content = response?.content ?? {};
  const contentTypes = Object.keys(content);
  const binary = contentTypes.some((type) => /^image\//.test(type) || type === "application/octet-stream");
  const json = content["application/json"]?.schema;
  const successCodes = Object.keys(responses).map(Number).filter((status) => status >= 200 && status < 300);
  if (binary) return { schema: { type: "string", format: "binary", contentMediaType: contentTypes[0] }, contentTypes, binary, statusCodes: successCodes };
  if (!json) return { schema: { type: "null" }, contentTypes, binary: false, statusCodes: successCodes };
  return { schema: normalizeSchemaRefs(json, {}), contentTypes, binary: false, statusCodes: successCodes };
}

function topicParamsSchema(topic, defs) {
  const params = irTypeToJsonSchema(topic.paramsType, realtime.types, defs, `${topic.id}Params`);
  const topicProperties = {};
  const required = [];
  for (const parameter of topic.topicParams ?? []) {
    topicProperties[parameter.name] = irTypeToJsonSchema(parameter.type, realtime.types, defs, `${topic.id}_${parameter.name}`);
    if (parameter.required) required.push(parameter.name);
  }
  const properties = { ...topicProperties };
  const body = derefSchema(params, defs);
  if (body?.properties) Object.assign(properties, body.properties);
  const bodyRequired = body?.required ?? [];
  return {
    type: "object",
    properties,
    ...(Array.from(new Set([...required, ...bodyRequired])).length > 0
      ? { required: Array.from(new Set([...required, ...bodyRequired])) }
      : {}),
    additionalProperties: false
  };
}

function derefSchema(schema, defs, seen = new Set()) {
  if (!schema || typeof schema !== "object") return schema;
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/$defs/")) {
    const name = schema.$ref.slice("#/$defs/".length);
    if (seen.has(name)) return schema;
    seen.add(name);
    return derefSchema(defs[name], defs, seen);
  }
  return schema;
}

function refsIn(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) refsIn(item, out);
    return out;
  }
  if (!value || typeof value !== "object") return out;
  if (typeof value.$ref === "string") {
    if (value.$ref.startsWith("#/components/schemas/")) {
      out.add(value.$ref.slice("#/components/schemas/".length));
    } else if (value.$ref.startsWith("#/$defs/")) {
      out.add(value.$ref.slice("#/$defs/".length));
    }
  }
  for (const item of Object.values(value)) refsIn(item, out);
  return out;
}

function addOpenApiDefs(names, defs, seen = new Set()) {
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    const schema = normalizeSchemaRefs(spec.components.schemas?.[name], {});
    defs[name] = schema;
    addOpenApiDefs(refsIn(schema), defs, seen);
  }
}

function buildInputSchema(command) {
  const properties = {};
  const required = [];
  if (command.pathParams.length) {
    properties.path = {
      type: "object",
      properties: Object.fromEntries(command.pathParams.map((parameter) => [parameter.name, { type: parameter.type === "integer" ? "string" : parameter.type, ...(parameter.format ? { format: parameter.format } : {}) }])),
      required: command.pathParams.map((parameter) => parameter.name),
      additionalProperties: false
    };
    required.push("path");
  }
  if (command.queryParams.length) {
    properties.query = {
      type: "object",
      properties: Object.fromEntries(command.queryParams.map((parameter) => [parameter.name, {
        ...(parameter.type === "array"
          ? { type: "array", items: { type: parameter.itemsType ?? "string" } }
          : { type: parameter.type === "integer" && parameter.format === "int64" ? "string" : parameter.type === "integer" ? "integer" : parameter.type }),
        ...(parameter.enum ? { enum: parameter.enum } : {}),
        ...(parameter.minimum !== undefined ? { minimum: parameter.minimum } : {}),
        ...(parameter.maximum !== undefined ? { maximum: parameter.maximum } : {})
      }])),
      ...(command.queryParams.some((parameter) => parameter.required) ? { required: command.queryParams.filter((parameter) => parameter.required).map((parameter) => parameter.name) } : {}),
      additionalProperties: false
    };
    if (command.queryParams.some((parameter) => parameter.required)) required.push("query");
  }
  properties.headers = {
    type: "object",
    properties: Object.fromEntries(command.headerParams.map((parameter) => [parameter.name, { type: "string" }])),
    ...(command.headerParams.some((parameter) => parameter.required) ? { required: command.headerParams.filter((parameter) => parameter.required).map((parameter) => parameter.name) } : {}),
    additionalProperties: true
  };
  if (command.body) {
    properties.body = command.body.schema;
    if (command.body.required) required.push("body");
  }
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

const groups = new Map();
const commands = [];
const schemas = { $defs: {}, commands: {}, topics: {} };
const defsSeen = new Set();
const rulesByTopic = new Map();
for (const rule of rules) {
  for (const topic of rule.topics ?? []) rulesByTopic.set(topic, rule);
}
const linkByOperation = new Map(links.operations.map((operation) => [operation.operationId, operation]));
const linkTopicById = new Map(links.topicRegistry.map((topic) => [topic.id, topic]));
const realtimeTopicById = new Map(realtime.topics.map((topic) => [topic.id, topic]));

for (const [path, pathItemRaw] of Object.entries(spec.paths ?? {})) {
  const pathItem = pathItemRaw ?? {};
  for (const [method, operation] of Object.entries(pathItem)) {
    if (!isMethod(method) || !operation?.operationId) continue;
    const operationId = operation.operationId;
    const tag = operation.tags?.[0] ?? "misc";
    const group = groupFor(tag);
    groups.set(group.id, group);
    const stripped = stripGroupPrefix(operationId, group.id);
    const override = OVERRIDES.commands[operationId] ?? {};
    const name = override.name ?? kebab(stripped || operationId);
    const id = `${group.id}.${name}`;
    const parameters = collectParams(pathItem, operation);
    const pathOrder = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const pathParams = parameters
      .filter((parameter) => parameter.in === "path")
      .map((parameter) => paramDescriptor(spec, parameter))
      .sort((left, right) => pathOrder.indexOf(left.name) - pathOrder.indexOf(right.name));
    const queryParams = parameters.filter((parameter) => parameter.in === "query").map((parameter) => paramDescriptor(spec, parameter));
    const headerParams = parameters.filter((parameter) => parameter.in === "header").map((parameter) => paramDescriptor(spec, parameter));
    const bodyContent = operation.requestBody ? deref(spec, operation.requestBody)?.content ?? {} : {};
    const bodySchema = bodyContent["application/json"]?.schema;
    const bodyResolved = bodySchema ? normalizeSchemaRefs(bodySchema, {}) : null;
    const bodyInfo = bodySchema ? schemaInfo(spec, bodySchema) : null;
    const output = outputSchemaFor(operation);
    const linked = linkByOperation.get(operationId);
    const topicIds = (linked?.topics ?? []).filter((topicId) => realtimeTopicById.has(topicId));
    const link = {
      kind: linked?.kind ?? "none",
      topics: topicIds,
      events: linked?.messages ?? []
    };
    const command = {
      id,
      group: group.id,
      name,
      aliases: [],
      operationId,
      method: method.toUpperCase(),
      path,
      summary: operation.summary ?? operation.description?.split("\n")[0] ?? operationId,
      description: operation.description ?? "",
      auth: securityFor(operation),
      risk: riskFor(operationId, method.toUpperCase()),
      idempotency: idempotencyFor(parameters),
      pathParams,
      queryParams,
      headerParams,
      body: bodySchema ? {
        required: Boolean(deref(spec, operation.requestBody)?.required),
        contentType: "application/json",
        schema: bodyResolved,
        kind: bodyInfo?.type ?? "unknown",
        fields: bodyFieldsFor(spec, bodySchema)
      } : null,
      response: output,
      pagination: paginationFor(operation, bodySchema),
      topics: topicIds,
      events: link.events,
      watchPlanId: topicIds.length ? `watch.${operationId}` : null
    };
    if (command.body) {
      addOpenApiDefs(refsIn(command.body.schema), schemas.$defs, defsSeen);
    }
    addOpenApiDefs(refsIn(output.schema), schemas.$defs, defsSeen);
    commands.push(command);
    schemas.commands[id] = {
      input: null,
      output: output.schema
    };
  }
}

// Build topic descriptors and watch plans after commands exist.
const topics = [];
for (const topic of realtime.topics) {
  const link = linkTopicById.get(topic.id);
  const rule = rulesByTopic.get(topic.template);
  const paramsSchema = topic.paramsAllowed
    ? topicParamsSchema(topic, schemas.$defs)
    : { type: "object", properties: {}, additionalProperties: false };
  topics.push({
    id: topic.id,
    template: topic.template,
    authRequired: Boolean(topic.authRequired),
    paramsRequired: Boolean(topic.paramsRequired),
    paramsAllowed: Boolean(topic.paramsAllowed),
    topicParams: (topic.topicParams ?? []).map((parameter) => ({
      name: parameter.name,
      required: Boolean(parameter.required),
      type: irTypeToJsonSchema(parameter.type, realtime.types, schemas.$defs, `${topic.id}_${parameter.name}`),
      description: parameter.description
    })),
    paramsSchema,
    receives: topic.receives,
    autoSubscribedBy: link?.autoSubscribedBy ?? null,
    ruleId: rule?.id ?? null,
    snapshotOperationId: rule?.resync?.operationId ?? null
  });
  schemas.topics[topic.id] = paramsSchema;
}

const watchPlans = {};
for (const command of commands) {
  if (!command.watchPlanId) continue;
  const topicsForPlan = [];
  const watchOverride = OVERRIDES.watchOverrides[command.operationId];
  const linkedTopicIds = watchOverride
    ? watchOverride.topics.map((topic) => topic.id)
    : [...new Set([...command.topics, ...(OVERRIDES.watchExtra[command.operationId] ?? [])])];
  for (const topicId of linkedTopicIds) {
    const topic = topics.find((candidate) => candidate.id === topicId);
    if (!topic) continue;
    const paramsFrom = {};
    const overrideTopic = watchOverride?.topics.find((entry) => entry.id === topicId);
    const watchParams = watchOverride?.requiredWatchParams ?? [];
    const bodyProperties = command.body?.schema
      ? derefSchema(command.body.schema, schemas.$defs)?.properties ?? {}
      : {};
    const available = new Set([
      ...command.pathParams.map((parameter) => parameter.name),
      ...command.queryParams.map((parameter) => parameter.name),
      ...Object.keys(bodyProperties),
      ...watchParams
    ]);
    if (overrideTopic) Object.assign(paramsFrom, overrideTopic.paramsFrom);
    const constants = OVERRIDES.watchConst[command.operationId]?.[topicId] ?? {};
    const resolveParam = (name) => {
      if (Object.prototype.hasOwnProperty.call(constants, name)) return { constant: constants[name] };
      if (paramsFrom[name]) return { source: paramsFrom[name] };
      if (available.has(name)) return { source: name };
      for (const alias of OVERRIDES.watchAliases[name] ?? []) {
        if (available.has(alias)) return { source: alias };
      }
      return undefined;
    };
    const schemaProps = (topic.paramsSchema.properties ?? {});
    for (const key of Object.keys(schemaProps)) {
      if (key !== "userId" && available.has(key) && !paramsFrom[key]) paramsFrom[key] = key;
    }
    const autoUser = topic.autoSubscribedBy === "auth" && topic.template.includes("{userId}");
    let valid = true;
    for (const parameter of topic.topicParams) {
      if (autoUser) break;
      const resolved = resolveParam(parameter.name);
      if (!resolved) {
        if (parameter.required) valid = false;
        continue;
      }
      if (resolved.source) paramsFrom[parameter.name] = resolved.source;
    }
    for (const required of (autoUser ? [] : (topic.paramsSchema.required ?? []))) {
      if (Object.prototype.hasOwnProperty.call(constants, required)) continue;
      if (!paramsFrom[required] && !available.has(required)) {
        const resolved = resolveParam(required);
        if (!resolved) {
          valid = false;
          continue;
        }
        if (resolved.source) paramsFrom[required] = resolved.source;
      }
    }
    if (!valid) continue;
    topicsForPlan.push({
      id: topicId,
      paramsFrom,
      constants,
      snapshot: Boolean(topic.snapshotOperationId),
      autoUser
    });
  }
  if (!topicsForPlan.length) {
    command.watchPlanId = null;
    continue;
  }
  watchPlans[command.watchPlanId] = {
    operationId: command.operationId,
    topics: topicsForPlan,
    ...(watchOverride?.requiredWatchParams?.length ? { requiredWatchParams: watchOverride.requiredWatchParams } : {}),
    defaultCount: 10,
    maxCount: 100,
    defaultTimeoutMs: 8000,
    maxTimeoutMs: 30000
  };
}

// Finalize input schemas once all defs are collected.
for (const command of commands) {
  schemas.commands[command.id].input = buildInputSchema(command);
  addOpenApiDefs(refsIn(schemas.commands[command.id].input), schemas.$defs, defsSeen);
}

// Stable output.
const groupList = [...groups.values()].sort((a, b) => a.id.localeCompare(b.id));
const commandList = [...commands].sort((a, b) => a.id.localeCompare(b.id));
const topicList = [...topics].sort((a, b) => a.id.localeCompare(b.id));
const eventList = [...realtime.events]
  .map((event) => ({ name: event.event, dataSchemaRef: event.dataType?.name ?? null }))
  .sort((a, b) => a.name.localeCompare(b.name));

const idSeen = new Set();
for (const command of commandList) {
  if (idSeen.has(command.id)) throw new Error(`duplicate command id ${command.id}`);
  idSeen.add(command.id);
}
// The catalog grows with the API; a hard-coded count turns every new operation
// into a generator crash. Guard against empty/broken input instead.
if (commandList.length < 100) throw new Error(`suspiciously few commands: ${commandList.length}`);
if (topicList.length < 10) throw new Error(`suspiciously few topics: ${topicList.length}`);
if (eventList.length < 10) throw new Error(`suspiciously few events: ${eventList.length}`);

const catalog = {
  version: 1,
  generatedBy: "opendex-cli/tools/generate-cli.mjs",
  source: {
    openapi: "sdk-gen/ir/openapi.ir.yml",
    realtimeTypes: "sdk-gen/ir/realtime-types.ir.json",
    wsLinks: "sdk-gen/ir/ws-operation-links.json",
    rules: "sdk-gen/ir/live-rules.json"
  },
  hashes: {
    openapi: sha(read("ir/openapi.ir.yml")),
    restOperations: sha(read("ir/rest-operations.json")),
    realtimeTypes: sha(read("ir/realtime-types.ir.json")),
    wsLinks: sha(read("ir/ws-operation-links.json")),
    rules: sha(read("ir/live-rules.json"))
  },
  groups: groupList,
  commands: commandList,
  topics: topicList,
  events: eventList,
  watchPlans
};

const emitted = new Map();
emitted.set(resolve(OUT_DIR, "catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`);
emitted.set(resolve(OUT_DIR, "schemas.json"), `${JSON.stringify({ version: 1, ...schemas }, null, 2)}\n`);
const versionSource = `// Generated by tools/generate-cli.mjs. Do not edit.\nexport const CLI_VERSION = "0.1.0";\nexport const CATALOG_VERSION = 1;\nexport const CATALOG_HASH = ${JSON.stringify(sha(JSON.stringify(catalog)))};\nexport const OPENAPI_HASH = ${JSON.stringify(catalog.hashes.openapi)};\n`;
emitted.set(resolve(OUT_DIR, "version.ts"), versionSource);

mkdirSync(OUT_DIR, { recursive: true });
let stale = false;
for (const [file, content] of emitted) {
  if (CHECK) {
    let existing = "";
    try {
      existing = readFileSync(file, "utf8");
    } catch {
      existing = "";
    }
    if (existing !== content) {
      console.error(`generate-cli: ${file} is out of date`);
      stale = true;
    }
  } else {
    writeFileSync(file, content);
  }
}
if (CHECK) {
  if (stale) process.exit(1);
  console.log(`catalog is current: ${commandList.length} commands, ${topicList.length} topics, ${eventList.length} events`);
} else {
  console.log(`wrote ${commandList.length} commands, ${topicList.length} topics, ${eventList.length} events`);
}
