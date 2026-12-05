import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { CheckIcon } from "@/components/icons";
import { listElections, listRounds, type ElectionSummary } from "@/modules/elections";
import { unitNames } from "@/modules/organisation";
import { messageFor } from "../_components/message-for";
import { StaffShell } from "../_components/staff-shell";
import { electionsStaff } from "./actor";
import { DONE_MESSAGES, scopeName, STATUS_NAMES } from "./messages";
import { RoundForm } from "./round-form";

export const metadata: Metadata = { title: "Elections · Staff" };

type Units = Awaited<ReturnType<typeof unitNames>>;

/**
 * Elections (#204): every round with its elections, and the pilots, which belong to no round
 * (D56). Election Committee Members and Super Administrators. A list: not recorded (D31).
 */
export default async function ElectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { staff, actor } = await electionsStaff();
  const db = await getDb();
  const [elections, rounds, units] = await Promise.all([
    listElections(db, actor),
    listRounds(db, actor),
    unitNames(db),
  ]);
  if (!elections.ok || !rounds.ok) notFound();
  const done = messageFor(DONE_MESSAGES, (await searchParams).done);
  const pilots = elections.elections.filter((e) => e.roundId === null);

  return (
    <StaffShell staff={staff} current="elections" width="prose">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-title">Elections</h1>
        <Link href="/elections/new" prefetch={false} className="btn-primary no-underline">
          New election
        </Link>
      </div>
      <p className="mt-3 text-ink-muted">
        Each election runs from a draft through nominations to voting. A round groups the elections
        of one cycle; a pilot stands alone.
      </p>
      {done && (
        <p role="status" className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <CheckIcon size="size-5" />
          <span>{done}</span>
        </p>
      )}

      {rounds.rounds.map((round) => (
        <Group
          key={round.id}
          id={round.id}
          title={round.title}
          elections={elections.elections.filter((e) => e.roundId === round.id)}
          units={units}
          empty="No elections in this round yet."
        />
      ))}
      {(pilots.length > 0 || rounds.rounds.length === 0) && (
        <Group
          id="pilots"
          title="Pilots"
          elections={pilots}
          units={units}
          empty="No elections yet. Start with a pilot, or a round for the official elections."
        />
      )}

      <section aria-labelledby="round-heading" className="mt-12">
        <h2 id="round-heading" className="text-subtitle">
          Start a round
        </h2>
        <p className="mt-1 text-ink-muted">
          For the official elections of one cycle. A member stands for one position in a round.
        </p>
        <RoundForm />
      </section>
    </StaffShell>
  );
}

function Group(props: {
  id: string;
  title: string;
  elections: ElectionSummary[];
  units: Units;
  empty: string;
}) {
  const heading = `group-${props.id}`;
  return (
    <section aria-labelledby={heading} className="mt-12">
      <h2 id={heading} className="text-subtitle">
        {props.title}
      </h2>
      {props.elections.length === 0 ? (
        <p className="in-card mt-3 rounded-2xl border border-line bg-paper p-5 text-ink-muted">
          {props.empty}
        </p>
      ) : (
        <ul className="in-card mt-3 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper">
          {props.elections.map((e) => (
            <li key={e.id}>
              <Link
                href={`/elections/${e.id}`}
                prefetch={false}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-5 py-4 text-ink no-underline transition-colors hover:bg-mist"
              >
                <span className="min-w-0">
                  {e.title}
                  <span className="block text-small text-ink-muted">
                    {scopeName(e, props.units)}
                    {e.kind === "RERUN" ? " · Re-run" : ""} · {STATUS_NAMES[e.status]}
                  </span>
                </span>
                <span className="row-open">
                  Open
                  <ArrowRight aria-hidden="true" className="size-4" />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
