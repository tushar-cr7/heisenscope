import { useEffect, useRef, useState } from "react";
import type { TestExecution } from "@heisenscope/shared/dashboard";
import type { Reader } from "./api-client";
import { explain, Glyph, Loading } from "./parts";
import { history as historyResource, historyAddress } from "./resources";
import { useResource } from "./use-resource";
import { dateTime, environmentName, exclusions, number, plural } from "./wording";

export interface TimelineTarget { reader: Reader; repositoryId: string; branch: string; testId: string; scopeId: string }

const outcomes: Record<TestExecution["outcome"], string> = { passed: "Passed", failed: "Failed", skipped: "Skipped" };
const marks = { passed: "stable", failed: "broken", skipped: "unavailable" } as const;
const short = (sha: string) => sha.slice(0, 7);
const describe = ({ outcome, excluded }: TestExecution) =>
  excluded && excluded !== "SKIPPED" ? `${outcomes[outcome]}, not counted: ${exclusions[excluded]}` : outcomes[outcome];

/** Commits in the order they were first seen, each with its executions in order of time. */
function byCommit(executions: readonly TestExecution[]) {
  const commits = new Map<string, TestExecution[]>();
  for (const item of executions) {
    const list = commits.get(item.sha);
    if (list) list.push(item);
    else commits.set(item.sha, [item]);
  }
  return [...commits].map(([sha, runs]) => {
    const counted = runs.filter(item => item.excluded === null);
    // As the model counts them: two counted executions in a row on one commit that differ.
    const flips = counted.filter((item, i) => i > 0 && item.outcome !== counted[i - 1]!.outcome).length;
    return { sha, runs, counted: counted.length, flips };
  });
}

// The drawing: passed runs on the upper rail, failed ones on the lower. Long commits continue below.
const COLUMN = 24, ROW = 60, PER_ROW = 10;
const rails: Record<TestExecution["outcome"], number> = { passed: 15, skipped: 30, failed: 45 };
const column = (i: number) => (i % PER_ROW) * COLUMN + COLUMN / 2;
const shift = (i: number) => Math.floor(i / PER_ROW) * ROW;

/** Joins the counted runs of one commit. Nothing joins two commits, because a change there is not a flip. */
function trace(runs: readonly TestExecution[]) {
  let line = "", flips = "", last = -1;
  runs.forEach((run, i) => {
    if (run.excluded !== null) return;
    if (last >= 0) {
      const before = rails[runs[last]!.outcome], wraps = shift(last) !== shift(i);
      const turn = wraps ? 0 : (column(last) + column(i)) / 2;
      line += `M${column(last)} ${shift(last) + before}H${wraps ? PER_ROW * COLUMN : turn}M${turn} ${shift(i) + rails[run.outcome]}H${column(i)}`;
      if (run.outcome !== runs[last]!.outcome) flips += `M${turn} ${shift(i) + before}V${shift(i) + rails[run.outcome]}`;
    }
    last = i;
  });
  return { line, flips, width: Math.min(runs.length, PER_ROW) * COLUMN, height: shift(runs.length - 1) + ROW };
}

