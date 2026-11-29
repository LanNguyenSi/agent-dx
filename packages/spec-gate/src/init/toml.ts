/**
 * A TOML basic string (`"..."`): the quote and the backslash are escaped,
 * so is every control character, and a newline becomes `\n`. Nothing of the
 * text can end the string early or start another key, whatever it holds
 * (three quotes in a row included: each one is escaped).
 */
export function tomlString(value: string): string {
  let escaped = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22) escaped += '\\"';
    else if (code === 0x5c) escaped += "\\\\";
    else if (code === 0x08) escaped += "\\b";
    else if (code === 0x09) escaped += "\\t";
    else if (code === 0x0a) escaped += "\\n";
    else if (code === 0x0c) escaped += "\\f";
    else if (code === 0x0d) escaped += "\\r";
    else if (code < 0x20 || code === 0x7f) {
      escaped += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      escaped += value[index];
    }
  }
  return `"${escaped}"`;
}
