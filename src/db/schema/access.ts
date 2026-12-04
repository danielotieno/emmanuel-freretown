import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { id, tz } from "./columns";
import { member } from "./membership";

// The partial unique index with NULLS NOT DISTINCT (one active grant per user, role and
// scope) is in a custom SQL migration: Drizzle cannot express it.
export const roleAssignment = pgTable(
  "role_assignment",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    role: text("role", {
      enum: [
        "SUPER_ADMIN",
        "MEMBERSHIP_ADMIN",
        "REGISTRATION_OFFICER",
        "ELECTION_COMMITTEE_MEMBER",
      ],
    }).notNull(),
    scopeType: text("scope_type", { enum: ["GLOBAL", "HBC", "DEPARTMENT"] })
      .notNull()
      .default("GLOBAL"),
    scopeId: uuid("scope_id"),
    grantedByUserId: text("granted_by_user_id").notNull(),
    grantedAt: tz("granted_at").notNull().defaultNow(),
    revokedAt: tz("revoked_at"),
    /**
     * D62: an Election Committee Member grant names the person's member record, or records that
     * they have none, so the database can refuse a committee member's candidacy. Null and false
     * for every other role.
     */
    memberId: uuid("member_id").references(() => member.id),
    noMemberRecord: boolean("no_member_record").notNull().default(false),
  },
  (t) => [
    check(
      "role_assignment_role_check",
      sql`${t.role} IN ('SUPER_ADMIN','MEMBERSHIP_ADMIN','REGISTRATION_OFFICER','ELECTION_COMMITTEE_MEMBER')`,
    ),
    check(
      "role_assignment_member_link_check",
      sql`CASE WHEN ${t.role} = 'ELECTION_COMMITTEE_MEMBER' THEN (${t.memberId} IS NOT NULL) <> ${t.noMemberRecord} AND ${t.scopeType} = 'GLOBAL' ELSE ${t.memberId} IS NULL AND NOT ${t.noMemberRecord} END`,
    ),
    check("role_assignment_scope_type_check", sql`${t.scopeType} IN ('GLOBAL','HBC','DEPARTMENT')`),
    check("role_assignment_scope_check", sql`(${t.scopeType} = 'GLOBAL') = (${t.scopeId} IS NULL)`),
  ],
);
