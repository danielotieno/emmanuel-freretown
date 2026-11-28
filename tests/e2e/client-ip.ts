import type { Page } from "@playwright/test";
import { z } from "zod";

/**
 * A client IP for one test (#175). Locally there is no Cloudflare in front, so the app trusts
 * CF-Connecting-IP as the client IP, and each page sends its own: rate limits then count per
 * test, as they count per person in production.
 *
 * Every octet is 1-254, written without a leading zero. Better Auth checks the header with
 * `z.ipv4()`, which refuses "198.51.05.17"; an address it refuses counts as no address at all,
 * and every such sign-in shares one bucket of 3 attempts in 10 seconds, so parallel tests failed
 * with "Too many attempts". Two random octets keep collisions between tests rare.
 */
export function randomClientIp(): string {
  const octet = () => 1 + Math.floor(Math.random() * 254);
  const ip = `198.51.${octet()}.${octet()}`;
  // The same check Better Auth makes, so an invalid address fails here, not as a flaky 429.
  if (!z.ipv4().safeParse(ip).success) throw new Error(`invalid test client IP ${ip}`);
  return ip;
}

/**
 * Sends a fresh client IP as CF-Connecting-IP on this page's requests to `host`, and returns it.
 * Only on requests to the app: Cloudflare's own servers (Turnstile) refuse a client-sent CF-*.
 */
export async function sendClientIp(page: Page, host: RegExp): Promise<string> {
  const ip = randomClientIp();
  await page.route(host, (route) =>
    route.continue({ headers: { ...route.request().headers(), "cf-connecting-ip": ip } }),
  );
  return ip;
}
