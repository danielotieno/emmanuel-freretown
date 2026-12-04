/**
 * Online voting's state (#34, D57), shared by the server action and the form. The phone, FWO
 * number and the sitting's token travel in the form posts (hidden fields), never in the URL
 * (rule 2). Choices travel only in the one post that casts the vote, and never come back.
 */

export const VOTE_STEPS = ["details", "review", "code", "elections"] as const;
export type VoteStep = (typeof VOTE_STEPS)[number];

export interface VoteValues {
  phone: string;
  fwo: string;
  /** The self-declaration (E1): "I am voting for myself". */
  declared: boolean;
}

export type VoteErrorField = "phone" | "fwo" | "declared" | "code";

export interface BallotCandidateView {
  id: string;
  name: string;
}

export interface BallotPositionView {
  id: string;
  title: string;
  candidates: BallotCandidateView[];
}

/** An election on the member's list, with its closing time already in their language. */
export interface ElectionView {
  id: string;
  title: string;
  isPilot: boolean;
  closes: string;
  voted: boolean;
  positions: BallotPositionView[];
}

export interface VoteState {
  step: VoteStep;
  values: VoteValues;
  errors: Partial<Record<VoteErrorField, string>>;
  /** A message for the whole step. */
  notice?: string;
  challengeId?: string;
  /** The sitting: the token one code bought (D57). Kept only in the page's memory. */
  token?: string;
  /** On "elections": whose they are; null with none (rule 3). */
  voterName?: string | null;
  elections?: ElectionView[];
  /** The title of the election just voted in, for the confirmation. */
  voted?: string;
  /** Counts the server's answers, so the Turnstile widget is remounted and never reused. */
  attempt: number;
}

export const EMPTY_VOTE_VALUES: VoteValues = { phone: "", fwo: "", declared: false };

/** The value a position's choice takes for an abstention: the elections module's ABSTAIN. */
export const ABSTAIN_VALUE = "ABSTAIN";
/** Choices are posted as `choice:<position id>`. */
export const CHOICE_PREFIX = "choice:";

export function isVoteStep(value: unknown): value is VoteStep {
  return typeof value === "string" && (VOTE_STEPS as readonly string[]).includes(value);
}

export function readVoteValues(form: FormData): VoteValues {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.slice(0, 40) : "";
  };
  return { phone: text("phone"), fwo: text("fwo"), declared: form.get("declared") === "yes" };
}
