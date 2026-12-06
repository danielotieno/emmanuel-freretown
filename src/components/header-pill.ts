import type { OnlineVotingState } from "@/modules/elections";

/**
 * Where the header's one blue pill leads (DESIGN.md §2): to the ballot only while online voting
 * is open; while an election is only coming, and between elections, to registration (D79, #248).
 */
export function headerPillHref(voting: OnlineVotingState): "/vote" | "/registration" {
  return voting === "open" ? "/vote" : "/registration";
}
