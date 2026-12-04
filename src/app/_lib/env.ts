import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";
import { publicHostname } from "@/lib/hosts";
import { readPublicKey } from "@/modules/elections";
import { smsProviderFromEnv, type JobQueue, type SmsProvider } from "@/modules/notifications";
import { isDeployed } from "./deployed";

/** The Worker's env (bindings, vars and secrets) for this request. */
export async function getEnv(): Promise<Record<string, unknown>> {
  const { env } = await getCloudflareContext({ async: true });
  return env as unknown as Record<string, unknown>;
}

/** A string var or secret from the env; empty if it isn't set. */
export function secret(env: Record<string, unknown>, name: string): string {
  const value = env[name];
  return typeof value === "string" ? value : "";
}

const text = secret;

/**
 * Automated-test mode (Playwright, issue #16): SMS go nowhere and every OTP code is
 * `TEST_OTP_CODE`, so a test can finish the journey without a phone. On only when all three
 * hold: `E2E_TEST_MODE=1`, no Mobile Sasa token, and the environment isn't staging or
 * production. Any one of those missing turns it off, so it can't reach real members.
 */
export function isTestMode(env: Record<string, unknown>): boolean {
  return (
    text(env, "E2E_TEST_MODE") === "1" && !text(env, "MOBILESASA_API_TOKEN") && !isDeployed(env)
  );
}

export const TEST_OTP_CODE = "000000";

const testSink: SmsProvider = {
  send: async () => ({ outcome: "accepted", messageId: "test-mode" }),
  balance: async () => 0,
};

export function smsProvider(env: Record<string, unknown>): SmsProvider {
  return isTestMode(env) ? testSink : smsProviderFromEnv(env);
}

/** Cloudflare's always-pass test site key, for local runs and tests only. */
const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000AA";

/** The public Turnstile site key: the `TURNSTILE_SITE_KEY` var, or the test key locally. */
export function turnstileSiteKey(env: Record<string, unknown>): string {
  const key = text(env, "TURNSTILE_SITE_KEY");
  if (key) return key;
  return isDeployed(env) ? "" : TURNSTILE_TEST_SITE_KEY;
}

/** The job queue, or one that does nothing where the binding is missing (`next start`). */
export function jobQueue(env: Record<string, unknown>): JobQueue {
  const queue = env.JOBS as JobQueue | undefined;
  return queue ?? { send: async () => undefined, sendBatch: async () => undefined };
}

/**
 * The public site's hostname for this request, for the last line of an OTP SMS (the member's
 * phone then fills the code into this page, D65); undefined on a host that isn't the public
 * site, and wherever `OTP_SMS_FILL_LINE` isn't "1". The line adds `@`, `#` and a line break to
 * the one SMS nobody can register without, so each environment turns it on only once a real
 * code has arrived intact there, and can turn it off again without a deploy of new code.
 */
export async function webOtpHost(): Promise<string | undefined> {
  if (text(await getEnv(), "OTP_SMS_FILL_LINE") !== "1") return undefined;
  return publicHostname((await headers()).get("host"));
}

/**
 * The visitor's IP: Cloudflare's `CF-Connecting-IP`, which Cloudflare sets on every request and
 * a client can't override. Locally (no Cloudflare) the first `X-Forwarded-For` entry, or a
 * placeholder.
 */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return h.get("cf-connecting-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

/**
 * The election public keys pinned in this Worker's release (ADR 0004 §1): `ELECTION_PUBLIC_KEYS`,
 * a var in `wrangler.jsonc` of the environment that runs the vote, never a secret or a dashboard
 * setting, so the key is part of the tagged commit and of the deployed version. An object from
 * election id to the key's 65 bytes in hex (or base64); `.dev.vars` may give it as JSON text.
 * The key for `electionId`, or null when none is pinned or it isn't a P-256 key.
 */
export function pinnedElectionKey(
  env: Record<string, unknown>,
  electionId: string,
): Uint8Array | null {
  let pins = env.ELECTION_PUBLIC_KEYS;
  if (typeof pins === "string") {
    try {
      pins = JSON.parse(pins);
    } catch {
      return null;
    }
  }
  if (!pins || typeof pins !== "object" || !Object.hasOwn(pins, electionId)) return null;
  const value = (pins as Record<string, unknown>)[electionId];
  return typeof value === "string" ? readPublicKey(value) : null;
}
