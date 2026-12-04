import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { AlertIcon, ArrowIcon, CheckIcon } from "@/components/icons";
import { cn } from "@/lib/utils";
import {
  detailsEditable,
  getElection,
  mayDo,
  type ElectionDetail,
  type ElectionRefusal,
  type ElectionStatus,
} from "@/modules/elections";
import { unitNames } from "@/modules/organisation";
import { messageFor } from "../../_components/message-for";
import { StaffShell } from "../../_components/staff-shell";
import { acceptAction, advanceAction, withdrawAction } from "../actions";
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

/** The steps the portal takes an election through; the tally and results come with #36. */
const STEPS: ElectionStatus[] = [
  "DRAFT",
  "NOMINATIONS_OPEN",
  "NOMINATIONS_CLOSED",
  "VOTING_OPEN",
  "VOTING_CLOSED",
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
};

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
  const next = NEXT[e.status];
  const nominating = e.status === "NOMINATIONS_OPEN";
  const committee = mayDo(staff.grants, "keysAndBallots");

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
          {next ? next.button : "Voting has closed"}
        </h2>
        {next ? (
          <>
            <p className="mt-1 text-ink-muted">{next.about}</p>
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
            The paper totals are entered and confirmed on{" "}
            {committee ? (
              <Link href={`/election-day/${e.id}/paper-totals`} prefetch={false}>
                Election day
              </Link>
            ) : (
              "Election day, by the election committee"
            )}
            . The tally and the results aren&rsquo;t on the portal yet.
          </p>
        )}
      </section>

      {e.electorate && (
        <section aria-labelledby="voters-heading" className="mt-12">
          <h2 id="voters-heading" className="text-subtitle">
            Voters
          </h2>
          <p className="mt-1 text-ink-muted">
            {e.electorate.frozen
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
          {e.status === "DRAFT"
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
        {nominating && (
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
    </div>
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
