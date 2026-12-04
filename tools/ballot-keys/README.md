# Ballot keys: the offline tool

`index.html` is the election committee's tool for an election's keys (ADR 0004 §3, #227). It makes the key pair, keeps the private key in a passphrase-encrypted file, and counts the online ballots after voting. It is one HTML file that works with the network off. Its code never uses the network, and its Content-Security-Policy, `default-src 'none'` with its one script and one style allowed by hash, refuses any load or fetch.

It is built, not written by hand: `build.ts` inlines the elections module's own code (`hpke.ts`, `online-ballot.ts`, `ballot-export.ts`, `ballot-keys.ts`), unminified, then `app.ts`, with the EFF long wordlist. After changing any of them, run `pnpm tool:ballot-keys`. A unit test checks that the committed `index.html` is exactly what the build makes, and that its CSP hashes match.

**Any change to those files, `app.ts` or `build.ts` changes the tool's SHA-256**, even a comment, because the code is inlined as written. So can a TypeScript upgrade (it is pinned in `package.json`), because the build strips the types with TypeScript's own transpiler: check the hash test after bumping it. Another test pins the hash the committee recorded (`RECORDED_SHA256` in `build.test.ts`). A change therefore needs a new tag (`ballot-keys-v2`, and so on), the new hash given to the committee for its minutes, and the test's hash updated in the same pull request. Keys already made stay usable: the key file and export formats don't change with the tag unless their `format` does.

## Who uses it

- **Two keyholders** (CONTEXT.md), election committee members named in the committee's minutes, never in this repository. One keeps the key file, the other the passphrase. Neither is a Super Administrator, a candidate, or anyone with access to production data (ADR 0004 §5).
- Never on the technical lead's laptop.

## Before each use: check the file is the recorded one

The tool gets its own tag, `ballot-keys-v1`, before any keys are generated. The technical lead gives the committee the file's SHA-256 at that tag, and the committee writes it in its minutes. The minutes are the record, not this repository.

1. On the laptop, download the file from GitHub at the tool's tag, not from `main` or from anyone's copy. In a terminal:

   ```bash
   curl -L -o index.html https://github.com/danielotieno/emmanuel-freretown/raw/ballot-keys-v1/tools/ballot-keys/index.html
   ```

   On Windows, type `curl.exe` rather than `curl`, which PowerShell takes for another command. A browser's "Save page as" can change the file, and then its hash won't match.

2. Check its hash in a terminal:

   ```bash
   shasum -a 256 index.html
   ```

   On Windows: `certutil -hashfile index.html SHA256`.

3. Compare the 64 characters with the minutes, all of them. If one differs, stop: don't use the file, and tell the committee.

## The ceremony, each time

- A laptop whose files aren't synced or backed up to a cloud service while it's used.
- A fresh browser profile in a current Chrome, with no extensions and no sync. The tool is tested in Chrome and in Safari's engine. Use Firefox only after it has been tried at the rehearsal.
- Turn the network off, then open `index.html` from the disk or the USB stick.
- Every file (key file, export, saved tally sheet) goes straight to the USB stick.
- Only the second keyholder looks at the screen while the passphrase is shown.
- Afterwards: delete every copy on the laptop, empty the trash, clear the download history, and close the profile.

## Making an election's key pair

While the election is in **Nominations closed**, once per election and once per re-run:

1. **Make a key pair.**
2. The first keyholder **saves the key file** to their USB stick, and **prints** a copy for a sealed envelope. The file is encrypted: without the passphrase it opens nothing. **Label the file, the envelope and the paper with the election** (its title and the first group of the fingerprint): at the pilot there are two elections, and two keys.
3. The second keyholder alone writes the **six-word passphrase** on paper, then presses **hide**. It is never shown again. The tool makes the passphrase; it never accepts one a person chose.
4. In **Check the saved key file and the written passphrase**, choose the key file from the USB stick, not the laptop, and type the written words. It must say _Correct_: that proves what was saved opens with what was written.
5. A committee member pastes the **public key** into the election's page on the staff portal. The keyholders compare the fingerprint the portal shows with the tool's, character by character, and confirm it there (`election.confirm_key_fingerprint`).

If the USB stick is lost or fails, the key file can be typed back from the printed copy. Type it into a plain text editor, save it as a `.json` file, and choose it in **Count the ballots**. Its long values are lowercase hex (digits and `a`–`f` only) and run onto the next line on paper: where a line breaks doesn't matter, nor do spaces. The tool refuses a file with a typing mistake rather than opening the wrong key. A typing mistake can look like a wrong passphrase, so after a refusal check the typing first, character by character.

## Counting the ballots

After voting closes and the ballots are shuffled. **At a pilot, only after the paper result is declared** (D38).

1. On the staff portal, check that online ballots equal online participation (D57), and download the election's **ballot export** to the USB stick.
2. Both keyholders: choose the key file and the export, type the passphrase, then **Count the ballots**.
3. The tool checks that the export was made for this key, compares the ballots with the online participation the export records, flags identical ballots, and counts each candidate, abstentions and totals per position, with any ballots that failed to open.
4. **Red flags** (a ballot that fails to open or doesn't fit the ballot, a duplicate, or a ballot count that isn't online participation): record them, declare no online result, and look at them with the technical lead. At a pilot, paper stands regardless.
5. **Print the tally sheet.** The totals are entered on the staff portal by one committee member and confirmed by another.

## Afterwards (ADR 0004 §7)

One week after the final result, unless a complaint holds them (D53): the keyholders destroy the key file, its printed copy and every written copy of the passphrase. They also destroy the export and the tally sheet, keeping only the totals per position. The committee records the key's destruction on the staff portal. The export names candidates and holds the ballots, so it never leaves the USB stick.

## The wordlist

`eff_large_wordlist.txt` is the Electronic Frontier Foundation's long wordlist for passphrases (7,776 words, numbered by five dice), downloaded on 4 December 2026 from `https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt`, unchanged. SHA-256 `addd35536511597a02fa0a9ff1e5284677b8883b83e986e43f15a3db996b903e`. Licensed under Creative Commons Attribution 3.0 United States (CC BY 3.0 US), © Electronic Frontier Foundation: https://www.eff.org/dice. The tool draws six words uniformly from it, about 77 bits.
