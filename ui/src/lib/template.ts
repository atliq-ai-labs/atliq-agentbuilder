/**
 * A small evaluator for the template expressions used in specs (`{{ steps.lookup.output.total > 5000 }}`).
 * It covers the subset that policies, branches and arguments use: literals, paths, comparisons, boolean logic,
 * arithmetic, `in`, `is` tests, conditionals and the filters `length lower upper trim int float string default glob
 * regex tojson round abs first last join list`. The service remains the authority: this powers the editor's rule
 * tester and previews, and the offline mock.
 */

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

// ---------------------------------------------------------------------------------------------- tokenizer

type Token =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "name"; v: string }
  | { t: "op"; v: string }
  | { t: "end" };

const OPS = ["==", "!=", "<=", ">=", "//", "<", ">", "+", "-", "*", "/", "%", "~", "(", ")", "[", "]", "{", "}", ",", ".", ":", "|"];

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      const text = (m as RegExpExecArray)[0];
      out.push({ t: "num", v: Number(text) });
      i += text.length;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let value = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) {
          const n = src[j + 1] as string;
          value += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else {
          value += src[j];
          j++;
        }
      }
      if (j >= src.length) throw new TemplateError("unterminated string");
      out.push({ t: "str", v: value });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      const text = (m as RegExpExecArray)[0];
      out.push({ t: "name", v: text });
      i += text.length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new TemplateError(`unexpected character '${c}'`);
    out.push({ t: "op", v: op });
    i += op.length;
  }
  out.push({ t: "end" });
  return out;
}

// ---------------------------------------------------------------------------------------------- parser

type Node =
  | { k: "lit"; v: unknown }
  | { k: "name"; v: string }
  | { k: "attr"; o: Node; v: string }
  | { k: "index"; o: Node; i: Node }
  | { k: "list"; items: Node[] }
  | { k: "dict"; items: [Node, Node][] }
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "cond"; test: Node; yes: Node; no: Node }
  | { k: "filter"; a: Node; name: string; args: Node[] }
  | { k: "is"; a: Node; test: string; negate: boolean };

const KEYWORDS = new Set(["and", "or", "not", "in", "is", "if", "else"]);

class Parser {
  private pos = 0;
  constructor(private readonly toks: Token[]) {}

  private peek(): Token {
    return this.toks[this.pos] as Token;
  }
  private next(): Token {
    return this.toks[this.pos++] as Token;
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === "op" && t.v === v;
  }
  private isWord(v: string): boolean {
    const t = this.peek();
    return t.t === "name" && t.v === v;
  }
  private expectOp(v: string): void {
    if (!this.isOp(v)) throw new TemplateError(`expected '${v}'`);
    this.pos++;
  }

  parse(): Node {
    const node = this.conditional();
    if (this.peek().t !== "end") throw new TemplateError(`unexpected '${describe(this.peek())}'`);
    return node;
  }

