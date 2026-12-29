/**
 * Escapes C0/C1 control characters, newlines, and Unicode bidirectional control
 * characters into visible escape sequences for human-facing terminal output.
 *
 * Never use this on persisted data, cryptographic hashes, or `--json` output:
 * it is strictly a presentation-layer guard against terminal escape / spoofed
 * line injection from untrusted filenames, MCP server names, or messages.
 */
const UNSAFE_TERMINAL_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeForTerminal(value: string): string {
  return value.replace(UNSAFE_TERMINAL_RE, (ch) => {
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    const code = ch.charCodeAt(0);
    if (code < 0x100) {
      return `\\x${code.toString(16).padStart(2, "0")}`;
    }
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}
