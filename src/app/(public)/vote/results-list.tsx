import { InfoIcon } from "@/components/icons";
import type { MemberOutcome } from "@/modules/elections";
import type { ResultView } from "./state";
import type { ResultsText } from "./text";

/**
 * Official results for one member (D57, D80, #228): each election they could vote in, the
 * latest first. Per position, who was elected (or tied, or the position vacant); during the
 * 5-day complaint window each candidate's votes, and always a contested position's totals.
 * Names only of the elected and, while a re-run is awaited, the tied (D52). No hooks: it renders
 * inside the voting form, on the server's answer.
 */
export function ResultsList({ text, results }: { text: ResultsText; results: ResultView[] }) {
  if (results.length === 0) {
    return (
      <p className="flex gap-3 rounded-xl bg-mist p-4">
        <InfoIcon className="mt-1 text-brand" />
        <span>{text.none}</span>
      </p>
    );
  }
  return (
    <>
      <p className="text-ink-muted">{text.hint}</p>
      <ul className="space-y-4">
        {results.map((r) => (
          <ElectionResult key={r.id} text={text} result={r} />
        ))}
      </ul>
    </>
  );
}

function ElectionResult({ text, result }: { text: ResultsText; result: ResultView }) {
  return (
    <li className="in-card space-y-1 rounded-2xl border border-line p-5">
      <h3 className="text-subtitle">{result.title}</h3>
      <p className="text-card text-ink-muted">
        {text.declared.replace("{time}", result.declared)}
        {result.isRerun && ` ${text.rerun}`}
        {!result.countsShown && ` ${text.countsGone}`}
      </p>
      <div className="divide-y divide-line">
        {result.positions.map((p, i) => {
          const headingId = `result-${result.id}-${i}`;
          return (
            <section key={i} aria-labelledby={headingId} className="space-y-1 py-4 last:pb-0">
              <h4 id={headingId} className="text-card font-medium">
                {p.title}
              </h4>
              <p className="text-card text-brand">{outcomeText(text, p.outcome)}</p>
              {(p.candidates || p.totals) && (
                <table className="mt-2 w-full text-left text-card">
                  <caption className="sr-only">
                    {text.votes}: {p.title}
                  </caption>
                  <thead className="sr-only">
                    <tr>
                      <th scope="col">{text.candidate}</th>
                      <th scope="col">{text.votes}</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {p.candidates?.map((c, j) => (
                      <tr key={j}>
                        <th scope="row" className="py-1 font-normal">
                          {c.name ?? text.nameRemoved}
                        </th>
                        <td className="py-1 text-right">{c.votes}</td>
                      </tr>
                    ))}
                    {p.totals && (
                      <>
                        <tr className="text-ink-muted">
                          <th scope="row" className="py-1 font-normal">
                            {text.blank}
                          </th>
                          <td className="py-1 text-right">{p.totals.abstentions}</td>
                        </tr>
                        <tr className="text-ink-muted">
                          <th scope="row" className="py-1 font-normal">
                            {text.spoilt}
                          </th>
                          <td className="py-1 text-right">{p.totals.spoilt}</td>
                        </tr>
                        <tr className="border-t border-line">
                          <th scope="row" className="pt-2 font-medium">
                            {text.total}
                          </th>
                          <td className="pt-2 text-right font-medium">{p.totals.ballots}</td>
                        </tr>
                      </>
                    )}
                  </tbody>
                </table>
              )}
            </section>
          );
        })}
      </div>
    </li>
  );
}

function outcomeText(text: ResultsText, outcome: MemberOutcome): string {
  const name = (n: string | null) => n ?? text.nameRemoved;
  switch (outcome.kind) {
    case "vacant":
      return text.vacant;
    case "unopposed":
      return text.unopposed.replace("{name}", name(outcome.name));
    case "elected":
      return text.elected.replace("{name}", name(outcome.name));
    case "tied":
      return text.tied.replace("{names}", outcome.names.map(name).join(", "));
    case "elected_at_rerun":
      return text.electedAtRerun.replace("{name}", name(outcome.name));
    case "vacant_after_rerun":
      return text.vacantAfterRerun;
  }
}