  private conditional(): Node {
    const a = this.or();
    if (this.isWord("if")) {
      this.pos++;
      const test = this.or();
      let no: Node = { k: "lit", v: undefined };
      if (this.isWord("else")) {
        this.pos++;
        no = this.conditional();
      }
      return { k: "cond", test, yes: a, no };
    }
    return a;
  }
  private or(): Node {
    let a = this.and();
    while (this.isWord("or")) {
      this.pos++;
      a = { k: "bin", op: "or", a, b: this.and() };
    }
    return a;
  }
  private and(): Node {
    let a = this.not();
    while (this.isWord("and")) {
      this.pos++;
      a = { k: "bin", op: "and", a, b: this.not() };
    }
    return a;
  }
  private not(): Node {
    if (this.isWord("not")) {
      this.pos++;
      return { k: "un", op: "not", a: this.not() };
    }
    return this.compare();
  }
  private compare(): Node {
    let a = this.concat();
    for (;;) {
      const t = this.peek();
      if (t.t === "op" && ["==", "!=", "<", "<=", ">", ">="].includes(t.v)) {
        this.pos++;
        a = { k: "bin", op: t.v, a, b: this.concat() };
      } else if (this.isWord("in")) {
        this.pos++;
        a = { k: "bin", op: "in", a, b: this.concat() };
      } else if (this.isWord("not") && (this.toks[this.pos + 1] as Token).t === "name" && (this.toks[this.pos + 1] as { v: string }).v === "in") {
        this.pos += 2;
        a = { k: "un", op: "not", a: { k: "bin", op: "in", a, b: this.concat() } };
      } else if (this.isWord("is")) {
        this.pos++;
        let negate = false;
        if (this.isWord("not")) {
          this.pos++;
          negate = true;
        }
        const test = this.next();
        if (test.t !== "name") throw new TemplateError("expected a test name after 'is'");
        a = { k: "is", a, test: test.v, negate };
      } else {
        return a;
      }
    }
  }
  private concat(): Node {
    let a = this.add();
    while (this.isOp("~")) {
      this.pos++;
      a = { k: "bin", op: "~", a, b: this.add() };
    }
    return a;
  }
  private add(): Node {
    let a = this.mul();
    for (;;) {
      const t = this.peek();
      if (t.t === "op" && (t.v === "+" || t.v === "-")) {
        this.pos++;
        a = { k: "bin", op: t.v, a, b: this.mul() };
      } else return a;
    }
  }
  private mul(): Node {
    let a = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.t === "op" && ["*", "/", "//", "%"].includes(t.v)) {
        this.pos++;
        a = { k: "bin", op: t.v, a, b: this.unary() };
      } else return a;
    }
  }
  private unary(): Node {
    if (this.isOp("-")) {
      this.pos++;
      return { k: "un", op: "neg", a: this.unary() };
    }
    if (this.isOp("+")) {
      this.pos++;
      return this.unary();
    }
    return this.filterChain();
  }
  private filterChain(): Node {
    let a = this.postfix();
    while (this.isOp("|")) {
      this.pos++;
      const name = this.next();
      if (name.t !== "name") throw new TemplateError("expected a filter name after '|'");
      const args: Node[] = [];
      if (this.isOp("(")) {
        this.pos++;
        while (!this.isOp(")")) {
          args.push(this.conditional());
          if (this.isOp(",")) this.pos++;
          else break;
        }
        this.expectOp(")");
      }
      a = { k: "filter", a, name: name.v, args };
    }
    return a;
  }
  private postfix(): Node {
    let a = this.primary();
    for (;;) {
      if (this.isOp(".")) {
        this.pos++;
        const n = this.next();
        if (n.t !== "name" && n.t !== "num") throw new TemplateError("expected a name after '.'");
        a = { k: "attr", o: a, v: String(n.v) };
      } else if (this.isOp("[")) {
        this.pos++;
        const i = this.conditional();
        this.expectOp("]");
        a = { k: "index", o: a, i };
      } else if (this.isOp("(")) {
        throw new TemplateError("templates cannot call functions");
      } else return a;
    }
  }
  private primary(): Node {
    const t = this.next();
    if (t.t === "num") return { k: "lit", v: t.v };
    if (t.t === "str") return { k: "lit", v: t.v };
    if (t.t === "name") {
      const lower = t.v.toLowerCase();
      if (lower === "true") return { k: "lit", v: true };
      if (lower === "false") return { k: "lit", v: false };
      if (lower === "none" || lower === "null") return { k: "lit", v: null };
      if (KEYWORDS.has(t.v)) throw new TemplateError(`unexpected '${t.v}'`);
      return { k: "name", v: t.v };
    }
    if (t.t === "op" && t.v === "(") {
      const e = this.conditional();
      this.expectOp(")");
      return e;
    }
    if (t.t === "op" && t.v === "[") {
      const items: Node[] = [];
      while (!this.isOp("]")) {
        items.push(this.conditional());
        if (this.isOp(",")) this.pos++;
        else break;
      }
      this.expectOp("]");
      return { k: "list", items };
    }
    if (t.t === "op" && t.v === "{") {
      const items: [Node, Node][] = [];
      while (!this.isOp("}")) {
        const key = this.conditional();
        this.expectOp(":");
        items.push([key, this.conditional()]);
        if (this.isOp(",")) this.pos++;
        else break;
      }
      this.expectOp("}");
      return { k: "dict", items };
    }
    throw new TemplateError(t.t === "end" ? "unexpected end of expression" : `unexpected '${describe(t)}'`);
  }
}

function describe(t: Token): string {
  return t.t === "end" ? "end" : String(t.v);
}

// ---------------------------------------------------------------------------------------------- evaluation

/** What a missing name or key evaluates to. */
const UNDEFINED = Symbol("undefined");
type Value = unknown;

