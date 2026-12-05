import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  type PgTableExtraConfigValue,
  boolean,
  check,
  customType,
  date,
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
    /**
     * Set by election_guard when the results are declared: the final result's date that D51–D53
     * and #121 count from (at a pilot, the paper result's).
     */
    resultsDeclaredAt: tz("results_declared_at"),
    /** ADR 0004 §7: the committee's record that the keyholders destroyed the key. */
    keyDestroyedByUserId: text("key_destroyed_by_user_id"),
    /** Set by election_guard. */
    keyDestroyedAt: tz("key_destroyed_at"),
    /** Set only by remove_election_records(): D51's and D52's one-week removal (#121). */
    recordsRemovedAt: tz("records_removed_at"),
    /** Set only by remove_election_nominations(): D52's two-week removal (#121). */
    nominationsRemovedAt: tz("nominations_removed_at"),
    /** A re-run decides one tied position of another election (E3, D77, #228). */
    kind: text("kind", { enum: ["REGULAR", "RERUN"] })
      .notNull()
      .default("REGULAR"),
    /** A re-run's: the election whose tie it decides. */
    parentElectionId: uuid("parent_election_id").references((): AnyPgColumn => election.id),
    /** A re-run's: that election's tied position. */
    rerunPositionId: uuid("rerun_position_id"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(0),
  },
  // Annotated: the re-run foreign key names `position`, which names `election` (D77).
  (t): PgTableExtraConfigValue[] => [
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
      "election_key_destroyed_check",
      sql`(${t.keyDestroyedAt} IS NULL) = (${t.keyDestroyedByUserId} IS NULL)`,
    ),
    check(
      "election_key_destroyed_needs_key_check",
      sql`${t.keyDestroyedAt} IS NULL OR ${t.publicKey} IS NOT NULL`,
    ),
    check("election_kind_check", sql`${t.kind} IN ('REGULAR','RERUN')`),
    check(
      "election_rerun_check",
      sql`(${t.kind} = 'RERUN') = (${t.parentElectionId} IS NOT NULL) AND (${t.parentElectionId} IS NULL) = (${t.rerunPositionId} IS NULL) AND (${t.kind} = 'REGULAR' OR NOT ${t.isPilot})`,
    ),
    foreignKey({
      name: "election_rerun_position_fk",
      columns: [t.rerunPositionId, t.parentElectionId],
      foreignColumns: [position.id, position.electionId],
    }),
    // One re-run per tie.
    uniqueIndex("election_rerun_position_uq")
      .on(t.rerunPositionId)
      .where(sql`${t.rerunPositionId} IS NOT NULL`),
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
      .references((): AnyPgColumn => election.id),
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
    /** Null only for an elected candidate once the nominations are removed (D52, #121). */
    nominatedByMemberId: uuid("nominated_by_member_id").references(() => member.id),
    secondedByMemberId: uuid("seconded_by_member_id").references(() => member.id),
    status: text("status", { enum: CANDIDATE_STATUSES }).notNull().default("NOMINATED"),
    enteredByUserId: text("entered_by_user_id").notNull(),
    /**
     * A re-run's candidate, continuing a tied candidacy (D77): set by candidate_guard from the
     * election's kind, never changed.
     */
    inRerun: boolean("in_rerun").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(0),
  },
  (t) => [
    check("candidate_source_check", sql`${t.source} IN ('PRE','FLOOR')`),
    check(
      "candidate_nomination_check",
      sql`(${t.nominatedByMemberId} IS NOT NULL AND ${t.secondedByMemberId} IS NOT NULL) OR (${t.nominatedByMemberId} IS NULL AND ${t.secondedByMemberId} IS NULL AND ${t.status} IN ('ELECTED', 'TIED'))`,
    ),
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
        sql`${t.roundId} IS NOT NULL AND NOT ${t.inRerun} AND ${t.status} IN ('NOMINATED','ACCEPTED','TIED','ELECTED')`,
      ),
    index("candidate_election_idx").on(t.electionId),
    // For paper_tally's composite key: a tally line's candidate stands for that position.
    unique("candidate_id_position_uq").on(t.id, t.positionId),
  ],
);

