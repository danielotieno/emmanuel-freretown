import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { listElectionDay, type ElectionStatus } from "@/modules/elections";
import { StaffShell } from "../_components/staff-shell";
import { committeeMember } from "./actor";

export const metadata: Metadata = { title: "Election day · Staff" };

const STATUS_TEXT: Partial<Record<ElectionStatus, string>> = {
  VOTING_OPEN: "Voting is open",
  VOTING_CLOSED: "Voting has closed",
  TALLIED: "Tallied, not yet declared",
  RESULTS_DECLARED: "Results declared",
};

/**
 * Election day (#35, #36): the elections with voting open, to check members in; closed, to
 * enter and confirm paper totals, and online totals at an official election; and tallied or
 * declared, for a pilot's online totals and comparison with paper, and the key's destruction.
 * Election Committee Members only (D72).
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
        member enters the totals and another confirms them.
      </p>
      {result.elections.length === 0 ? (
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          No election has voting open or closed yet.
        </p>
      ) : (
        <ul className="in-card mt-6 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper">
          {result.elections.map((e) => {
            const links: [string, string][] = [];
            if (e.status === "VOTING_OPEN") links.push(["check-in", "Check members in"]);
            else links.push(["paper-totals", "Paper totals"]);
            if (e.onlineVoting && e.status !== "VOTING_OPEN") {
              links.push(["online", "Online ballots"]);
            }
            return (
              <li
                key={e.id}
                className="grid gap-1 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4"
              >
                <span>
                  {e.title}
                  <span className="block text-small text-ink-muted">
                    {STATUS_TEXT[e.status]}
                    {e.isPilot ? " · Pilot: paper is official" : ""}
                    {e.onlineVoting ? "" : " · Check-in only, no online voting"}
                  </span>
                </span>
                <span className="flex flex-wrap gap-x-4 justify-self-start sm:justify-self-end">
                  {links.map(([path, label]) => (
                    <Link
                      key={path}
                      href={`/election-day/${e.id}/${path}`}
                      prefetch={false}
                      className="row-open no-underline"
                    >
                      {label}
                      <span className="sr-only">: {e.title}</span>
                      <ArrowRight aria-hidden="true" className="size-4" />
                    </Link>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </StaffShell>
  );
}
