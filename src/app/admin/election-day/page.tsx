import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { listElectionDay } from "@/modules/elections";
import { StaffShell } from "../_components/staff-shell";
import { committeeMember } from "./actor";

export const metadata: Metadata = { title: "Election day · Staff" };

/**
 * Election day (#35): the elections with voting open, to check members in, and those whose
 * voting has closed, to enter and confirm paper totals. Election Committee Members only (D72).
 */
export default async function ElectionDayPage() {
  const { staff, actor } = await committeeMember();
  const result = await listElectionDay(await getDb(), actor);
  if (!result.ok) notFound();
  return (
    <StaffShell staff={staff} current="election-day" width="prose">
      <h1 className="text-title">Election day</h1>
      <p className="mt-2 text-ink-muted">
        Check members in for a paper ballot while voting is open. After voting closes, one committee
        member enters the paper totals and another confirms them.
      </p>
      {result.elections.length === 0 ? (
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          No election has voting open or just closed.
        </p>
      ) : (
        <ul className="in-card mt-6 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper">
          {result.elections.map((e) => {
            const open = e.status === "VOTING_OPEN";
            return (
              <li key={e.id}>
                <Link
                  href={`/election-day/${e.id}/${open ? "check-in" : "paper-totals"}`}
                  prefetch={false}
                  className="grid gap-1 px-5 py-4 text-ink no-underline transition-colors hover:bg-mist sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4"
                >
                  <span>
                    {e.title}
                    <span className="block text-small text-ink-muted">
                      {open ? "Voting is open" : "Voting has closed"}
                      {e.isPilot ? " · Pilot: paper is official" : ""}
                      {e.onlineVoting ? "" : " · Check-in only, no online voting"}
                    </span>
                  </span>
                  <span className="row-open justify-self-start sm:justify-self-end">
                    {open ? "Check members in" : "Enter paper totals"}
                    <ArrowRight aria-hidden="true" className="size-4" />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </StaffShell>
  );
}