/**
 * D52: who was elected, kept permanently. Written only by record_office_holder() when a candidate
 * of a regular official election is elected (#228, database-design.md §7.13).
 */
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
    /** The member's name when elected: kept after D45 removes it from the member record (D77). */
    memberName: text("member_name").notNull(),
    declaredAt: tz("declared_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("office_holder_one_per_round_uq").on(t.roundId, t.memberId),
    foreignKey({
      name: "office_holder_position_election_fk",
      columns: [t.positionId, t.electionId],
      foreignColumns: [position.id, position.electionId],
    }),
  ],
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

/**
 * Who voted (#35, #34; invariant 2): one row per member per election, across both channels, so
 * a check-in refuses a member who voted online and an online vote is refused after a check-in.
 * Only a member in the electorate. Written once: the application may insert and read, never
 * change. D51's removal (#121) runs as the owner.
 */
export const voterParticipation = pgTable(
  "voter_participation",
  {
    electionId: uuid("election_id").notNull(),
    memberId: uuid("member_id").notNull(),
    channel: text("channel", { enum: ["ONLINE", "MANUAL"] }).notNull(),
    /** The Election Committee Member who checked the member in (MANUAL only, D72). */
    recordedByUserId: text("recorded_by_user_id"),
    /** Set from the database clock by voter_participation_guard. */
    votedAt: tz("voted_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "voter_participation_pkey", columns: [t.electionId, t.memberId] }),
    foreignKey({
      name: "voter_participation_electorate_fk",
      columns: [t.electionId, t.memberId],
      foreignColumns: [electorateEntry.electionId, electorateEntry.memberId],
    }),
    check("voter_participation_channel_check", sql`${t.channel} IN ('ONLINE','MANUAL')`),
    check(
      "voter_participation_recorded_by_check",
      sql`(${t.channel} = 'MANUAL') = (${t.recordedByUserId} IS NOT NULL)`,
    ),
  ],
);

/**
 * D38: at a pilot, a member who voted online still gets a paper ballot; the check-in records it
 * here, so `voter_participation` keeps one row per member (invariant 2) for official elections.
 */
export const pilotPaperCheckin = pgTable(
  "pilot_paper_checkin",
  {
    electionId: uuid("election_id").notNull(),
    memberId: uuid("member_id").notNull(),
    recordedByUserId: text("recorded_by_user_id").notNull(),
    /** Set from the database clock by pilot_paper_checkin_guard. */
    checkedInAt: tz("checked_in_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "pilot_paper_checkin_pkey", columns: [t.electionId, t.memberId] }),
    foreignKey({
      name: "pilot_paper_checkin_participation_fk",
      columns: [t.electionId, t.memberId],
      foreignColumns: [voterParticipation.electionId, voterParticipation.memberId],
    }),
  ],
);

/**
 * Paper totals (#35, D72): per contested position, one line for each accepted candidate, one
 * for abstentions and one for spoilt ballots. Entered by one Election Committee Member and
 * confirmed by another; fixed once confirmed. Candidate lines are removed by #121 (D52).
 */
export const paperTally = pgTable(
  "paper_tally",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    positionId: uuid("position_id").notNull(),
    line: text("line", { enum: ["CANDIDATE", "ABSTAIN", "SPOILT"] }).notNull(),
    candidateId: uuid("candidate_id"),
    votes: integer("votes").notNull(),
    enteredByUserId: text("entered_by_user_id").notNull(),
    /** Set from the database clock by paper_tally_guard, at entry and at each re-entry. */
    enteredAt: tz("entered_at").notNull().defaultNow(),
    confirmedByUserId: text("confirmed_by_user_id"),
    confirmedAt: tz("confirmed_at"),
  },
  (t) => [
    foreignKey({
      name: "paper_tally_position_election_fk",
      columns: [t.positionId, t.electionId],
      foreignColumns: [position.id, position.electionId],
    }),
    foreignKey({
      name: "paper_tally_candidate_position_fk",
      columns: [t.candidateId, t.positionId],
      foreignColumns: [candidate.id, candidate.positionId],
    }),
    check("paper_tally_line_check", sql`${t.line} IN ('CANDIDATE','ABSTAIN','SPOILT')`),
    check(
      "paper_tally_candidate_check",
      sql`(${t.line} = 'CANDIDATE') = (${t.candidateId} IS NOT NULL)`,
    ),
    check("paper_tally_votes_check", sql`${t.votes} BETWEEN 0 AND 100000`),
    check(
      "paper_tally_confirmed_check",
      sql`(${t.confirmedAt} IS NULL) = (${t.confirmedByUserId} IS NULL)`,
    ),
    // Two different officers (D72).
    check(
      "paper_tally_two_officers_check",
      sql`${t.confirmedByUserId} IS NULL OR ${t.confirmedByUserId} <> ${t.enteredByUserId}`,
    ),
    uniqueIndex("paper_tally_candidate_uq")
      .on(t.positionId, t.candidateId)
      .where(sql`${t.line} = 'CANDIDATE'`),
    uniqueIndex("paper_tally_other_uq")
      .on(t.positionId, t.line)
      .where(sql`${t.line} <> 'CANDIDATE'`),
  ],
);

/**
 * The offline tally's totals (#36, ADR 0004 §3, database-design.md §7.9): paper_tally without a
 * spoilt line, entered by one Election Committee Member and confirmed by another. At a pilot,
 * only after its results are declared (D38). online_tally_guard enforces when.
 */
export const onlineTally = pgTable(
  "online_tally",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    positionId: uuid("position_id").notNull(),
    line: text("line", { enum: ["CANDIDATE", "ABSTAIN"] }).notNull(),
    candidateId: uuid("candidate_id"),
    votes: integer("votes").notNull(),
    enteredByUserId: text("entered_by_user_id").notNull(),
    /** Set from the database clock by online_tally_guard, at entry and at each re-entry. */
    enteredAt: tz("entered_at").notNull().defaultNow(),
    confirmedByUserId: text("confirmed_by_user_id"),
    confirmedAt: tz("confirmed_at"),
  },
  (t) => [
    foreignKey({
      name: "online_tally_position_election_fk",
      columns: [t.positionId, t.electionId],
      foreignColumns: [position.id, position.electionId],
    }),
    foreignKey({
      name: "online_tally_candidate_position_fk",
      columns: [t.candidateId, t.positionId],
      foreignColumns: [candidate.id, candidate.positionId],
    }),
    check("online_tally_line_check", sql`${t.line} IN ('CANDIDATE','ABSTAIN')`),
    check(
      "online_tally_candidate_check",
      sql`(${t.line} = 'CANDIDATE') = (${t.candidateId} IS NOT NULL)`,
    ),
    check("online_tally_votes_check", sql`${t.votes} BETWEEN 0 AND 100000`),
    check(
      "online_tally_confirmed_check",
      sql`(${t.confirmedAt} IS NULL) = (${t.confirmedByUserId} IS NULL)`,
    ),
    check(
      "online_tally_two_officers_check",
      sql`${t.confirmedByUserId} IS NULL OR ${t.confirmedByUserId} <> ${t.enteredByUserId}`,
    ),
    uniqueIndex("online_tally_candidate_uq")
      .on(t.positionId, t.candidateId)
      .where(sql`${t.line} = 'CANDIDATE'`),
    uniqueIndex("online_tally_abstain_uq")
      .on(t.positionId)
      .where(sql`${t.line} = 'ABSTAIN'`),
  ],
);

