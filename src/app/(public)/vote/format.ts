import type { Locale } from "@/i18n/locale";

const FORMATS: Record<Locale, Intl.DateTimeFormat> = {
  en: new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }),
  sw: new Intl.DateTimeFormat("sw-KE", {
    timeZone: "Africa/Nairobi",
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "numeric",
    minute: "2-digit",
  }),
};

/** A voting time as members read it: stored in UTC, shown in Nairobi time. */
export function formatVoteTime(at: Date, locale: Locale): string {
  return FORMATS[locale].format(at);
}
