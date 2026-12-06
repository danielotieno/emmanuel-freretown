import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, FWO_PATTERN, id, PHONE_E164_PATTERN, tz, updatedAt } from "./columns";
import { department, hbc } from "./organisation";
import { registration } from "./registration";

/** One import of the parish list (D47, FR-13): who, how many, on whose consent. Never the file. */
export const memberImport = pgTable(
  "member_import",
  {
    id: id(),
    importedByUserId: text("imported_by_user_id").notNull(),
    /** The date of the Vicar's confirmation of the members' consent (BR-15). */
    consentConfirmedOn: date("consent_confirmed_on", { mode: "string" }).notNull(),
    privacyNoticeVersion: text("privacy_notice_version").notNull(),
    rowsImported: integer("rows_imported").notNull(),
    rowsSkipped: integer("rows_skipped").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("member_import_rows_imported_check", sql`${t.rowsImported} > 0`),
    check("member_import_rows_skipped_check", sql`${t.rowsSkipped} >= 0`),
  ],
);

export const member = pgTable(
  "member",
  {
    id: id(),
    fwoNumber: text("fwo_number").notNull(),
    /** Null only once D45's removal has run (`personal_data_redacted_at`). */
    fullName: text("full_name"),
    /** null = no personal phone (BR-06) */
    phoneE164: text("phone_e164"),
    status: text("status", { enum: ["ACTIVE", "INACTIVE", "DECEASED", "TRANSFERRED_OUT"] })
      .notNull()
      .default("ACTIVE"),
    statusReason: text("status_reason"),
    language: text("language", { enum: ["en", "sw"] })
      .notNull()
      .default("sw"),
    sourceRegistrationId: uuid("source_registration_id").references(
      (): AnyPgColumn => registration.id,
    ),
    /** D47: imported from the parish list rather than approved from a registration. */
    importId: uuid("import_id").references(() => memberImport.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(0),
    /**
     * When D45's removal took the member's name, phone and departments, one year after they
     * were marked deceased or transferred out. Set only by `redact_closed_member` (owner).
     */
    personalDataRedactedAt: tz("personal_data_redacted_at"),
  },
  (t) => [
    check("member_fwo_number_check", sql`${t.fwoNumber} ~ ${FWO_PATTERN}`),
    check(
      "member_full_name_check",
      sql`${t.fullName} IS NULL OR length(btrim(${t.fullName})) BETWEEN 2 AND 120`,
    ),
    // A name until D45's removal; after it, no name and no phone.
    check(
      "member_redacted_check",
      sql`(${t.personalDataRedactedAt} IS NULL AND ${t.fullName} IS NOT NULL) OR (${t.personalDataRedactedAt} IS NOT NULL AND ${t.fullName} IS NULL AND ${t.phoneE164} IS NULL)`,
    ),
    // Only a closed record is ever removed (D45), and it stays closed: never an active member
    // without a name, whatever the application does.
    check(
      "member_redacted_closed_check",
      sql`${t.personalDataRedactedAt} IS NULL OR ${t.status} IN ('DECEASED','TRANSFERRED_OUT')`,
    ),
    check("member_phone_e164_check", sql`${t.phoneE164} ~ ${PHONE_E164_PATTERN}`),
    check(
      "member_status_check",
      sql`${t.status} IN ('ACTIVE','INACTIVE','DECEASED','TRANSFERRED_OUT')`,
    ),
    check("member_language_check", sql`${t.language} IN ('en','sw')`),
    check(
      "member_status_reason_check",
      sql`${t.status} = 'ACTIVE' OR ${t.statusReason} IS NOT NULL`,
    ),
    // Approved from a registration or imported, never both.
    check("member_source_check", sql`${t.sourceRegistrationId} IS NULL OR ${t.importId} IS NULL`),
    // D2: an FWO number belongs to one member, forever.
    uniqueIndex("member_fwo_uq").on(t.fwoNumber),
    // D20: one phone number per member. Deceased and transferred members release their
    // number, because Kenyan operators recycle numbers and families inherit phones.
    uniqueIndex("member_phone_uq")
      .on(t.phoneE164)
      .where(sql`${t.phoneE164} IS NOT NULL AND ${t.status} IN ('ACTIVE','INACTIVE')`),
  ],
);

// The exclusion constraint against overlapping periods is in a custom SQL migration.
export const memberHbcAssignment = pgTable(
  "member_hbc_assignment",
  {
    id: id(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
    hbcId: uuid("hbc_id")
      .notNull()
      .references(() => hbc.id),
    validFrom: tz("valid_from").notNull().defaultNow(),
    validTo: tz("valid_to"),
  },
  (t) => [
    check(
      "member_hbc_assignment_period_check",
      sql`${t.validTo} IS NULL OR ${t.validTo} > ${t.validFrom}`,
    ),
    uniqueIndex("member_hbc_one_open_uq")
      .on(t.memberId)
      .where(sql`${t.validTo} IS NULL`),
    index("member_hbc_by_hbc_idx")
      .on(t.hbcId)
      .where(sql`${t.validTo} IS NULL`),
  ],
);

// The exclusion constraint against overlapping periods is in a custom SQL migration.
export const departmentMembership = pgTable(
  "department_membership",
  {
    id: id(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
    departmentId: uuid("department_id")
      .notNull()
      .references(() => department.id),
    state: text("state", { enum: ["DECLARED", "CONFIRMED"] }).notNull(),
    validFrom: tz("valid_from").notNull().defaultNow(),
    validTo: tz("valid_to"),
    confirmedByUserId: text("confirmed_by_user_id"),
    confirmedAt: tz("confirmed_at"),
    // #171, D62: the department election whose signed list confirmed it, that is its list check,
    // which holds who signed and on what date. Cleared when D51 removes that list check. The
    // foreign key to election_list_check is in custom migration 0036: the schema files can't
    // import each other both ways (database-design.md §4, §7.11).
    confirmedInElectionId: uuid("confirmed_in_election_id"),
  },
  (t) => [
    check("department_membership_state_check", sql`${t.state} IN ('DECLARED','CONFIRMED')`),
    check(
      "department_membership_period_check",
      sql`${t.validTo} IS NULL OR ${t.validTo} > ${t.validFrom}`,
    ),
    check(
      "department_membership_confirmed_check",
      sql`(${t.state} = 'CONFIRMED') = (${t.confirmedAt} IS NOT NULL AND ${t.confirmedByUserId} IS NOT NULL)`,
    ),
    check(
      "department_membership_confirmed_in_check",
      sql`${t.confirmedInElectionId} IS NULL OR ${t.state} = 'CONFIRMED'`,
    ),
    index("department_membership_confirmed_in_idx")
      .on(t.confirmedInElectionId)
      .where(sql`${t.confirmedInElectionId} IS NOT NULL`),
  ],
);

/**
 * D58 (#139): a phone change held for a second staff user's approval, because the member counts
 * in an election between nominations open and voting closed (`phone_change_needs_approval`).
 * The number asked for is kept only while PENDING; the guard clears it at the decision
 * (database-design.md §7.11).
 */
export const phoneChangeRequest = pgTable(
  "phone_change_request",
  {
    id: id(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
    /** Null with `removePhone` for "no personal phone", and once decided. */
    phoneE164: text("phone_e164"),
    removePhone: boolean("remove_phone").notNull().default(false),
    reason: text("reason").notNull(),
    status: text("status", { enum: ["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"] })
      .notNull()
      .default("PENDING"),
    requestedByUserId: text("requested_by_user_id").notNull(),
    requestedAt: tz("requested_at").notNull().defaultNow(),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: tz("decided_at"),
  },
  (t) => [
    check(
      "phone_change_request_phone_check",
      sql`${t.phoneE164} IS NULL OR ${t.phoneE164} ~ ${PHONE_E164_PATTERN}`,
    ),
    check("phone_change_request_reason_check", sql`length(btrim(${t.reason})) BETWEEN 3 AND 500`),
    check(
      "phone_change_request_status_check",
      sql`${t.status} IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')`,
    ),
    check(
      "phone_change_request_decided_check",
      sql`(${t.status} = 'PENDING') = (${t.decidedAt} IS NULL)`,
    ),
    check(
      "phone_change_request_decider_check",
      sql`(${t.decidedAt} IS NULL) = (${t.decidedByUserId} IS NULL)`,
    ),
    check(
      "phone_change_request_number_check",
      sql`CASE WHEN ${t.status} = 'PENDING' THEN (${t.phoneE164} IS NULL) = ${t.removePhone} ELSE ${t.phoneE164} IS NULL END`,
    ),
    uniqueIndex("phone_change_request_pending_uq")
      .on(t.memberId)
      .where(sql`${t.status} = 'PENDING'`),
  ],
);
