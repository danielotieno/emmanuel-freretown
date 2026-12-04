/**
 * The offline ballot key tool's page (ADR 0004 §3, #227). Inlined by build.ts into index.html
 * after the code it uses, which is the elections module's own, unminified. Nothing here reaches
 * the network, and the page's Content-Security-Policy, `default-src 'none'`, refuses any load or
 * fetch. Any change to this file changes the tool's SHA-256: a new tool tag and new minutes.
 */
import { readBallotExport, toHex } from "../../src/modules/elections/ballot-export";
import {
  keyFingerprint,
  makeKeyFile,
  makePassphrase,
  openKeyFile,
  redFlags,
  tallyBallots,
  type Tally,
} from "../../src/modules/elections/ballot-keys";

/** The EFF long wordlist, which build.ts puts in front of this script. */
declare const WORDS: readonly string[];

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found as T;
}

function show(id: string, visible = true) {
  el(id).hidden = !visible;
}

function say(id: string, text: string) {
  el(id).textContent = text;
}

/** Saves a file through the browser's own download, to wherever the keyholder chooses. */
function save(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function readFile(input: HTMLInputElement): Promise<string> {
  const file = input.files?.[0];
  if (!file) return Promise.reject(new Error("Choose a file first."));
  return file.text();
}

function printOnly(part: "key" | "tally") {
  document.body.dataset.print = part;
  window.print();
}

// A later print from the browser's own menu prints the page, never what was asked for last.
window.addEventListener("afterprint", () => {
  delete document.body.dataset.print;
});

function busy(button: HTMLButtonElement, working: boolean, label: string) {
  button.disabled = working;
  button.textContent = label;
}

// ---------------------------------------------------------------- making a key pair

let keyFileText = "";
let keyFileName = "";

el<HTMLButtonElement>("make").addEventListener("click", async (event) => {
  const button = event.currentTarget as HTMLButtonElement;
  say("make-error", "");
  busy(button, true, "Making the key pair…");
  try {
    const passphrase = makePassphrase(WORDS);
    const made = await makeKeyFile(passphrase);
    keyFileText = JSON.stringify(made.file, null, 1);
    keyFileName = `ballot-key-${made.fingerprint.slice(0, 9).replace(" ", "")}.json`;
    say("public-key", made.file.publicKey.replace(/(.{32})(?!$)/g, "$1\n"));
    say("fingerprint", made.fingerprint);
    say("passphrase", passphrase);
    say("printed-key", keyFileText);
    show("made");
    show("passphrase-box");
    button.hidden = true;
  } catch (error) {
    say("make-error", error instanceof Error ? error.message : String(error));
    busy(button, false, "Make a key pair");
  }
});

el("save-key").addEventListener("click", () => save(keyFileName, keyFileText));
el("print-key").addEventListener("click", () => printOnly("key"));

el("hide-passphrase").addEventListener("click", () => {
  // Shown once: once the second keyholder has written it down, it is gone from the page.
  say("passphrase", "");
  show("passphrase-box", false);
  show("check-box");
});

el<HTMLButtonElement>("check").addEventListener("click", async (event) => {
  const button = event.currentTarget as HTMLButtonElement;
  say("check-result", "");
  busy(button, true, "Checking…");
  try {
    const saved = await readFile(el<HTMLInputElement>("check-key-file"));
    const opened = await openKeyFile(saved, el<HTMLTextAreaElement>("check-passphrase").value);
    if (toHex(opened.publicKey) !== JSON.parse(keyFileText).publicKey) {
      throw new Error(
        "This key file opens, but it is another key pair's. Choose the one just saved.",
      );
    }
    // Checked: the words don't stay on the screen.
    el<HTMLTextAreaElement>("check-passphrase").value = "";
    say("check-result", "Correct: the written passphrase opens the saved key file.");
  } catch (error) {
    say("check-result", error instanceof Error ? error.message : String(error));
  } finally {
    busy(button, false, "Check the key file and passphrase");
  }
});

// ---------------------------------------------------------------- counting the ballots

el<HTMLButtonElement>("count").addEventListener("click", async (event) => {
  const button = event.currentTarget as HTMLButtonElement;
  say("count-error", "");
  show("tally", false);
  busy(button, true, "Opening the ballots…");
  try {
    const key = await readFile(el<HTMLInputElement>("key-file"));
    const data = readBallotExport(await readFile(el<HTMLInputElement>("export-file")));
    const recipient = await openKeyFile(key, el<HTMLTextAreaElement>("tally-passphrase").value);
    el<HTMLTextAreaElement>("tally-passphrase").value = "";
    renderTally(await tallyBallots(recipient, data), await keyFingerprint(recipient.publicKey));
  } catch (error) {
    say("count-error", error instanceof Error ? error.message : String(error));
  } finally {
    busy(button, false, "Count the ballots");
  }
});

el("print-tally").addEventListener("click", () => printOnly("tally"));

function cell(row: HTMLTableRowElement, text: string | number, header = false) {
  const c = document.createElement(header ? "th" : "td");
  c.textContent = String(text);
  row.appendChild(c);
}

function renderTally(tally: Tally, fingerprint: string) {
  say("tally-title", tally.title);
  say("tally-election", tally.electionId);
  say("tally-fingerprint", fingerprint);
  say(
    "tally-summary",
    `${tally.ballots} ballots in the export, ${tally.counted} counted; ` +
      `${tally.onlineParticipation} members voted online, as the staff portal recorded.`,
  );
  const flags = redFlags(tally);
  const flagList = el("tally-flags");
  flagList.replaceChildren(
    ...flags.map((text) => {
      const item = document.createElement("li");
      item.textContent = text;
      return item;
    }),
  );
  show("tally-flags-box", flags.length > 0);
  const tables = el("tally-positions");
  tables.replaceChildren(
    ...tally.positions.map((p) => {
      const section = document.createElement("section");
      const heading = document.createElement("h3");
      heading.textContent = p.title;
      const table = document.createElement("table");
      const head = table.createTHead().insertRow();
      cell(head, "Candidate", true);
      cell(head, "Votes", true);
      const body = table.createTBody();
      for (const c of p.candidates) {
        const row = body.insertRow();
        cell(row, c.name);
        cell(row, c.votes);
      }
      const abstain = body.insertRow();
      cell(abstain, "Abstentions");
      cell(abstain, p.abstentions);
      const total = table.createTFoot().insertRow();
      cell(total, "Total", true);
      cell(total, p.total, true);
      section.replaceChildren(heading, table);
      return section;
    }),
  );
  show("tally");
}

if (!globalThis.crypto?.subtle) {
  say(
    "make-error",
    "This browser has no WebCrypto here. Open the file in a current Firefox or Chrome, from the USB stick or the laptop's disk.",
  );
  el<HTMLButtonElement>("make").disabled = true;
  el<HTMLButtonElement>("count").disabled = true;
}
