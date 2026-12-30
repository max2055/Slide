import type { JsonSchemaProperty as JSP, Tool, ToolExecutionContext, ToolRegistry as IToolRegistry, ToolSchema } from "./types.js";

export type { JSP as JsonSchemaProperty };

export class ToolRegistry implements IToolRegistry {
  private _tools = new Map<string, Tool>();
  private _cachedDefinitions: ToolSchema[] | null = null;

  register(tool: Tool): void { this._tools.set(tool.name, tool); this._cachedDefinitions = null; }
  unregister(name: string): void { this._tools.delete(name); this._cachedDefinitions = null; }
  get(name: string): Tool | undefined { return this._tools.get(name); }
  has(name: string): boolean { return this._tools.has(name); }
  get toolNames(): string[] { return [...this._tools.keys()]; }
  get size(): number { return this._tools.size; }

  getDefinitions(): ToolSchema[] {
    if (this._cachedDefinitions) return this._cachedDefinitions;
    const defs: ToolSchema[] = [...this._tools.values()].map(tool => ({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      metadata: {
        readOnly: tool.readOnly, scope: tool.scope, ownerOnly: tool.ownerOnly, group: tool.group,
        pluginId: tool.pluginId, requiresApproval: tool.requiresApproval, dangerLevel: tool.dangerLevel,
      },
    }));
    defs.sort((a, b) => {
      const aMcp = a.name.startsWith("mcp_"), bMcp = b.name.startsWith("mcp_");
      return aMcp !== bMcp ? (aMcp ? 1 : -1) : a.name.localeCompare(b.name);
    });
    this._cachedDefinitions = defs;
    return defs;
  }

  prepareCall(name: string, params: Record<string, unknown>): { tool: Tool | null; params: Record<string, unknown>; error: string | null } {
    if (!(params && typeof params === "object" && !Array.isArray(params))) {
      return { tool: null, params, error: `Tool '${name}' parameters must be a JSON object, got ${typeof params}` };
    }
    const tool = this._tools.get(name);
    if (!tool) {
      const suggestions = suggestSimilarNames(name, this.toolNames, 3);
      const hint = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      return { tool: null, params, error: `Tool '${name}' not found.${hint} (${this.size} tools registered; only call declared tools.)` };
    }
    const castParams = tool.castParams ? tool.castParams(params) : params;
    const errors = validateJsonSchema(castParams, tool.parameters, "");
    return errors.length > 0
      ? { tool, params: castParams, error: `Invalid parameters for tool '${name}': ${errors.join("; ")}` }
      : { tool, params: castParams, error: null };
  }

  async execute(name: string, params: Record<string, unknown>, context?: ToolExecutionContext): Promise<unknown> {
    const HINT = "\n\n[Analyze the error above and try a different approach.]";
    const { tool, params: castParams, error } = this.prepareCall(name, params);
    if (error) return error + HINT;
    try {
      const result = await tool!.execute(castParams, context);
      return typeof result === "string" && result.startsWith("Error") ? result + HINT : result;
    } catch (e: unknown) {
      if (context?.preserveErrors) throw e instanceof Error ? e : new Error(String(e));
      return `Error executing ${name}: ${e instanceof Error ? e.message : String(e)}${HINT}`;
    }
  }
}

const resolveJsonSchemaType = (t: unknown): string | null =>
  Array.isArray(t) ? ((t.find(x => x !== "null") as string) || null) : (typeof t === "string" ? t : null);

