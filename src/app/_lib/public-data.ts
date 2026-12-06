import { headers } from "next/headers";
import { cache } from "react";
import { getDb } from "@/app/_lib/db";
import { cachedJson, defaultEdgeCache } from "@/app/_lib/edge-cache";
import { getLogger } from "@/app/_lib/log";
import { onlineVotingState, type OnlineVotingState } from "@/modules/elections";
import { listActiveHbcs } from "@/modules/organisation";

/**
 * The public pages' few database reads, from Cloudflare's cache when it has them, so most views
 * don't touch the database (#88). A page never fails or waits long because one can't load: after
 * DB_TIMEOUT_MS it renders without it, and nothing is cached. Each is read once per request.
 */

/** The active HBCs, for the homepage's list; on any failure, none. */
export const getActiveHbcs = cache(async () =>
  cachedJson(defaultEdgeCache(), await cacheKey("hbcs-active/v1"), HBC_CACHE_SECONDS, () =>
    withTimeout(
      getDb().then((db) => listActiveHbcs(db)),
      DB_TIMEOUT_MS,
    ),
  ).catch(async (error: unknown) => {
    (await getLogger()).error("public.hbcs_failed", error);
    return [];
  }),
);

/**
 * Whether online voting is open, coming or neither: the homepage's band (#226) and the header's
 * pill (#248). On any failure, "none": the footer still links to /vote.
 */
export const getOnlineVotingState = cache(async () =>
  cachedJson(
    defaultEdgeCache(),
    await cacheKey("online-voting/v1"),
    (state) => VOTING_CACHE_SECONDS[state],
    () =>
      withTimeout(
        getDb().then((db) => onlineVotingState(db)),
        DB_TIMEOUT_MS,
      ),
  ).catch(async (error: unknown): Promise<OnlineVotingState> => {
    (await getLogger()).error("public.voting_state_failed", error);
    return "none";
  }),
);

// Long enough for a Neon compute to wake from suspend, short enough that a hung database
// doesn't hold the page.
const DB_TIMEOUT_MS = 5000;

// HBCs change only when an administrator adds or retires one, so a new name can take up to six
// hours to appear on the homepage. The registration form reads the register directly.
const HBC_CACHE_SECONDS = 6 * 60 * 60;

// How long each answer about online voting is kept (#226). Between elections, the usual state,
// "none" is kept as long as the HBC list, so public pages don't wake Neon (#88): a new
// election's band can take up to six hours to appear after its nominations open, days before
// voting. "coming" is kept an hour, so the open band and the header's Vote pill can be an hour
// late; until then the coming band already leads to /vote, which always reads the database.
// "open" is kept five minutes, so both go soon after voting closes; Neon is awake on voting day
// anyway.
const VOTING_CACHE_SECONDS: Record<OnlineVotingState, number> = {
  none: 6 * 60 * 60,
  coming: 60 * 60,
  open: 5 * 60,
};

/**
 * A cache key on this request's own host, so staging and production (one Cloudflare zone) never
 * share an entry. Bump a name's version if the cached shape changes, or to refresh it everywhere
 * at once (docs/operations/environments.md).
 */
async function cacheKey(name: string): Promise<string> {
  // Hostname only, without a port or trailing dot, so odd forms of one host share one entry.
  const host = (await headers()).get("host") ?? "localhost";
  const hostname = new URL(`https://${host}`).hostname.replace(/\.$/, "");
  return `https://${hostname}/_cache/${name}`;
}

/** Rejects if the promise hasn't settled in time. The query itself carries on, unawaited. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
