// Cuts text to at most `max` characters; a cut text ends with the ellipsis.
export function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}
