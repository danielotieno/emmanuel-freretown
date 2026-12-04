import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { getElectionDay } from "@/modules/elections";
import { StaffShell } from "../../../_components/staff-shell";
import { committeeMember } from "../../actor";
import { CheckInForm } from "./check-in-form";

export const metadata: Metadata = { title: "Check-in · Staff" };

/**
 * The check-in desk for one election (#35, D21): find a member in its electorate and record
 * that they are voting on paper. Election Committee Members only (D72).
 */
export default async function CheckInPage({ params }: { params: Promise<{ id: string }> }) {
  const { staff, actor } = await committeeMember();
  const { id } = await params;
  const day = await getElectionDay(await getDb(), actor, id);
  if (!day.ok) notFound();
  const { election, turnout } = day;
  const open = election.status === "VOTING_OPEN";
  return (
    <StaffShell staff={staff} current="election-day" width="prose">
      <p className="text-small">
        <Link href="/election-day" prefetch={false}>
          Election day
        </Link>
      </p>
      <h1 className="mt-2 text-title">Check-in: {election.title}</h1>
      {election.isPilot && (
        <p className="mt-3 rounded-xl bg-mist p-4">
          This is a pilot: the paper vote is the official one. A member who has voted online still
          gets a paper ballot, and so does anyone who isn&apos;t in the list, under the paper rules.
          Only members in the list are recorded here.
        </p>
      )}
      <dl className="in-card mt-6 grid grid-cols-2 divide-x divide-line overflow-hidden rounded-2xl border border-line bg-paper sm:grid-cols-4">
        {[
          ["Can vote", turnout.eligible],
          ["Voted online", turnout.votedOnline],
          ["Checked in", turnout.checkedIn],
          ...(election.isPilot ? [["Online, then paper", turnout.paperAfterOnline] as const] : []),
        ].map(([label, value]) => (
          <div key={label} className="px-5 py-4">
            <dt className="text-small text-ink-muted">{label}</dt>
            <dd className="text-subtitle tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {open ? (
        <CheckInForm electionId={election.id} />
      ) : (
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          Voting isn&apos;t open for this election, so no one can be checked in.
          {election.status === "VOTING_CLOSED" && (
            <>
              {" "}
              <Link href={`/election-day/${election.id}/paper-totals`} prefetch={false}>
                Enter the paper totals
              </Link>
              .
            </>
          )}
        </p>
      )}
    </StaffShell>
  );
}
