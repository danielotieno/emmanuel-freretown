import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, tz, updatedAt } from "./columns";
import { member } from "./membership";
import { department, hbc } from "./organisation";

// Elections (Release 2, database-design.md §7). The triggers, functions and grants are in the
// custom migration 0018: Drizzle can't express them.

/** Postgres bytea as a Uint8Array. */
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

export const ELECTION_STATUSES = [
  "DRAFT",
  "NOMINATIONS_OPEN",
  "NOMINATIONS_CLOSED",
  "VOTING_OPEN",
  "VOTING_CLOSED",
  "TALLIED",
  "RESULTS_DECLARED",
] as const;

export const CANDIDATE_STATUSES = [
  "NOMINATED",
  "ACCEPTED",
  "WITHDRAWN",
  "TIED",
  "ELECTED",
  "NOT_ELECTED",
] as const;

/** D56: the HBC, department and PCC elections of one cycle. */
export const electionRound = pgTable(
  "election_round",
  {
    id: id(),
    title: text("title").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [check("election_round_title_check", sql`length(btrim(${t.title})) BETWEEN 2 AND 120`)],
);

export const election = pgTable(
  "election",
  {
    id: id(),
    roundId: uuid("round_id").references(() => electionRound.id),
    isPilot: boolean("is_pilot").notNull().default(false),
    title: text("title").notNull(),
    scopeType: text("scope_type", { enum: ["HBC", "DEPARTMENT", "PARISH"] }).notNull(),
    hbcId: uuid("hbc_id").references(() => hbc.id),
    departmentId: uuid("department_id").references(() => department.id),
    status: text("status", { enum: ELECTION_STATUSES }).notNull().default("DRAFT"),
    /** false: electronic check-in only, no online ballots (D37's fallback). */
    onlineVoting: boolean("online_voting").notNull().default(true),
    votingOpensAt: tz("voting_opens_at"),
    votingClosesAt: tz("voting_closes_at"),
    /** Set by election_guard from the database clock; never by the application. */
    nominationsOpenedAt: tz("nominations_opened_at"),
    nominationsClosedAt: tz("nominations_closed_at"),
    votingClosedAt: tz("voting_closed_at"),
    /** ADR 0004 §1: the HPKE public key, a raw uncompressed P-256 point (65 bytes). */
    publicKey: bytea("public_key"),
    publicKeyFingerprint: bytea("public_key_fingerprint").generatedAlwaysAs(
      sql`substring(sha256(public_key) FROM 1 FOR 16)`,
    ),
    keyConfirmedByUserId: text("key_confirmed_by_user_id"),
    keyConfirmedAt: tz("key_confirmed_at"),
    /** Set only by shuffle_ballots(). */
    ballotsShuffledAt: tz("ballots_shuffled_at"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(0),
  },
  (t) => [
    check("election_title_check", sql`length(btrim(${t.title})) BETWEEN 2 AND 120`),
    check("election_scope_type_check", sql`${t.scopeType} IN ('HBC','DEPARTMENT','PARISH')`),
    check(
      "election_status_check",
      sql.raw(`status IN (${ELECTION_STATUSES.map((s) => `'${s}'`).join(",")})`),
    ),
    check(
      "election_public_key_check",
      sql`${t.publicKey} IS NULL OR (length(${t.publicKey}) = 65 AND get_byte(${t.publicKey}, 0) = 4)`,
    ),
    check("election_pilot_round_check", sql`${t.isPilot} = (${t.roundId} IS NULL)`),
    check("election_hbc_check", sql`(${t.scopeType} = 'HBC') = (${t.hbcId} IS NOT NULL)`),
    check(
      "election_department_check",
      sql`(${t.scopeType} = 'DEPARTMENT') = (${t.departmentId} IS NOT NULL)`,
    ),
    check(
      "election_window_check",
      sql`${t.votingOpensAt} IS NULL OR ${t.votingClosesAt} IS NULL OR ${t.votingClosesAt} > ${t.votingOpensAt}`,
    ),
    check(
      "election_key_confirmed_check",
      sql`(${t.keyConfirmedAt} IS NULL) = (${t.keyConfirmedByUserId} IS NULL)`,
    ),
    check(
      "election_key_confirmed_needs_key_check",
      sql`${t.keyConfirmedAt} IS NULL OR ${t.publicKey} IS NOT NULL`,
    ),
    check(
      "election_ready_to_vote_check",
      sql`${t.status} IN ('DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED') OR (${t.votingOpensAt} IS NOT NULL AND ${t.votingClosesAt} IS NOT NULL AND (NOT ${t.onlineVoting} OR ${t.keyConfirmedAt} IS NOT NULL))`,
    ),
  ],
);

/** D55: seeded from the scope's template with the election. */
export const position = pgTable(
  "position",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    title: text("title").notNull(),
    sortOrder: integer("sort_order").notNull(),
    seats: integer("seats").notNull().default(1),
  },
  (t) => [
    check("position_title_check", sql`length(btrim(${t.title})) BETWEEN 2 AND 80`),
    check("position_seats_check", sql`${t.seats} = 1`),
    unique("position_election_title_uq").on(t.electionId, t.title),
    unique("position_election_sort_uq").on(t.electionId, t.sortOrder),
    unique("position_id_election_uq").on(t.id, t.electionId),
  ],
);

export const candidate = pgTable(
  "candidate",
  {
    id: id(),
    positionId: uuid("position_id").notNull(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    /** Copied from the election by candidate_guard. */
    roundId: uuid("round_id").references(() => electionRound.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
    source: text("source", { enum: ["PRE", "FLOOR"] }).notNull(),
    nominatedByMemberId: uuid("nominated_by_member_id")
      .notNull()
      .references(() => member.id),
    secondedByMemberId: uuid("seconded_by_member_id")
      .notNull()
      .references(() => member.id),
    status: text("status", { enum: CANDIDATE_STATUSES }).notNull().default("NOMINATED"),
    enteredByUserId: text("entered_by_user_id").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(0),
  },
  (t) => [
    check("candidate_source_check", sql`${t.source} IN ('PRE','FLOOR')`),
    check(
      "candidate_status_check",
      sql.raw(`status IN (${CANDIDATE_STATUSES.map((s) => `'${s}'`).join(",")})`),
    ),
    foreignKey({
      name: "candidate_position_election_fk",
      columns: [t.positionId, t.electionId],
      foreignColumns: [position.id, position.electionId],
    }),
    uniqueIndex("candidate_position_member_uq")
      .on(t.positionId, t.memberId)
      .where(sql`${t.status} <> 'WITHDRAWN'`),
    uniqueIndex("candidate_one_per_round_uq")
      .on(t.roundId, t.memberId)
      .where(
        sql`${t.roundId} IS NOT NULL AND ${t.status} IN ('NOMINATED','ACCEPTED','TIED','ELECTED')`,
      ),
    index("candidate_election_idx").on(t.electionId),
  ],
);

/** D52: who was elected, kept permanently. Written with the results (#36). */
export const officeHolder = pgTable(
  "office_holder",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    positionId: uuid("position_id")
      .notNull()
      .unique("office_holder_position_uq")
      .references(() => position.id),
    roundId: uuid("round_id")
      .notNull()
      .references(() => electionRound.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
    declaredAt: tz("declared_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("office_holder_one_per_round_uq").on(t.roundId, t.memberId)],
);

/**
 * The frozen electorate (#33, D22, D54, D71): written once, by the trigger that closes
 * nominations, from membership as at `nominations_opened_at`. The application only reads it
 * (invariant 5); D51's removal (#121) runs as the owner.
 */
export const electorateEntry = pgTable(
  "electorate_entry",
  {
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
    /** E1: the member had a personal phone when the electorate was frozen, so may vote online. */
    remoteAllowed: boolean("remote_allowed").notNull(),
  },
  (t) => [
    primaryKey({ name: "electorate_entry_pkey", columns: [t.electionId, t.memberId] }),
    index("electorate_entry_member_idx").on(t.memberId),
  ],
);

// ADR 0004 §2. No member reference and no timestamp (CLAUDE.md rule 7). The application has no
// privilege on either table: it writes the cast box only through cast_ballot(), and reads
// ballots only through count_ballots() and export_ballots().

/** The cast box. */
export const ballotCast = pgTable(
  "ballot_cast",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    ciphertext: bytea("ciphertext").notNull(),
  },
  (t) => [check("ballot_cast_ciphertext_check", sql`length(${t.ciphertext}) BETWEEN 1 AND 8192`)],
);

/** Shuffled ballots, written only by shuffle_ballots(). */
export const ballot = pgTable(
  "ballot",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    ciphertext: bytea("ciphertext").notNull(),
  },
  (t) => [
    check("ballot_ciphertext_check", sql`length(${t.ciphertext}) BETWEEN 1 AND 8192`),
    index("ballot_election_idx").on(t.electionId),
  ],
);
