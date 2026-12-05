import { headers } from "next/headers";
import { getDb } from "@/app/_lib/db";
import { getLogger } from "@/app/_lib/log";
import { requireStaff } from "@/app/_lib/staff";
import { isSameOriginPost } from "@/lib/hosts";
import { exportBallots, writeBallotExport } from "@/modules/elections";

// Per request: the session, the ballots and the audit entry are all this request's.
export const dynamic = "force-dynamic";

/**
 * The ballot export for the offline tally (ADR 0004 §3, #36), for Election Committee Members
 * only. A POST from the election's online page, never a GET: `export_ballots` writes an audit
 * entry, so a link, a prefetch or a reload must not run it, and a POST from any page but the
 * staff portal's own is refused (as for the members export). The file names candidates and holds
 * the ballots: it is never cached, and its name carries only the election's id. At a pilot it is
 * refused until the paper result is declared (D38).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!isSameOriginPost(request.headers)) return new Response("Not found", { status: 404 });
  const staff = await requireStaff("ELECTION_COMMITTEE_MEMBER");
  const { id } = await params;
  const result = await exportBallots(
    await getDb(),
    {
      userId: staff.userId,
      grants: staff.grants,
      requestId: (await headers()).get("x-request-id") ?? undefined,
    },
    id,
  );
  (await getLogger()).info("election.ballots_exported", {
    outcome: result.ok ? "exported" : result.reason,
    ballots: result.ok ? result.export.ballots.length : undefined,
  });
  if (!result.ok) {
    const back = result.reason === "not_found" ? "/election-day" : `/election-day/${id}/online`;
    return new Response(null, {
      status: 303,
      headers: { Location: `${back}?refused=${result.reason}`, "Cache-Control": "no-store" },
    });
  }
  return new Response(writeBallotExport(result.export), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="ballot-export-${id}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
