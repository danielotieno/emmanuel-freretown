import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { AlertIcon, ArrowIcon, CheckIcon } from "@/components/icons";
import { cn } from "@/lib/utils";
import {
  detailsEditable,
  getElection,
  getResults,
  mayDo,
  removalDueAt,
  type ElectionDetail,
  type ElectionResults,
  type PositionResult,
  type ElectionRefusal,
  type ElectionStatus,
} from "@/modules/elections";
import { unitNames } from "@/modules/organisation";
import { messageFor } from "../../_components/message-for";
import { StaffShell } from "../../_components/staff-shell";
import {
  acceptAction,
  advanceAction,
  complaintAction,
  rerunAction,
  withdrawAction,
} from "../actions";
import { electionsStaff } from "../actor";
import {
  CANDIDATE_STATUS_NAMES,
  DONE_MESSAGES,
  formatTime,
  REFUSAL_MESSAGES,
  scopeName,
  STATUS_NAMES,
  toLocalInput,
} from "../messages";
import { DetailsForm } from "./details-form";
import { KeyForms } from "./key-forms";

export const metadata: Metadata = { title: "Election · Staff" };

/** The steps the portal takes an election through. */
const STEPS: ElectionStatus[] = [
  "DRAFT",
  "NOMINATIONS_OPEN",
  "NOMINATIONS_CLOSED",
  "VOTING_OPEN",
  "VOTING_CLOSED",
  "TALLIED",
  "RESULTS_DECLARED",
];

interface NextStep {
  to: ElectionStatus;
  button: string;
  about: string;
  /** A step that can't be taken back asks for a tick first. */
  final?: string;
}

const NEXT: Partial<Record<ElectionStatus, NextStep>> = {
  DRAFT: {
    to: "NOMINATIONS_OPEN",
    button: "Open nominations",
    about:
      "Nominations can then be entered. Who can vote and stand is counted as at this moment: members approved, and in the HBC or department, before it.",
    final: "I understand that the list of voters is counted from now.",
  },
  NOMINATIONS_OPEN: {
    to: "NOMINATIONS_CLOSED",
    button: "Close nominations",
    about:
      "Every nomination must be accepted or withdrawn first. Closing fixes the candidates and the list of voters, and nominations can't be opened again.",
    final: "I understand that nominations can't be opened again.",
  },
  NOMINATIONS_CLOSED: {
    to: "VOTING_OPEN",
    button: "Open voting",
    about: "Members can vote from this moment. The details and the key can't change after it.",
  },
  VOTING_OPEN: {
    to: "VOTING_CLOSED",
    button: "Close voting",
    about:
      "No more votes are taken and no more members are checked in. The online ballots are shuffled for the count. Voting can't be opened again.",
    final: "I understand that voting can't be opened again.",
  },
  VOTING_CLOSED: {
    to: "TALLIED",
    button: "Tally the results",
    about:
      "Each contested position's totals must be entered and confirmed first. The results are then worked out here, for you to check before they are declared.",
  },
  TALLIED: {
    to: "RESULTS_DECLARED",
    button: "Declare the results",
    about:
      "Each candidate is recorded as elected, not elected or tied, as shown below. A tie for first place needs a re-run between the tied candidates. The 5 days for complaints start now.",
    final: "I have checked the results below, and understand they can't be changed once declared.",
  },
};

/** Closing a re-run's nominations: its voters are already fixed, at the original (D77). */
const RERUN_CLOSE =
  "Each tied candidate must still be standing or have withdrawn. Closing fixes the candidates; the voters are the original election's list. Nominations can't be opened again.";

/**
 * One election (#204): where it stands, the next step, its nominations, its details and its
 * public key. Election Committee Members and Super Administrators; the key's forms are the
 * committee's alone (ADR 0004 §5). Every refusal comes from the elections module.
 */
