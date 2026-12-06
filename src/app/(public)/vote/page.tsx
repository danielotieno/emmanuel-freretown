import type { Metadata } from "next";
import { getDb } from "@/app/_lib/db";
import { getEnv, turnstileSiteKey } from "@/app/_lib/env";
import { getLocale } from "@/app/_lib/i18n";
import { ArrowIcon } from "@/components/icons";
import { SiteHeader } from "@/components/site-header";
import type { Locale } from "@/i18n/locale";
import {
  anyOfficialResults,
  listVotingSchedule,
  type ScheduledElection,
} from "@/modules/elections";
import { m } from "@/paraglide/messages";
import { formatVoteTime } from "./format";
import { voteText } from "./text";
import { VoteForm } from "./vote-form";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  return { title: `${m.vote_title({}, { locale })} · ${m.site_name({}, { locale })}` };
}

/**
 * Online voting (#34, D27, D57): the ballot when an election is open for online votes, the
 * schedule when none is. Sent with `Cache-Control: no-store` by the middleware: the answers are
 * personal and must never be kept by a browser or a cache. Titles and times only on the open
 * page: candidates appear only after a phone code. Results too (D57, D80): after the code, beside
 * the ballots, or on /vote/results, which the closed page links to once there are any.
 */
export default async function VotePage() {
  const locale = await getLocale();
  const db = await getDb();
  const schedule = await listVotingSchedule(db);
  const open = schedule.some((e) => e.openNow);
  // Only the closed page links to results: while voting is open they follow the ballots.
  const results = !open && (await anyOfficialResults(db));
  const env = await getEnv();
  return (
    <>
      <SiteHeader locale={locale} current="/vote" />
      <main id="main" className="flex-1">
        <div className="mx-auto max-w-content px-4 pt-5 sm:px-6 sm:pt-8 lg:px-10">
          {open ? (
            <VoteForm text={voteText(locale)} turnstileSiteKey={turnstileSiteKey(env)} />
          ) : (
            <Closed locale={locale} schedule={schedule} results={results} />
          )}
        </div>
      </main>
    </>
  );
}

/** No election open for online votes: what is coming, and how each is voted (D37's fallback). */
function Closed(props: { locale: Locale; schedule: ScheduledElection[]; results: boolean }) {
  const { locale, schedule, results } = props;
  const o = { locale };
  return (
    <div className="grid gap-8 pb-16 lg:grid-cols-12 lg:items-start">
      <div className="on-dark rounded-[1.75rem] bg-night p-7 text-paper sm:p-10 lg:col-span-5 lg:rounded-[2rem] lg:p-12">
        <h1 className="text-title text-paper">{m.vote_title({}, o)}</h1>
        <p className="mt-5 max-w-[46ch] text-card text-sky">{m.vote_closed_body({}, o)}</p>
      </div>
      <section
        aria-labelledby="schedule"
        className="space-y-5 lg:col-span-6 lg:col-start-7 lg:pt-12"
      >
        <h2 className="text-subtitle">{m.vote_closed_title({}, o)}</h2>
        <h3 id="schedule" className="text-card font-medium">
          {m.vote_schedule_title({}, o)}
        </h3>
        {schedule.length === 0 ? (
          <p className="text-ink-muted">{m.vote_schedule_none({}, o)}</p>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {schedule.map((e, i) => (
              <li key={i} className="space-y-1 px-5 py-4">
                <p className="text-card">
                  {e.title}
                  {e.isPilot && (
                    <span className="text-small text-ink-muted">
                      {" "}
                      ({m.vote_schedule_pilot({}, o)})
                    </span>
                  )}
                </p>
                <p className="text-ink-muted">
                  {m.vote_schedule_window(
                    {
                      opens: formatVoteTime(e.votingOpensAt, locale),
                      closes: formatVoteTime(e.votingClosesAt, locale),
                    },
                    o,
                  )}
                </p>
                <p className="text-ink-muted">
                  {e.onlineVoting ? m.vote_schedule_online({}, o) : m.vote_schedule_paper({}, o)}
                </p>
              </li>
            ))}
          </ul>
        )}
        {results && (
          <section aria-labelledby="results" className="space-y-3 pt-6">
            <h3 id="results" className="text-card font-medium">
              {m.vote_closed_results_title({}, o)}
            </h3>
            <p className="text-ink-muted">{m.vote_closed_results_body({}, o)}</p>
            {/* A plain link: the results page loads Turnstile, which a client-side navigation
                would block (src/lib/csp.ts). */}
            <a href="/vote/results" className="btn-secondary">
              {m.vote_closed_results_link({}, o)}
              <ArrowIcon />
            </a>
          </section>
        )}
      </section>
    </div>
  );
}
