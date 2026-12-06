"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ArrowIcon, BellIcon, CheckIcon, InfoIcon } from "@/components/icons";
import { Turnstile } from "@/components/turnstile";
import {
  BACK,
  CodeInput,
  FieldError,
  FormShell,
  INPUT,
  invalid,
  Notice,
  PRIMARY,
  Question,
  QUESTION,
  SECONDARY,
  SubmitButton,
  useScripted,
} from "../registration/form-parts";
import { voteStep } from "./actions";
import { ResultsList } from "./results-list";
import {
  ABSTAIN_VALUE,
  CHOICE_PREFIX,
  EMPTY_VOTE_VALUES,
  type ElectionView,
  type VoteMode,
  type VoteState,
} from "./state";
import type { VoteText } from "./text";

const INITIAL: VoteState = {
  step: "details",
  values: EMPTY_VOTE_VALUES,
  errors: {},
  attempt: 0,
};

const focusHeading = () => document.getElementById("step-heading")?.focus();

/**
 * Online voting (#34, D57): FWO number, phone and the self-declaration, then one code, then the
 * member's open elections. Each election's ballot is one position to a screen and a check
 * screen, kept in this page's memory until the one post that casts it; nothing is saved on the
 * way. A plain form posting to a server action, like the status check; Turnstile loads only on
 * the step that sends the code, so the first load stays light (rule 10).
 *
 * After the code, the official results the member may see follow the ballots (D57, D80). In
 * "results" mode (/vote/results) the form asks for no self-declaration and shows only results.
 */
export function VoteForm({
  text,
  turnstileSiteKey,
  mode = "vote",
}: {
  text: VoteText;
  turnstileSiteKey: string;
  mode?: VoteMode;
}) {
  const [state, formAction, pending] = useActionState(voteStep, INITIAL);
  const results = mode === "results";
  const firstRender = useRef(true);
  const scripted = useScripted();
  const { step, values, errors } = state;

  // Move focus to the new step's heading, so screen readers announce it (not on first load).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    focusHeading();
  }, [state]);

  return (
    <FormShell
      title={results ? text.results.title : text.title}
      intro={results ? text.results.intro : text.intro}
      started={step !== "details"}
      help={{ title: text.helpTitle, body: text.helpBody }}
      panel={<BellIcon className="h-16 w-auto text-gold" />}
    >
      {step === "elections" && results ? (
        <Results text={text} state={state} formAction={formAction} pending={pending} />
      ) : step === "elections" ? (
        // A new answer from the server starts the list afresh: no ballot half-filled from before.
        <Elections
          key={state.attempt}
          text={text}
          state={state}
          formAction={formAction}
          pending={pending}
        />
      ) : (
        <form action={formAction} noValidate aria-busy={pending || undefined} className="group">
          <input type="hidden" name="step" value={step} />
          <input type="hidden" name="mode" value={mode} />
          {state.challengeId && (
            <input type="hidden" name="challengeId" value={state.challengeId} />
          )}
          {step !== "details" && <Carried state={state} />}

          <div className="space-y-7 transition-opacity duration-200 group-aria-busy:opacity-55">
            <Notice message={state.notice} />

            {step === "details" && (
              <>
                <Question
                  id="phone"
                  label={text.phoneLabel}
                  hint={text.phoneHint}
                  error={errors.phone}
                >
                  <input
                    id="phone"
                    name="phone"
                    type="tel"
                    defaultValue={values.phone}
                    inputMode="tel"
                    autoComplete="tel-national"
                    maxLength={20}
                    {...invalid("phone", errors)}
                    className={`${INPUT} tabular-nums`}
                  />
                </Question>
                <Question
                  id="fwo"
                  label={text.fwoLabel}
                  hint={text.fwoHint}
                  error={errors.fwo}
                  heading={false}
                >
                  <input
                    id="fwo"
                    name="fwo"
                    defaultValue={values.fwo}
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={12}
                    {...invalid("fwo", errors)}
                    className={`${INPUT} max-w-[16ch] tabular-nums`}
                  />
                </Question>
                {!results && (
                  <div className="space-y-1.5">
                    <FieldError id="declared-error" message={errors.declared} />
                    <label className="option">
                      <input
                        type="checkbox"
                        name="declared"
                        value="yes"
                        defaultChecked={values.declared}
                        aria-invalid={errors.declared ? true : undefined}
                        aria-describedby="declared-error"
                        className="mt-1 size-5 shrink-0 accent-brand"
                      />
                      <span>{text.declareLabel}</span>
                    </label>
                  </div>
                )}
              </>
            )}

            {step === "review" && (
              <section aria-labelledby="step-heading" className="space-y-5">
                <h2 id="step-heading" tabIndex={-1} className={QUESTION}>
                  {text.reviewTitle}
                </h2>
                <dl className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
                  <Row term={text.phoneLabel}>{values.phone}</Row>
                  <Row term={text.fwoLabel}>{values.fwo}</Row>
                </dl>
                <p className="text-ink-muted">
                  {results ? text.results.reviewHint : text.reviewHint}
                </p>
                {/* A fresh widget after every answer: a spent token is never reused. */}
                {turnstileSiteKey && <Turnstile key={state.attempt} siteKey={turnstileSiteKey} />}
                {(!scripted || !turnstileSiteKey) && (
                  <p className="flex gap-3 rounded-xl bg-mist p-4">
                    <InfoIcon className="mt-1 text-brand" />
                    <span>{text.jsNeeded}</span>
                  </p>
                )}
              </section>
            )}

            {step === "code" && (
              <Question
                id="code"
                label={text.codeLabel}
                hint={`${text.codeSent.replace("{phone}", values.phone)} ${text.codeHint}`}
                error={errors.code}
              >
                <CodeInput
                  errors={errors}
                  className={`${INPUT} max-w-[12ch] text-center text-subtitle tracking-[0.3em] tabular-nums`}
                />
              </Question>
            )}
          </div>

          {/* The primary button comes first in the markup: pressing Enter submits it. */}
          <div className="mt-10 flex flex-col gap-3 sm:flex-row-reverse sm:items-center sm:justify-between">
            <SubmitButton intent="next" className={PRIMARY}>
              {step === "review"
                ? text.sendCode
                : step === "code"
                  ? results
                    ? text.results.show
                    : text.showElections
                  : text.continue}
              <ArrowIcon />
            </SubmitButton>
            {step === "review" && (
              <SubmitButton intent="back" className={BACK}>
                <ArrowIcon className="rotate-180" />
                {text.back}
              </SubmitButton>
            )}
            {step === "code" && (
              <SubmitButton intent="new-code" className={SECONDARY}>
                {text.newCode}
              </SubmitButton>
            )}
          </div>
        </form>
      )}
    </FormShell>
  );
}

