import "server-only";

/**
 * Small local models often get a tool call slightly wrong: a number as text, a missing brace, a different name for the
 * only argument. Fix what has one possible meaning, and explain everything else to the model so it can try again.
 * Nothing is ever run with arguments that were guessed or lost.
 */

type Prop = { type?: string | string[]; description?: string; enum?: unknown[] };
export type ArgSchema = { properties?: Record<string, Prop>; required?: string[]; additionalProperties?: unknown };
type Args = Record<string, unknown>;
export type ArgsResult = { ok: true; args: Args } | { ok: false; error: string };

const isObject = (v: unknown): v is Args => typeof v === "object" && v !== null && !Array.isArray(v);

/** Walk JSON-like text, telling the callback which characters are outside strings. */
function scan(text: string, onOutside: (ch: string, i: number) => void): { inString: boolean } {
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else onOutside(ch, i);
  }
  return { inString };
}

function tryParse(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** Parse JSON, repairing only mistakes that cannot change a value. Returns null when text is missing. */
export function parseLoose(raw: string): { value: unknown } | null {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!text) return { value: {} };
  const direct = tryParse(text);
  if (direct) return direct;

  const open: string[] = [];
  const drop = new Set<number>();
  const { inString } = scan(text, (ch, i) => {
    if (ch === "{" || ch === "[") open.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") open.pop();
    else if (ch === "," && /^\s*([}\]]|$)/.test(text.slice(i + 1))) drop.add(i);
  });
  // Cut off inside a value: the rest is gone, and running with half of it would be wrong.
  if (inString) return null;
  const cleaned = text.split("").filter((_, i) => !drop.has(i)).join("");
  return tryParse(cleaned + open.reverse().join(""));
}

const typesOf = (prop: Prop): string[] => (Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : []);

function fits(value: unknown, type: string): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return isObject(value);
    case "null": return value === null;
    default: return true;
  }
}

/** Turn a value into the type the tool wants, when there is only one sensible way to do it. */
function coerce(value: unknown, prop: Prop): { value: unknown } | null {
  const types = typesOf(prop);
  let v = value;
  if (types.length && !types.some((t) => fits(v, t))) {
    const text = typeof v === "string" ? v.trim() : null;
    if (types.includes("null") && text !== null && /^(null|none)?$/i.test(text)) v = null;
    else if ((types.includes("number") || types.includes("integer")) && text && /^-?\d+(\.\d+)?$/.test(text) && (types.includes("number") || !text.includes("."))) v = Number(text);
    else if (types.includes("boolean") && text && /^(true|false)$/i.test(text)) v = text.toLowerCase() === "true";
    else if (types.includes("array") && text !== null) {
      const parsed = tryParse(text)?.value;
      v = Array.isArray(parsed) ? parsed : text ? [text] : [];
    } else if (types.includes("object") && text !== null) {
      const parsed = tryParse(text)?.value;
      if (!isObject(parsed)) return null;
      v = parsed;
    } else if (types.includes("string") && (typeof v === "number" || typeof v === "boolean")) v = String(v);
    else return null;
  }
  if (Array.isArray(prop.enum) && !prop.enum.includes(v)) {
    const same = prop.enum.filter((e) => String(e).toLowerCase() === String(v).toLowerCase());
    if (same.length !== 1) return null;
    v = same[0];
  }
  return { value: v };
}

const describe = (name: string, prop: Prop | undefined) => {
  const type = typesOf(prop ?? {}).filter((t) => t !== "null").join(" or ") || "value";
  const options = Array.isArray(prop?.enum) ? `, one of ${prop.enum.map((e) => JSON.stringify(e)).join(", ")}` : "";
  return `"${name}" (${type}${options}${prop?.description ? `: ${prop.description.slice(0, 120)}` : ""})`;
};

export function checkArgs(tool: { name: string; parameters: unknown }, raw: unknown): ArgsResult {
  const schema = (isObject(tool.parameters) ? tool.parameters : {}) as ArgSchema;
  const props = isObject(schema.properties) ? schema.properties : {};
  const names = Object.keys(props);
  const required = Array.isArray(schema.required) ? schema.required : [];
  const usage = `Expected: {${names.map((n) => `${describe(n, props[n])}${required.includes(n) ? "" : " optional"}`).join(", ")}}`;
  const fail = (problem: string): ArgsResult => ({ ok: false, error: `${tool.name} was not run: ${problem} ${usage}. Call it again with corrected arguments.` });

  let value: unknown = raw;
  // Some models encode the arguments twice.
  for (let i = 0; i < 2 && typeof value === "string"; i++) {
    const parsed = parseLoose(value);
    if (!parsed) return fail("its arguments were not complete, valid JSON.");
    value = parsed.value;
  }
  if (value === null || value === undefined) value = {};
  if (!isObject(value)) return fail("its arguments must be a JSON object.");

  let args: Args = value;
  // {"arguments": {...}} around the real arguments.
  const only = Object.keys(args);
  if (only.length === 1 && /^(arguments|parameters|args|input|params)$/i.test(only[0]) && !(only[0] in props) && isObject(args[only[0]])) {
    args = args[only[0]] as Args;
  }

  const strict = schema.additionalProperties === false;
  const extra = Object.keys(args).filter((k) => !Object.hasOwn(props, k));
  const missing = required.filter((k) => args[k] === undefined);
  const out: Args = {};
  for (const [k, v] of Object.entries(args)) if (Object.hasOwn(props, k) || !strict) out[k] = v;

  // Same argument under another name ("cmd" for "command"): only when the tool has a single one, so it can't be mixed up.
  if (strict && names.length === 1 && missing.length === 1 && extra.length === 1) out[missing[0]] = args[extra[0]];

  for (const name of names) {
    if (out[name] === undefined) continue;
    if (out[name] === null && !typesOf(props[name]).includes("null")) {
      delete out[name];
      continue;
    }
    const fixed = coerce(out[name], props[name]);
    if (!fixed) return fail(`${describe(name, props[name])} got ${JSON.stringify(out[name])?.slice(0, 80)}.`);
    out[name] = fixed.value;
  }
  for (const name of required) {
    if (out[name] !== undefined) continue;
    if (typesOf(props[name] ?? {}).includes("null")) out[name] = null;
    else return fail(`missing ${describe(name, props[name])}.`);
  }
  return { ok: true, args: out };
}

const plain = (name: string) => name.toLowerCase().replace(/^(functions?|tools?|default_api)[.:/]/, "").replace(/[^a-z0-9]/g, "");

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Find the tool the model meant. Only spelling differences ("webSearch") are accepted; anything else gets suggestions. */
export function matchToolName(asked: string, available: string[]): { name: string } | { suggestions: string[] } {
  if (available.includes(asked)) return { name: asked };
  const want = plain(asked);
  const same = [...new Set(available.filter((n) => plain(n) === want))];
  if (same.length === 1) return { name: same[0] };
  const near = [...new Set(available)]
    .map((n) => ({ n, d: distance(want, plain(n)), shared: n.split("_").filter((w) => w.length > 2 && want.includes(w)).length }))
    .filter((x) => x.d <= Math.max(2, Math.floor(want.length / 3)) || x.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.d - b.d);
  return { suggestions: near.slice(0, 4).map((x) => x.n) };
}
