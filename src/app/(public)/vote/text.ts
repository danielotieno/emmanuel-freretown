import "server-only";
import type { Locale } from "@/i18n/locale";
import { m } from "@/paraglide/messages";

/**
 * Online voting's fixed text in the visitor's language, resolved on the server with an explicit
 * locale and passed to the form as plain strings, so the form ships no catalogue. Placeholders
 * the form fills are left as `{name}`.
 */
export function voteText(locale: Locale) {
  const o = { locale };
  return {
    title: m.vote_title({}, o),
    intro: m.vote_intro({}, o),
    continue: m.reg_continue({}, o),
    back: m.reg_back({}, o),
    sendCode: m.reg_send_code({}, o),
    newCode: m.reg_new_code({}, o),
    showElections: m.vote_show_elections({}, o),
    phoneLabel: m.vote_phone_label({}, o),
    phoneHint: m.vote_phone_hint({}, o),
    fwoLabel: m.vote_fwo_label({}, o),
    fwoHint: m.vote_fwo_hint({}, o),
    declareLabel: m.vote_declare_label({}, o),
    reviewTitle: m.vote_review_title({}, o),
    reviewHint: m.vote_review_hint({}, o),
    jsNeeded: m.vote_js_needed({}, o),
    codeLabel: m.reg_code_label({}, o),
    codeHint: m.reg_code_hint({}, o),
    codeSent: m.reg_code_sent({ phone: "{phone}" }, o),
    listTitle: m.vote_list_title({}, o),
    votingAs: m.vote_voting_as({ name: "{name}" }, o),
    listHint: m.vote_list_hint({}, o),
    statusOpen: m.vote_status_open({}, o),
    statusVoted: m.vote_status_voted({}, o),
    closes: m.vote_closes({ time: "{time}" }, o),
    start: m.vote_start({}, o),
    pilotNote: m.vote_pilot_note({}, o),
    none: m.vote_none({}, o),
    positionCount: m.vote_position_count({ current: "{current}", total: "{total}" }, o),
    chooseHint: m.vote_choose_hint({}, o),
    abstain: m.vote_abstain({}, o),
    next: m.vote_next({}, o),
    previous: m.vote_previous({}, o),
    checkTitle: m.vote_check_title({}, o),
    checkHint: m.vote_check_hint({}, o),
    change: m.vote_change({}, o),
    blank: m.vote_blank({}, o),
    submit: m.vote_submit({}, o),
    cancel: m.vote_cancel({}, o),
    doneTitle: m.vote_done_title({}, o),
    doneBody: m.vote_done_body({ election: "{election}" }, o),
    startOver: m.vote_start_over({}, o),
    chooseError: m.vote_err_choose({}, o),
    helpTitle: m.reg_help_title({}, o),
    helpBody: m.vote_help_body({ phone: "{phone}" }, o),
    results: resultsText(locale),
  };
}

/** Official results' text (D57, D80): the results page's own, and the list's. */
function resultsText(locale: Locale) {
  const o = { locale };
  return {
    title: m.vote_results_title({}, o),
    intro: m.vote_results_intro({}, o),
    reviewHint: m.vote_results_review_hint({}, o),
    show: m.vote_results_show({}, o),
    listTitle: m.vote_results_list_title({}, o),
    heading: m.vote_results_heading({}, o),
    viewingAs: m.vote_results_viewing_as({ name: "{name}" }, o),
    hint: m.vote_results_hint({}, o),
    none: m.vote_results_none({}, o),
    declared: m.vote_results_declared({ time: "{time}" }, o),
    rerun: m.vote_results_rerun({}, o),
    countsGone: m.vote_results_counts_gone({}, o),
    vacant: m.vote_outcome_vacant({}, o),
    unopposed: m.vote_outcome_unopposed({ name: "{name}" }, o),
    elected: m.vote_outcome_elected({ name: "{name}" }, o),
    tied: m.vote_outcome_tied({ names: "{names}" }, o),
    electedAtRerun: m.vote_outcome_rerun_elected({ name: "{name}" }, o),
    vacantAfterRerun: m.vote_outcome_rerun_vacant({}, o),
    nameRemoved: m.vote_results_name_removed({}, o),
    candidate: m.vote_results_candidate({}, o),
    votes: m.vote_results_votes({}, o),
    blank: m.vote_results_blank({}, o),
    spoilt: m.vote_results_spoilt({}, o),
    total: m.vote_results_total({}, o),
  };
}

export type ResultsText = ReturnType<typeof resultsText>;

export type VoteText = ReturnType<typeof voteText>;
