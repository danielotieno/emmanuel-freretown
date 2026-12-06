"use server";

import { headers } from "next/headers";
import { getDb } from "@/app/_lib/db";
import {
  clientIp,
  getEnv,
  isTestMode,
  pinnedElectionKey,
  secret,
  smsProvider,
  TEST_OTP_CODE,
  webOtpHost,
} from "@/app/_lib/env";
import { getLocale } from "@/app/_lib/i18n";
import { getLogger } from "@/app/_lib/log";
import type { Locale } from "@/i18n/locale";
import {
  castOnlineVote,
  findVoterElections,
  findVoterResults,
  type OnlineVoteRefusal,
  type VoterSitting,
} from "@/modules/elections";
import { readFwoNumber } from "@/modules/membership";
import { reportError, SafeError } from "@/modules/observability";
import { checkPhone } from "@/modules/registration";
import { requestPhoneChallenge, verifyPhoneChallenge } from "@/modules/verification";
import { m } from "@/paraglide/messages";
import { formatVoteTime } from "./format";
import {
  CHOICE_PREFIX,
  EMPTY_VOTE_VALUES,
  isVoteStep,
  readVoteMode,
  readVoteValues,
  type ElectionView,
  type ResultView,
  type VoteState,
  type VoteMode,
  type VoteStep,
  type VoteValues,
} from "./state";

/**
 * One post of online voting (#34, D27, D57). Checks the phone, the FWO number and the
 * self-declaration (E1), sends a code (FR-2, with Turnstile and the rate limits, rule 8), then
 * verifies it: the token it buys is the sitting, good for 15 minutes for that phone. With it the
 * page lists the member's open elections and casts one vote at a time.
 *
 * Nothing in an answer before the code depends on whether a phone or FWO number is known, and
 * after it every non-match gets the same answer (rule 3). Logs carry outcomes only: never what
 * was typed, which election, or a choice (rule 2, ADR 0004 §1).
 *
 * After the code the member also sees the official results they may (D57, D80). In "results"
 * mode (/vote/results) there is no self-declaration, nothing to vote in, and only the results.
 */
export async function voteStep(previous: VoteState, form: FormData): Promise<VoteState> {
  const locale = await getLocale();
  const mode = readVoteMode(form);
  const values = readVoteValues(form);
  const step: VoteStep = isVoteStep(form.get("step")) ? (form.get("step") as VoteStep) : "details";
  const intent = form.get("intent");
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const challengeId = field("challengeId");
  const at = (next: VoteStep, extra: Partial<VoteState> = {}): VoteState => ({
    step: next,
    values,
    errors: {},
    ...extra,
    attempt: (previous?.attempt ?? 0) + 1,
  });

  if (intent === "back") return at("details");
  if (intent === "new-code") return at("review");
  if (intent === "start-over") return at("details", { values: EMPTY_VOTE_VALUES });

  try {
    const checked = checkDetails(values, locale, mode);
    if (!checked.ok) return at("details", { errors: checked.errors });
    if (step === "details") return at("review");
    if (step === "review") return await sendCode(checked.phoneE164, form, locale, at);
    if (step === "code")
      return await verifyAndList(checked.phoneE164, values, form, challengeId, mode, locale, at);
    if (step === "elections") {
      const sitting: VoterSitting = {
        fwoNumber: values.fwo,
        phone: checked.phoneE164,
        token: field("token") ?? "",
      };
      // Results mode never votes: its page has no ballot and no self-declaration.
      if (mode === "results") return await showResults(sitting, locale, at);
      if (intent === "vote") return await vote(sitting, form, locale, at);
      return await list(sitting, locale, at);
    }
    return at("details");
  } catch (error) {
    (await getLogger()).error("vote.step_failed", error, { step });
    return at(step, {
      challengeId,
      token: field("token"),
      elections: previous?.elections,
      results: previous?.results,
      voterName: previous?.voterName,
      notice: m.err_generic({}, { locale }),
    });
  }
}

type At = (next: VoteStep, extra?: Partial<VoteState>) => VoteState;

type Checked = { ok: true; phoneE164: string } | { ok: false; errors: VoteState["errors"] };

/**
 * A Kenyan mobile (FR-2), an FWO number of digits (D61), and, to vote, the declaration ticked
 * (E1). Seeing results needs no declaration (D80).
 */
