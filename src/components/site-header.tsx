import Link from "next/link";
import type { ReactNode } from "react";
import crest from "./crest.webp";
import { getOnlineVotingState } from "@/app/_lib/public-data";
import { headerPillHref } from "@/components/header-pill";
import { LanguageSwitch } from "@/components/language-switch";
import { PendingLink } from "@/components/pending-link";
import type { Locale } from "@/i18n/locale";
import { m } from "@/paraglide/messages";

/**
 * The header on every public page: the parish lockup (crest and name, DESIGN.md §1), the main
 * navigation, the Give pill, the blue pill (Register, or Vote while online voting is open) and the
 * language switch. About (/about) and Give (/give) are pages of
 * their own; the other links go to the homepage's sections. The crest is the Diocese of Mombasa coat of arms, from a
 * scan, until the official file arrives (#87).
 *
 * The navigation is plain links with no JavaScript. On phones the links sit in a row under
 * the lockup rather than behind a menu button, so older members see them straight away. The row
 * wraps rather than scrolls, so every link stays on screen at 360px in both languages.
 */
export async function SiteHeader({
  locale,
  current,
}: {
  locale: Locale;
  /** The page being shown, where the header changes for it. */
  current?: "/about" | "/give" | "/registration" | "/registration/status" | "/vote";
}) {
  const o = { locale };
  // On the form and ballot screens their own button is the page's one solid pill (DESIGN.md §2),
  // and Give is left off, so giving never reads as part of registering or voting (D78).
  const outlined =
    current === "/registration" || current === "/registration/status" || current === "/vote";
  const give = outlined ? null : { label: m.nav_give({}, o), current: current === "/give" };
  // The site's one solid blue pill (DESIGN.md §2), the same at every width: Register, since
  // registering is what the site exists for, or Vote while online voting is open (#248, D79),
  // read from the same cache as the homepage's band. Outlined where the form's or ballot's own
  // button takes that place. A plain link, not <Link>: Turnstile's CSP is set per page load
  // (src/lib/csp.ts).
  const href = headerPillHref(await getOnlineVotingState());
  const label = href === "/vote" ? m.nav_vote({}, o) : m.nav_register({}, o);
  const pill = (className: string) => (
    <PendingLink
      href={href}
      aria-current={current === href ? "page" : undefined}
      className={`header-pill ${className} ${
        outlined
          ? "border-brand bg-paper text-brand hover:bg-mist"
          : "bg-brand text-paper hover:bg-brand-deep"
      }`}
    >
      {label}
    </PendingLink>
  );
  const links = [
    ["/about", m.nav_about({}, o)],
    ["/#services", m.nav_services({}, o)],
    ["/#ministries", m.nav_ministries({}, o)],
    ["/#visit", m.nav_visit({}, o)],
  ] as const;
  return (
    <header className="mx-auto w-full max-w-content px-4 pt-4 sm:px-6 sm:pt-6 lg:px-10">
      <div className="flex items-center justify-between gap-4">
        <Link
          href="/"
          prefetch={false}
          className="flex min-w-0 items-center gap-3 text-ink no-underline"
        >
          <Crest className="h-10 w-auto shrink-0 sm:h-11" />
          {/* Read as the full name, in one piece; the two visual lines are hidden from readers. */}
          <span className="sr-only">{m.site_name({}, o)}</span>
          <span aria-hidden="true" className="min-w-0 leading-tight">
            <span className="block font-display text-[1.375rem] leading-none tracking-[-0.01em]">
              {m.site_name_short({}, o)}
            </span>
            <span className="mt-1 block truncate text-small text-ink-muted">
              {m.site_name_place({}, o)}
            </span>
          </span>
        </Link>
        <div className="flex items-center gap-3">
          <NavLinks
            label={m.nav_label({}, o)}
            links={links}
            current={current}
            className="hidden md:block"
          />
          {give && <GiveLink {...give} className="hidden md:inline-flex" />}
          {pill("hidden md:inline-flex")}
          <LanguageSwitch locale={locale} />
        </div>
      </div>
      <NavLinks
        label={m.nav_label({}, o)}
        links={links}
        current={current}
        className="mt-3 md:hidden"
      >
        {give && (
          <li className="px-1.5 sm:ml-auto">
            <GiveLink {...give} />
          </li>
        )}
        <li className={give ? "px-1.5" : "px-1.5 sm:ml-auto"}>{pill("")}</li>
      </NavLinks>
    </header>
  );
}

/**
 * Give: an ink pill, set apart from the section links so it is noticed. Not blue:
 * Register or Vote holds the one blue pill (DESIGN.md §2). On /give itself it is outlined.
 */
function GiveLink(props: { label: string; current: boolean; className?: string }) {
  const { label, current, className = "" } = props;
  return (
    <Link
      href="/give"
      prefetch={false}
      aria-current={current ? "page" : undefined}
      className={`header-pill ${className} ${
        current
          ? "border-ink bg-paper text-ink hover:bg-cloud"
          : "bg-ink text-paper hover:bg-night-soft"
      }`}
    >
      {label}
    </Link>
  );
}

/** The section links, used for both the phone row and the wide-screen bar. */
function NavLinks(props: {
  label: string;
  links: readonly (readonly [string, string])[];
  current?: string;
  className: string;
  children?: ReactNode;
}) {
  const { label, links, current, className, children } = props;
  return (
    <nav aria-label={label} className={className}>
      <ul className="-mx-1.5 flex flex-wrap items-center text-button font-normal sm:-mx-2 sm:gap-x-1 md:mx-0">
        {links.map(([href, text]) => (
          <li key={href}>
            <a
              href={href}
              aria-current={href === current ? "page" : undefined}
              className="nav-link"
            >
              {text}
            </a>
          </li>
        ))}
        {children}
      </ul>
    </nav>
  );
}

/** The crest image. Decorative: the parish name always stands beside it. */
export function Crest({ className }: { className?: string }) {
  return (
    // A plain <img>: Next's image optimiser doesn't run on Cloudflare (DESIGN.md §5).
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={crest.src}
      width={crest.width}
      height={crest.height}
      alt=""
      decoding="async"
      className={className}
    />
  );
}
