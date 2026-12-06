/**
 * elections: rounds, elections, positions, nominations and ballots (Release 2,
 * domain-model.md §4, database-design.md §7, ADR 0004).
 * Public API of this module. Other code imports only from here.
 */
export {
  acceptCandidacy,
  advanceElection,
  confirmKeyFingerprint,
  createElection,
  createRound,
  findMembers,
  getElection,
  listElections,
  listRounds,
  nominate,
  setPublicKey,
  updateElection,
  withdrawCandidacy,
  type AlreadyStanding,
  type ElectionActor,
  type ElectionDetail,
  type ElectionDetails,
  type ElectionRefusal,
  type ElectionResult,
  type ElectionSummary,
  type ElectorateSize,
  type MemberChoice,
  type Nomination,
} from "./admin";
export { countBallots, exportBallots } from "./ballots";
export {
  getElectionList,
  getIntegrityReport,
  nairobiDay,
  recordListCheck,
  SIGNER_ROLES,
  type ElectionList,
  type IntegrityReport,
  type ListCheck,
  type ListCheckField,
  type ListCheckResult,
  type PerStaff,
  type SignerRole,
} from "./safeguards";
export { createRerun } from "./reruns";
export { writeBallotExport, type BallotExport } from "./ballot-export";
export { openComplaint, removeDueElectionRecords, settleComplaint } from "./retention";
export {
  confirmOnlineTally,
  enterOnlineTally,
  getOnlineTally,
  getResults,
  recordKeyDestroyed,
  type Comparison,
  type ElectionResults,
  type KeptComparison,
  type OnlineTally,
  type OnlineTotals,
} from "./results";
export type { PositionResult } from "./tallies";
export {
  anyOfficialResults,
  findVoterResults,
  type MemberElectionResult,
  type MemberOutcome,
  type MemberPositionResult,
  type VoterResultsResult,
} from "./member-results";
export {
  ABSTAIN,
  castOnlineVote,
  findVoterElections,
  listVotingSchedule,
  onlineVotingState,
  type BallotCandidate,
  type BallotPosition,
  type OnlineVoteRefusal,
  type OnlineVoteResult,
  type OnlineVotingState,
  type ScheduledElection,
  type VoterElection,
  type VoterElectionsResult,
  type VoterSitting,
} from "./online-vote";
export {
  checkIn,
  confirmPaperTally,
  enterPaperTally,
  findVoters,
  getElectionDay,
  getPaperTally,
  listElectionDay,
  type ElectionDaySummary,
  type PaperTallyPosition,
  type PaperTotals,
  type Turnout,
  type Voter,
} from "./election-day";
export {
  contestedPositions,
  detailsEditable,
  ELECTION_STATUSES,
  formatFingerprint,
  type Outcome,
  mayDo,
  POSITION_TEMPLATES,
  readFingerprint,
  pinnedKeyFor,
  readPublicKey,
  removalDueAt,
  type ElectionScope,
  type ElectionStatus,
  type ElectionWork,
} from "./rules";