export interface EvalOptions {
  /** A missing name behaves like none (policies). Otherwise it is an error (steps and arguments). */
  lenient?: boolean;
}

function isUndefined(v: unknown): boolean {
  return v === UNDEFINED || v === undefined;
}

function truthy(v: Value): boolean {
  if (isUndefined(v) || v === null) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

function deepEqual(a: Value, b: Value): boolean {
  if (isUndefined(a)) a = null;
  if (isUndefined(b)) b = null;
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    return ka.length === kb.length && ka.every((k) => deepEqual((a as Record<string, Value>)[k], (b as Record<string, Value>)[k]));
  }
  return false;
}

function compareValues(op: string, a: Value, b: Value, lenient: boolean): boolean {
  if (isUndefined(a) || isUndefined(b) || a === null || b === null) {
    if (lenient) return false;
    throw new TemplateError(`cannot compare ${a === null || isUndefined(a) ? "a missing value" : "a value"} with '${op}'`);
  }
  const bothNum = typeof a === "number" && typeof b === "number";
  const bothStr = typeof a === "string" && typeof b === "string";
  if (!bothNum && !bothStr) {
    if (lenient) return false;
    throw new TemplateError(`cannot compare ${typeof a} with ${typeof b}`);
  }
  const x = a as number | string;
  const y = b as number | string;
  switch (op) {
    case "<":
      return x < y;
    case "<=":
      return x <= y;
    case ">":
      return x > y;
    default:
      return x >= y;
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function toText(v: Value): string {
  if (isUndefined(v) || v === null) return v === null ? "None" : "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function applyFilter(name: string, value: Value, args: Value[], lenient: boolean): Value {
  switch (name) {
    case "length":
    case "count":
      if (typeof value === "string" || Array.isArray(value)) return value.length;
      if (value && typeof value === "object") return Object.keys(value).length;
      return 0;
    case "lower":
      return toText(value).toLowerCase();
    case "upper":
      return toText(value).toUpperCase();
    case "trim":
      return toText(value).trim();
    case "string":
      return toText(value);
    case "int": {
      const n = Number.parseInt(String(value), 10);
      return Number.isNaN(n) ? (args[0] ?? 0) : n;
    }
    case "float": {
      const n = Number.parseFloat(String(value));
      return Number.isNaN(n) ? (args[0] ?? 0) : n;
    }
    case "abs":
      return Math.abs(Number(value));
    case "round": {
      const digits = typeof args[0] === "number" ? args[0] : 0;
      const f = 10 ** digits;
      return Math.round(Number(value) * f) / f;
    }
    case "default":
    case "d":
      return isUndefined(value) || (args[1] === true ? !truthy(value) : false) ? args[0] : value;
    case "first":
      return Array.isArray(value) ? value[0] : typeof value === "string" ? value[0] : UNDEFINED;
    case "last":
      return Array.isArray(value) ? value[value.length - 1] : typeof value === "string" ? value[value.length - 1] : UNDEFINED;
    case "list":
      return Array.isArray(value) ? value : typeof value === "string" ? [...value] : value && typeof value === "object" ? Object.keys(value) : [];
    case "join":
      return Array.isArray(value) ? value.map(toText).join(typeof args[0] === "string" ? args[0] : "") : toText(value);
    case "tojson":
      return JSON.stringify(value ?? null);
    case "glob":
      return typeof value === "string" && typeof args[0] === "string" && globToRegExp(args[0]).test(value);
    case "regex":
      try {
        return typeof value === "string" && typeof args[0] === "string" && new RegExp(args[0]).test(value);
      } catch {
        throw new TemplateError("invalid regular expression");
      }
    default:
      if (lenient) return UNDEFINED;
      throw new TemplateError(`unknown filter '${name}'`);
  }
}

function evalNode(node: Node, vars: Record<string, Value>, lenient: boolean): Value {
  switch (node.k) {
    case "lit":
      return node.v;
    case "name": {
      if (node.v in vars) return vars[node.v];
      return UNDEFINED;
    }
    case "attr": {
      const o = evalNode(node.o, vars, lenient);
      return getMember(o, node.v, lenient);
    }
    case "index": {
      const o = evalNode(node.o, vars, lenient);
      const i = evalNode(node.i, vars, lenient);
      if (Array.isArray(o) && typeof i === "number") return i >= 0 ? (i < o.length ? o[i] : UNDEFINED) : (o[o.length + i] ?? UNDEFINED);
      return getMember(o, toText(i), lenient);
    }
    case "list":
      return node.items.map((n) => evalNode(n, vars, lenient));
    case "dict": {
      const out: Record<string, Value> = {};
      for (const [k, v] of node.items) out[toText(evalNode(k, vars, lenient))] = evalNode(v, vars, lenient);
      return out;
    }
    case "un": {
      const a = evalNode(node.a, vars, lenient);
      if (node.op === "not") return !truthy(a);
      if (typeof a !== "number") throw new TemplateError("cannot negate a non-number");
      return -a;
    }
    case "cond":
      return truthy(evalNode(node.test, vars, lenient)) ? evalNode(node.yes, vars, lenient) : evalNode(node.no, vars, lenient);
    case "filter": {
      const a = evalNode(node.a, vars, lenient);
      return applyFilter(
        node.name,
        a,
        node.args.map((n) => evalNode(n, vars, lenient)),
        lenient,
      );
    }
    case "is": {
      const a = evalNode(node.a, vars, true);
      let result: boolean;
      switch (node.test) {
        case "defined":
          result = !isUndefined(a);
          break;
        case "undefined":
          result = isUndefined(a);
          break;
        case "none":
        case "null":
          result = a === null;
          break;
        case "string":
          result = typeof a === "string";
          break;
        case "number":
          result = typeof a === "number";
          break;
        case "integer":
          result = typeof a === "number" && Number.isInteger(a);
          break;
        case "boolean":
          result = typeof a === "boolean";
          break;
        case "mapping":
          result = !!a && typeof a === "object" && !Array.isArray(a);
          break;
        case "iterable":
        case "sequence":
          result = Array.isArray(a) || typeof a === "string";
          break;
        case "true":
          result = a === true;
          break;
        case "false":
          result = a === false;
          break;
        case "even":
          result = typeof a === "number" && a % 2 === 0;
          break;
        case "odd":
          result = typeof a === "number" && Math.abs(a % 2) === 1;
          break;
        default:
          throw new TemplateError(`unknown test '${node.test}'`);
      }
      return node.negate ? !result : result;
    }
    case "bin": {
      if (node.op === "and") {
        const a = evalNode(node.a, vars, lenient);
        return truthy(a) ? evalNode(node.b, vars, lenient) : a;
      }
      if (node.op === "or") {
        const a = evalNode(node.a, vars, lenient);
        return truthy(a) ? a : evalNode(node.b, vars, lenient);
      }
      const a = evalNode(node.a, vars, lenient);
      const b = evalNode(node.b, vars, lenient);
      switch (node.op) {
        case "==":
          return deepEqual(a, b);
        case "!=":
          return !deepEqual(a, b);
        case "<":
        case "<=":
        case ">":
        case ">=":
          return compareValues(node.op, a, b, lenient);
        case "in":
          if (Array.isArray(b)) return b.some((x) => deepEqual(x, a));
          if (typeof b === "string") return typeof a === "string" && b.includes(a);
          if (b && typeof b === "object" && !isUndefined(b)) return Object.hasOwn(b as object, toText(a));
          return false;
        case "~":
          return toText(a) + toText(b);
        case "+":
          if (typeof a === "number" && typeof b === "number") return a + b;
          if (typeof a === "string" && typeof b === "string") return a + b;
          if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
          throw new TemplateError("cannot add these values");
        default: {
          if (typeof a !== "number" || typeof b !== "number") {
            if (lenient) return UNDEFINED;
            throw new TemplateError(`'${node.op}' needs numbers`);
          }
          if (node.op === "-") return a - b;
          if (node.op === "*") return a * b;
          if (node.op === "/") return a / b;
          if (node.op === "//") return Math.floor(a / b);
          return a % b;
        }
      }
    }
  }
}

function getMember(o: Value, key: string, lenient: boolean): Value {
  if (isUndefined(o) || o === null) {
    if (lenient) return UNDEFINED;
    return UNDEFINED;
  }
  if (Array.isArray(o)) {
    if (/^-?\d+$/.test(key)) {
      const i = Number(key);
      return i >= 0 ? (o[i] ?? UNDEFINED) : (o[o.length + i] ?? UNDEFINED);
    }
    return UNDEFINED;
  }
  if (typeof o === "object") {
    if (key.startsWith("_")) throw new TemplateError(`template not allowed: attribute '${key}'`);
    return Object.hasOwn(o as object, key) ? (o as Record<string, Value>)[key] : UNDEFINED;
  }
  return UNDEFINED;
}

// ---------------------------------------------------------------------------------------------- public API

const cache = new Map<string, Node>();

/** Parses an expression (without the braces); throws TemplateError on a syntax error. */
export function parseExpression(source: string): void {
  compile(source);
}

function compile(source: string): Node {
  let node = cache.get(source);
  if (!node) {
    node = new Parser(tokenize(source)).parse();
    if (cache.size > 500) cache.clear();
    cache.set(source, node);
  }
  return node;
}

function finalize(v: Value): unknown {
  return isUndefined(v) ? undefined : v;
}

/** Evaluates one expression. A missing name is an error unless `lenient`. */
export function evaluateExpression(source: string, vars: Record<string, unknown>, options: EvalOptions = {}): unknown {
  const lenient = options.lenient ?? false;
  const node = compile(source);
  const value = evalNode(node, vars, lenient);
  if (isUndefined(value) && !lenient) {
    throw new TemplateError(`'${rootName(source)}' is undefined`);
  }
  return finalize(value);
}

function rootName(source: string): string {
  const m = /[A-Za-z_][A-Za-z0-9_.]*/.exec(source);
  return m ? m[0] : source.trim();
}

const SINGLE = /^\s*\{\{([\s\S]*?)\}\}\s*$/;

export function containsTemplate(text: string): boolean {
  return text.includes("{{") || text.includes("{%") || text.includes("{#");
}

/**
 * Renders a string. A string that is exactly one `{{ expression }}` keeps the type of its value; anything else
 * renders to text. Block tags (`{% %}`) are reported as unsupported in previews.
 */
export function renderString(text: string, vars: Record<string, unknown>, options: EvalOptions = {}): unknown {
  if (!containsTemplate(text)) return text;
  if (text.includes("{%")) throw new TemplateError("block tags are not supported in previews");
  const single = SINGLE.exec(text);
  if (single && !(single[1] as string).includes("}}") && !(single[1] as string).includes("{{")) {
    return evaluateExpression((single[1] as string).trim(), vars, options);
  }
  return text.replace(/\{\{([\s\S]*?)\}\}/g, (_m, expr: string) => toText(evaluateExpression(expr.trim(), vars, options)));
}

/** Renders every string inside a JSON-like value. */
export function renderValue(value: unknown, vars: Record<string, unknown>, options: EvalOptions = {}): unknown {
  if (typeof value === "string") return renderString(value, vars, options);
  if (Array.isArray(value)) return value.map((v) => renderValue(v, vars, options));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderValue(v, vars, options);
    return out;
  }
  return value;
}

/** Syntax check of a template string: returns an error message, or null when every `{{ }}` parses. */
export function checkTemplate(text: string): string | null {
  if (!containsTemplate(text)) return null;
  const open = (text.match(/\{\{/g) ?? []).length;
  const close = (text.match(/\}\}/g) ?? []).length;
  if (open !== close) return "unbalanced '{{' and '}}'";
  const re = /\{\{([\s\S]*?)\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const expr = (m[1] as string).trim();
    if (!expr) return "empty expression";
    try {
      compile(expr);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
  return null;
}

/** The dotted paths a template reads (`input.order_id`, `steps.lookup.output.total`). */
export function referencedPaths(text: string): string[] {
  const out = new Set<string>();
  const re = /\{\{([\s\S]*?)\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const expr = (m[1] as string)
      .replace(/(['"])(?:\\.|(?!\1).)*\1/g, "''")
      .replace(/\|\s*[A-Za-z_][A-Za-z0-9_]*/g, " ")
      .replace(/\bis\s+(?:not\s+)?[A-Za-z_][A-Za-z0-9_]*/g, " ");
    const paths = expr.match(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*/g) ?? [];
    for (const p of paths) {
      const root = p.split(".")[0] as string;
      if (KEYWORDS.has(root) || ["true", "false", "none", "True", "False", "None"].includes(root)) continue;
      out.add(p);
    }
  }
  return [...out];
}

/** The step ids a template reads through `steps.<id>`. */
export function referencedSteps(text: string): string[] {
  const out = new Set<string>();
  for (const p of referencedPaths(text)) {
    const parts = p.split(".");
    if (parts[0] === "steps" && parts[1]) out.add(parts[1]);
  }
  return [...out];
}