/** What every post after the first carries: the details, and the sitting once there is one. */
function Carried({ state }: { state: VoteState }) {
  return (
    <>
      <input type="hidden" name="phone" value={state.values.phone} />
      <input type="hidden" name="fwo" value={state.values.fwo} />
      {state.values.declared && <input type="hidden" name="declared" value="yes" />}
      {state.token && <input type="hidden" name="token" value={state.token} />}
    </>
  );
}

type Ballot = { electionId: string; index: number; choices: Record<string, string> };

/**
 * The member's open elections (D57), each marked voted or not, and the ballot of the one they
 * open: a screen per contested position, then a check screen with the one button that casts it.
 */
function Elections(props: {
  text: VoteText;
  state: VoteState;
  formAction: (form: FormData) => void;
  pending: boolean;
}) {
  const { text, state, formAction, pending } = props;
  const elections = state.elections ?? [];
  const [ballot, setBallot] = useState<Ballot | null>(null);
  const [missing, setMissing] = useState(false);
  const moved = useRef(false);

  // After a move inside the ballot, focus its new heading (the server's answers focus their own).
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    focusHeading();
  }, [ballot?.electionId, ballot?.index]);

  const go = (next: Ballot | null) => {
    moved.current = true;
    setMissing(false);
    setBallot(next);
  };

  const election = ballot && elections.find((e) => e.id === ballot.electionId);
  if (ballot && election) {
    const total = election.positions.length;
    if (ballot.index < total) {
      const position = election.positions[ballot.index]!;
      const chosen = ballot.choices[position.id];
      const choose = (value: string) => {
        setMissing(false);
        setBallot({ ...ballot, choices: { ...ballot.choices, [position.id]: value } });
      };
      return (
        <section aria-labelledby="step-heading" className="space-y-7">
          {/* The legend is the fieldset's first child, so it names the group of choices. */}
          <fieldset className="space-y-5" aria-describedby="choice-hint choice-error">
            <legend className="w-full space-y-3">
              <span className="block text-ink-muted">
                {election.title} ·{" "}
                {text.positionCount
                  .replace("{current}", String(ballot.index + 1))
                  .replace("{total}", String(total))}
              </span>
              <h2 id="step-heading" tabIndex={-1} className={QUESTION}>
                {position.title}
              </h2>
            </legend>
            <p id="choice-hint" className="text-ink-muted">
              {text.chooseHint}
            </p>
            <FieldError id="choice-error" message={missing ? text.chooseError : undefined} />
            <div className="space-y-3">
              {position.candidates.map((c) => (
                <label key={c.id} className="option">
                  <input
                    type="radio"
                    name={`position-${position.id}`}
                    checked={chosen === c.id}
                    onChange={() => choose(c.id)}
                    className="mt-1 size-5 shrink-0 accent-brand"
                  />
                  <span>{c.name}</span>
                </label>
              ))}
              <label className="option">
                <input
                  type="radio"
                  name={`position-${position.id}`}
                  checked={chosen === ABSTAIN_VALUE}
                  onChange={() => choose(ABSTAIN_VALUE)}
                  className="mt-1 size-5 shrink-0 accent-brand"
                />
                <span className="text-ink-muted">{text.abstain}</span>
              </label>
            </div>
          </fieldset>
          <div className="mt-10 flex flex-col gap-3 sm:flex-row-reverse sm:items-center sm:justify-between">
            <button
              type="button"
              className={PRIMARY}
              onClick={() =>
                chosen
                  ? go({ ...ballot, index: ballot.index + 1 })
                  : (setMissing(true), focusHeading())
              }
            >
              {text.next}
              <ArrowIcon />
            </button>
            <button
              type="button"
              className={BACK}
              onClick={() => go(ballot.index === 0 ? null : { ...ballot, index: ballot.index - 1 })}
            >
              <ArrowIcon className="rotate-180" />
              {ballot.index === 0 ? text.cancel : text.previous}
            </button>
          </div>
        </section>
      );
    }

    // The check screen: every choice, each with a way back to it, and the one post that casts.
    return (
      <form action={formAction} aria-busy={pending || undefined} className="group">
        <input type="hidden" name="step" value="elections" />
        <Carried state={state} />
        <input type="hidden" name="electionId" value={election.id} />
        {election.positions.map((p) => (
          <input
            key={p.id}
            type="hidden"
            name={`${CHOICE_PREFIX}${p.id}`}
            value={ballot.choices[p.id]}
          />
        ))}
        <section
          aria-labelledby="step-heading"
          className="space-y-5 transition-opacity duration-200 group-aria-busy:opacity-55"
        >
          <p className="text-ink-muted">{election.title}</p>
          <h2 id="step-heading" tabIndex={-1} className={QUESTION}>
            {text.checkTitle}
          </h2>
          <dl className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {election.positions.map((p, i) => {
              const choice = ballot.choices[p.id];
              const name = p.candidates.find((c) => c.id === choice)?.name;
              return (
                <div key={p.id} className="px-5 py-4">
                  <dt className="text-ink-muted">{p.title}</dt>
                  <dd className="flex items-center justify-between gap-4">
                    <span className={name ? "text-card" : "text-card text-ink-muted"}>
                      {name ?? text.blank}
                    </span>
                    <button
                      type="button"
                      className="btn-text"
                      aria-label={`${text.change}: ${p.title}`}
                      onClick={() => go({ ...ballot, index: i })}
                    >
                      {text.change}
                    </button>
                  </dd>
                </div>
              );
            })}
          </dl>
          <p className="flex gap-3 rounded-xl bg-mist p-4">
            <InfoIcon className="mt-1 text-brand" />
            <span>{text.checkHint}</span>
          </p>
        </section>
        <div className="mt-10 flex flex-col gap-3 sm:flex-row-reverse sm:items-center sm:justify-between">
          <SubmitButton intent="vote" className={PRIMARY}>
            {text.submit}
            <ArrowIcon />
          </SubmitButton>
          <button
            type="button"
            className={BACK}
            disabled={pending}
            onClick={() => go({ ...ballot, index: total - 1 })}
          >
            <ArrowIcon className="rotate-180" />
            {text.previous}
          </button>
        </div>
      </form>
    );
  }

  return (
    <form action={formAction} aria-busy={pending || undefined} className="group space-y-7">
      <input type="hidden" name="step" value="elections" />
      <Carried state={state} />
      {state.voted ? (
        <div className="flex gap-3 rounded-xl bg-success p-4 text-paper">
          <span aria-hidden="true" className="mt-1 shrink-0">
            <CheckIcon size="size-5" />
          </span>
          <div>
            <h2
              id="step-heading"
              tabIndex={-1}
              className="font-sans text-card font-medium tracking-normal text-paper outline-none"
            >
              {text.doneTitle}
            </h2>
            <p className="mt-1 text-card text-paper">
              {text.doneBody.replace("{election}", state.voted)}
            </p>
          </div>
        </div>
      ) : (
        <h2 id="step-heading" tabIndex={-1} className={QUESTION}>
          {text.listTitle}
        </h2>
      )}
      <Notice message={state.notice} />

      {elections.length === 0 ? (
        <p className="flex gap-3 rounded-xl bg-mist p-4">
          <InfoIcon className="mt-1 text-brand" />
          <span>{text.none}</span>
        </p>
      ) : (
        <>
          {state.voterName && (
            <p className="text-card">{text.votingAs.replace("{name}", state.voterName)}</p>
          )}
          <p className="text-ink-muted">{text.listHint}</p>
          <ul className="space-y-4">
            {elections.map((e) => (
              <ElectionCard
                key={e.id}
                text={text}
                election={e}
                onVote={() => go({ electionId: e.id, index: 0, choices: {} })}
              />
            ))}
          </ul>
        </>
      )}

      {/* The official results the member may see (D57): only when there are some. */}
      {state.results && state.results.length > 0 && (
        <section aria-labelledby="results-heading" className="space-y-4 border-t border-line pt-6">
          <h2 id="results-heading" className="text-subtitle">
            {text.results.heading}
          </h2>
          <ResultsList text={text.results} results={state.results} />
        </section>
      )}

      <div className="border-t border-line pt-6">
        <SubmitButton intent="start-over" className={SECONDARY}>
          {text.startOver}
        </SubmitButton>
      </div>
    </form>
  );
}

