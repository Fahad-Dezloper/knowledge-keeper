/**
 * The rule Tirion 0.5.0 documents for `--session-id`: a UUID or a slug of ASCII letters, digits,
 * `.`, `_` and `-`, at most 128 characters, starting with a letter or digit. `sess_` is Tirion's own
 * prefix. Ids are compared without regard to case, so we keep ours lower case.
 */
export function isAllowedSessionId(id: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id) && !id.toLowerCase().startsWith("sess_");
}

export function keeperSessionId(itemId: string, uuid: string): string {
  const id = `keeper-${itemId}-${uuid}`.toLowerCase();
  if (!isAllowedSessionId(id)) throw new Error(`Not a session id Tirion accepts: ${id}`);
  return id;
}
