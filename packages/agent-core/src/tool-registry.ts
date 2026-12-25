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
    if (!tool) return { tool: null, params, error: `Tool '${name}' not found. Available: ${this.toolNames.join(", ")}` };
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
    for (const k of (schema.required as string[]) || []) if (!(k in val)) errors.push(`missing required ${subpath(k)}`);
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) if (k in props) errors.push(...validateJsonSchema(v, props[k], subpath(k)));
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