function checkDetails(values: VoteValues, locale: Locale, mode: VoteMode): Checked {
  const o = { locale };
  const errors: VoteState["errors"] = {};
  const phone = checkPhone(values.phone);
  if (!phone.ok) {
    errors.phone = phone.error === "required" ? m.err_required({}, o) : m.err_phone_invalid({}, o);
  }
  if (!readFwoNumber(values.fwo)) {
    errors.fwo = values.fwo.trim() ? m.err_fwo_invalid({}, o) : m.err_required({}, o);
  }
  if (mode === "vote" && !values.declared) errors.declared = m.err_must_accept({}, o);
  if (!phone.ok || errors.fwo || errors.declared) return { ok: false, errors };
  return { ok: true, phoneE164: phone.value };
}

async function sendCode(phoneE164: string, form: FormData, locale: Locale, at: At) {
  const o = { locale };
  const env = await getEnv();
  const token = form.get("cf-turnstile-response");
  const result = await requestPhoneChallenge(
    await getDb(),
    {
      phone: phoneE164,
      purpose: "VOTE",
      language: locale,
      ip: await clientIp(),
      turnstileToken: typeof token === "string" ? token : "",
      webOtpHost: await webOtpHost(),
    },
    {
      otpSecret: secret(env, "OTP_SECRET"),
      rateLimitSecret: secret(env, "RATE_LIMIT_SECRET"),
      turnstileSecret: secret(env, "TURNSTILE_SECRET_KEY"),
      provider: smsProvider(env),
      ...(isTestMode(env) ? { generateCode: () => TEST_OTP_CODE } : {}),
    },
  );
  (await getLogger()).info("vote.code_requested", { outcome: result.ok ? "sent" : result.reason });
  if (result.ok) return at("code", { challengeId: result.challengeId });
  const notice = {
    invalid_phone: m.err_phone_invalid({}, o),
    turnstile: m.err_turnstile({}, o),
    ip: m.err_limit_ip({}, o),
    // Only the officer desk counts codes per officer; this page never does.
    staff: m.err_generic({}, o),
    phone_resend: m.err_limit_resend({}, o),
    phone_hourly: m.err_limit_hourly({}, o),
    send_failed: m.err_send_failed({}, o),
  }[result.reason];
  return at("review", { notice });
}

async function verifyAndList(
  phoneE164: string,
  values: VoteValues,
  form: FormData,
  challengeId: string | undefined,
  mode: VoteMode,
  locale: Locale,
  at: At,
) {
  const o = { locale };
  const otpSecret = secret(await getEnv(), "OTP_SECRET");
  const code = form.get("code");
  const verified = await verifyPhoneChallenge(
    await getDb(),
    { challengeId: challengeId ?? "", code: typeof code === "string" ? code : "" },
    otpSecret,
  );
  if (!verified.ok) {
    (await getLogger()).info("vote.code_refused", { reason: verified.reason });
    if (verified.reason === "wrong_code") {
      return at("code", {
        challengeId,
        errors: { code: m.err_code_wrong({ count: verified.attemptsLeft }, o) },
      });
    }
    const notice = {
      expired: m.err_code_expired({}, o),
      too_many_attempts: m.err_code_too_many({}, o),
      invalid: m.err_code_expired({}, o),
    }[verified.reason];
    return at("review", { notice });
  }
  const sitting = { fwoNumber: values.fwo, phone: phoneE164, token: verified.token };
  return mode === "results" ? showResults(sitting, locale, at) : list(sitting, locale, at);
}

/**
 * The official results the sitting's member may see (D57, D80), their dates in the member's
 * language; null when the sitting is over. Logs carry the count only (rule 2).
 */
async function resultsFor(sitting: VoterSitting, locale: Locale) {
  const otpSecret = secret(await getEnv(), "OTP_SECRET");
  const found = await findVoterResults(await getDb(), sitting, otpSecret);
  if (!found.ok) return null;
  (await getLogger()).info("vote.results_listed", { results: found.results.length });
  const results: ResultView[] = found.results.map((r) => ({
    id: r.id,
    title: r.title,
    isRerun: r.isRerun,
    declared: formatVoteTime(r.resultsDeclaredAt, locale),
    countsShown: r.countsShown,
    positions: r.positions,
  }));
  return { voterName: found.voterName, results };
}

