import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { ArrowIcon } from "@/components/icons";
import { listRounds, POSITION_TEMPLATES } from "@/modules/elections";
import { listActiveDepartments, listActiveHbcs } from "@/modules/organisation";
import { StaffShell } from "../../_components/staff-shell";
import { electionsStaff } from "../actor";
import { ElectionForm } from "./election-form";

export const metadata: Metadata = { title: "New election · Staff" };

const TEMPLATES = [
  ["An HBC", POSITION_TEMPLATES.HBC],
  ["A department", POSITION_TEMPLATES.DEPARTMENT],
  ["The whole parish (PCC)", POSITION_TEMPLATES.PARISH],
] as const;

/**
 * A new election (#204): a pilot or one in a round, for an HBC, a department or the parish. Its
 * positions come from its template (D55) and can't be changed here.
 */
export default async function NewElectionPage() {
  const { staff, actor } = await electionsStaff();
  const db = await getDb();
  const [rounds, hbcs, departments] = await Promise.all([
    listRounds(db, actor),
    listActiveHbcs(db),
    listActiveDepartments(db),
  ]);
  if (!rounds.ok) notFound();
  return (
    <StaffShell staff={staff} current="elections" width="form">
      <Link
        href="/elections"
        prefetch={false}
        className="inline-flex min-h-11 items-center gap-2 text-small text-ink-muted hover:text-ink"
      >
        <ArrowIcon className="rotate-180" />
        Elections
      </Link>
      <h1 className="mt-4 text-title">New election</h1>
      <p className="mt-3 text-ink-muted">
        It starts as a draft: nothing is open until you open nominations.
      </p>
      <ElectionForm
        rounds={rounds.rounds}
        hbcs={hbcs.map(({ id, name }) => ({ id, name }))}
        departments={departments.map(({ id, name }) => ({ id, name }))}
      />
      <section aria-labelledby="positions-heading" className="mt-12">
        <h2 id="positions-heading" className="text-subtitle">
          Positions
        </h2>
        <p className="mt-1 text-ink-muted">Set by who votes. One seat and one vote for each.</p>
        <dl className="in-card mt-4 divide-y divide-line rounded-2xl border border-line bg-paper text-card">
          {TEMPLATES.map(([scope, titles]) => (
            <div key={scope} className="px-5 py-3">
              <dt className="text-ink-muted">{scope}</dt>
              <dd>{titles.join(", ")}</dd>
            </div>
          ))}
        </dl>
      </section>
    </StaffShell>
  );
}
