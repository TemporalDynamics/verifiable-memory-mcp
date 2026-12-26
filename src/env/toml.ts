/**
 * Strict, self-contained structural TOML 1.0 subset parser for Codex MCP config files.
 *
 * Security invariants:
 *  - Structural separation between keys and values at the lexer/parser level:
 *    values (strings, multi-line strings, arrays, nested inline tables) are
 *    parsed by grammar rules and NEVER regex-scanned for key names.
 *  - Fail-closed on any ambiguous, malformed, unclosed, or conflicting syntax:
 *    returns `{ ok: false, reason }` with a fixed generic error category
 *    (NEVER echoing raw file text or secret values in error messages).
 */

export type TomlValue =
  | string
  | number
  | boolean
  | TomlValue[]
  | { [key: string]: TomlValue };

export type TomlTable = { [key: string]: TomlValue };

export type TomlParseResult =
  | { readonly ok: true; readonly value: TomlTable }
  | { readonly ok: false; readonly code: string };

class TomlSyntaxError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

class TomlParser {
  private pos = 0;
  private readonly len: number;

  constructor(private readonly src: string) {
    this.len = src.length;
  }

  parseDocument(): TomlTable {
    const root: TomlTable = Object.create(null);
    const explicitTables = new Set<object>();
    const inlineTables = new Set<object>();
    let currentTable: TomlTable = root;

    while (true) {
      this.skipWsAndNewlinesAndComments();
      if (this.pos >= this.len) break;

      const ch = this.src[this.pos]!;
      if (ch === "[") {
        const isArrayTable = this.peek(1) === "[";
        if (isArrayTable) {
          this.pos += 2;
          const path = this.parseKeyPath();
          this.skipInlineWs();
          if (this.src[this.pos] !== "]" || this.peek(1) !== "]") {
            throw new TomlSyntaxError("unclosed_array_table_header");
          }
          this.pos += 2;
          this.expectEndOfLine();
          currentTable = this.ensureArrayTable(root, path, inlineTables);
        } else {
          this.pos += 1;
          const path = this.parseKeyPath();
          this.skipInlineWs();
          if (this.src[this.pos] !== "]") {
            throw new TomlSyntaxError("unclosed_table_header");
          }
          this.pos += 1;
          this.expectEndOfLine();
          currentTable = this.ensureExplicitTable(root, path, explicitTables, inlineTables);
        }
      } else {
        const path = this.parseKeyPath();
        this.skipInlineWs();
        if (this.src[this.pos] !== "=") {
          throw new TomlSyntaxError("expected_equals");
        }
        this.pos += 1;
        this.skipInlineWs();
        const val = this.parseValue(inlineTables);
        this.expectEndOfLine();
        this.assignKeyPath(currentTable, path, val, inlineTables);
      }
    }

    return toPlainObject(root) as TomlTable;
  }

  private peek(offset = 0): string | undefined {
    return this.src[this.pos + offset];
  }