/**
 * D53: an election's turnout, counts only, kept permanently. Written once, by the trigger that
 * declares the results (record_turnout, migration 0026); the application only reads it.
 */
export const electionTurnout = pgTable(
  "election_turnout",
  {
    electionId: uuid("election_id")
      .primaryKey()
      .references(() => election.id),
    eligible: integer("eligible").notNull(),
    votedOnline: integer("voted_online").notNull(),
    votedManual: integer("voted_manual").notNull(),
    /** A pilot's only: voted online, then on paper (D38). */
    votedBoth: integer("voted_both"),
    recordedAt: tz("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    check("election_turnout_eligible_check", sql`${t.eligible} >= 0`),
    check("election_turnout_voted_online_check", sql`${t.votedOnline} >= 0`),
    check("election_turnout_voted_manual_check", sql`${t.votedManual} >= 0`),
    check("election_turnout_voted_both_check", sql`${t.votedBoth} >= 0`),
  ],
);

/**
 * A contested position's totals, kept permanently once remove_election_records() removes the
 * per-candidate counts (D52, D72), with at a pilot whether online and paper agreed (Q27).
 * Written only by that function (#121, database-design.md §7.10); the application only reads it.
 */
export const positionTotals = pgTable(
  "position_totals",
  {
    positionId: uuid("position_id").primaryKey(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    paperBallots: integer("paper_ballots").notNull(),
    paperAbstentions: integer("paper_abstentions").notNull(),
    paperSpoilt: integer("paper_spoilt").notNull(),
    /** Null without confirmed online totals. */
    onlineBallots: integer("online_ballots"),
    onlineAbstentions: integer("online_abstentions"),
    /** A pilot's comparison with paper (Q27); null when not compared. */
    onlineAgrees: boolean("online_agrees"),
    recordedAt: tz("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "position_totals_position_election_fk",
      columns: [t.positionId, t.electionId],
      foreignColumns: [position.id, position.electionId],
    }),
    check("position_totals_paper_ballots_check", sql`${t.paperBallots} >= 0`),
    check("position_totals_paper_abstentions_check", sql`${t.paperAbstentions} >= 0`),
    check("position_totals_paper_spoilt_check", sql`${t.paperSpoilt} >= 0`),
    check("position_totals_online_ballots_check", sql`${t.onlineBallots} >= 0`),
    check("position_totals_online_abstentions_check", sql`${t.onlineAbstentions} >= 0`),
    check(
      "position_totals_online_check",
      sql`(${t.onlineBallots} IS NULL) = (${t.onlineAbstentions} IS NULL)`,
    ),
    check(
      "position_totals_agrees_check",
      sql`${t.onlineAgrees} IS NULL OR ${t.onlineBallots} IS NOT NULL`,
    ),
  ],
);

/**
 * D53, D74: a complaint about an election's result. While one is open, the removal (D51, D52)
 * skips the election. No text: what it says and who raised it stay on the committee's paper.
 * election_complaint_guard sets the times (#121, database-design.md §7.10).
 */
export const electionComplaint = pgTable(
  "election_complaint",
  {
    id: id(),
    electionId: uuid("election_id")
      .notNull()
      .references(() => election.id),
    openedByUserId: text("opened_by_user_id").notNull(),
    openedAt: tz("opened_at").notNull().defaultNow(),
    settledByUserId: text("settled_by_user_id"),
    settledAt: tz("settled_at"),
  },
  (t) => [
    check(
      "election_complaint_settled_check",
      sql`(${t.settledAt} IS NULL) = (${t.settledByUserId} IS NULL)`,
    ),
    uniqueIndex("election_complaint_open_uq")
      .on(t.electionId)
      .where(sql`${t.settledAt} IS NULL`),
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

/**
 * D58, D62 (#139): an HBC's or department's list of names, checked and signed on paper before
 * the freeze, recorded once by an Election Committee Member. Removed with the electorate (D51,
 * `remove_election_records`). Written only through `election_list_check_guard`
 * (database-design.md §7.11).
 */
export const electionListCheck = pgTable(
  "election_list_check",
  {
    electionId: uuid("election_id")
      .primaryKey()
      .references(() => election.id),
    signerName: text("signer_name").notNull(),
    signerRole: text("signer_role", {
      enum: [
        "HBC_CHAIR",
        "ALL_HBC_CHAIR",
        "DEPARTMENT_LEADER",
        "PATRON_OR_MATRON",
        "COMMITTEE_MEMBER",
      ],
    }).notNull(),
    signedOn: date("signed_on", { mode: "string" }).notNull(),
    recordedByUserId: text("recorded_by_user_id").notNull(),
    recordedAt: tz("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "election_list_check_signer_name_check",
      sql`length(btrim(${t.signerName})) BETWEEN 2 AND 120`,
    ),
    check(
      "election_list_check_signer_role_check",
      sql`${t.signerRole} IN ('HBC_CHAIR','ALL_HBC_CHAIR','DEPARTMENT_LEADER','PATRON_OR_MATRON','COMMITTEE_MEMBER')`,
    ),
  ],
);

/** Who the list check marked as not belonging: left out of the electorate (`electorate_members`). */
export const electionListRemoval = pgTable(
  "election_list_removal",
  {
    electionId: uuid("election_id").notNull(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => member.id),
  },
  (t) => [
    primaryKey({ name: "election_list_removal_pkey", columns: [t.electionId, t.memberId] }),
    foreignKey({
      name: "election_list_removal_check_fk",
      columns: [t.electionId],
      foreignColumns: [electionListCheck.electionId],
    }),
  ],
);
