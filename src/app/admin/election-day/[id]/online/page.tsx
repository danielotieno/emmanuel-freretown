import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { AlertIcon, CheckIcon } from "@/components/icons";
import {
  getOnlineTally,
  removalDueAt,
  type Comparison,
  type KeptComparison,
  type Outcome,
} from "@/modules/elections";
import { messageFor } from "../../../_components/message-for";
import { StaffShell } from "../../../_components/staff-shell";
import { formatTime } from "../../../elections/messages";
import { keyDestroyedAction } from "../../actions";
import { committeeMember } from "../../actor";
import { TotalsForm } from "../../totals-form";

export const metadata: Metadata = { title: "Online ballots · Staff" };

const REFUSED: Record<string, string> = {
  sealed: "This is a pilot: the ballots stay sealed until the paper result is declared.",
  wrong_status: "That isn't possible at this stage of the election.",
  already_recorded: "The key's destruction is already recorded.",
  forbidden: "Only election committee members can do that.",
};

const DONE: Record<string, string> = {
  key: "Recorded: the keyholders destroyed the key.",
};

/**
 * The online side of one election after voting closes (#36, ADR 0004 §3, §7): online ballots
 * against online participation (D57), the ballot export for the offline tally, the online
 * totals entered by one committee member and confirmed by another, a pilot's comparison with
 * paper (Q27), and the record that the key was destroyed. Election Committee Members only. At a
 * pilot, sealed until the paper result is declared (D38).
 */