export function validateJsonSchema(val: unknown, schema: Record<string, unknown>, path: string): string[] {
  const rawType = schema.type;
  const nullable = (Array.isArray(rawType) && rawType.includes("null")) || schema.nullable === true;
  const t = resolveJsonSchemaType(rawType), label = path || "parameter";
  if (nullable && val === null) return [];
  if (t === "integer" && (typeof val !== "number" || !Number.isInteger(val))) return [`${label} should be integer`];
  if (t === "number" && typeof val !== "number") return [`${label} should be number`];
  if (t === "string" && typeof val !== "string") return [`${label} should be string`];
  if (t === "boolean" && typeof val !== "boolean") return [`${label} should be boolean`];
  if (t === "array" && !Array.isArray(val)) return [`${label} should be array`];
  if (t === "object" && (typeof val !== "object" || val === null || Array.isArray(val))) return [`${label} should be object`];

  const errors: string[] = [];
  const subpath = (key: string) => (path ? `${path}.${key}` : key);
  if (schema.enum && !(schema.enum as unknown[]).includes(val)) errors.push(`${label} must be one of ${JSON.stringify(schema.enum)}`);
  if ((t === "integer" || t === "number") && typeof val === "number") {
    if (typeof schema.minimum === "number" && val < schema.minimum) errors.push(`${label} must be >= ${schema.minimum}`);
    if (typeof schema.maximum === "number" && val > schema.maximum) errors.push(`${label} must be <= ${schema.maximum}`);
  }
  if (t === "string" && typeof val === "string") {
    if (typeof schema.minLength === "number" && val.length < schema.minLength) errors.push(`${label} must be at least ${schema.minLength} chars`);
    if (typeof schema.maxLength === "number" && val.length > schema.maxLength) errors.push(`${label} must be at most ${schema.maxLength} chars`);
  }
  if (t === "object" && typeof val === "object" && val !== null && !Array.isArray(val)) {
    const props = (schema.properties as Record<string, Record<string, unknown>>) || {};
    const validKeys = Object.keys(props);
    const missingRequired: string[] = [];
    for (const k of (schema.required as string[]) || []) {
      if (!(k in val)) {
        missingRequired.push(k);
        errors.push(`missing required ${subpath(k)}`);
      }
    }
    const unknownKeys: string[] = [];
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k in props) errors.push(...validateJsonSchema(v, props[k], subpath(k)));
      else if (validKeys.length > 0) unknownKeys.push(k);
    }
    if (unknownKeys.length > 0 && (schema.additionalProperties === false || missingRequired.length > 0)) {
      for (const uk of unknownKeys) {
        const candidates = missingRequired.length > 0 ? [...missingRequired, ...validKeys.filter(k => !missingRequired.includes(k))] : validKeys;
        const [best] = suggestSimilarNames(uk, candidates, 1);
        errors.push(`unexpected parameter '${subpath(uk)}'${best ? ` (did you mean '${best}'?)` : ''}`);
      }
    }
  }
  if (t === "array" && Array.isArray(val)) {
    if (typeof schema.minItems === "number" && val.length < schema.minItems) errors.push(`${label} must have at least ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && val.length > schema.maxItems) errors.push(`${label} must be at most ${schema.maxItems} items`);
    if (schema.items) for (let i = 0; i < val.length; i++) errors.push(...validateJsonSchema(val[i], schema.items as Record<string, unknown>, path ? `${path}[${i}]` : `[${i}]`));
  }
  return errors;
}

export function castToolParams(params: Record<string, unknown>, schema: ToolSchema["parameters"]): Record<string, unknown> {
  if (schema.type !== "object") return params;
  const props = schema.properties || {}, result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) result[k] = k in props ? castValue(v, props[k]) : v;
  return result;
}

function castValue(val: unknown, propSchema: JSP): unknown {
  const t = resolveJsonSchemaType(propSchema.type);
  if ((t === "boolean" && typeof val === "boolean") || (t === "integer" && typeof val === "number" && Number.isInteger(val))
    || (t === "number" && typeof val === "number") || (t === "string" && typeof val === "string")) return val;
  if (typeof val === "string" && (t === "integer" || t === "number")) {
    const norm = val.trim();
    const re = t === "integer" ? /^[+-]?\d+$/ : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    if (re.test(norm)) { const n = Number(norm); if (Number.isFinite(n) && (t !== "integer" || Number.isInteger(n))) return n; }
  }
  if (t === "string" && val != null) return String(val);
  if (t === "boolean" && typeof val === "string") {
    const low = val.toLowerCase();
    if (low === "true" || low === "1" || low === "yes") return true;
    if (low === "false" || low === "0" || low === "no") return false;
  }
  if (t === "array" && Array.isArray(val) && propSchema.items) return val.map(x => castValue(x, propSchema.items!));
  if (t === "object" && typeof val === "object" && val !== null && !Array.isArray(val) && propSchema.properties) {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) result[k] = k in propSchema.properties ? castValue(v, propSchema.properties[k]) : v;
    return result;
  }
  return val;
}

const normalizeIdentifier = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

/** Rank candidate tool or parameter names by normalized edit distance and token overlap. */
export function suggestSimilarNames(target: string, candidates: readonly string[], limit = 3): string[] {
  const rawTarget = target.trim().toLowerCase();
  const normTarget = normalizeIdentifier(rawTarget);
  if (!normTarget || !candidates.length) return [];
  const targetTokens = new Set(rawTarget.split(/[^a-z0-9]+/).filter(Boolean));
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of candidates) {
    const lower = name.toLowerCase();
    const norm = normalizeIdentifier(lower);
    if (!norm) continue;
    if (norm === normTarget) {
      scored.push({ name, score: 0 });
      continue;
    }
    const dist = levenshtein(normTarget, norm);
    const maxLen = Math.max(normTarget.length, norm.length);
    const normDist = dist / maxLen;
    const substringBonus = norm.includes(normTarget) || normTarget.includes(norm) ? -0.35 : 0;
    const candTokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
    const shared = candTokens.filter(t => targetTokens.has(t)).length;
    const tokenBonus = shared > 0 ? -0.25 * (shared / Math.max(targetTokens.size, candTokens.length)) : 0;
    const score = normDist + substringBonus + tokenBonus;
    if (score <= 0.55 || dist <= 2) scored.push({ name, score });
  }
  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map(s => s.name);
}
