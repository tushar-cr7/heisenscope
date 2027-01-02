import { number, percent, score as format } from "./wording";

const at = (value: number) => `${value * 100}%`;
export const describeRate = ({ mean, lower, upper }: { mean: number; lower: number; upper: number }) =>
  `Estimate ${percent(mean)}, 95% credible interval ${percent(lower)} to ${percent(upper)}`;

/** The failure rate: a filled band, because the interval holds 95% of the probability.
 * `past` marks a result that supports no current decision. The numbers are printed next to it. */
export function RateBand({ mean, lower, upper, past }: { mean: number; lower: number; upper: number; past: boolean }) {
  const description = describeRate({ mean, lower, upper });
  return (
    <span className="interval" data-kind="rate" data-past={past || undefined} role="img" aria-label={description} title={description}>
      <span className="interval-band" style={{ left: at(lower), width: at(Math.max(upper - lower, 0)) }} />
      <span className="interval-center" style={{ left: at(mean) }} />
    </span>
  );
}

/** The flakiness score: a point on a ruler. The bounds are open brackets and not a band, because they
 * are two scenarios and carry no probability. */
export function ScoreRuler({ score, bounds, past }: { score: number; bounds?: { min: number; max: number }; past: boolean }) {
  const description = bounds ? `Score ${format(score)}, from ${format(bounds.min)} to ${format(bounds.max)} depending on the unresolved failures`
    : `Flakiness score ${format(score)} on a scale from 0 to 1`;
  return (
    <span className="interval" data-kind="score" data-past={past || undefined} role="img" aria-label={description} title={description}>
      {bounds && bounds.max > bounds.min && <span className="interval-bounds" style={{ left: at(bounds.min), width: at(bounds.max - bounds.min) }} />}
      <span className="interval-point" style={{ left: at(score) }} />
    </span>
  );
}

/** The score again, for scanning a list. The number next to it is the statement. */
export function ScoreGauge({ score }: { score: number }) {
  return <span className="gauge" aria-hidden="true"><span style={{ left: at(score) }} /></span>;
}

/** Counted executions, as they happened. Not an estimate, so it has no interval. */
export function Outcomes({ passed, failed }: { passed: number; failed: number }) {
  return (
    <span className="outcomes" aria-hidden="true" title={`${number(failed)} failed, ${number(passed)} passed`}>
      {failed > 0 && <span data-outcome="failed" style={{ flexGrow: failed }} />}
      {passed > 0 && <span data-outcome="passed" style={{ flexGrow: passed }} />}
    </span>
  );
}

export function Axis({ of }: { of: "rate" | "score" }) {
  return <span className="axis" aria-hidden="true">{(of === "rate" ? ["0%", "50%", "100%"] : ["0", "0.5", "1"]).map(tick => <span key={tick}>{tick}</span>)}</span>;
}
