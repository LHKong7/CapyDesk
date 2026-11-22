/**
 * CapyDesk's environment variables: `CAPYDESK_<NAME>`. The project used to
 * be called anywhere, and the `ANYWHERE_<NAME>` variables it read still
 * work; when both are set, the new name wins. Dependency-free (CapySpark
 * processes may import it).
 */

/** The prefixes, newest first. */
export const ENV_PREFIXES = ["CAPYDESK_", "ANYWHERE_"] as const;

/** `CAPYDESK_<name>`, or else the older `ANYWHERE_<name>`. */
export function envSetting(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  for (const prefix of ENV_PREFIXES) {
    const value = env[`${prefix}${name}`];
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Remove a setting under every name (tests and child processes that must not inherit it). */
export function deleteEnvSetting(name: string, env: Record<string, string | undefined> = process.env) {
  for (const prefix of ENV_PREFIXES) delete env[`${prefix}${name}`];
}