export default async function ElectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { staff, actor } = await electionsStaff();
  const { id } = await params;
  const db = await getDb();
  const [result, units] = await Promise.all([getElection(db, actor, id), unitNames(db)]);
  if (!result.ok) notFound();
  const e = result.election;
  const afterVoting = STEPS.indexOf(e.status) >= STEPS.indexOf("VOTING_CLOSED");
  const outcome = afterVoting ? await getResults(db, actor, e.id) : null;
  const results = outcome?.ok ? outcome : null;
  const search = await searchParams;
  const done = messageFor(DONE_MESSAGES, search.done);
  const windowSet = e.votingOpensAt !== null && e.votingClosesAt !== null;
  const ready = windowSet && (e.keyConfirmed || !e.onlineVoting);
  // The code stays in the address after the key is confirmed on this page: once voting can
  // open, "it can't open yet" is no longer true, so it isn't said.
  const refused =
    search.refused === "not_ready" && ready
      ? undefined
      : messageFor(REFUSAL_MESSAGES as Record<ElectionRefusal, string>, search.refused);
  const step = Math.min(STEPS.indexOf(e.status), STEPS.length - 1);
  const reached = step === -1 ? STEPS.length : step + 1;
  const rerun = e.kind === "RERUN";
  const next =
    rerun && e.status === "NOMINATIONS_OPEN"
      ? { ...NEXT.NOMINATIONS_OPEN!, about: RERUN_CLOSE }
      : NEXT[e.status];
  const nominating = e.status === "NOMINATIONS_OPEN";
  const committee = mayDo(staff.grants, "keysAndBallots");
  const safeguards =
    mayDo(staff.grants, "safeguards") && e.status !== "DRAFT" && e.electorate !== null;

  return (
    <StaffShell staff={staff} current="elections" width="prose">
      <Link
        href="/elections"
        prefetch={false}
        className="inline-flex min-h-11 items-center gap-2 text-small text-ink-muted hover:text-ink"
      >
        <ArrowIcon className="rotate-180" />
        Elections
      </Link>
      <h1 className="mt-4 text-title">{e.title}</h1>
      <p className="mt-2 text-ink-muted">
        {scopeName(e, units)}
        {e.isPilot ? " · Pilot: paper is official" : ""}
      </p>
      {e.rerunOf && (
        <p className="mt-2">
          Re-run for {e.rerunOf.position} in{" "}
          <Link href={`/elections/${e.rerunOf.electionId}`} prefetch={false}>
            {e.rerunOf.title}
          </Link>
          , between the candidates who tied. Its voters are that election&apos;s list.
        </p>
      )}

      <div className="mt-6">
        <div aria-hidden="true" className="flex gap-1.5">
          {STEPS.map((s, i) => (
            <span
              key={s}
              className={cn("h-1 flex-1 rounded-full", i < reached ? "bg-brand" : "bg-line")}
            />
          ))}
        </div>
        <p className="mt-2 text-small text-brand">
          <span className="sr-only">Status: </span>
          {STATUS_NAMES[e.status]}
          <span className="text-ink-muted">
            {" "}
            · Step {reached} of {STEPS.length}
          </span>
        </p>
      </div>

      {done && (
        <p role="status" className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <CheckIcon size="size-5" />
          <span>{done}</span>
        </p>
      )}
      {refused && (
        <p
          role="alert"
          className="mt-6 flex gap-3 rounded-xl border border-error/40 bg-error/5 p-4 text-error"
        >
          <AlertIcon className="mt-1" />
          <span>{refused}</span>
        </p>
      )}

      <section
        aria-labelledby="next-heading"
        className="in-card mt-8 rounded-2xl border border-line bg-paper p-5 sm:p-6"
      >
        <h2 id="next-heading" className="text-subtitle">
          {next ? next.button : "Results declared"}
        </h2>
        {next ? (
          <>
            <p className="mt-1 text-ink-muted">{next.about}</p>
            {e.status === "VOTING_CLOSED" && results && (
              <ul className="mt-3 space-y-1">
                {results.progress.contested === 0 ? (
                  <Ready ok>No position was contested: there are no totals to enter</Ready>
                ) : (
                  <>
                    <Ready ok={results.progress.paperConfirmed === results.progress.contested}>
                      {`Paper totals confirmed for ${results.progress.paperConfirmed} of ${results.progress.contested} contested positions`}
                    </Ready>
                    {results.progress.onlineConfirmed !== null && (
                      <Ready ok={results.progress.onlineConfirmed === results.progress.contested}>
                        {`Online totals confirmed for ${results.progress.onlineConfirmed} of ${results.progress.contested}`}
                      </Ready>
                    )}
                  </>
                )}
                {e.isPilot && e.onlineVoting && (
                  <Ready ok>Pilot: the result is paper alone; online totals come after it</Ready>
                )}
              </ul>
            )}
            {committee && e.status === "VOTING_CLOSED" && (
              <p className="mt-3">
                <Link href={`/election-day/${e.id}/paper-totals`} prefetch={false}>
                  Paper totals
                </Link>
                {e.onlineVoting && !e.isPilot && (
                  <>
                    {" · "}
                    <Link href={`/election-day/${e.id}/online`} prefetch={false}>
                      Online ballots and totals
                    </Link>
                  </>
                )}
              </p>
            )}
            {e.status === "NOMINATIONS_CLOSED" && (
              <ul className="mt-3 space-y-1">
                <Ready ok={windowSet}>The voting window is set</Ready>
                {e.onlineVoting ? (
                  <Ready ok={e.keyConfirmed}>
                    The public key is entered and its fingerprint confirmed
                  </Ready>
                ) : (
                  <Ready ok>Check-in only: no key is needed</Ready>
                )}
              </ul>
            )}
            <form action={advanceAction} className="mt-4 space-y-4">
              <input type="hidden" name="electionId" value={e.id} />
              <input type="hidden" name="version" value={e.version} />
              <input type="hidden" name="to" value={next.to} />
              {next.final && (
                <label className="flex cursor-pointer items-start gap-3">
                  <input type="checkbox" required className="mt-1 size-4 accent-brand" />
                  <span>{next.final}</span>
                </label>
              )}
              <button type="submit" className="btn-primary w-full sm:w-auto">
                {next.button}
              </button>
            </form>
          </>
        ) : (
          <p className="mt-1 text-ink-muted">
            {results?.resultsDeclaredAt
              ? `Declared ${formatTime(results.resultsDeclaredAt)}. ${complaintWindow(results.resultsDeclaredAt, results.removal?.finalResultAt ?? null)}`
              : "Declared."}
            {e.isPilot && e.onlineVoting && (
              <>
                {" "}
                The paper result is the official one. The election committee now enters the online
                totals and compares them with paper
                {committee ? (
                  <>
                    {" on "}
                    <Link href={`/election-day/${e.id}/online`} prefetch={false}>
                      Election day
                    </Link>
                  </>
                ) : null}
                .
              </>
            )}
          </p>
        )}
      </section>

      {results?.results && (
        <Results
          election={e}
          results={results.results}
          declared={e.status === "RESULTS_DECLARED"}
          paperOnly={e.isPilot || !e.onlineVoting}
          isPilot={e.isPilot}
          turnout={results.turnout}
          countsRemoved={Boolean(results.removal?.recordsRemovedAt)}
        />
      )}

      {results?.removal && <Removal electionId={e.id} removal={results.removal} rerun={rerun} />}

      {safeguards && (
        <section aria-labelledby="safeguards-heading" className="mt-12">
          <h2 id="safeguards-heading" className="text-subtitle">
            Safeguards
          </h2>
          <ul className="in-card mt-3 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper">
            {e.listCheckRecorded !== null && (
              <li>
                <Link
                  href={`/elections/${e.id}/list`}
                  prefetch={false}
                  className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-5 py-3 hover:bg-mist"
                >
                  <span>
                    {e.scopeType === "DEPARTMENT"
                      ? "Roster and list check (D58, D62)"
                      : "List check (D58)"}
                  </span>
                  <span className="text-small text-ink-muted">
                    {e.listCheckRecorded
                      ? "Recorded"
                      : nominating
                        ? "Not recorded yet: needed before nominations close"
                        : "Not recorded"}
                  </span>
                </Link>
              </li>
            )}
            <li>
              <Link
                href={`/elections/${e.id}/integrity`}
                prefetch={false}
                className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-5 py-3 hover:bg-mist"
              >
                <span>Integrity report (D58)</span>
                <span className="text-small text-ink-muted">Read it before voting opens</span>
              </Link>
            </li>
          </ul>
        </section>
      )}

      {e.electorate && (
        <section aria-labelledby="voters-heading" className="mt-12">
          <h2 id="voters-heading" className="text-subtitle">
            Voters
          </h2>
          <p className="mt-1 text-ink-muted">
            {rerun
              ? "The original election's list, as fixed when its nominations closed, checked by its list check. The integrity report covers the changes since then."
              : e.electorate.frozen
                ? "The list is fixed."
                : "As it would be if nominations closed now. It is fixed when they close."}
          </p>
          <dl className="in-card mt-4 grid grid-cols-3 divide-x divide-line overflow-hidden rounded-2xl border border-line bg-paper">
            {[
              ["Can vote", e.electorate.eligible],
              ["Online or paper", e.electorate.online],
              ["Paper only", e.electorate.manual],
            ].map(([label, value]) => (
              <div key={label} className="px-4 py-4 sm:px-5">
                <dt className="text-small text-ink-muted">{label}</dt>
                <dd className="text-subtitle tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      <section aria-labelledby="positions-heading" className="mt-12">
        <h2 id="positions-heading" className="text-subtitle">
          Positions and nominations
        </h2>
        <p className="mt-1 text-ink-muted">
          {rerun && nominating
            ? "Only the candidates who tied stand, and no one else can be nominated. A candidate may withdraw before nominations close; if one is left, they are elected unopposed. Either way, take the re-run through voting to its declaration, which is the final result; with one candidate or none, turn online voting off in its details, so it needs no key."
            : e.status === "DRAFT"
              ? "Set by who votes. Nominations are entered once they open."
              : nominating
                ? "Enter each nomination, then record whether the nominee accepted."
                : "A position with one accepted candidate is filled unopposed; with none, it stays vacant."}
        </p>
        <div className="in-card mt-4 divide-y divide-line rounded-2xl border border-line bg-paper">
          {e.positions.map((position) => (
            <Position key={position.id} election={e} position={position} nominating={nominating} />
          ))}
        </div>
      </section>

      <section aria-labelledby="details-heading" className="mt-12">
        <h2 id="details-heading" className="text-subtitle">
          Details
        </h2>
        {detailsEditable(e.status) ? (
          <DetailsForm
            electionId={e.id}
            version={e.version}
            title={e.title}
            onlineVoting={e.onlineVoting}
            opens={toLocalInput(e.votingOpensAt)}
            closes={toLocalInput(e.votingClosesAt)}
          />
        ) : (
          <dl className="in-card mt-4 divide-y divide-line rounded-2xl border border-line bg-paper text-card">
            {[
              ["Voting opens", e.votingOpensAt ? formatTime(e.votingOpensAt) : "Not set"],
              ["Voting closes", e.votingClosesAt ? formatTime(e.votingClosesAt) : "Not set"],
              ["Online voting", e.onlineVoting ? "On" : "Off: check-in only"],
            ].map(([label, value]) => (
              <div key={label} className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-5 py-3">
                <dt className="text-ink-muted">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>

      {e.onlineVoting && e.status !== "DRAFT" && e.status !== "NOMINATIONS_OPEN" && (
        <section aria-labelledby="key-heading" className="mt-12">
          <h2 id="key-heading" className="text-subtitle">
            Public key
          </h2>
          {committee ? (
            <KeyForms
              electionId={e.id}
              version={e.version}
              status={e.status}
              fingerprint={e.fingerprint}
              confirmed={e.keyConfirmed}
            />
          ) : (
            <p className="mt-1 text-ink-muted">
              {e.keyConfirmed
                ? "Entered, and its fingerprint confirmed, by the election committee."
                : "Not confirmed yet. Only the election committee enters the key and confirms its fingerprint."}
            </p>
          )}
        </section>
      )}
    </StaffShell>
  );
}

function Ready({ ok, children }: { ok: boolean; children: string }) {
  return (
    <li className="flex items-start gap-2">
      {ok ? <CheckIcon size="size-5" /> : <AlertIcon className="mt-1 text-ink-muted" />}
      <span>
        {children}
        {!ok && <span className="text-ink-muted"> · Not yet</span>}
      </span>
    </li>
  );
}

function Position(props: {
  election: ElectionDetail;
  position: ElectionDetail["positions"][number];
  nominating: boolean;
}) {
  const { election, position, nominating } = props;
  return (
    <div className="px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 className="text-xl">{position.title}</h3>
        {nominating && election.kind === "REGULAR" && (
          <Link
            href={`/elections/${election.id}/nominate?position=${position.id}`}
            prefetch={false}
            className="btn-text -mr-2"
          >
            Enter a nomination<span className="sr-only"> for {position.title}</span>
          </Link>
        )}
      </div>
      {position.candidates.length === 0 ? (
        <p className="text-ink-muted">No nominations.</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {position.candidates.map((c) => {
            const name = c.name ?? "Name removed";
            const open = c.status === "NOMINATED" || c.status === "ACCEPTED";
            return (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-4">
                <p className={c.status === "WITHDRAWN" ? "text-ink-muted" : undefined}>
                  {name}
                  <span className="block text-small text-ink-muted">
                    {c.source === "FLOOR" ? "From the floor" : "Nominated beforehand"} ·{" "}
                    {CANDIDATE_STATUS_NAMES[c.status]}
                    {c.inElectorate === false && open && (
                      <span className="text-error"> · Not in the list of voters</span>
                    )}
                  </span>
                </p>
                {nominating && open && (
                  <div className="-ml-2 flex gap-x-2 sm:ml-0">
                    {c.status === "NOMINATED" && (
                      <CandidateButton action={acceptAction} election={election} id={c.id}>
                        Accepted<span className="sr-only"> by {name}</span>
                      </CandidateButton>
                    )}
                    <CandidateButton action={withdrawAction} election={election} id={c.id} danger>
                      Withdraw<span className="sr-only"> {name}</span>
                    </CandidateButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Rerun election={election} position={position} />
    </div>
  );
}

/**
 * A tie for first place at a declared official election (E3, D77): the link to its re-run, or the
 * button that creates it. The elections module checks the status, the tie and the role again.
 */
function Rerun(props: { election: ElectionDetail; position: ElectionDetail["positions"][number] }) {
  const { election, position } = props;
  if (position.rerun) {
    return (
      <p className="mt-2 text-small">
        <Link href={`/elections/${position.rerun.electionId}`} prefetch={false}>
          {position.rerun.title}
        </Link>
        <span className="text-ink-muted"> · {STATUS_NAMES[position.rerun.status]}</span>
      </p>
    );
  }
  const tied = position.candidates.filter((c) => c.status === "TIED").length;
  if (election.status !== "RESULTS_DECLARED" || election.isPilot || tied < 2) return null;
  return (
    <form action={rerunAction} className="mt-3 space-y-3">
      <p className="text-small text-ink-muted">
        A re-run between the {tied} tied candidates decides this position. It starts with its
        nominations open and only them standing, for the same voters.
      </p>
      <input type="hidden" name="electionId" value={election.id} />
      <input type="hidden" name="positionId" value={position.id} />
      <button type="submit" className="btn-secondary w-full sm:w-auto">
        Create the re-run<span className="sr-only"> for {position.title}</span>
      </button>
    </form>
  );
}

function CandidateButton(props: {
  action: (form: FormData) => Promise<void>;
  election: ElectionDetail;
  id: string;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <form action={props.action}>
      <input type="hidden" name="electionId" value={props.election.id} />
      <input type="hidden" name="candidateId" value={props.id} />
      <button type="submit" className={props.danger ? "btn-text btn-text-danger" : "btn-text"}>
        {props.children}
      </button>
    </form>
  );
}

/** Each position's result, from the tally on (#36, database-design.md §7.9). */
function Results(props: {
  election: ElectionDetail;
  results: PositionResult[];
  declared: boolean;
  /** A pilot, or check-in only: the votes are paper alone. */
  paperOnly: boolean;
  isPilot: boolean;
  turnout: ElectionResults["turnout"];
  /** A week after the declaration: who was elected and the totals only (D52). */
  countsRemoved: boolean;
}) {
  const { election, results, declared, paperOnly, isPilot, turnout, countsRemoved } = props;
  return (
    <section aria-labelledby="results-heading" className="mt-12">
      <h2 id="results-heading" className="text-subtitle">
        {declared ? "Results" : "Results, not yet declared"}
      </h2>
      <p className="mt-1 text-ink-muted">
        {paperOnly
          ? "Paper votes. At a pilot the paper result is the official one."
          : "Online and paper votes added together."}{" "}
        {countsRemoved
          ? "The per-candidate counts and the candidates who weren't elected were removed one week after the results were declared; who was elected and the totals are kept."
          : "Per-candidate counts are removed one week after the results are declared; who was elected and the totals are kept."}
      </p>
      {turnout && (
        <dl className="in-card mt-4 grid grid-cols-3 divide-x divide-line overflow-hidden rounded-2xl border border-line bg-paper">
          {[
            ["Could vote", turnout.eligible],
            ["Voted online", turnout.votedOnline],
            ["Voted on paper", turnout.votedManual],
          ].map(([label, value]) => (
            <div key={label} className="px-4 py-4 sm:px-5">
              <dt className="text-small text-ink-muted">{label}</dt>
              <dd className="text-subtitle tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="in-card mt-4 divide-y divide-line rounded-2xl border border-line bg-paper">
        {results.map((r) => (
          <div key={r.positionId} className="px-5 py-4">
            <h3 className="text-xl">{r.title}</h3>
            <p className="text-small text-brand">
              {outcomeText(
                r,
                isPilot,
                election.positions.find((p) => p.id === r.positionId),
              )}
            </p>
            {r.outcome.kind !== "vacant" && r.outcome.kind !== "unopposed" && (
              <table className="mt-2 w-full text-left">
                <caption className="sr-only">Votes for {r.title}</caption>
                <thead className="text-small text-ink-muted">
                  <tr>
                    <th scope="col" className="py-1 font-normal">
                      Candidate
                    </th>
                    {!paperOnly && (
                      <>
                        <th scope="col" className="py-1 text-right font-normal">
                          Online
                        </th>
                        <th scope="col" className="py-1 text-right font-normal">
                          Paper
                        </th>
                      </>
                    )}
                    <th scope="col" className="py-1 text-right font-normal">
                      Votes
                    </th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {r.candidates.map((c) => (
                    <tr key={c.candidateId}>
                      <th scope="row" className="py-1 font-normal">
                        {c.name ?? "Name removed"}
                      </th>
                      {!paperOnly && (
                        <>
                          <td className="py-1 text-right">{c.online ?? "–"}</td>
                          <td className="py-1 text-right">{c.paper ?? "–"}</td>
                        </>
                      )}
                      <td className="py-1 text-right">{c.total ?? "–"}</td>
                    </tr>
                  ))}
                  <tr className="text-ink-muted">
                    <th scope="row" className="py-1 font-normal">
                      Abstentions
                    </th>
                    {!paperOnly && <td colSpan={2} />}
                    <td className="py-1 text-right">{r.abstentions ?? "–"}</td>
                  </tr>
                  <tr className="text-ink-muted">
                    <th scope="row" className="py-1 font-normal">
                      Spoilt paper ballots
                    </th>
                    {!paperOnly && <td colSpan={2} />}
                    <td className="py-1 text-right">{r.spoilt ?? "–"}</td>
                  </tr>
                  <tr className="font-medium">
                    <th scope="row" className="py-1">
                      Ballots
                    </th>
                    {!paperOnly && <td colSpan={2} />}
                    <td className="py-1 text-right">{r.ballots ?? "–"}</td>
                  </tr>
                </tbody>
              </table>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * What is removed after the result, and when, and the complaint that holds it (D51–D53, D74,
 * database-design.md §7.10). Election Committee Members and Super Administrators record a
 * complaint as open, and settle it.
 */
function Removal(props: {
  electionId: string;
  removal: NonNullable<ElectionResults["removal"]>;
  /** A re-run: it and the election it decides are removed together (D77). */
  rerun: boolean;
}) {
  const { electionId, removal, rerun } = props;
  const { plan, complaint, finalResultAt } = removal;
  const when = (done: Date | null, step: "records" | "nominations") =>
    done
      ? `Removed ${formatTime(done)}.`
      : finalResultAt
        ? `Removed after ${formatTime(removalDueAt(finalResultAt, step))}, at the next daily run.`
        : "Not until the re-run's result is declared.";
  return (
    <section aria-labelledby="removal-heading" className="mt-12">
      <h2 id="removal-heading" className="text-subtitle">
        Records and complaints
      </h2>
      <p className="mt-1 text-ink-muted">
        Removed automatically, as the privacy notice says. A complaint or appeal about the result
        must be raised within 5 days of the final result; while one is recorded here as open,
        nothing more about this election is removed.
        {rerun &&
          " This re-run and the election it decides are removed together, counted from the final result, and a complaint about either holds both."}
        {removal.recordsRemovedAt &&
          !removal.nominationsRemovedAt &&
          " The votes and who voted are already removed: a complaint recorded now keeps the nominations until it is settled."}
      </p>
      <dl className="in-card mt-4 divide-y divide-line rounded-2xl border border-line bg-paper">
        <div className="px-5 py-4">
          <dt>Who could vote and who voted, the votes per candidate and the online ballots</dt>
          <dd className="text-small text-ink-muted">{when(removal.recordsRemovedAt, "records")}</dd>
        </div>
        <div className="px-5 py-4">
          <dt>Nominations, and the candidates who weren&apos;t elected</dt>
          <dd className="text-small text-ink-muted">
            {when(removal.nominationsRemovedAt, "nominations")}
          </dd>
        </div>
      </dl>
      {plan.kind === "awaiting_rerun" && (
        <p className="mt-3 text-ink-muted">
          A position is tied, so nothing is removed until the re-run&apos;s result, which is the
          final one.
        </p>
      )}
      {removal.heldBy && (
        <p className="mt-4 flex gap-2">
          <AlertIcon className="mt-1" />
          <span>
            A complaint is open about{" "}
            <Link href={`/elections/${removal.heldBy.electionId}`} prefetch={false}>
              {removal.heldBy.title}
            </Link>
            , {rerun ? "which this re-run belongs to" : "a re-run of this election"}. An election
            and its re-runs are removed together, so nothing more about either is removed until that
            complaint is settled, on its page.
          </span>
        </p>
      )}
      {complaint ? (
        <form action={complaintAction} className="mt-4 space-y-4">
          <p className="flex gap-2">
            <AlertIcon className="mt-1" />
            <span>
              A complaint is open, recorded {formatTime(complaint.openedAt)}.
              {plan.kind === "held" && " Removal is held until it is settled."}
            </span>
          </p>
          <input type="hidden" name="electionId" value={electionId} />
          <input type="hidden" name="complaintId" value={complaint.id} />
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" required className="mt-1 size-4 accent-brand" />
            <span>
              The complaint is decided. Whatever has fallen due is removed at the next daily run.
            </span>
          </label>
          <button type="submit" className="btn-secondary w-full sm:w-auto">
            Record the complaint as settled
          </button>
        </form>
      ) : (
        !removal.nominationsRemovedAt && (
          <form action={complaintAction} className="mt-4 space-y-4">
            <input type="hidden" name="electionId" value={electionId} />
            <label className="flex cursor-pointer items-start gap-3">
              <input type="checkbox" required className="mt-1 size-4 accent-brand" />
              <span>
                A complaint or appeal about this result was raised with the election committee. Keep
                its details on paper: nothing about it is entered here.
              </span>
            </label>
            <button type="submit" className="btn-secondary w-full sm:w-auto">
              Record a complaint as open
            </button>
          </form>
        )
      )}
    </section>
  );
}

/**
 * When the 5 days for complaints run (D53): from the final result, which is the last re-run's
 * where a tie needed one (D77).
 */
function complaintWindow(declaredAt: Date, finalResultAt: Date | null): string {
  if (finalResultAt === null) {
    return "A tie waits for its re-run: complaints may be raised for 5 days from the re-run's result.";
  }
  if (finalResultAt.getTime() !== declaredAt.getTime()) {
    return `The final result was declared ${formatTime(finalResultAt)}, at the re-run; complaints may be raised for 5 days from then.`;
  }
  return "Complaints may be raised for 5 days from then.";
}

function outcomeText(
  r: PositionResult,
  isPilot: boolean,
  position: ElectionDetail["positions"][number] | undefined,
): string {
  const name = (id: string) =>
    r.candidates.find((c) => c.candidateId === id)?.name ?? "Name removed";
  switch (r.outcome.kind) {
    case "vacant":
      return "Vacant: no candidate stood";
    case "unopposed":
      return `${name(r.outcome.elected)}, elected unopposed`;
    case "elected":
      return `${name(r.outcome.elected)}, elected`;
    case "tied":
      return isPilot
        ? `Tied: ${r.outcome.tied.map(name).join(", ")}. Settled on paper, by the paper rules`
        : `Tied: ${r.outcome.tied.map(name).join(", ")}. ${rerunOutcome(position, name)}`;
  }
}

/**
 * What became of an official election's tie (D77): waiting for its re-run, or decided by it. The
 * re-run carries its outcome back to the tied candidates here, so their statuses tell.
 */
function rerunOutcome(
  position: ElectionDetail["positions"][number] | undefined,
  name: (id: string) => string,
): string {
  if (!position || position.candidates.some((c) => c.status === "TIED")) {
    return "A re-run between them decides";
  }
  const elected = position.candidates.find((c) => c.status === "ELECTED");
  return elected
    ? `${name(elected.id)}, elected at the re-run`
    : "No one was elected at the re-run: the position stays vacant";
}