/** What actually happened, execution by execution. It draws stored reports and decides nothing. */
export function Timeline({ reader, repositoryId, branch, testId, scopeId, environmentId, variant, basis }: TimelineTarget & { environmentId: string; variant: string; basis: string }) {
  const { data, error, unconfirmed, refresh } = useResource(reader, historyAddress(repositoryId, branch, testId, scopeId, environmentId), historyResource);
  // A new score for this environment means new executions, so do not wait for the next poll.
  const last = useRef({ environmentId, basis });
  useEffect(() => {
    if (last.current.environmentId === environmentId && last.current.basis !== basis) refresh();
    last.current = { environmentId, basis };
  }, [environmentId, basis, refresh]);

  /** The run under the pointer. For the keyboard, the table below says the same. */
  const [pointed, setPointed] = useState<string | null>(null);

  const commits = data ? byCommit(data.executions) : [];
  const counted = commits.reduce((sum, commit) => sum + commit.counted, 0), used = commits.filter(commit => commit.counted);
  const mixed = commits.filter(commit => commit.flips > 0), flips = mixed.reduce((sum, commit) => sum + commit.flips, 0);
  return (
    <section className="timeline" aria-labelledby="timeline-title" data-unconfirmed={unconfirmed || undefined}>
      <h3 id="timeline-title">Run by run</h3>
      {!data ? error ? <p role="alert">The execution history could not be read. {explain(error)} <button type="button" className="plain" onClick={refresh}>Try again</button></p> : <Loading what="execution history" /> :
        data.executions.length === 0 ? <p className="quiet">No stored execution of this test is left in {environmentName(variant)}. Reports are kept for 90 days.</p> : <>
          {unconfirmed && <p className="quiet" role="status">Read at {dateTime(data.asOf)}, and could not be confirmed since.</p>}
          <p>{plural(counted, "counted execution")} on {plural(used.length, "commit")}. {mixed.length
            ? `${plural(mixed.length, "commit")} ${mixed.length === 1 ? "has" : "have"} both outcomes, with ${plural(flips, "flip")}.` : "No commit has both outcomes."}</p>
          <div className="trace">
            <p className="trace-rails" aria-hidden="true"><span>passed</span><span>failed</span></p>
            <ol className="commits" onPointerLeave={() => setPointed(null)}>
              {commits.map((commit) => {
                const { line, flips, width, height } = trace(commit.runs);
                return (
                  <li key={commit.sha} data-mixed={commit.flips > 0 || undefined}>
                    <ol aria-label={`Commit ${short(commit.sha)}${commit.flips > 0 ? ", passed and failed" : ""}`} style={{ width, height }}>
                      {commit.runs.map((item, i) => {
                        const text = `${describe(item)}. Run ${item.runId}, attempt ${item.runAttempt}, ${dateTime(item.executedAt)}`;
                        const point = () => setPointed(`${short(item.sha)}: ${text}, ${number(item.durationMs)} ms`);
                        return (
                          <li key={`${item.runId} ${item.runAttempt} ${item.executedAt}`} data-outcome={item.outcome} data-excluded={item.excluded !== null || undefined}
                            style={{ left: column(i) - COLUMN / 2, top: shift(i) + rails[item.outcome] - COLUMN / 2 }} onPointerEnter={point} onClick={point}>
                            <Glyph mark={marks[item.outcome]} /><span className="sr-only">{text}</span>
                          </li>
                        );
                      })}
                    </ol>
                    <svg width={width} height={height} aria-hidden="true"><path d={line} /><path className="flips" d={flips} /></svg>
                    <p aria-hidden="true"><span className="mono">{short(commit.sha)}</span>{commit.flips > 0 && <span className="flip-count">{plural(commit.flips, "flip")}</span>}</p>
                  </li>
                );
              })}
            </ol>
            <p className="readout" aria-hidden="true" data-idle={pointed === null || undefined}>{pointed ?? "Point at a run to read it here."}</p>
          </div>
          <ul className="legend">
            <li><Glyph mark="stable" /> passed</li><li><Glyph mark="broken" /> failed</li><li><Glyph mark="unavailable" /> skipped</li>
            <li><span className="swatch" data-excluded="true" /> not counted by the score</li><li><span className="swatch" data-flip="true" /> flip within one commit</li>
          </ul>
          <p className="quiet">Oldest commit first. A change between two commits is not a flip, because the code changed.
            {data.truncated && ` Older executions are not shown: this is the newest ${number(data.executions.length)}.`}
            {data.pendingUploads > 0 && ` ${plural(data.pendingUploads, "upload")} ${data.pendingUploads === 1 ? "is" : "are"} not scored yet, so the numbers above may lag behind.`}</p>
          <details className="fluid">
            <summary>Show as a table</summary>
            <table>
              <caption>Newest first.</caption>
              <thead><tr><th scope="col">Executed</th><th scope="col">Commit</th><th scope="col">Run</th><th scope="col">Result</th><th scope="col" className="numeric">Duration</th><th scope="col">Counted</th></tr></thead>
              <tbody>
                {[...data.executions].reverse().map(item => (
                  <tr key={`${item.runId} ${item.runAttempt} ${item.executedAt}`}>
                    <th scope="row"><time dateTime={item.executedAt}>{dateTime(item.executedAt)}</time></th>
                    <td data-label="Commit" className="mono">{short(item.sha)}</td>
                    <td data-label="Run"><span className="mono">{item.runId}</span>{item.runAttempt > 1 && ` attempt ${item.runAttempt}`}</td>
                    <td data-label="Result">{outcomes[item.outcome]}</td>
                    <td data-label="Duration" className="numeric">{number(item.durationMs)} ms</td>
                    <td data-label="Counted">{item.excluded === null ? "Yes" : `No: ${exclusions[item.excluded]}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>}
    </section>
  );
}
