# truncate: show that text was cut

Users cannot tell when `truncate(text, max)` cut their text, because it just stops.

- When text is cut, the result ends with the ellipsis character "…".
- The result is never longer than `max` characters.
- Text that already fits is returned unchanged.
- Keep the first `max` characters of the text before the ellipsis.
- Do not change the function signature.
