/**
 * Builds tools/ballot-keys/index.html (ADR 0004 §3, #227): one self-contained page holding the
 * elections module's own HPKE, ballot, export and key code, unminified, then this tool's page
 * script, with the EFF long wordlist. TypeScript is only stripped of its types, so the inlined
 * code reads as its source does. Each file runs in its own scope, its imports bound to the
 * exports of the files before it.
 *
 * The page's Content-Security-Policy is `default-src 'none'`, allowing its one script and one
 * style by their SHA-256: it can't load or fetch anything, and its code never tries.
 *
 *   pnpm tool:ballot-keys          rewrite index.html
 *
 * index.html is committed, and a unit test checks it is exactly what this builds.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dirname, "..", "..");
const TOOL = join(ROOT, "tools", "ballot-keys");
const OUTPUT = join(TOOL, "index.html");

/** The files inlined, in order: each may import only from those before it. */
const SOURCES = [
  "src/modules/elections/hpke.ts",
  "src/modules/elections/online-ballot.ts",
  "src/modules/elections/ballot-export.ts",
  "src/modules/elections/ballot-keys.ts",
  "tools/ballot-keys/app.ts",
];

function moduleName(path: string): string {
  return basename(path, ".ts");
}

/** One source file as a function scope that returns its exports. */
function wrap(path: string): string {
  const source = readFileSync(join(ROOT, path), "utf8");
  const js = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: true,
      removeComments: false,
    },
  }).outputText;
  const exported: string[] = [];
  const body = js
    .replace(/^export \{\};\n?/m, "")
    .replace(
      /^import \{([^}]*)\} from "(?:\.\/|\.\.\/\.\.\/src\/modules\/elections\/)([\w-]+)";$/gm,
      (_, names: string, from: string) => `const {${names}} = modules[${JSON.stringify(from)}];`,
    )
    .replace(
      /^export (async function\*?|function\*?|const|let|class) (\w+)/gm,
      (_, kind: string, name: string) => {
        exported.push(name);
        return `${kind} ${name}`;
      },
    )
    .replace(/^\/\/# sourceMappingURL=.*$/m, "")
    .trimEnd();
  if (/^\s*(import|export)\b/m.test(body)) {
    throw new Error(`${path}: an import or export the build can't inline`);
  }
  const name = moduleName(path);
  return [
    `// ---------------------------------------------------------------- ${path}`,
    `modules[${JSON.stringify(name)}] = (() => {`,
    body,
    `return { ${exported.join(", ")} };`,
    `})();`,
  ].join("\n");
}

function words(): string[] {
  const list = readFileSync(join(TOOL, "eff_large_wordlist.txt"), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[1]!);
  if (list.length !== 7776 || new Set(list).size !== 7776) {
    throw new Error("the EFF long wordlist must hold 7,776 different words");
  }
  return list;
}

const STYLE = `
:root { color-scheme: light; --ink: #111111; --muted: #5e5e5e; --line: #e8e8e8;
  --line-strong: #858585; --brand: #0b5cff; --brand-deep: #0841b8; --mist: #edf2ff;
  --error: #b42318; --success: #1e7a46; }
* { box-sizing: border-box; }
body { margin: 0; background: #ffffff; color: var(--ink);
  font: 1.0625rem/1.55 system-ui, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
h1, h2 { font-family: Georgia, "Times New Roman", serif; font-weight: 400; line-height: 1.15; }
h1 { font-size: 2.25rem; margin: 0 0 0.5rem; }
h2 { font-size: 1.6rem; margin: 2.5rem 0 0.75rem; }
h3 { font-size: 1.1rem; margin: 1.5rem 0 0.5rem; }
p, ol, ul { margin: 0.5rem 0; }
.muted { color: var(--muted); }
section.step { border-top: 1px solid var(--line); }
button { min-height: 3rem; padding: 0 1.5rem; border: 0; border-radius: 999px;
  background: var(--brand); color: #ffffff; font: inherit; font-weight: 500; cursor: pointer; }
button:hover { background: var(--brand-deep); }
button:disabled { opacity: 0.6; cursor: progress; }
button.secondary { background: #ffffff; color: var(--ink); border: 1px solid var(--line-strong); }
button:focus-visible, input:focus-visible, textarea:focus-visible {
  outline: 3px solid var(--brand); outline-offset: 2px; }
label { display: block; font-weight: 500; margin: 1rem 0 0.35rem; }
input[type=file], textarea { width: 100%; font: inherit; }
textarea { min-height: 3.5rem; padding: 0.6rem 0.8rem; border: 1px solid var(--line-strong);
  border-radius: 0.75rem; }
.actions { display: flex; flex-wrap: wrap; gap: 0.75rem; margin: 1rem 0; }
.value { font-family: ui-monospace, monospace; font-size: 1.05rem;
  white-space: pre-wrap; word-break: break-all; background: #f6f6f6; border-radius: 0.75rem;
  padding: 0.75rem 1rem; margin: 0.35rem 0 1rem; }
.passphrase { font-size: 1.6rem; line-height: 1.4; background: var(--mist); word-break: normal; }
.error { color: var(--error); font-weight: 500; }
.notice { background: var(--mist); border-radius: 0.75rem; padding: 0.75rem 1rem; }
.flags { border: 2px solid var(--error); border-radius: 0.75rem; padding: 0.75rem 1rem; }
table { border-collapse: collapse; width: 100%; margin-bottom: 1rem; }
th, td { text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--line); }
td:last-child, th:last-child { text-align: right; font-variant-numeric: tabular-nums; }
tfoot th { border-top: 2px solid var(--ink); }
#printed-key { display: none; }
@media print {
  #passphrase-box, #check-box { display: none; }
  body[data-print=key] main > *:not(#printed-key) { display: none; }
  body[data-print=key] #printed-key { display: block; font-size: 10pt;
    white-space: pre-wrap; word-break: break-all; }
  body[data-print=tally] main > *:not(#tally-sheet) { display: none; }
  body[data-print=tally] #tally-sheet .actions { display: none; }
  button { display: none; }
}
`.trim();

