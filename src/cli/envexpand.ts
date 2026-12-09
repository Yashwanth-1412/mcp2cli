/**
 * `${VAR}` / `${VAR:-default}` / `$VAR` expansion for transport env and
 * header values. Applied to a COPY of the transport before execution so the
 * registry file itself is never mutated, and unresolved variables expand to
 * the empty string. Values are never logged — only the expanded copy is
 * passed to the backend.
 */

export type EnvLookup = (name: string) => string | undefined;

export function lookupFromRecord(
  env: Record<string, string | undefined>,
): EnvLookup {
  return (name: string) => env[name];
}

const REF_PATTERN =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/** Expand env refs in one string value. */
export function expandEnvRefs(value: string, lookup: EnvLookup): string {
  return value.replace(
    REF_PATTERN,
    (_match, braced: string | undefined, def: string | undefined, plain: string | undefined) => {
      const name = braced ?? plain ?? "";
      const resolved = lookup(name);
      if (resolved !== undefined) return resolved;
      if (braced !== undefined && def !== undefined) return def;
      return "";
    },
  );
}

/** Expand env refs across every value of a string map (returns a copy). */
export function expandStringMap(
  input: Record<string, string>,
  lookup: EnvLookup,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    result[key] = expandEnvRefs(value, lookup);
  }
  return result;
}