/** Results mode (/vote/results): the member's results only. */
async function showResults(sitting: VoterSitting, locale: Locale, at: At) {
  const found = await resultsFor(sitting, locale);
  if (!found) {
    (await getLogger()).info("vote.sitting_over");
    return at("review", { notice: m.vote_err_sitting({}, { locale }) });
  }
  return at("elections", { token: sitting.token, ...found });
}

/**
 * The member's open elections, each with its ballot until voted (D57). `votedId` is the election
 * just voted in: its title, as the database has it, heads the confirmation.
 */
async function list(
  sitting: VoterSitting,
  locale: Locale,
  at: At,
  extra: Partial<VoteState> = {},
  votedId?: string,
) {
  const otpSecret = secret(await getEnv(), "OTP_SECRET");
  const found = await findVoterElections(await getDb(), sitting, otpSecret);
  const log = await getLogger();
  if (!found.ok) {
    log.info("vote.sitting_over");
    // Just after a vote, the sitting can end before the list is read again: the vote stands,
    // and the member is told so rather than only that their time is up.
    const notice = votedId
      ? m.vote_done_sitting_over({}, { locale })
      : m.vote_err_sitting({}, { locale });
    return at("review", { notice });
  }
  log.info("vote.elections_listed", {
    open: found.elections.filter((e) => !e.voted).length,
    voted: found.elections.filter((e) => e.voted).length,
  });
  const elections: ElectionView[] = found.elections.map((e) => ({
    id: e.id,
    title: e.title,
    isPilot: e.isPilot,
    closes: formatVoteTime(e.votingClosesAt, locale),
    voted: e.voted,
    positions: e.positions,
  }));
  const voted = votedId ? elections.find((e) => e.id === votedId)?.title : undefined;
  // The results beside the ballots (D57). If they can't be read, or the sitting ends between the
  // two reads, they are left out: the ballots, and a vote just recorded, are what matter here.
  const results = await resultsFor(sitting, locale).catch((error: unknown) => {
    log.error("vote.results_failed", error);
    return null;
  });
  return at("elections", {
    token: sitting.token,
    voterName: found.voterName,
    elections,
    results: results?.results ?? [],
    ...(voted ? { voted } : {}),
    ...extra,
  });
}

/** Casts one election's vote, then lists the elections again (D57: each on its own). */
async function vote(sitting: VoterSitting, form: FormData, locale: Locale, at: At) {
  const o = { locale };
  const electionId = form.get("electionId");
  const choices: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of form.entries()) {
    if (!name.startsWith(CHOICE_PREFIX) || typeof value !== "string") continue;
    if (++count > 20) break;
    // A candidate's id, or ABSTAIN_VALUE, which is the module's ABSTAIN.
    choices[name.slice(CHOICE_PREFIX.length)] = value;
  }
  const env = await getEnv();
  const id = typeof electionId === "string" ? electionId : "";
  const result = await castOnlineVote(
    await getDb(),
    {
      sitting,
      electionId: id,
      choices,
      pinnedPublicKey: pinnedElectionKey(env, id),
      requestId: (await headers()).get("x-request-id") ?? undefined,
    },
    secret(env, "OTP_SECRET"),
  );
  (await getLogger()).info("vote.cast", { outcome: result.ok ? "recorded" : result.reason });
  if (result.ok) return list(sitting, locale, at, {}, id);
  if (result.reason === "key_mismatch") {
    // The release's pinned key and the database's differ (ADR 0004 §1): nothing was written, and
    // nobody can vote online in this election until an operator looks.
    reportError(
      new SafeError(
        "election_key_mismatch",
        "The election's key isn't the one pinned in this release",
      ),
      { electionId: id },
    );
  }
  if (result.reason === "sitting") return at("review", { notice: m.vote_err_sitting({}, o) });
  return list(sitting, locale, at, { notice: refusalText(result.reason, locale) });
}

function refusalText(reason: Exclude<OnlineVoteRefusal, "sitting">, locale: Locale): string {
  const o = { locale };
  switch (reason) {
    case "already_voted":
      return m.vote_err_already({}, o);
    case "in_person":
      return m.vote_err_in_person({}, o);
    case "closed":
      return m.vote_err_closed({}, o);
    case "invalid_choices":
      return m.vote_err_choices({}, o);
    case "not_found":
    case "cannot_vote":
    case "key_mismatch":
      return m.vote_err_cannot({}, o);
  }
}
