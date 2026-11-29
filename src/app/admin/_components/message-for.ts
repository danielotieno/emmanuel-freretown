/**
 * The message for a code a staff page reads from its URL, such as `?done=approved` (#149). Own
 * keys only: a plain index would also find what every object inherits, so `?done=constructor`
 * or `?done=toString` would put a function into the page and break it. Anything else, an array
 * from a repeated parameter included, finds nothing.
 */
export function messageFor(
  messages: Readonly<Record<string, string>>,
  code: unknown,
): string | undefined {
  return typeof code === "string" && Object.hasOwn(messages, code) ? messages[code] : undefined;
}
