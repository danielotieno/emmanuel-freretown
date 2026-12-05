/** Layout classes the public pages share (DESIGN.md §4). */

/** The page's column: 16px gutters on phones, 24px from sm, 40px from lg. */
export const SHELL = "mx-auto w-full max-w-content px-4 sm:px-6 lg:px-10";

/** The space above a section: 96px, 144px from md (DESIGN.md §10 rule 9). */
export const SECTION = "pt-24 md:pt-36";

/** The space above a band: 56px, 96px from md. */
export const BAND = "pt-14 md:pt-24";

/** A section's opening: its title in 7 columns, a line about it in the last 4. */
export const HEADER = "grid gap-4 lg:grid-cols-12 lg:items-end lg:gap-8";

/** A link inside muted text: ink, underlined, blue on hover. */
export const INLINE_LINK =
  "text-ink underline decoration-line-strong underline-offset-4 transition-colors hover:text-brand hover:decoration-brand";
