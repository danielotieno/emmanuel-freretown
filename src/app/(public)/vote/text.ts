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
  };
}

export type VoteText = ReturnType<typeof voteText>;