  private skipInlineWs(): void {
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === " " || ch === "\t") {
        this.pos++;
      } else {
        break;
      }
    }
  }

  private skipComment(): void {
    if (this.src[this.pos] === "#") {
      while (this.pos < this.len && this.src[this.pos] !== "\n") {
        this.pos++;
      }
    }
  }

  private skipWsAndNewlinesAndComments(): void {
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        this.pos++;
      } else if (ch === "#") {
        this.skipComment();
      } else {
        break;
      }
    }
  }

  private expectEndOfLine(): void {
    this.skipInlineWs();
    if (this.pos >= this.len) return;
    if (this.src[this.pos] === "#") {
      this.skipComment();
    }
    if (this.pos >= this.len) return;
    if (this.src[this.pos] === "\r") {
      this.pos++;
      if (this.src[this.pos] === "\n") this.pos++;
      return;
    }
    if (this.src[this.pos] === "\n") {
      this.pos++;
      return;
    }
    throw new TomlSyntaxError("unexpected_trailing_tokens");
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    while (true) {
      this.skipInlineWs();
      parts.push(this.parseSimpleKey());
      this.skipInlineWs();
      if (this.src[this.pos] === ".") {
        this.pos++;
        continue;
      }
      break;
    }
    if (parts.length === 0) throw new TomlSyntaxError("empty_key");
    return parts;
  }

  private parseSimpleKey(): string {
    const ch = this.src[this.pos];
    if (ch === '"') {
      if (this.peek(1) === '"' && this.peek(2) === '"') {
        throw new TomlSyntaxError("multiline_key_disallowed");
      }
      return this.parseBasicString();
    }
    if (ch === "'") {
      if (this.peek(1) === "'" && this.peek(2) === "'") {
        throw new TomlSyntaxError("multiline_key_disallowed");
      }
      return this.parseLiteralString();
    }
    const start = this.pos;
    while (this.pos < this.len && /[A-Za-z0-9_-]/.test(this.src[this.pos]!)) {
      this.pos++;
    }
    if (this.pos === start) {
      throw new TomlSyntaxError("invalid_key");
    }
    return this.src.slice(start, this.pos);
  }

  private parseValue(inlineTables: Set<object>): TomlValue {
    if (this.pos >= this.len) throw new TomlSyntaxError("unexpected_eof_value");
    const ch = this.src[this.pos]!;

    if (ch === '"') {
      if (this.peek(1) === '"' && this.peek(2) === '"') {
        return this.parseMultilineBasicString();
      }
      return this.parseBasicString();
    }
    if (ch === "'") {
      if (this.peek(1) === "'" && this.peek(2) === "'") {
        return this.parseMultilineLiteralString();
      }
      return this.parseLiteralString();
    }
    if (ch === "[") {
      return this.parseArray(inlineTables);
    }
    if (ch === "{") {
      return this.parseInlineTable(inlineTables);
    }

    // Bare scalar: boolean, number, or date/time
    const start = this.pos;
    while (this.pos < this.len) {
      const c = this.src[this.pos]!;
      if (c === "\n" || c === "\r" || c === "#" || c === "," || c === "]" || c === "}") {
        break;
      }
      this.pos++;
    }
    const raw = this.src.slice(start, this.pos).trim();
    if (!raw) throw new TomlSyntaxError("empty_scalar_value");
    if (raw === "true") return true;
    if (raw === "false") return false;

    // Numeric literals (decimal, hex, oct, bin, float, inf, nan)
    const normalizedNum = raw.replace(/_/g, "");
    if (/^[+-]?(?:inf|nan)$/.test(normalizedNum)) {
      return Number.NaN;
    }
    if (/^0x[0-9a-fA-F]+$/.test(normalizedNum)) return parseInt(normalizedNum, 16);
    if (/^0o[0-7]+$/.test(normalizedNum)) return parseInt(normalizedNum.slice(2), 8);
    if (/^0b[01]+$/.test(normalizedNum)) return parseInt(normalizedNum.slice(2), 2);
    if (/^[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(normalizedNum)) {
      return Number(normalizedNum);
    }

    // RFC 3339 date/time literals
    if (
      /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(raw) ||
      /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ) {
      return raw;
    }

    throw new TomlSyntaxError("invalid_scalar_value");
  }

  private parseBasicString(): string {
    this.pos++; // skip opening "
    let out = "";
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === '"') {
        this.pos++;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        throw new TomlSyntaxError("unclosed_basic_string");
      }
      if (ch === "\\") {
        this.pos++;
        out += this.parseEscapeSequence();
      } else {
        out += ch;
        this.pos++;
      }
    }
    throw new TomlSyntaxError("unclosed_basic_string");
  }

  private parseMultilineBasicString(): string {
    this.pos += 3; // skip """
    // Trim immediate newline after opening delimiter per TOML 1.0
    if (this.src[this.pos] === "\r" && this.peek(1) === "\n") {
      this.pos += 2;
    } else if (this.src[this.pos] === "\n") {
      this.pos += 1;
    }

    let out = "";
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === '"' && this.peek(1) === '"' && this.peek(2) === '"') {
        // Count consecutive quotes (up to 5 allowed: 1-2 content quotes + 3 closing quotes)
        let qCount = 0;
        while (this.src[this.pos + qCount] === '"') qCount++;
        if (qCount > 5) throw new TomlSyntaxError("too_many_quotes_in_multiline_string");
        out += '"'.repeat(qCount - 3);
        this.pos += qCount;
        return out;
      }
      if (ch === "\\") {
        this.pos++;
        // Line-ending backslash trims whitespace and newlines
        let look = this.pos;
        while (look < this.len && (this.src[look] === " " || this.src[look] === "\t")) look++;
        if (this.src[look] === "\r" || this.src[look] === "\n") {
          this.pos = look;
          while (
            this.pos < this.len &&
            (this.src[this.pos] === " " ||
              this.src[this.pos] === "\t" ||
              this.src[this.pos] === "\r" ||
              this.src[this.pos] === "\n")
          ) {
            this.pos++;
          }
          continue;
        }
        out += this.parseEscapeSequence();
      } else {
        out += ch;
        this.pos++;
      }
    }
    throw new TomlSyntaxError("unclosed_multiline_basic_string");
  }

  private parseLiteralString(): string {
    this.pos++; // skip '
    const start = this.pos;
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === "'") {
        const res = this.src.slice(start, this.pos);
        this.pos++;
        return res;
      }
      if (ch === "\n" || ch === "\r") {
        throw new TomlSyntaxError("unclosed_literal_string");
      }
      this.pos++;
    }
    throw new TomlSyntaxError("unclosed_literal_string");
  }

  private parseMultilineLiteralString(): string {
    this.pos += 3; // skip '''
    if (this.src[this.pos] === "\r" && this.peek(1) === "\n") {
      this.pos += 2;
    } else if (this.src[this.pos] === "\n") {
      this.pos += 1;
    }
    let out = "";
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === "'" && this.peek(1) === "'" && this.peek(2) === "'") {
        let qCount = 0;
        while (this.src[this.pos + qCount] === "'") qCount++;
        if (qCount > 5) throw new TomlSyntaxError("too_many_quotes_in_multiline_literal");
        out += "'".repeat(qCount - 3);
        this.pos += qCount;
        return out;
      }
      out += ch;
      this.pos++;
    }
    throw new TomlSyntaxError("unclosed_multiline_literal_string");
  }

  private parseEscapeSequence(): string {
    if (this.pos >= this.len) throw new TomlSyntaxError("incomplete_escape");
    const esc = this.src[this.pos++]!;
    switch (esc) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u": {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new TomlSyntaxError("invalid_unicode_escape");
        this.pos += 4;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      case "U": {
        const hex = this.src.slice(this.pos, this.pos + 8);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new TomlSyntaxError("invalid_unicode_escape");
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff) throw new TomlSyntaxError("invalid_unicode_escape");
        this.pos += 8;
        return String.fromCodePoint(cp);
      }
      default:
        throw new TomlSyntaxError("invalid_escape_sequence");
    }
  }

  private parseArray(inlineTables: Set<object>): TomlValue[] {
    this.pos++; // skip [
    const arr: TomlValue[] = [];
    while (true) {
      this.skipWsAndNewlinesAndComments();
      if (this.pos >= this.len) throw new TomlSyntaxError("unclosed_array");
      if (this.src[this.pos] === "]") {
        this.pos++;
        return arr;
      }
      arr.push(this.parseValue(inlineTables));
      this.skipWsAndNewlinesAndComments();
      if (this.pos >= this.len) throw new TomlSyntaxError("unclosed_array");
      const sep = this.src[this.pos]!;
      if (sep === ",") {
        this.pos++;
        continue;
      }
      if (sep === "]") {
        this.pos++;
        return arr;
      }
      throw new TomlSyntaxError("expected_comma_or_closing_bracket");
    }
  }

  private parseInlineTable(inlineTables: Set<object>): TomlTable {
    this.pos++; // skip {
    const table: TomlTable = Object.create(null);
    inlineTables.add(table);

    this.skipInlineWs();
    if (this.src[this.pos] === "}") {
      this.pos++;
      return table;
    }

    while (true) {
      this.skipInlineWs();
      if (this.pos >= this.len) throw new TomlSyntaxError("unclosed_inline_table");
      if (this.src[this.pos] === "\n" || this.src[this.pos] === "\r") {
        throw new TomlSyntaxError("newline_in_inline_table");
      }
      const keyPath = this.parseKeyPath();
      this.skipInlineWs();
      if (this.src[this.pos] !== "=") {
        throw new TomlSyntaxError("expected_equals_in_inline_table");
      }
      this.pos++;
      this.skipInlineWs();
      const val = this.parseValue(inlineTables);
      this.assignKeyPath(table, keyPath, val, inlineTables);
      this.skipInlineWs();
      if (this.pos >= this.len) throw new TomlSyntaxError("unclosed_inline_table");
      const sep = this.src[this.pos]!;
      if (sep === ",") {
        this.pos++;
        this.skipInlineWs();
        if (this.src[this.pos] === "}") {
          throw new TomlSyntaxError("trailing_comma_in_inline_table");
        }
        continue;
      }
      if (sep === "}") {
        this.pos++;
        return table;
      }
      throw new TomlSyntaxError("expected_comma_or_closing_brace");
    }
  }

  private ensureExplicitTable(
    root: TomlTable,
    keyPath: readonly string[],
    explicitTables: Set<object>,
    inlineTables: Set<object>
  ): TomlTable {
    let cursor: TomlTable = root;
    for (let i = 0; i < keyPath.length; i++) {
      const seg = keyPath[i]!;
      const existing = cursor[seg];
      if (existing === undefined) {
        const next: TomlTable = Object.create(null);
        cursor[seg] = next;
        cursor = next;
      } else if (Array.isArray(existing)) {
        const last = existing[existing.length - 1];
        if (!isTableObject(last) || i === keyPath.length - 1) {
          throw new TomlSyntaxError("conflicting_table_header");
        }
        cursor = last;
      } else if (isTableObject(existing)) {
        if (inlineTables.has(existing)) {
          throw new TomlSyntaxError("cannot_extend_inline_table");
        }
        if (i === keyPath.length - 1 && explicitTables.has(existing)) {
          throw new TomlSyntaxError("duplicate_table_header");
        }
        cursor = existing;
      } else {
        throw new TomlSyntaxError("conflicting_table_header");
      }
    }
    explicitTables.add(cursor);
    return cursor;
  }

  private ensureArrayTable(
    root: TomlTable,
    keyPath: readonly string[],
    inlineTables: Set<object>
  ): TomlTable {
    let cursor: TomlTable = root;
    for (let i = 0; i < keyPath.length - 1; i++) {
      const seg = keyPath[i]!;
      const existing = cursor[seg];
      if (existing === undefined) {
        const next: TomlTable = Object.create(null);
        cursor[seg] = next;
        cursor = next;
      } else if (Array.isArray(existing)) {
        const last = existing[existing.length - 1];
        if (!isTableObject(last)) throw new TomlSyntaxError("conflicting_array_table");
        cursor = last;
      } else if (isTableObject(existing)) {
        if (inlineTables.has(existing)) throw new TomlSyntaxError("cannot_extend_inline_table");
        cursor = existing;
      } else {
        throw new TomlSyntaxError("conflicting_array_table");
      }
    }
    const lastSeg = keyPath[keyPath.length - 1]!;
    const existing = cursor[lastSeg];
    const item: TomlTable = Object.create(null);
    if (existing === undefined) {
      cursor[lastSeg] = [item];
    } else if (Array.isArray(existing)) {
      existing.push(item);
    } else {
      throw new TomlSyntaxError("conflicting_array_table");
    }
    return item;
  }

  private assignKeyPath(
    target: TomlTable,
    keyPath: readonly string[],
    value: TomlValue,
    inlineTables: Set<object>
  ): void {
    let cursor = target;
    for (let i = 0; i < keyPath.length - 1; i++) {
      const seg = keyPath[i]!;
      const existing = cursor[seg];
      if (existing === undefined) {
        const next: TomlTable = Object.create(null);
        cursor[seg] = next;
        cursor = next;
      } else if (isTableObject(existing)) {
        if (inlineTables.has(existing)) {
          throw new TomlSyntaxError("cannot_extend_inline_table");
        }
        cursor = existing;
      } else {
        throw new TomlSyntaxError("conflicting_dotted_key");
      }
    }
    const leaf = keyPath[keyPath.length - 1]!;
    if (Object.prototype.hasOwnProperty.call(cursor, leaf)) {
      throw new TomlSyntaxError("duplicate_key");
    }
    cursor[leaf] = value;
  }
}

function isTableObject(v: unknown): v is TomlTable {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toPlainObject(val: TomlValue): TomlValue {
  if (Array.isArray(val)) return val.map(toPlainObject);
  if (isTableObject(val)) {
    // Null prototype preserves `__proto__`, `constructor`, and `prototype`
    // as own enumerable data properties instead of invoking Object.prototype setters.
    const out: Record<string, TomlValue> = Object.create(null);
    for (const k of Object.keys(val)) {
      out[k] = toPlainObject(val[k]!);
    }
    return out;
  }
  return val;
}

export function parseTomlStrict(content: string): TomlParseResult {
  try {
    const parser = new TomlParser(content);
    return { ok: true, value: parser.parseDocument() };
  } catch (error) {
    if (error instanceof TomlSyntaxError) {
      return { ok: false, code: error.code };
    }
    return { ok: false, code: "toml_parse_error" };
  }
}
