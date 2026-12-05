import type { Metadata } from "next";
import Link from "next/link";
import { getLocale } from "@/app/_lib/i18n";
import { ArrowIcon } from "@/components/icons";
import { SiteHeader } from "@/components/site-header";
import { CHURCH_OFFICE } from "@/lib/church-office";
import { m } from "@/paraglide/messages";
import { HEADER, INLINE_LINK, SECTION, SHELL } from "../shell";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  return {
    title: `${m.nav_give({}, { locale })} · ${m.site_name({}, { locale })}`,
    description: m.give_meta_description({}, { locale }),
  };
}

/**
 * Give: how to support the parish (M-Pesa first, then in person), where gifts go, and thanks.
 * Static text: no database, no photos (CLAUDE.md rule 10), no client JavaScript of its own.
 * The Pay Bill number lives in CHURCH_OFFICE.
 */
export default async function GivePage() {
  const locale = await getLocale();
  const o = { locale };
  const { paybill, paybillName } = CHURCH_OFFICE;
  const steps = [
    m.give_mpesa_step_1({}, o),
    m.give_mpesa_step_2({ paybill }, o),
    m.give_mpesa_step_3({}, o),
    m.give_mpesa_step_4({ name: paybillName }, o),
  ];
  const otherWays = [
    [m.give_other_service_title({}, o), m.give_other_service_body({}, o)],
    [m.give_other_office_title({}, o), m.give_other_office_body({}, o)],
  ] as const;
  const impact = [
    [m.give_impact_ministry_title({}, o), m.give_impact_ministry_body({}, o)],
    [m.give_impact_building_title({}, o), m.give_impact_building_body({}, o)],
    [m.give_impact_outreach_title({}, o), m.give_impact_outreach_body({}, o)],
    [m.give_impact_youth_title({}, o), m.give_impact_youth_body({}, o)],
  ] as const;

  return (
    <>
      <SiteHeader locale={locale} current="/give" />
      <main id="main">
        {/* The title and one paragraph, then the way most members give. */}
        <section aria-labelledby="give-heading" className={`${SHELL} pt-10 sm:pt-14 lg:pt-20`}>
          <div className="grid gap-7 lg:grid-cols-12 lg:items-end lg:gap-8">
            <h1 id="give-heading" className="max-w-[12ch] text-display lg:col-span-8">
              {m.give_title({}, o)}
            </h1>
            <p className="max-w-[44ch] text-lead text-ink-muted lg:col-span-4 lg:pb-3">
              {m.give_lead({}, o)}
            </p>
          </div>
        </section>

        {/* M-Pesa: the Pay Bill details set large, then the steps in order. */}
        <section aria-labelledby="mpesa-heading" className={`${SHELL} pt-10 sm:pt-14`}>
          <div className="tile-rise on-dark grid gap-12 rounded-[2rem] bg-night p-7 text-paper sm:p-12 lg:grid-cols-12 lg:gap-8 lg:p-16">
            <div className="lg:col-span-5">
              <h2 id="mpesa-heading" className="text-title text-paper">
                {m.give_mpesa_title({}, o)}
              </h2>
              <p className="mt-5 max-w-[40ch] text-card text-sky">{m.give_mpesa_body({}, o)}</p>
              <dl className="mt-10 border-t border-night-soft">
                <div className="border-b border-night-soft py-5">
                  <dt className="text-small text-sky">{m.give_mpesa_paybill({}, o)}</dt>
                  <dd className="mt-1 text-title text-paper tabular-nums">{paybill}</dd>
                </div>
                <div className="border-b border-night-soft py-5">
                  <dt className="text-small text-sky">{m.give_mpesa_name({}, o)}</dt>
                  <dd className="mt-2 text-subtitle text-paper">{paybillName}</dd>
                </div>
                <div className="border-b border-night-soft py-5">
                  <dt className="text-small text-sky">{m.give_mpesa_account({}, o)}</dt>
                  <dd className="mt-2 max-w-[30ch] text-subtitle text-paper">
                    {m.give_mpesa_account_value({}, o)}
                  </dd>
                </div>
              </dl>
            </div>
            <div className="lg:col-span-6 lg:col-start-7">
              <ol aria-label={m.give_mpesa_steps_label({}, o)}>
                {steps.map((step, i) => (
                  <li
                    key={step}
                    className="grid grid-cols-[2.5rem_1fr] gap-4 border-t border-night-soft py-6 last:border-b"
                  >
                    <span aria-hidden="true" className="text-subtitle text-paper">
                      {i + 1}
                    </span>
                    <span className="text-card text-paper">{step}</span>
                  </li>
                ))}
              </ol>
              <p className="mt-6 max-w-[48ch] text-card text-sky">{m.give_mpesa_receipt({}, o)}</p>
            </div>
          </div>
        </section>

        {/* In person: a ruled list, and the office for questions. */}
        <section aria-labelledby="other-heading" className={`${SHELL} ${SECTION}`}>
          <div className="grid gap-8 lg:grid-cols-12 lg:gap-8">
            <h2 id="other-heading" className="max-w-[12ch] text-title lg:col-span-5">
              {m.give_other_title({}, o)}
            </h2>
            <div className="lg:col-span-6 lg:col-start-7">
              <dl className="border-t border-ink">
                {otherWays.map(([title, body]) => (
                  <div
                    key={title}
                    className="grid gap-x-6 gap-y-2 border-b border-line py-6 sm:grid-cols-[10rem_1fr] sm:items-baseline"
                  >
                    <dt className="text-subtitle">{title}</dt>
                    <dd className="text-ink-muted">{body}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-6 text-card text-ink-muted">
                {m.give_other_questions({}, o)}{" "}
                <a href={CHURCH_OFFICE.phoneHref} className={`${INLINE_LINK} tabular-nums`}>
                  {CHURCH_OFFICE.phone}
                </a>
                .
              </p>
            </div>
          </div>
        </section>

        {/* What gifts make possible */}
        <section aria-labelledby="impact-heading" className={`${SHELL} ${SECTION}`}>
          <div className={HEADER}>
            <h2 id="impact-heading" className="text-title lg:col-span-7">
              {m.give_impact_title({}, o)}
            </h2>
            <p className="max-w-[40ch] text-lead text-ink-muted lg:col-span-4 lg:col-start-9">
              {m.give_impact_intro({}, o)}
            </p>
          </div>
          <dl className="mt-10 grid gap-x-8 md:mt-14 md:grid-cols-2 lg:grid-cols-4">
            {impact.map(([title, body]) => (
              <div key={title} className="border-t border-ink pt-6 pb-10">
                <dt className="text-subtitle">{title}</dt>
                <dd className="mt-3 max-w-[38ch] text-card text-ink-muted">{body}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* Thanks, and the verse giving rests on */}
        <section aria-labelledby="thanks-heading" className={`${SHELL} ${SECTION}`}>
          <div className="on-dark rounded-[2rem] bg-brand px-6 py-16 text-center text-paper sm:px-12 md:py-24">
            <h2 id="thanks-heading" className="mx-auto max-w-[18ch] text-title text-paper">
              {m.give_thanks_title({}, o)}
            </h2>
            <figure className="mx-auto mt-8 max-w-[46ch]">
              <blockquote className="text-lead text-mist">
                <p>“{m.give_verse_text({}, o)}”</p>
              </blockquote>
              <figcaption className="mt-5 text-small text-paper">{m.give_verse({}, o)}</figcaption>
            </figure>
            <Link href="/#services" prefetch={false} className="btn-on-dark mt-9">
              {m.home_services_title({}, o)}
              <ArrowIcon />
            </Link>
          </div>
        </section>
      </main>
    </>
  );
}
