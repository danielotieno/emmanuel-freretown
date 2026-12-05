import { sql } from "drizzle-orm";
import type { Transaction } from "../../src/db";

/**
 * Records a synthetic list check for an HBC or department election whose nominations are open,
 * so that they can close (D58, EL012, #139). Does nothing for a parish election or a re-run
 * (D77), in another status, or when one is recorded already, so a test of a refusal still sees it.
 */
export async function recordTestListCheck(tx: Transaction, electionId: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO election_list_check (election_id, signer_name, signer_role, signed_on, recorded_by_user_id)
    SELECT e.id, 'Test Signer',
           CASE e.scope_type WHEN 'HBC' THEN 'HBC_CHAIR' ELSE 'DEPARTMENT_LEADER' END,
           (now() AT TIME ZONE 'Africa/Nairobi')::date, 'test-committee'
      FROM election e
     WHERE e.id = ${electionId}::uuid AND e.status = 'NOMINATIONS_OPEN'
       AND e.scope_type IN ('HBC', 'DEPARTMENT') AND e.kind = 'REGULAR'
    ON CONFLICT DO NOTHING`);
}
