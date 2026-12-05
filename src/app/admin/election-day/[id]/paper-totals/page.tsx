import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { getPaperTally } from "@/modules/elections";
import { StaffShell } from "../../../_components/staff-shell";
import { committeeMember } from "../../actor";
import { TotalsForm } from "../../totals-form";

export const metadata: Metadata = { title: "Paper totals · Staff" };

/**
 * Paper totals for one election (#35, D72): per contested position, the votes for each
 * candidate, the abstentions and the spoilt ballots, entered by one Election Committee Member
 * and confirmed by another.
 */
export default async function PaperTotalsPage({ params }: { params: Promise<{ id: string }> }) {
  const { staff, actor } = await committeeMember();
  const { id } = await params;
  const tally = await getPaperTally(await getDb(), actor, id);
  if (!tally.ok) notFound();
  const { election, turnout, positions } = tally;
  const closed = election.status === "VOTING_CLOSED";
  const issued = turnout.checkedIn + turnout.paperAfterOnline;
  return (
    <StaffShell staff={staff} current="election-day" width="prose">
      <p className="text-small">
        <Link href="/election-day" prefetch={false}>
          Election day
        </Link>
      </p>
      <h1 className="mt-2 text-title">Paper totals: {election.title}</h1>
      <p className="mt-2 text-ink-muted">
        Count the paper ballots by hand first. For each position, enter the votes for each
        candidate, the abstentions and the spoilt ballots. A second committee member then checks the
        figures against the count and confirms them; confirmed totals can&apos;t change.
      </p>
      <p className="mt-3 rounded-xl bg-mist p-4">
        {issued} {issued === 1 ? "member was" : "members were"} checked in for a paper ballot.
        {election.isPilot
          ? " At a pilot the paper count can be higher: people who aren't in the list vote on paper too."
          : " Each position's total should come to the same number."}
      </p>
      {!closed && (
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          {election.status === "VOTING_OPEN"
            ? "Voting is still open. Paper totals are entered after it closes."
            : "This election's totals can no longer be entered or changed."}
        </p>
      )}
      {closed && positions.length === 0 && (
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          No position was contested, so there are no paper totals to enter.
        </p>
      )}
      {(closed || positions.some((p) => p.entered)) &&
        positions.map((position) => (
          <TotalsForm
            kind="paper"
            key={position.positionId}
            electionId={election.id}
            position={position}
            editable={closed}
          />
        ))}
    </StaffShell>
  );
}
