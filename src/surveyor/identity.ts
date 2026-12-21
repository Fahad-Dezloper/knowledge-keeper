/**
 * Joins the different names and addresses one person used. `git blame` has already applied
 * `.mailmap`. Names never leave the Surveyor: callers get an opaque person id.
 */

export interface Identity {
  readonly name: string;
  readonly email: string;
}

/** `123+login@users.noreply.github.com` or `login@users.noreply.github.com`. */
export function noreplyLogin(email: string): string | undefined {
  return /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i.exec(email)?.[1]?.toLowerCase();
}

export const isBot = ({ name, email }: Identity): boolean =>
  /\[bot\]$/i.test(name.trim()) || /\[bot\]@/i.test(email) || /^(dependabot|renovate)(-bot)?$/i.test(name.trim());

/**
 * Two identities are one person if they share a name ignoring case, or an email address, or one's
 * GitHub noreply login equals the other's name. Returns a person id for each `name <email>` key.
 */
export function mergeIdentities(identities: readonly Identity[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (token: string): string => {
    let root = token;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(token, root);
    return root;
  };
  const union = (a: string, b: string): void => {
    for (const token of [a, b]) if (!parent.has(token)) parent.set(token, token);
    const [ra, rb] = [find(a), find(b)].sort((x, y) => x.localeCompare(y));
    if (ra !== undefined && rb !== undefined) parent.set(rb, ra);
  };
  const keyOf = ({ name, email }: Identity): string => `${name} <${email}>`;

  for (const identity of identities) {
    const self = `id:${keyOf(identity)}`;
    union(self, self);
    const name = identity.name.trim().toLowerCase().replace(/\s+/g, " ");
    const email = identity.email.trim().toLowerCase();
    if (name !== "") union(self, `name:${name}`);
    if (email !== "") union(self, `email:${email}`);
    const login = noreplyLogin(email);
    if (login !== undefined) union(self, `name:${login}`);
  }

  const people = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const identity of identities) {
    const root = find(`id:${keyOf(identity)}`);
    if (!ids.has(root)) ids.set(root, `person-${String(ids.size + 1)}`);
    people.set(keyOf(identity), ids.get(root) ?? "");
  }
  return people;
}
