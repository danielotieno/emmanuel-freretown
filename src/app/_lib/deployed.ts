/**
 * The var naming the environment, set in `wrangler.jsonc`: "local" at the top level, "staging"
 * and "production" in theirs. It was `SENTRY_ENVIRONMENT` until Sentry was removed (D69).
 */
export const ENVIRONMENT_VAR = "APP_ENVIRONMENT";

/**
 * Whether this is the staging or production Worker. It keeps test mode, the Turnstile test key
 * and the local Cloudflare Access bypass off there, so each fails closed when this is true.
 */
export function isDeployed(env: Record<string, unknown>): boolean {
  const value = env[ENVIRONMENT_VAR];
  return value === "staging" || value === "production";
}