/** Results mode (/vote/results): the member's official results, and nothing to vote in. */
function Results(props: {
  text: VoteText;
  state: VoteState;
  formAction: (form: FormData) => void;
  pending: boolean;
}) {
  const { text, state, formAction, pending } = props;
  const results = state.results ?? [];
  return (
    <form action={formAction} aria-busy={pending || undefined} className="group space-y-7">
      <input type="hidden" name="step" value="elections" />
      <input type="hidden" name="mode" value="results" />
      <Carried state={state} />
      <h2 id="step-heading" tabIndex={-1} className={QUESTION}>
        {text.results.listTitle}
      </h2>
      <Notice message={state.notice} />
      {state.voterName && results.length > 0 && (
        <p className="text-card">{text.results.viewingAs.replace("{name}", state.voterName)}</p>
      )}
      <ResultsList text={text.results} results={results} />
      <div className="border-t border-line pt-6">
        <SubmitButton intent="start-over" className={SECONDARY}>
          {text.startOver}
        </SubmitButton>
      </div>
    </form>
  );
}

function ElectionCard(props: { text: VoteText; election: ElectionView; onVote: () => void }) {
  const { text, election } = props;
  return (
    <li className="space-y-3 rounded-2xl border border-line p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 className="text-subtitle">{election.title}</h3>
        <span className={election.voted ? "flex items-center gap-1.5 text-ink" : "text-ink-muted"}>
          {election.voted && <CheckIcon size="size-4" />}
          {election.voted ? text.statusVoted : text.statusOpen}
        </span>
      </div>
      <p className="text-ink-muted">{text.closes.replace("{time}", election.closes)}</p>
      {election.isPilot && <p className="text-ink-muted">{text.pilotNote}</p>}
      {!election.voted && (
        <button
          type="button"
          className={PRIMARY}
          aria-label={`${text.start}: ${election.title}`}
          onClick={props.onVote}
        >
          {text.start}
          <ArrowIcon />
        </button>
      )}
    </li>
  );
}

function Row({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 px-5 py-4 sm:grid-cols-3 sm:gap-4">
      <dt className="text-ink-muted">{term}</dt>
      <dd className="sm:col-span-2 tabular-nums">{children}</dd>
    </div>
  );
}