export default async function OnlinePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { staff, actor } = await committeeMember();
  const { id } = await params;
  const tally = await getOnlineTally(await getDb(), actor, id);
  if (!tally.ok) notFound();
  const search = await searchParams;
  const refused = messageFor(REFUSED, search.refused);
  const done = messageFor(DONE, search.done);
  const { election, turnout, ballots, sealed, editable, positions, comparison, keptComparison } =
    tally;
  const declared = election.status === "RESULTS_DECLARED";
  // A week after the result the ballots and per-candidate counts are gone (D52, ADR 0004 §7).
  const removed = election.recordsRemovedAt;
  const matches = ballots !== null && ballots === turnout.votedOnline;

  return (
    <StaffShell staff={staff} current="election-day" width="prose">
      <p className="text-small">
        <Link href="/election-day" prefetch={false}>
          Election day
        </Link>
      </p>
      <h1 className="mt-2 text-title">Online ballots: {election.title}</h1>
      {election.isPilot && (
        <p className="mt-3 rounded-xl bg-mist p-4">
          This is a pilot: the paper result is the official one. The online ballots stay sealed
          until it is declared. Then the keyholders count them offline, the totals are entered here,
          and they are compared with paper.
        </p>
      )}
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
        aria-labelledby="count-heading"
        className="in-card mt-6 rounded-2xl border border-line bg-paper p-5 sm:p-6"
      >
        <h2 id="count-heading" className="text-subtitle">
          Ballots and participation
        </h2>
        <dl className="mt-4 grid grid-cols-2 divide-x divide-line">
          <div className="pr-4">
            <dt className="text-small text-ink-muted">Members who voted online</dt>
            <dd className="text-subtitle tabular-nums">{turnout.votedOnline}</dd>
          </div>
          <div className="pl-4">
            <dt className="text-small text-ink-muted">Online ballots</dt>
            <dd className="text-subtitle tabular-nums">{ballots ?? "–"}</dd>
          </div>
        </dl>
        {removed ? (
          <p className="mt-3 text-ink-muted">
            The online ballots were removed {formatTime(removed)}, one week after the result.
          </p>
        ) : ballots === null ? (
          <p className="mt-3 text-ink-muted">
            The ballots are counted once voting closes and they are shuffled.
          </p>
        ) : matches ? (
          <p className="mt-3 flex gap-2">
            <CheckIcon size="size-5" />
            <span>They match. Record this in the committee&apos;s minutes before the count.</span>
          </p>
        ) : (
          <p role="alert" className="mt-3 flex gap-2 text-error">
            <AlertIcon className="mt-1" />
            <span>
              They don&apos;t match. Record it in the minutes, and declare no online result until
              the committee and the technical lead have looked at it together.
            </span>
          </p>
        )}
      </section>

      <section
        aria-labelledby="export-heading"
        className="in-card mt-6 rounded-2xl border border-line bg-paper p-5 sm:p-6"
      >
        <h2 id="export-heading" className="text-subtitle">
          Ballot export
        </h2>
        {removed ? (
          <p className="mt-1 text-ink-muted">
            The ballots are removed: there is nothing to export.
          </p>
        ) : ballots === null ? (
          <p className="mt-1 text-ink-muted">Available once voting closes.</p>
        ) : sealed ? (
          <p className="mt-1 text-ink-muted">
            Sealed until the paper result is declared on the election&apos;s page.
          </p>
        ) : (
          <>
            <p className="mt-1 text-ink-muted">
              For the keyholders&apos; offline count. It names the candidates and holds every online
              ballot: save it straight to the keyholders&apos; USB stick, never to this computer.
              Each download is recorded.
            </p>
            <form
              action={`/election-day/${election.id}/online/export`}
              method="post"
              className="mt-4"
            >
              <button type="submit" className="btn-secondary w-full sm:w-auto">
                Download the ballot export
              </button>
            </form>
          </>
        )}
      </section>

      {!sealed && (ballots !== null || removed) && !(election.isPilot && removed) && (
        <section aria-labelledby="totals-heading" className="mt-12">
          <h2 id="totals-heading" className="text-subtitle">
            Online totals
          </h2>
          <p className="mt-1 text-ink-muted">
            From the printed tally sheet: for each position, the votes for each candidate and the
            abstentions. A second committee member checks the figures against the sheet and confirms
            them; confirmed totals can&apos;t change. If any ballot failed to open or was a copy,
            say so in the minutes before entering anything.
          </p>
          {election.isPilot && election.resultsDeclaredAt && (
            <p className="mt-3 flex gap-2">
              <AlertIcon className="mt-1" />
              <span>
                Confirm them by {formatTime(removalDueAt(election.resultsDeclaredAt, "records"))}. A
                week after the paper result the online result is removed, and a position not
                confirmed by then is kept as not compared.
              </span>
            </p>
          )}
          {positions.length === 0 ? (
            <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
              No position was contested, so there are no totals to enter.
            </p>
          ) : (
            positions.map((position) => (
              <TotalsForm
                kind="online"
                key={position.positionId}
                electionId={election.id}
                position={position}
                editable={editable}
              />
            ))
          )}
        </section>
      )}

      {comparison && (
        <section aria-labelledby="comparison-heading" className="mt-12">
          <h2 id="comparison-heading" className="text-subtitle">
            Online compared with paper
          </h2>
          <p className="mt-1 text-ink-muted">
            For the committee&apos;s judgement of the pilot. The counts can differ:{" "}
            {turnout.paperAfterOnline} {turnout.paperAfterOnline === 1 ? "member" : "members"} voted
            both online and on paper, and people outside the list voted on paper. They agree on a
            position when the same candidate wins, or the same candidates tie. Shown once a
            position&apos;s online totals are confirmed.
          </p>
          {comparison.map((c) => (
            <ComparisonCard key={c.positionId} comparison={c} />
          ))}
        </section>
      )}

      {keptComparison && (
        <section aria-labelledby="kept-comparison-heading" className="mt-12">
          <h2 id="kept-comparison-heading" className="text-subtitle">
            Online compared with paper
          </h2>
          <p className="mt-1 text-ink-muted">
            The online result was removed one week after the paper result. What is kept: whether
            they agreed on each position, and the totals.
          </p>
          {keptComparison.map((c) => (
            <KeptComparisonCard key={c.positionId} comparison={c} />
          ))}
        </section>
      )}

      {declared && (
        <section
          aria-labelledby="key-heading"
          className="in-card mt-12 rounded-2xl border border-line bg-paper p-5 sm:p-6"
        >
          <h2 id="key-heading" className="text-subtitle">
            The key
          </h2>
          {election.keyDestroyedAt ? (
            <p className="mt-1 flex gap-2">
              <CheckIcon size="size-5" />
              <span>Destroyed, as recorded {formatTime(election.keyDestroyedAt)}.</span>
            </p>
          ) : (
            <>
              <p className="mt-1 text-ink-muted">
                One week after the results are declared, unless a complaint is open, the keyholders
                destroy the key file, its printed copy and every written copy of the passphrase,
                with the ballot export and the tally sheet. Record it here once done.
              </p>
              <form action={keyDestroyedAction} className="mt-4 space-y-4">
                <input type="hidden" name="electionId" value={election.id} />
                <label className="flex cursor-pointer items-start gap-3">
                  <input type="checkbox" required className="mt-1 size-4 accent-brand" />
                  <span>
                    The keyholders have destroyed the key file, its printed copy and every written
                    copy of the passphrase.
                  </span>
                </label>
                <button type="submit" className="btn-secondary w-full sm:w-auto">
                  Record that the key is destroyed
                </button>
              </form>
            </>
          )}
        </section>
      )}
    </StaffShell>
  );
}

