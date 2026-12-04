# Membership Registry — Release 1 Requirements

| | |
|---|---|
| Status | Draft v1.0 — election records, nominations, results, turnout and challenges (D51–D53); election scope, positions, candidacy, results and safeguards (D54–D58); DPIA timing open (Q28) |
| Date | 27 November 2026 |
| Mandate | Approved by the Vicar and PCC (record minute/resolution reference here) |
| Target | Build complete Thursday 26 November 2026; announced at services Sunday 29 November; registration open about 30 November – 1 December |
| Go/no-go review | Before registration opens to the public (criteria in §10) |
| Elections | Release 2: non-binding pilot at Jerusalem and Zion Freretown on 13 December 2026 with online voting alongside paper, subject to a go/no-go on 10 December (D37, amended by #201); paper official; official use from the January 2027 elections if the pilot passes. See `docs/architecture/domain-model.md` §4. |

## 1. Purpose

Establish an accurate, verified register of adult members of ACK Emmanuel Freretown - Kengeleni, captured through online self-registration and assisted registration at HBC and department AGMs, and approved by a membership administrator. This register is the foundation for future member services and online elections. Release 1 does not include elections.

## 2. Confirmed decisions

| # | Decision | Source |
|---|---|---|
| D1 | FWO numbers are issued per adult by the church secretary on joining; each person has their own | Discovery, 24 Nov 2026 |
| D2 | FWO numbers are purely numeric and never reused | Discovery, 24 Nov 2026 |
| D3 | FWO numbers are visible in church (printed envelopes), so they identify a record but never authenticate a person | Discovery, 24 Nov 2026 |
| D4 | Registry covers adults (18+) only | Discovery, 24 Nov 2026 |
| D5 | ~~The existing secretary's list is unreliable; it is not imported as official data in Release 1~~ **Superseded by D47:** the cleaned list is imported (FR-13) | Discovery, 24 Nov 2026 |
| D6 | "Children Ministry" is the department name (replaces "Sunday School") | Discovery, 24 Nov 2026 |
| D7 | A member belongs to one HBC, zero or more departments, and the parish; future elections occur at all three levels | Discovery, 24 Nov 2026 |
| D8 | Members do not have online accounts in Release 1; only staff sign in | Architecture discussion |
| D9 | ~~Personal data is hosted in Kenya~~ **Superseded:** the database is Neon Postgres in the EU (Frankfurt) and the application runs on Cloudflare Workers, with each member's explicit consent to storage outside Kenya (BR-15) | ADR 0002, 24 Nov 2026 |
| D10 | Members can check their own status from their phone, after OTP verification | Requested 24 Nov 2026 |
| D11 | ~~The interface is bilingual (English and Kiswahili) at launch~~ Superseded by D44: English is required, Kiswahili optional | Committee review, 24 Nov 2026 |
| D12 | Membership Administrators and Registration Officers are the Church Secretary and the Wardens. Approvals are made by one Membership Administrator (D36) | Committee review, 24 Nov 2026 |
| D13 | Personal details in rejected and withdrawn registrations are redacted (removed) 12 months after the final decision | Committee review, 24 Nov 2026 |
| D14 | The status check shows the member's HBC so members can spot a wrong HBC before their AGM | Committee review, 24 Nov 2026 |
| D15 | Expected size: about 600 adult members | Committee review, 24 Nov 2026 |
| D16 | HBC elections fill five positions: Chairperson, Vice Chairperson, Secretary, Assistant Secretary, Treasurer; one vote per position per voter | Committee, 24 Nov 2026 |
| D17 | Candidates can be nominated beforehand or from the floor | Committee, 24 Nov 2026 |
| D18 | Every approved member of an HBC may vote in that HBC's election, whether or not they attend; elections are separate from the AGM agenda | Committee, 24 Nov 2026 |
| D19 | 13 December 2026 is a non-binding pilot at Jerusalem and Zion Freretown; paper results are official | Committee, 24 Nov 2026 |
| D20 | No two members share a phone number; each phone number belongs to one member | Committee, 24 Nov 2026 |
| D21 | Members with their own phone vote online (FWO + phone OTP). Members without one vote manually on election day, after an officer checks in the system that they have not already voted | Committee, 24 Nov 2026 |
| D22 | A member is eligible to vote only if approved before nominations open | Committee, 24 Nov 2026 |
| D23 | The parish (ACK Emmanuel Freretown - Kengeleni) is the data controller and registers with the ODPC, not the Diocese of Mombasa (Q5). Name amended 25 Nov 2026 from "ACK Emmanuel Kengeleni-Freretown" (#65); the Vicar confirmed it matches the parish's registration | Danny (technical lead), 24 Nov 2026 |
| D24 | The status check accepts the FWO number **or** the registration reference (REG-…), after phone OTP. A new member (BR-16) uses their reference until an FWO number is issued (Q10) | Danny (technical lead), 24 Nov 2026 |
| D25 | The daily SMS cap is 1,000 messages (Africa/Nairobi day), kept as a setting administrators can change. Every SMS counts towards it. Staff are warned at 80%. At the cap, OTP sending pauses and other messages wait in the outbox until the next day; staff are alerted (Q12) | Danny (technical lead), 24 Nov 2026 |
| D26 | Production runs on Neon's Launch plan with a 7-day restore window. Staging and development share the same Neon account, so they are on Launch too; they sleep when unused and cost cents (amended 24 Nov 2026, D40). Ceiling: US$20 a month for the database (a few dollars expected). If the monthly bill approaches the ceiling, the technical lead tells the committee before it is exceeded (Q14, ADR 0002 amendment) | Danny (technical lead), 24 Nov 2026 |
| D27 | Approved members vote online from anywhere with FWO + phone OTP. No in-person evidence is required to approve a registration or to vote online; elections are not tied to AGMs (D18). Each member votes at most once per election, online or manually, enforced by the database. The voting link opens the ballot page only; it is never a credential. Accepted risk: someone could register with another member's FWO and their own phone. This is detected, not prevented: the real member's registration is flagged (BR-03), and a member told they have already voted is directed to the election officer (Q16) | Danny (technical lead), 24 Nov 2026 |
| D28 | The Membership Administrator resolves phone conflicts (BR-06) by calling both people, using the script in FR-4. No SMS mentions a conflict or another person; members receive only the normal messages (FR-8). Members recorded with no personal phone vote in person only (D21); that limit on D18 is accepted (Q18) | Danny (technical lead), 24 Nov 2026 |
| D29 | ~~Leading zeros in FWO numbers are significant: "0042" and "42" are different numbers. The number is stored and compared exactly as entered~~ **Superseded by D61:** leading zeros don't count (Q19) | Danny (technical lead), 24 Nov 2026 |
| D30 | The Church Secretary records once, as a setting, the highest FWO number ever issued. When issuing a number (BR-16), the system suggests the next number above both that setting and every FWO number in the registry; the Secretary may enter another number if it is not in use (Q20) | Danny (technical lead), 24 Nov 2026 |
| D31 | "Access to personal data" (BR-12) means: opening a registration or member record, running a search (logged with the number of results, never the search terms), and exporting. Viewing queue and list pages is not logged (Q21) | Danny (technical lead), 24 Nov 2026 |
| D32 | A staff user who holds the Membership Administrator or Super Administrator role has the 30-minute idle timeout, even if they also hold Registration Officer. The 4-hour timeout applies only to staff who are Registration Officers alone (Q22) | Danny (technical lead), 24 Nov 2026 |
| D33 | Release 1 does not link a registration to an existing member. An FWO collision is resolved by rejecting the duplicate registration with a reason; if the member's details have changed, the administrator edits the member record (FR-6) (Q23) | Danny (technical lead), 24 Nov 2026 |
| D34 | Staff must not approve their own registration or that of a close relative (spouse, parent, child or sibling); a Super Administrator approves it instead (D36). In Release 1 this is a policy, checked through the audit trail, not enforced by the system (BR-17, Q24) | Danny (technical lead), 24 Nov 2026 |
| D35 | A staff correction carries the member's consent (BR-15) over from the previous revision when the privacy-notice version has not changed. If it has changed, the member must give consent again (Q26) | Danny (technical lead), 24 Nov 2026 |
| D36 | Release 1 has one Membership Administrator who approves registrations. When BR-10 or BR-17 stops them approving one, a Super Administrator approves it (Q24) | Danny (technical lead), 24 Nov 2026 |
| D37 | The 13 December pilot runs full online voting alongside paper at Jerusalem and Zion Freretown. Go/no-go on ~~4 December 2026~~ **10 December 2026 (amended 3 Dec 2026, #201: no election features were built by 4 December)**: online voting runs only if, by then, the elections ADR (ballot secrecy) is accepted, the election features are built, and a full rehearsal on staging has passed. Otherwise the pilot falls back to electronic check-in only, with no online ballots. The pilot electorate follows D22: only members approved before the pilot's nominations open can vote online; everyone can vote on paper | Danny (technical lead), 24 Nov 2026; amended by Danny, 3 Dec 2026 (#201) |
| D38 | At a pilot, paper is official (D19), so an online vote never stops a member voting on paper. The officer's check-in shows that the member already voted online and records it, but always lets them have a paper ballot. Electronic results stay sealed until the paper result is declared | Danny (technical lead), 24 Nov 2026 |
| D39 | The Vicar owns and approves the privacy notice, as the data controller's representative. ~~The committee names one fluent Kiswahili-speaking member to review all member-facing text (NFR-5)~~ No longer required (D44) (Q7) | Danny (technical lead), 24 Nov 2026 |
| D40 | The two Super Administrators are the technical lead and one committee member who is neither the Church Secretary nor a Warden. ~~The GitHub, Mobile Sasa (SMS, D43) and Sentry accounts are owned by a church email address held by the Vicar; the technical lead is an invited administrator, not the owner. Exception (24 Nov 2026): Neon and Cloudflare are in the technical lead's personal accounts.~~ **Amended 25 Nov 2026 (#77):** all five vendor accounts (GitHub, Mobile Sasa, Sentry, Neon, Cloudflare) may be in the technical lead's name, on condition that the church email has access to each (GitHub: owner or admin on the repository; Mobile Sasa: team member; Sentry: organisation owner; Neon: collaborator; Cloudflare: account member). Sentry is no longer used (D69): four accounts remain, so the parish keeps control if the technical lead is unavailable. Vendor notices sent to the technical lead are passed to the Vicar (Q9) | Danny (technical lead), 24 Nov 2026 |
| D41 | A Data Protection Impact Assessment is completed before processing, as reg. 49(1)(e) of the Data Protection (General) Regulations, 2021 requires for sensitive personal data. It uses the Third Schedule template, is signed by the Vicar and is submitted to the Data Commissioner (s. 31(3), (5)). Draft: `docs/compliance/dpia.md` (Q11) | Danny (technical lead), 24 Nov 2026 |
| D42 | The Vicar is the breach contact and notifies the Data Commissioner within 72 hours (s. 43). The technical lead responds first: contains the breach and briefs the Vicar within 24 hours. Procedure: `docs/compliance/breach-response.md` (Q15) | Danny (technical lead), 24 Nov 2026 |
| D43 | SMS is sent through Mobile Sasa (Bitwise Digital Solutions Ltd), replacing Africa's Talking. At published prices (25 Nov 2026) it costs KES 0.60 per SMS on every Kenyan network, VAT included, against KES 0.80, with no minimum and no expiry. Its shared `MOBILESASA` sender reaches any number once the account is approved, so OTP does not wait for our own sender ID, which may follow later. Its API covers sending, delivery reports to a webhook signed with a secret, and the wallet balance. The account is church-owned (D40) and its data processing agreement is required (NFR-1) (#58) | Danny (technical lead), 25 Nov 2026 |
| D44 | Kiswahili is optional in Release 1; English is required for all member-facing text (public pages, SMS, the privacy notice, the officer desk). Existing Kiswahili text stays as an unreviewed draft, new text may ship in English only, and a missing Kiswahili message falls back to English. The language switch and each member's SMS language stay. Supersedes D11 and the reviewer in D39; the fluent review (#29) no longer blocks go-live (#61) | The Vicar, via the technical lead, 25 Nov 2026 |
| D45 | One year after a member is marked deceased or transferred out, their personal details are removed: name, phone number and department memberships, from the member record and from every revision and audit entry about them, as BR-14 does for registrations. The record of office-holders keeps the name of anyone elected (D52). The FWO number is kept, no longer linked to a name, so it is never issued again (D2, BR-02); status, dates and the reasons for status changes are kept. The removal runs automatically with the retention jobs (#26) and is audited (Q13, #71) | Technical lead, with the Vicar's go-ahead, 25 Nov 2026 |
| D46 | The homepage (`/`) may carry one responsive hero photograph of the church building (no people) on top of the 200 KB first-load budget, within a cap set by the screen's CSS width, whatever its pixel density: at most 35 KB on phones (up to 600 px), 60 KB on tablets (up to 1100 px) and 110 KB on laptops and larger. It is served with `<picture>` `media` sources, one file each, so a high-density phone still gets the phone file (`srcset` width descriptors would choose by width × density). Everything else on the homepage stays under 200 KB. Registration and the status check (NFR-2) and voting (CLAUDE.md rule 10) keep the strict 200 KB with no photograph. Playwright checks both limits on all four viewports. **Amended 28 Nov 2026 (parish feedback, public-site redesign):** the homepage and `/about` may carry further photographs below the first screen. Each is loaded lazily (`loading="lazy"`), is at most 50 KB, and is never part of the first-load budget; only the first photo on each of the two pages (the same church photo, within the caps above) loads eagerly. Until the parish supplies its own photographs, these are crops of the one church photo | Danny (technical lead), 25 Nov 2026; amended by Danny, 28 Nov 2026 (#153) |
| D47 | *Purpose amended by D70: every member registers; the import is for members the office registers by hand.* The Church Secretary's member list, now cleaned, is imported so that members already on it need not register again (FR-13). Supersedes D5. A Membership Administrator uploads it as a CSV file (Excel saved as CSV); each valid row becomes an `ACTIVE` member with one HBC and declared departments, with no registration, in one audited batch. The members gave the parish permission, and the Vicar confirms their consent to storage outside Kenya (BR-15) for the batch; every imported member records that confirmation, the privacy-notice version in force and the administrator who uploaded it. A row that breaks a rule is reported and skipped, never guessed. Imported phone numbers are unverified until the member uses a code. A member on the list who registers anyway is flagged as an FWO conflict (BR-03) and handled as D33. An imported member counts as approved on the day of the import wherever a rule says "approved": voting (D18, D22) and the export (FR-12). Before the import runs, the parish records how the members' consent was given (its form, its date, that it covered storage outside Kenya, and where the evidence is kept) and tells the members, at services and in the privacy notice, that the list is now held in the registry | The Vicar, via the technical lead, 26 Nov 2026 (#102) |
| D48 | After the code and a match on both the verified phone and the FWO number or reference, the status check also shows the full name on record, so the member can confirm the record is theirs and spot a misspelt name (amends FR-7, D14). Departments are still not shown. Every non-match still gets one and the same message, which now links to registration. A lookup by FWO number without a code is ruled out: FWO numbers are printed on envelopes (D3), so it would reveal the congregation's names, HBCs and phones to anyone | Danny (technical lead), 26 Nov 2026 (#102) |
| D49 | A new member (BR-16) who does not know their HBC may register with "I don't know my HBC yet". The Church Secretary sets the HBC when issuing the FWO number. Approval is impossible until both are set, so every member still has exactly one HBC (BR-04). Only new members have this choice, on the public form and at the officer desk alike; others choose their HBC, with the desk's help if needed. Departments stay optional (BR-05) | Danny (technical lead), 26 Nov 2026 (#102) |
| D50 | The homepage and the registration page say plainly that registering is how a member becomes able to vote: approved members vote in church elections (amended 28 Nov 2026: the wording names no level, because elections are for HBCs, departments and the parish, D54), if approved before nominations open (D22), online with a personal phone or in person without one (D21). ~~Members already on the parish list (D47) are told first to check their status rather than register again.~~ *Amended by D70, 3 Dec 2026:* every member registers, also those on the old list; only someone who has already completed this registration is sent to the status check. Because the privacy notice lists elections only as a future purpose, a new version listing them, approved by the Vicar (D39), ships with this wording | Danny (technical lead), 26 Nov 2026 (#102); amended by Danny, 28 Nov 2026 (#153) |
| D51 | Records of who could vote and who voted are removed one week after the election's final result is declared (the last re-run's, where there is one, #36; at a pilot, after the paper result, D38): the electorate list, the record that a member voted (when, and online or in person) and an officer's check-in, and the audit entries about them, as D45 does. Ballots carry no member reference (CLAUDE.md rule 7) and are not covered; ballots and results are governed by the elections ADR (#31). Candidate and nomination records, and results, are covered by D52. The removal is automatic and audited, like D13 and D45, and the privacy notice says so | The Vicar, via the technical lead, 27 Nov 2026 (#112) |
| D52 | Nomination records (each candidate's nomination, and who nominated and seconded them, and unsuccessful candidates) are removed two weeks after the election's final result is declared (the last re-run's, where there is one; at a pilot, after the paper result, D38), with the audit entries about them. Results keep, permanently, who was elected to each position, as the church's record of office-holders, also after the member transfers out or dies (an exception to D45). Every per-candidate vote count, wherever it is held (results, paper tallies, the audit entries about results), and unsuccessful candidates' names in the results are removed one week after the final result, leaving the totals per position; the elections ADR (#31) must remove the ballots, or the means to count them per candidate, by the same date. At a pilot the online result is non-binding and never a record of office-holders: before removal it is compared with the paper result (Q27), and only whether they agreed and the totals are kept; the paper result names the office-holders. Removal is automatic and audited, like D51, and the privacy notice says so | The technical lead, with the Vicar's approval, 27 Nov 2026 (#115) |
| D53 | Before D51's removal, each election keeps its turnout: how many members could vote, how many voted online, how many voted manually, and, at a pilot, how many did both (D38). These counts name no one and are kept permanently, so the committee can compare turnout over time and finish a pilot's comparison with paper (Q27). Accepted residual risk: in a small HBC, a count of 0 or of the whole electorate reveals everyone's participation; the Release 2 DPIA records it (#119). A complaint or appeal about an election's result must be raised within 5 days of the final result being declared, as D51 counts it (the last re-run's; at a pilot, the paper result), so it is decided while the records still exist. If a complaint is still open when D51's or D52's removal falls due, the records it concerns, including the ballots D52 requires removed by the same date, are kept until it is settled, then removed; the hold and its release are audited, and the privacy notice says so. Who receives a complaint and records it as open in time is Q29. The removal job is #121 | The committee, via the technical lead, with the Vicar's approval, 27 Nov 2026 (#116) |
| D54 | Elections run at three levels (D7). An HBC election's electorate is that HBC's members; a department election's is that department's confirmed roster (E4), so a member of two departments votes in both; the parish (PCC) election's is every approved, active member, whatever their HBC ("active": `ACTIVE` or `INACTIVE`, D71). Every electorate also follows D18 and D22. A member's HBC and department membership count as they stood at the moment the election moves to nominations open, the same moment as D22, although the electorate is frozen when nominations close: a transfer or roster change made while nominations are open does not move a voter (Q25). Two exceptions, both audited: a membership that was declared before that moment may still be confirmed (E4; by an election committee member on the department leader's signed list, D62), and the list check (D58) may remove someone who does not belong. Each member votes once per election, online or manually, and that vote is final: there is no voting again (confirms D27) | Danny (technical lead), 27 Nov 2026 (#138) |
| D55 | Positions per election: an HBC fills Chairperson, Vice Chairperson, Secretary, Assistant Secretary and Treasurer (D16); a department fills Chairperson, Vice Chairperson, Secretary and Treasurer; the PCC election fills the parish's elected seats, Parish Secretary, Parish Treasurer and People's Warden. Other PCC seats are appointed (Vicar's Warden) or held by right of office (clergy) and are not run by the system (E5). One seat and one vote per position (D16). The Vicar confirmed these seats, and D56's limit on standing across elections, against the ACK Constitution and Diocese of Mombasa rules (E5) | Danny (technical lead), 27 Nov 2026 (#138); confirmed by the Vicar, via the technical lead, 27 Nov 2026 |
| D56 | The HBC, department and PCC elections of one cycle form an **election round** (for example, the January 2027 elections). A member holds at most one candidacy at a time across the round, for one position in one election. A candidacy ends when it is withdrawn or when the result shows the member lost, and the member may then stand in a later election of the same round. A member who is elected, unopposed included (E3), cannot stand again in that round. A candidate tied for first place still holds the candidacy until the re-run decides. A pilot belongs to no round. The rule is enforced by the database, and checks the kept record of office-holders as well as candidates, because nomination records are removed two weeks after a result (D52) | Danny (technical lead), 27 Nov 2026 (#138); confirmed by the Vicar, 27 Nov 2026 (D55) |
| D57 | `/vote` asks for the FWO number and one phone code (OTP) per sitting, then lists every open election the member is eligible for (D54), each marked voted or not yet voted. Each election is voted and submitted on its own, so a member can stop and return later with a new code. Voting in one election uses up nothing in another; online or manual is per election. While voting is open, members see no counts or results; turnout (eligible, voted online, voted manually) is shown only to the election committee, which also checks that online ballots equal online participation. After an election's final result is declared, members eligible for it see the result on `/vote` after a phone code: the winners, votes per candidate, abstentions and total votes for each position during the 5-day complaint window (D53), and then the winners and totals only. Once D51 removes the electorate, a result is shown to the current members of that HBC, department or the parish instead. Results are not published on open web pages, because candidates' names reveal their church membership. A pilot's online result is never shown to members (D38, D52) | Danny (technical lead), 27 Nov 2026 (#138) |
| D58 | Election safeguards. From the moment an election's nominations open until its voting closes, changing or removing the phone number of a member eligible for it (D54, as at that moment) needs a second staff user's approval: another Membership Administrator, or a Super Administrator (D36). Whenever a member's phone number changes, at any time, the old number gets an SMS saying that the phone on a church record was changed and to call the parish office if that was not asked for; it names no one (KES 0.60, D43). Before an electorate is frozen, the HBC's chair or the department's leader checks its list of names for anyone who does not belong, on a list an election committee member prints and records (amended 28 Nov 2026, D62). Before voting opens, the committee sees an integrity report for each election, covering the 30 days before nominations opened until the electorate is frozen: approvals, imported members (D47), HBC transfers, department roster changes (with confirmations per committee member, D62) and phone changes for that HBC, department or the parish, and approvals per staff user. The list check records who checked; where the HBC chair or department leader is standing, the chairperson for all HBCs or the department's Patron or Matron checks instead (amended 28 Nov 2026, D62). All of it is audited (BR-12) | Danny (technical lead), 27 Nov 2026 (#138) |
| D59 | Staff account safeguards. Until email is decided (#92), a Super Administrator creates a staff user with a temporary password generated by the system, shown once and handed over in person or by phone call, which the staff member replaces at their first sign-in before setting up the authenticator app. A forgotten password is reset the same way. A Super Administrator does not revoke their own roles, reset their own authenticator app or password, or sign themselves out everywhere from the staff accounts page: the other Super Administrator does (D40). They may grant themselves a role. The last active Super Administrator cannot lose the role. A staff account is used only from behind the Cloudflare Access login of its own email address, so a Super Administrator who resets another's password and reads the temporary one still cannot sign in as them. All of it is audited (BR-12) | Danny (technical lead), 27 Nov 2026 (#91) |
| D60 | Both environments run on Cloudflare Workers Paid (US$5 a month for the account), as ADR 0002 decided. Workers Free's 10 ms CPU limit is below what staging measured: 8–39 ms a page, and about 60 ms to check a staff password. The technical lead subscribed on 28 Nov 2026, with the Vicar's go-ahead for the spend (ADR 0002, amended 28 Nov 2026; go-live item 20; #90) | Danny (technical lead), 28 Nov 2026 |
| D61 | Leading zeros in FWO numbers don't count: "002" and "2", "011" and "11", "054" and "54" are the same number. Every FWO number is stored without its leading zeros (a number of zeros only is stored as "0"), and whatever anyone types, on the registration form, at the desk, in the status check, in a search, in the parish list or when voting, is read the same way, so a number matches however it is written, and BR-02 and BR-03 treat "054" and "54" as one number. The member's envelope may still say "054". Numbers already stored are rewritten without their zeros, on members, on every revision and in the highest-issued setting (D30), with one system audit entry that gives counts only; earlier audit entries keep the numbers as they were recorded. If two members' numbers differ only by leading zeros, the rewrite stops until a Membership Administrator decides which of them keeps the number (BR-02); open registrations that now share a number are refused at approval like any other duplicate (BR-03). Replaces D29, agreed before registration opened to members (#156) | Church leaders' meeting, recorded by Danny (technical lead), 28 Nov 2026 |
| D62 | How a department roster is confirmed and a list is checked (amends E4, D54 and D58). Only election committee members have system access for this, through a staff role of their own, Election Committee Member; HBC chairpersons, department leaders, Patrons and Matrons get no account. A committee member prints the department's list from the staff portal: every member who declared that department before nominations opened (D54), names only, with no phone or FWO numbers; each print or export is audited. The department's leader marks who belongs and signs, and the committee member enters the confirmations; each records the committee member who entered it, who signed and the date signed. One committee member is enough, with no second approver, because committee members are under oath; confirmations per committee member appear in the integrity report (D58). When the leader is standing, the department's Patron or Matron signs instead; when the Patron or Matron is standing too, or the department has neither, an election committee member signs. No election committee member is a candidate in any election, so a committee member never signs or enters a list for an election they stand in. The committee does not add a member who never declared the department: the member declares first, before nominations open, through an edit of their member record by a Membership Administrator (FR-6), or a correction (FR-5) while their registration is still open. The signed sheet stays on paper; the election committee keeps it and destroys it seven days after the election's final result is declared, the day D51 removes the electorate, or once an open complaint about that election is settled (D53). The system stores who signed and on what date, never a scan, and removes that with the electorate (D51). The HBC list check (D58) goes the same way: a committee member prints the list, the HBC's chairperson checks and signs it, the committee member records the check and any removal, and when that chairperson is standing the chairperson for all HBCs, one person over every HBC, signs instead; when they are standing too, an election committee member signs. Reason: a member of one department could tick another at registration to get a second ballot; a declared membership never votes (BR-05), and no leader has an account to confirm with. The Vicar approved, 28 Nov 2026, the privacy notice saying that HBC chairpersons, department leaders, Patrons, Matrons and the chairperson for all HBCs see a printed list of names for the list check (D39); the notice's text changes with #139, before any list is printed. The screen is #171 | Danny (technical lead), 28 Nov 2026 (#169) |
| D63 | The parish's HBCs and departments are fixed: none is added in the staff portal (amends FR-9). Administrators still rename, reorder, deactivate and reactivate them. Should the parish ever create one, it is added by a reviewed migration, like the first ones. The staff portal shows how many active members each HBC and department has and lists them (FR-6) | Danny (technical lead), 28 Nov 2026 |
| D64 | On staff pages a button's colour says what it does, as well as its words: green saves or confirms (Save, Approve, Rename, Import, submit at the desk), red removes, refuses or takes access away (Reject, Deactivate, Revoke, the resets), and Signal Blue is every other action. Public pages keep the one blue pill (DESIGN.md §2 and §8) | Danny (technical lead), 28 Nov 2026 |
| D65 | The OTP SMS sent from self-registration and the status check ends with the line `@<the site's hostname> #<code>`, so the member's phone can fill the code in (Android Chrome asks once; the iPhone keyboard offers it), and a paste of the whole SMS keeps only the six digits. The member still presses the button. Both texts stay inside one 160-character SMS on the production host, so the cost per code is unchanged (D43). The desk's SMS has no such line: the member reads the code to the officer. The line is switched on per environment (`OTP_SMS_FILL_LINE`): on staging first, and in production only once real codes have arrived intact on Safaricom and Airtel. Asked for by a reviewer of the registration form | Danny (technical lead), 28 Nov 2026 |
| D66 | A test registration can be removed completely, with any member approved from it, so the tester can register again: `pnpm testing:remove-registration`, run by the technical lead with the owner's connection string (`environments.md` §9). The application itself still cannot delete a registration or a member. The audit entries about the removed records stay, with their values blanked, and one entry records the removal. It is for test registrations only, never for a real member's record | Danny (technical lead), 28 Nov 2026 |
| D67 | A registration waiting for review or for a correction is withdrawn by a Membership Administrator (as for reject; a Super Administrator also may), with a reason, for example when the member asks to or never comes back for a correction. The member gets no SMS (FR-8). It is final, stops counting as open (BR-03, BR-06) and is redacted 12 months later (BR-14) (#123) | Danny (technical lead), 28 Nov 2026 |
| D68 | Each staff member may send 150 SMS an hour, counting codes and confirmations sent at the officer desk and the SMS of an administrator's approvals and correction requests together (FR-3, FR-8, rule 8). It replaces the desk's 60. The limit sits well above any real pace, a fast administrator working through the queue after a large registration event included, so staff never reach it; it only stops one account from draining the daily cap (D25). A correction request also counts against the phone's limit of 3 an hour; an approval does not. A decision over a limit is refused, changing nothing, rather than made with its SMS held: a held SMS would wait for the next daily job (04:00 Nairobi time), up to a day (#159) | Danny (technical lead), 29 Nov 2026 |
| D69 | Sentry is not used: it is removed from the platform (supersedes ADR 0002's "Errors: Sentry"). Errors and what an operator must act on (the SMS cap, a low SMS balance, an SMS account problem, a failed daily or queue job, an unhandled request error) are error-level lines in Cloudflare Workers Logs, the `alert` lines found with `event = "alert"` (`observability.md`). Nothing notifies anyone, repeated errors are not grouped, and logs are kept 7 days (D60), so failures are seen only when someone looks. Sentry leaves D40's vendor accounts, NFR-1's data processing agreements and the privacy notice's processors (notice `2026-12-03`, D39); its account is closed and its secret deleted (#197) | Danny (technical lead), 3 Dec 2026 |
| D70 | Registration is a new register: every member registers, even with an FWO number or a place on the church's old list, and the public pages say so in those words (amends D50). Only someone who has already completed this registration, online or with a church officer (at a desk, or entered by the office, which tells them so), is sent to the status check instead. The parish-list import (FR-13) stays, for members the church office registers by hand; it no longer means members on the old list need not register (amends D47's purpose; its rules, consent and audit are unchanged). An imported member who registers anyway is flagged as an FWO conflict (BR-03) and handled as D33, as D47 already says; the office imports only members it registers, so this stays the exception. The consent (BR-15) says the details are kept securely on servers outside Kenya, without naming the European Union, both on the public form and in the line the desk officer reads out (`desk_consent_label`). The consent stays informed through the privacy notice, which the member acknowledges separately and which names the European Union and Frankfurt; on the public form the collapsed "Why we ask" note also names the European Union (amends ADR 0002, consequence 1). The status check's one non-match message says "completed this registration" instead of "registered". A green "We found your record" banner opens the answer over "Received" or "Registered member", and a red "Record not found" banner over the non-match message; "Please contact the church office" keeps its own look (FR-7) | Danny (technical lead), 3 Dec 2026 (#207) |
| D71 | Who is in an electorate, by member status (clarifies D18 and D54). An electorate takes every approved member (D22) whose record is `ACTIVE` or `INACTIVE` when it is frozen at nominations close, at every level, subject to D54's HBC and department rules; `DECEASED` and `TRANSFERRED_OUT` members are left out. "Active" in D54 means a member who has not died or transferred out, not the `ACTIVE` status alone: an `INACTIVE` member votes, whether or not they attend (D18). `/vote` (#34) and the check-in (#35) go by the electorate, so an `INACTIVE` member in it votes there, though the status check (FR-7) still answers them as not found. A member marked `DECEASED` or `TRANSFERRED_OUT` after the freeze stays in the electorate, so the eligible count (D53) doesn't change, but can no longer vote: `/vote` and the check-in refuse a member whose record is not `ACTIVE` or `INACTIVE` at that moment, because their phone number is released (D20). A re-run, which reuses the electorate, does the same. A candidate marked so while nominations are open is left out of the electorate, so nominations can't close until that candidacy is withdrawn (invariant 6) | Danny (technical lead), 4 Dec 2026 (#215) |

## 3. Roles in Release 1

| Role | Can do | Cannot do |
|---|---|---|
| Public visitor | Submit a self-registration; check own status after OTP | See any other person's data |
| Registration Officer | Submit assisted registrations; submit corrections when asked | Approve or reject; edit approved members; export |
| Membership Administrator | Review, approve, reject, request correction, withdraw (D67); edit member records; manage HBCs and departments; one logged CSV export | Approve a registration they personally captured (BR-10); manage staff accounts |
| Super Administrator | Manage staff accounts and role assignments; everything an administrator can do | Bypass the audit log |

HBC Coordinator and Department Coordinator roles, once deferred to Release 2, are not planned: HBC chairpersons and department leaders get no account, and an Election Committee Member acts on their signed lists (D62).

**Release 1 assignments:** the Church Secretary and the Wardens hold both the Membership Administrator and Registration Officer roles, but only one Membership Administrator approves registrations (D36). When that administrator captured a registration (BR-10), or it is their own or a close relative's (BR-17), a Super Administrator approves it. The Super Administrators are set by D40. Additional desk officers for busy AGM days are still to be named (Q8).

## 4. Reference data (seeded, then admin-managed)

**HBC zones (11):** Jordan, Judea, Galilaya, Samaria, Zion Leisure, Zion Bombolulu, Zion Freretown, Damascus, Jerusalem, Bethlehem B, Bethlehem A.

**Departments (8):** Mother's Union, KAMA / AMF, Kiswahili Choir, English Choir, KAYO, Children Ministry, Evangelism, G.F.S.

HBCs and departments can be added, renamed and deactivated by administrators. They are never deleted once referenced, and a deactivated unit cannot be chosen on new registrations.

## 5. Business rules

| ID | Rule |
|---|---|
| BR-01 | FWO number is required for existing members, digits only, stored as text without leading zeros. Leading zeros don't count: "0042" and "42" are the same number (D61). No length rule until real numbers are reviewed. New members without one follow BR-16. |
| BR-02 | An FWO number can belong to at most one member record, ever, including deceased and transferred members. Enforced by a database constraint. |
| BR-03 | A submitted registration whose FWO matches an existing member or another open registration is accepted and flagged for the administrator (both registrations, in the second case, #163). The public user is never told the FWO is already in use. |
| BR-04 | Every member has exactly one current HBC, which must be active. HBC history is effective-dated. A new member's registration may leave the HBC unknown (D49); it cannot be approved until the HBC is set. |
| BR-05 | Department membership is optional and multiple. In Release 1, departments chosen by the registrant are recorded as *declared*, not *confirmed*. |
| BR-06 | A phone number must be the member's own: a valid Kenyan mobile number, stored in E.164 format (+254…), belonging to no other active or inactive member. Self-registration requires one. A member without a phone of their own is registered by an officer with "No personal phone"; they receive no SMS and vote in person (D21). A registration whose phone already belongs to another member, or is on another open registration, is accepted, flagged PHONE_CONFLICT for the administrator (both registrations, in the second case), and never revealed on the public form (#158). |
| BR-07 | Registrants must declare they are 18 or older and acknowledge the privacy notice. No date of birth is collected. |
| BR-08 | No registration becomes a member record without approval by a Membership Administrator. The only other way a member record is created is the import of the parish list (D47, FR-13). |
| BR-09 | A registration is never edited in place; each submission or correction creates a new immutable revision. |
| BR-10 | The officer who captured an assisted registration cannot approve that registration. A Super Administrator approves it instead (D36). |
| BR-11 | Phone verification proves control of a phone at a point in time. It is not proof of identity or membership. Verification evidence is recorded separately from status. |
| BR-12 | Every state change and every access to personal data by staff is written to the audit log with actor, timestamp, action and before/after values. Access means opening a registration or member record, running a search (number of results only, never the terms) and exporting; queue and list pages are not logged (D31). |
| BR-13 | The status check reveals information only after OTP verification, and only for a record matching both the verified phone and the given FWO number or registration reference (D24). All non-matches return the same response. |
| BR-14 | 12 months after a registration is rejected or withdrawn, its personal details (name, FWO, phone, HBC, departments) are redacted (removed) from every revision. The reference, channel, dates, status and reasons are kept. Audit entries for that registration are redacted of personal values at the same time, so the audit log cannot become a back door around retention. Redaction runs automatically and is itself audited. |
| BR-15 | Every registration requires the member's explicit consent to their details being stored on servers outside Kenya (EU). The consent is a separate checkbox, not ticked by default, recorded with the privacy-notice version. For assisted registrations the officer confirms the member gave this consent verbally. For imported members the Vicar's confirmation for the batch is recorded with each member (D47). Without it, the registration cannot be submitted online. A staff correction carries the consent over from the previous revision unless the privacy-notice version has changed, in which case the member consents again (D35). |
| BR-16 | A person without an FWO number registers as a new member by choosing "I am new / I don't have an FWO number yet". The registration is submitted without an FWO and flagged NEW_MEMBER. The member is told by SMS to see the Church Secretary, who meets them, issues an FWO number as today, and enters it in the system. The system suggests the next number above the highest ever issued (D30). A new member who does not know their HBC may leave it unknown; the Secretary sets it at the same meeting (D49). Approval is impossible until an FWO number and an HBC are entered. From then on, the platform is where newly issued FWO numbers are recorded. |
| BR-17 | A staff member must not approve their own registration or a close relative's (spouse, parent, child or sibling); a Super Administrator approves it instead (D36). Release 1 relies on policy and the audit trail, not a system check (D34). |

## 6. Status model

**Registration** (the application):

```
SUBMITTED ──► APPROVED
    │    └──► REJECTED
    └──► CORRECTION_REQUESTED ──(new revision)──► SUBMITTED
SUBMITTED / CORRECTION_REQUESTED ──► WITHDRAWN (staff action, with reason)
```

There is no `PENDING_VERIFICATION` state: self-registrations require OTP before submission, so unverified data never enters the registry. There is no `UNDER_REVIEW` state: concurrent reviewers are handled by optimistic concurrency (an action fails if the registration changed since the reviewer opened it).

**Member** (the official record): `ACTIVE`, `INACTIVE`, `DECEASED`, `TRANSFERRED_OUT`. Status changes require a reason and are audited.

**Verification evidence** (zero or more per registration): `PHONE_OTP` (timestamp), `IN_PERSON` (officer, event/AGM, timestamp), `FWO_CONFIRMED_BY_SECRETARY` (administrator, timestamp).

**Election eligibility** is never stored as a status. It will be derived by policy in the elections module.

## 7. Functional requirements

### FR-1 Self-registration

The public registration page collects full name, FWO number, phone number, HBC (single choice), departments (optional, multiple), the 18+ declaration, and privacy-notice acknowledgement.

- Given valid details, when the user verifies the OTP sent to their phone, then the registration is stored as `SUBMITTED` with channel `SELF`, a human-readable reference (e.g. `REG-7K3M9`) is shown on screen and sent by SMS.
- Given missing or invalid fields, the form shows a plain-language message next to each field and keeps all entered values.
- Given an FWO already in use, the user sees the normal success screen; the registration is flagged for the administrator (BR-03).
- Given a phone number that already belongs to another member, the user sees the normal success screen; the registration is flagged PHONE_CONFLICT (BR-06). The administrator resolves it before approval: one member keeps the number, the other gives a number of their own or is recorded with no personal phone.
- The form states plainly: "Use a phone number that is yours alone. If you don't have one, the church office will register you and you will vote in person."
- The form is protected by Cloudflare Turnstile and per-phone and per-IP rate limits.

### FR-2 Phone OTP

- A 6-digit code, valid for 5 minutes, maximum 5 attempts, resend allowed after 60 seconds, maximum 3 sends per phone per hour.
- A daily SMS cap (D25, default 1,000) stops OTP sending when reached and alerts staff; staff are warned at 80%.
- Codes are stored hashed and never logged.
- Only Kenyan mobile numbers can receive codes.
- On self-registration and the status check the member's phone can fill the code in from the SMS, and a pasted SMS keeps only the code (D65).

### FR-3 Assisted registration desk

A signed-in Registration Officer captures the same fields as FR-1, plus the verification method and the event (for example "Judea HBC AGM, 17 Jan 2027").

- Given the member has their phone present, the officer can trigger an OTP and record `PHONE_OTP` evidence.
- Given the phone is not present, the registration can still be submitted, with the phone marked unverified and `IN_PERSON` evidence recorded.
- Given the member has no phone of their own, the officer ticks "No personal phone" and submits without a phone number. The member receives no SMS, checks their status through the office, and votes in person.
- The officer confirms on screen that they have read the details back to the member and that the member acknowledged the privacy notice.
- Submitted registrations have channel `ASSISTED` and record the capturing officer.
- The desk works on a mid-range Android phone held by the officer.

### FR-4 Review queue

The Membership Administrator sees submitted registrations, oldest first, each with its HBC and declared departments, filterable by HBC, department, channel, flag (FWO conflict BR-03, phone conflict BR-06, new member BR-16) and event.

- The administrator can approve, reject (reason required), or request correction (reason required, visible to staff).
- The administrator can withdraw a registration waiting for review or for a correction (reason required, visible to staff; no SMS, D67), for example when the member asks to, or never comes back for a correction. A withdrawn registration no longer counts as open (BR-03, BR-06), and its details are redacted 12 months later, as a rejected one's are (BR-14) (#123).
- Approving creates the member record, with HBC and declared departments, in a single transaction.
- Given an FWO collision, approval is blocked until the administrator resolves it by rejecting the registration with a reason. If the existing member's details have changed, the administrator edits the member record (FR-6). There is no linking in Release 1 (D33).
- Given a phone conflict (BR-06), approval is blocked until the administrator resolves it (D28). Script: call the existing member and the registrant; confirm who uses the phone day to day; explain that each member needs a number of their own to vote online; agree who keeps the number; the other gives a number of their own or is recorded with no personal phone and votes in person. The administrator then records the correction and approves.
- Given another reviewer acted on the same registration first, the action fails with a clear message and the latest state is shown.

### FR-5 Corrections (staff-assisted in Release 1)

- When a correction is requested, the member receives an SMS asking them to contact the church office or visit the desk; no self-service link in Release 1.
- An officer or administrator submits the corrected details as a new revision; the previous revision remains viewable.

### FR-6 Member records

- Administrators can view and edit member records. Every edit requires a reason and is audited.
- The list of members can be filtered by HBC, department and status, so the members of any one HBC or department can be seen.
- HBC changes close the previous HBC period and open a new one.
- Administrators can set member status (BR rules in §6).

### FR-7 Membership status check

A public page where a person enters a phone number and their FWO number or registration reference (D24) and verifies an OTP.

- Given a match on both, the page shows one of: "Received — waiting for approval", "Please contact the church office about your registration" (correction requested, rejected or withdrawn), "Registered member" (approved, or imported (D47), and active).
- For "Received" and "Registered member", the page also shows the full name and the HBC on record (D48), with the message: "If your name or HBC is wrong, please tell the church office or the desk at your AGM." A new member whose HBC is not set yet (D49) sees that the Church Secretary will set it.
- Given any non-match, or a member record that is inactive, deceased or transferred, the page shows the same response: "We couldn't find a record matching these details. If you have not completed this registration yet, please register. Otherwise, please contact the church office." with a link to `/registration` (wording amended by D70).
- The answer opens with a banner, so it is seen at once: green, "We found your record", over "Received" or "Registered member"; red, "Record not found", over the one non-match message (D70).
- When both a member and a registration match, the member record is shown (for example, an imported member whose duplicate registration was rejected).
- No department and no phone number is shown in Release 1.
- Same rate limits and Turnstile protection as FR-1.

### FR-8 SMS notifications

- SMS on submission (with reference), on correction request, and on approval.
- All SMS is sent through an outbox so a provider outage never loses a message or fails the registration; delivery status is recorded.
- SMS text contains no information beyond the reference and status.
- The SMS an approval or a correction request sends counts against the administrator's hourly limit, 150 (D68), and a correction request's against the phone's hourly limit too, shared with the codes and the officer desk's SMS (FR-2, FR-3; rule 8). An approval texts a phone once, and anyone who knows a number can use up its limit by asking for codes, so the phone's limit never holds up an approval. When a limit is used up, the decision is refused with a clear message and nothing changes; the administrator tries again later (#159).

### FR-9 Reference data administration

- Administrators can rename, reorder and deactivate HBCs and departments. Renames keep history. None is added in the staff portal: the list is fixed (D63).
- Each HBC and department shows how many active members it has, with a link to them (FR-6).

### FR-10 Staff accounts and authentication

- Staff accounts are created by a Super Administrator only; no self sign-up. Super Administrators grant and revoke roles (GLOBAL in Release 1), reset a lost authenticator app or a forgotten password, and sign a staff member out everywhere, with the safeguards in D59 (#91).
- A new staff member signs in with a temporary password, chooses their own, then sets up the authenticator app. Any staff member can change their own password; their other sessions end.
- Staff sign in with email and password plus a second factor (passkey or authenticator app). SMS is not accepted as a second factor for administrators. Release 1 offers the authenticator app only, with single-use backup codes (#17).
- Sessions are server-side and revocable; idle timeout 30 minutes for anyone holding the Membership Administrator or Super Administrator role, 4 hours for staff who are Registration Officers only (D32).
- The admin interface is served from its own subdomain with host-only cookies.

### FR-11 Audit log

- Append-only; the application's database role cannot update or delete audit entries.
- Administrators can view the audit trail for any registration or member. Only Super Administrators can view the full log.

### FR-12 Export

- One CSV export of approved active members (name, FWO, phone, HBC, departments), available to Membership Administrators.
- Every export is logged with who, when and how many records.

### FR-13 Import of the parish list (D47)

A Membership Administrator uploads the cleaned parish list as a CSV file on the staff host.

- The file has one row per adult with the FWO number, full name, phone number (or none), HBC and departments. Leading zeros in FWO numbers don't count (D61), so a spreadsheet that drops them does no harm.
- Uploading shows a preview first: how many rows will be imported and, for every row that cannot be, its row number and the rule it breaks (BR-01, BR-02, BR-04, BR-05, BR-06, name length, a duplicate within the file). Nothing is stored until the administrator confirms, records the date of the Vicar's consent confirmation and ticks that it was given.
- Confirming creates every valid row as an `ACTIVE` member, with its HBC period and declared departments, in one transaction with one audit entry per member and one for the batch (rows imported and skipped, never their contents). Rows that fail are skipped and can be fixed and uploaded again; a row whose FWO number is already a member's is always skipped.
- Imported members receive no SMS on import, and their SMS language is English (D44) unless the file gives another. Their phone numbers were not checked by a code.
- The confirm step receives the file again, checks every row again and shows the counts it will import, so the confirmation applies to the file actually imported.
- The file is read in memory and never stored; personal details from it never appear in logs or error reports.

## 8. Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-1 Data location | Database in Neon's EU (Frankfurt) region; application on Cloudflare Workers (ADR 0002). Every registration records the member's explicit consent to storage outside Kenya (BR-15); every imported member records the Vicar's confirmation of it (D47). Data processing agreements with Neon, Cloudflare, Mobile Sasa (D43) and GitHub are on file (Sentry removed, D69). |
| NFR-2 Low bandwidth | The public registration and status-check pages load under 200 KB on first visit and are usable on a throttled 3G connection. |
| NFR-3 Devices | Works on current Chrome for Android and Safari for iOS on low-end phones; no app install required. |
| NFR-4 Accessibility | WCAG 2.2 AA; minimum 16px body text; large tap targets; errors described in words, not colour alone. |
| NFR-5 Language | English is required on all public pages, SMS messages, the privacy notice and the officer desk at launch. Kiswahili is optional (D44): where a Kiswahili text exists it is offered, otherwise English is shown. A language switch is visible on every page and the choice is remembered. SMS goes out in the language used at registration, in English where no Kiswahili text exists. Kiswahili text is not reviewed before go-live; a fluent review (#29) can follow. The administrator screens may be English-only in Release 1. |
| NFR-6 Availability | Production is monitored, and a named person is on call during every AGM window. Paper forms are the documented fallback. |
| NFR-7 Backups | Daily backups plus point-in-time recovery; one restore drill completed before go-live. |
| NFR-8 Security testing | Authorisation tests for every role/action pair; end-to-end tests for self-registration, assisted registration, approval and status check. |
| NFR-9 Logging | Structured logs with request IDs; phone numbers, names, FWO numbers and OTP codes are never written to application logs. |
| NFR-10 Privacy notice | Published before go-live, in English (Kiswahili optional, D44), linked from every form. |

## 9. Out of scope for Release 1

Member login and portal; HBC and Department Coordinator roles and views; coordinator confirmation of departments; self-service corrections; HBC transfers requested by members; SMS/USSD versions of registration or status check; contributions; communications. Elections are Release 2, specified separately.

## 10. Go/no-go criteria (before registration opens)

1. Vicar/PCC approval minute recorded.
2. ODPC registration submitted.
3. Privacy notice published.
4. OTP delivery tested on Safaricom and Airtel numbers.
5. End-to-end tests passing for FR-1, FR-3, FR-4 and FR-7.
6. A backup restored successfully.
7. At least two trained officers assigned to each January AGM.
8. Paper fallback forms printed.
9. Data processing agreements with Neon, Cloudflare, Mobile Sasa and GitHub accepted, and the church email given access to each account (D40; Sentry removed, D69).
10. ODPC confirmation of safeguards for storing data outside Kenya obtained, or the Vicar has decided, on advice, to open registration while it is pending.
11. DPIA signed by the Vicar and submitted to the Data Commissioner, and the sixty-day rule in s. 31(5) resolved (D41, Q28).
12. Breach procedure adopted and the Vicar's deputy named (D42).

Progress on these items is tracked in `docs/compliance/go-live.md`.

If any criterion fails, registration does not open; members continue on paper forms with identical fields and the launch moves.

## 11. Open questions

Resolved: Q13 → D45, Q1 → D11, Q2 → D12, Q3 → D13 / BR-14, Q4 → D14, Q5 → D23, Q6 → D15, Q10 → D24, Q12 → D25, Q14 → D26, Q16 → D27, Q18 → D28, Q19 → D29 (superseded by D61), Q20 → D30, Q21 → D31, Q22 → D32, Q23 → D33, Q24 → D34 / BR-17 / D36, Q26 → D35, Q7 → D39, Q9 → D40, Q11 → D41, Q15 → D42, Q25 → D54, Q30 → D62, Q31 → D62, Q32 → D62.

| # | Question | Owner |
|---|---|---|
| Q28 | **Urgent.** The Data Protection Act s. 31(5) says DPIA reports "shall be submitted sixty days prior to the processing of data"; under reg. 52(3), processing may start if the Data Commissioner has not responded within sixty days. Registration is planned to open about 30 November 2026 and the voting pilot is on 13 December. How does the parish proceed: submit now and ask the ODPC for an early review (reg. 52(1)), move the dates, or another course on legal advice? Elections (Release 2) also need an updated DPIA (reg. 49(1)(d)). | Vicar, on legal advice |
| Q8 | Who staffs the desks on 17 January, when five HBC AGMs run on the same day? | Committee |
| Q17 | Members who decline storage outside Kenya (BR-15) stay on paper. How do they get into an election's electorate (D18)? | Committee |
| Q27 | What must the pilot show for online voting to be used officially in January: for example, electronic and paper results agree, no member voted twice, and OTP worked for most voters? Needed before 13 December. | Committee |
| Q29 | Who receives a complaint about an election result (D53), who records it as open in the system, and by when, so the automatic removal (D51, D52) is held in time? For example, a complaint made in person on day 5 must be recorded before the next day's removal job. Needed before the pilot's result (D37). | Committee |
| Q33 | Who may nominate and second a candidate: any approved member, only a member of that election's electorate, or someone else? May one member nominate for several positions? The system records a nominator and a seconder as member records and checks nothing more until this is answered (#32). Needed before nominations open for the pilot. | Committee |

## 12. Sizing notes

About 600 adult members across 11 HBCs is small for the system. Load and storage are not concerns. The real constraints are people and SMS:

- **Desk throughput:** an assisted registration takes about 3 minutes, so one officer handles about 20 people an hour. The 17 January cluster (five HBCs, roughly 270 members if evenly spread) is the peak.
- **Review workload:** about 600 approvals at 1–2 minutes each is roughly 10–20 hours of reviewing, spread over January.
- **SMS volume:** roughly 4 messages per member (OTP, submission, approval, a status check), so about 2,500 SMS for the whole intake. Get a quote from the provider before go-live.
- **Self-registration campaign:** announcing self-registration at Sunday services in December reduces desk queues in January. Every member who registers online beforehand only needs a quick check at their AGM.
