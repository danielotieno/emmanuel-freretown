import type { Metadata } from "next";
import { getEnv, turnstileSiteKey } from "@/app/_lib/env";
import { getLocale } from "@/app/_lib/i18n";
import { SiteHeader } from "@/components/site-header";
import { m } from "@/paraglide/messages";
import { voteText } from "../text";
import { VoteForm } from "../vote-form";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  return { title: `${m.vote_results_title({}, { locale })} · ${m.site_name({}, { locale })}` };
}

/**
 * Official results (D57, D80, #228): FWO number, phone and one code, then the declared result of
 * each official election the member could vote in. Never on an open page: candidates' names
 * reveal church membership, so nothing about any election is shown before the code. Sent with
 * `Cache-Control: no-store` by the middleware, as everything under /vote is.
 */
export default async function VoteResultsPage() {
  const locale = await getLocale();
  const env = await getEnv();
  return (
    <>
      <SiteHeader locale={locale} current="/vote" />
      <main id="main" className="flex-1">
        <div className="mx-auto max-w-content px-4 pt-5 sm:px-6 sm:pt-8 lg:px-10">
          <VoteForm
            mode="results"
            text={voteText(locale)}
            turnstileSiteKey={turnstileSiteKey(env)}
          />
        </div>
      </main>
    </>
  );
}