function winnerText(outcome: Outcome, names: Map<string, string>): string {
  const name = (id: string) => names.get(id) ?? "Name removed";
  switch (outcome.kind) {
    case "vacant":
      return "No one";
    case "unopposed":
    case "elected":
      return name(outcome.elected);
    case "tied":
      return `Tie: ${outcome.tied.map(name).join(", ")}`;
  }
}

function ComparisonCard({ comparison: c }: { comparison: Comparison }) {
  const names = new Map(c.candidates.map((x) => [x.candidateId, x.name ?? "Name removed"]));
  return (
    <div className="in-card mt-6 rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="text-xl">{c.title}</h3>
        <p className={c.agree ? "text-brand" : "text-error"}>{c.agree ? "Agree" : "Don't agree"}</p>
      </div>
      <table className="mt-3 w-full text-left">
        <caption className="sr-only">Online and paper votes for {c.title}</caption>
        <thead className="text-small text-ink-muted">
          <tr>
            <th scope="col" className="py-1 font-normal">
              Candidate
            </th>
            <th scope="col" className="py-1 text-right font-normal">
              Online
            </th>
            <th scope="col" className="py-1 text-right font-normal">
              Paper
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {c.candidates.map((x) => (
            <tr key={x.candidateId}>
              <th scope="row" className="py-1 font-normal">
                {x.name ?? "Name removed"}
              </th>
              <td className="py-1 text-right">{x.online}</td>
              <td className="py-1 text-right">{x.paper}</td>
            </tr>
          ))}
          <tr className="text-ink-muted">
            <th scope="row" className="py-1 font-normal">
              Abstentions
            </th>
            <td className="py-1 text-right">{c.abstentions.online}</td>
            <td className="py-1 text-right">{c.abstentions.paper}</td>
          </tr>
          <tr className="text-ink-muted">
            <th scope="row" className="py-1 font-normal">
              Spoilt
            </th>
            <td className="py-1 text-right">–</td>
            <td className="py-1 text-right">{c.spoilt}</td>
          </tr>
          <tr className="font-medium">
            <th scope="row" className="py-1">
              Ballots
            </th>
            <td className="py-1 text-right">{c.ballots.online}</td>
            <td className="py-1 text-right">{c.ballots.paper}</td>
          </tr>
        </tbody>
      </table>
      <dl className="mt-3 grid gap-1 text-small sm:grid-cols-2">
        <div>
          <dt className="inline text-ink-muted">Online result: </dt>
          <dd className="inline">{winnerText(c.online, names)}</dd>
        </div>
        <div>
          <dt className="inline text-ink-muted">Paper result: </dt>
          <dd className="inline">{winnerText(c.paper, names)}</dd>
        </div>
      </dl>
    </div>
  );
}

function KeptComparisonCard({ comparison: c }: { comparison: KeptComparison }) {
  return (
    <div className="in-card mt-6 rounded-2xl border border-line bg-paper p-5 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="text-xl">{c.title}</h3>
        <p className={c.agree === null ? "text-ink-muted" : c.agree ? "text-brand" : "text-error"}>
          {c.agree === null ? "Not compared" : c.agree ? "Agreed" : "Didn't agree"}
        </p>
      </div>
      <table className="mt-3 w-full text-left">
        <caption className="sr-only">Online and paper totals for {c.title}</caption>
        <thead className="text-small text-ink-muted">
          <tr>
            <th scope="col" className="py-1 font-normal">
              <span className="sr-only">Total</span>
            </th>
            <th scope="col" className="py-1 text-right font-normal">
              Online
            </th>
            <th scope="col" className="py-1 text-right font-normal">
              Paper
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          <tr className="text-ink-muted">
            <th scope="row" className="py-1 font-normal">
              Abstentions
            </th>
            <td className="py-1 text-right">{c.abstentions.online ?? "–"}</td>
            <td className="py-1 text-right">{c.abstentions.paper}</td>
          </tr>
          <tr className="text-ink-muted">
            <th scope="row" className="py-1 font-normal">
              Spoilt
            </th>
            <td className="py-1 text-right">–</td>
            <td className="py-1 text-right">{c.spoilt}</td>
          </tr>
          <tr className="font-medium">
            <th scope="row" className="py-1">
              Ballots
            </th>
            <td className="py-1 text-right">{c.ballots.online ?? "–"}</td>
            <td className="py-1 text-right">{c.ballots.paper}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
