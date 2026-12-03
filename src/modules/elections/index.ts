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
  getElection,
  listElections,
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
  type Nomination,
} from "./admin";
export { countBallots, exportBallots } from "./ballots";
export {
  contestedPositions,
  ELECTION_STATUSES,
  ELECTION_WORK,
  fingerprintOf,
  formatFingerprint,
  mayDo,
  POSITION_TEMPLATES,
  readFingerprint,
  type ElectionScope,
  type ElectionStatus,
  type ElectionWork,
} from "./rules";
