import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { ArrowIcon } from "@/components/icons";
import { getElection } from "@/modules/elections";
import { StaffShell } from "../../../_components/staff-shell";
import { electionsStaff } from "../../actor";
import { NominateForm } from "./nominate-form";

export const metadata: Metadata = { title: "Enter a nomination · Staff" };

/**
 * Enters one nomination (#204, D17): the candidate, nominator and seconder picked from member
 * search. The URL carries the election's and the position's ids only (rule 2).
 */
export default async function NominatePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { staff, actor } = await electionsStaff();
  const { id } = await params;
  const result = await getElection(await getDb(), actor, id);
  if (!result.ok) notFound();
  const e = result.election;
  const wanted = (await searchParams).position;
  const position = e.positions.find((p) => p.id === wanted);
  if (!position) notFound();
  return (
    <StaffShell staff={staff} current="elections" width="form">
      <Link
        href={`/elections/${e.id}`}
        prefetch={false}
        className="inline-flex min-h-11 items-center gap-2 text-small text-ink-muted hover:text-ink"
      >
        <ArrowIcon className="rotate-180" />
        {e.title}
      </Link>
      <h1 className="mt-4 text-title">Nomination for {position.title}</h1>
      {e.status === "NOMINATIONS_OPEN" ? (
        <NominateForm electionId={e.id} positionId={position.id} />
      ) : (
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          Nominations aren&rsquo;t open for this election.
        </p>
      )}
    </StaffShell>
  );
}