const BODY = `
<main>
  <h1>Ballot keys</h1>
  <p class="muted">For the election committee's keyholders (ADR 0004 §3). This page works with the network off. It doesn't use the network, and its security policy refuses any load or fetch. Use it in a fresh browser profile on a laptop whose files aren't synced to a cloud, and save every file straight to the USB stick.</p>

  <section class="step" aria-labelledby="make-title">
    <h2 id="make-title">Make an election's key pair</h2>
    <p>Once per election, and once per re-run, while it is in Nominations closed. The first keyholder keeps the key file; the second writes down the passphrase. Neither can open ballots alone.</p>
    <div class="actions"><button id="make" type="button">Make a key pair</button></div>
    <p id="make-error" class="error" role="alert"></p>
    <div id="made" hidden>
      <h3>Public key</h3>
      <p>Paste it into the election's page on the staff portal. Then check that the fingerprint the portal shows is this one.</p>
      <p id="public-key" class="value"></p>
      <h3>Fingerprint</h3>
      <p id="fingerprint" class="value"></p>
      <h3>Key file</h3>
      <p>Save it to the first keyholder's USB stick, and print a copy for the sealed envelope. It is encrypted: without the passphrase it opens nothing.</p>
      <div class="actions">
        <button id="save-key" type="button">Save the key file</button>
        <button id="print-key" type="button" class="secondary">Print the key file</button>
      </div>
      <div id="passphrase-box" hidden>
        <h3>Passphrase</h3>
        <p class="notice">Only the second keyholder looks at the screen now. Write the six words down, in order, then hide them. They are shown once and never again.</p>
        <p id="passphrase" class="value passphrase"></p>
        <div class="actions"><button id="hide-passphrase" type="button">I've written it down: hide it</button></div>
      </div>
      <div id="check-box" hidden>
        <h3>Check the saved key file and the written passphrase</h3>
        <p>Choose the key file from the USB stick, not the laptop: this checks that what was saved opens with what was written.</p>
        <label for="check-key-file">The key file saved on the USB stick</label>
        <input id="check-key-file" type="file" accept=".json,application/json">
        <label for="check-passphrase">Type the six words from the paper</label>
        <textarea id="check-passphrase" autocomplete="off" spellcheck="false"></textarea>
        <div class="actions"><button id="check" type="button">Check the key file and passphrase</button></div>
        <p id="check-result" role="status"></p>
      </div>
    </div>
  </section>

  <section class="step" aria-labelledby="count-title">
    <h2 id="count-title">Count the ballots</h2>
    <p>After voting closes and the ballots are shuffled; at a pilot, only after the paper result is declared. Both keyholders are here: one brings the key file, the other the passphrase.</p>
    <label for="key-file">Key file</label>
    <input id="key-file" type="file" accept=".json,application/json">
    <label for="export-file">Ballot export from the staff portal</label>
    <input id="export-file" type="file" accept=".json,application/json">
    <label for="tally-passphrase">Passphrase</label>
    <textarea id="tally-passphrase" autocomplete="off" spellcheck="false"></textarea>
    <div class="actions"><button id="count" type="button">Count the ballots</button></div>
    <p id="count-error" class="error" role="alert"></p>
  </section>

  <section id="tally-sheet" aria-live="polite">
    <div id="tally" hidden>
      <h2 id="tally-title"></h2>
      <p class="muted">Election <span id="tally-election"></span>, opened with the key whose fingerprint is <span id="tally-fingerprint"></span></p>
      <p id="tally-summary"></p>
      <div id="tally-flags-box" class="flags" hidden>
        <h3>Red flags: declare no online result yet</h3>
        <p>Record these, and look at them with the technical lead before anything is declared. At a pilot, paper stands regardless.</p>
        <ul id="tally-flags"></ul>
      </div>
      <div id="tally-positions"></div>
      <div class="actions"><button id="print-tally" type="button">Print the tally sheet</button></div>
    </div>
  </section>

  <pre id="printed-key"></pre>
</main>
`.trim();

export function buildBallotTool(): string {
  const script = [
    '"use strict";',
    "// The EFF long wordlist (CC BY 3.0 US, Electronic Frontier Foundation): tools/ballot-keys/.",
    `const WORDS = ${JSON.stringify(words())};`,
    "const modules = {};",
    ...SOURCES.map(wrap),
  ].join("\n\n");
  const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
  const csp = [
    "default-src 'none'",
    `script-src ${hash(script)}`,
    `style-src ${hash(STYLE)}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return `<!doctype html>
<!-- Built by tools/ballot-keys/build.ts from the elections module (ADR 0004 §3). Don't edit: run pnpm tool:ballot-keys. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Ballot keys · ACK Emmanuel Freretown</title>
<style>${STYLE}</style>
</head>
<body>
${BODY}
<script>${script}</script>
</body>
</html>
`;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  writeFileSync(OUTPUT, buildBallotTool());
  process.stdout.write(`wrote ${OUTPUT}\n`);
}
