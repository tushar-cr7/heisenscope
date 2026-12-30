import { useState, type ReactNode } from "react";
import { scopeIdSchema, type EnvironmentDetail, type StandingDetail, type TestResponse } from "@heisenscope/shared/dashboard";
import type { Reader } from "./api-client";
import type { Controls } from "./Controls";
import { DiagnosisPanel } from "./DiagnosisPanel";
import { Badge, describeRate, Failure, Glyph, Interval, Loading, Unconfirmed, Verdict } from "./parts";
import { QuarantinePanel } from "./QuarantinePanel";
import { test as testResource, testAddress } from "./resources";
import { href, type Route } from "./route";
import { Timeline, type TimelineTarget } from "./Timeline";
import { useResource } from "./use-resource";
import {
  ago, dateTime, environmentName, exclusions, executions, labels, number, percent, plural, reasonNames, reasons, reruns, score, scopeName, scopeSource, timeOfDay,
} from "./wording";

interface Props { reader: Reader; repositoryId: string; branch: string; testId: string; route: Route; controls: Controls }

export function TestDetail({ reader, repositoryId, branch, testId, route, controls }: Props) {
  const requested = route.scope;
  const readable = requested === undefined || scopeIdSchema.safeParse(requested).success;
  const address = testAddress(repositoryId, branch, testId, readable ? requested : undefined, route.scopesAfter);
  const { data, superseded, error, unconfirmed, refresh } = useResource(reader, address, testResource);
  const list = { ...route };
  delete list.test;
  delete list.scope;
  delete list.scopesAfter;
  const back = <a className="back" href={href(list)}>← All tests on {branch}</a>;

  // While another workflow or job of this test loads, its name and the list stay, so that the focus does too.
  const shown = data ?? (superseded?.testId === testId && superseded.branch === branch ? superseded : null);
  if (!shown) return <>{back}{error ? <Failure error={error} retry={refresh} /> : <Loading what="test" />}</>;
  const { identity, asOf } = shown;
  // A scope that cannot be read was still asked for, so the default is not put in its place.
  const standing = data && readable ? data.standing : null;
  return (
    <div data-unconfirmed={unconfirmed || !data || undefined} aria-busy={!data}>
      {back}
      {unconfirmed && <Unconfirmed error={error} time={timeOfDay(asOf)} retry={refresh} />}
      <header className="test-head">
        <h1>{identity?.name ?? "Unnamed test"}</h1>
        <p>{identity && <>{identity.suite && <span>{identity.suite}</span>}<span className="mono">{identity.file}</span></>}</p>
        <p className="freshness"><span>Read at <time dateTime={asOf}>{timeOfDay(asOf)}</time></span><span>Test ID <span className="mono">{testId}</span></span>
          <button type="button" className="plain" onClick={refresh}>Refresh</button></p>
      </header>
      {(shown.scopeCount > 1 || (data && !standing)) && <Scopes answer={shown} route={route} current={data ? standing?.scopeId : requested} />}
      {!data ? (error ? <Failure error={error} retry={refresh} /> : <Loading what="workflow and job" />) :
        standing ? <StandingView key={standing.scopeId} standing={standing} asOf={asOf}
          target={standing.scopeId ? { reader, repositoryId, branch, testId, scopeId: standing.scopeId, controls, standing, confirmed: !unconfirmed, refresh } : null} /> :
        <div className="notice">
          {requested === undefined ? <p>No answer for this test.</p> : <>
            <p><strong>This workflow and job is not available.</strong></p>
            <p className="quiet">{readable ? `The link asks for one that has no stored result for this test on ${branch}. Its results may have expired or been removed.`
              : "The link does not name exactly one workflow and job."} Nothing else is shown in its place.</p>
          </>}
        </div>}
    </div>
  );
}

/** Every workflow and job that runs the test, a page at a time. */
function Scopes({ answer: { scopes, scopeCount, next }, route, current }: { answer: TestResponse; route: Route; current: string | null | undefined }) {
  const page = (after?: string) => {
    const to = { ...route, ...(current && { scope: current }) };
    delete to.scopesAfter;
    return href({ ...to, ...(after && { scopesAfter: after }) });
  };
  return (
    <nav className="scopes" aria-label="Workflows and jobs that run this test">
      {scopes.map(item => {
        const to = { ...route };
        delete to.scope;
        return (
          <a key={item.scopeId ?? "none"} href={href({ ...to, ...(item.scopeId && { scope: item.scopeId }) })} aria-current={item.scopeId === current || undefined}>
            <span>{item.scope ? scopeName(item.scope) : "No workflow or job yet"}
              {item.scope && <span className="quiet mono">{scopeSource(item.scope)}</span>}</span>
            <Verdict standing={item} />
          </a>
        );
      })}
      {(next || route.scopesAfter) && (
        <p className="scope-pages">
          <span className="quiet">{plural(scopeCount, "workflow and job", "workflows and jobs")} run this test.</span>
          {route.scopesAfter && <a className="button" href={page()}>First page</a>}
          {next && <a className="button" href={page(next)}>More workflows and jobs</a>}
        </p>
      )}
    </nav>
  );
}

/** What the panels are about, and what they need to act. */
export interface Target {
  reader: Reader; repositoryId: string; branch: string; testId: string; scopeId: string; controls: Controls;
  standing: StandingDetail;
  /** Whether the standing on the page was read recently. Nobody should decide on an old one. */
  confirmed: boolean;
  refresh: () => void;
}

function StandingView({ standing, asOf, target }: { standing: StandingDetail; asOf: string; target: Target | null }) {
  const { environments, scope, previous } = standing;
  const [selected, setSelected] = useState<string | null>(null);
  const shown = environments.find(item => item.id === selected) ?? environments.find(item => item.deciding) ??
    environments.find(item => previous && item.classification === previous.classification && item.reason === previous.reason) ??
    environments.find(item => item.inNewestRun) ?? environments[0];
  const authoritative = standing.status === "current";
  // Without a current decision, every environment is only what was last scored.
  const current = authoritative ? environments.filter(item => item.inNewestRun) : [];
  const past = environments.filter(item => !current.includes(item));
  const table = (title: string, note: string, rows: EnvironmentDetail[]) => rows.length > 0 && (
    <Environments title={title} note={note} rows={rows} asOf={asOf} shown={shown?.id} onSelect={setSelected} past={rows !== current} />
  );
  return (
    <>
      <Decision standing={standing} asOf={asOf} />
      {scope && (
        <p className="scope-line">Runs in <strong>{scopeName(scope)}</strong>{scope.workflowPath && <span className="mono">{scope.workflowPath}</span>}
          {scope.workflowCallId && <span className="mono">{scope.workflowCallId}</span>}</p>
      )}
      {target && <QuarantinePanel {...target} />}
      {environments.length === 0 && (
        <div className="notice"><p><strong>No scored evidence.</strong></p><p className="quiet">There are no counts, estimates or environments to show for this test on this branch.</p></div>
      )}
      {table("Current environments", "Took part in the newest workflow run. Each is scored separately and results are never added together.", current)}
      {table(authoritative ? "Earlier environments" : "Last scored evidence",
        authoritative ? "Did not take part in the newest workflow run, or their evidence is too old. They do not affect the label."
          : "These results were computed before the state above. None of them is a current decision.", past)}
      {target && <DiagnosisPanel {...target} />}
      {shown && <EvidenceView environment={shown} past={!current.includes(shown)} target={target} />}
    </>
  );
}

function Decision({ standing, asOf }: { standing: StandingDetail; asOf: string }) {
  const { status, classification, reason, previous, environments, quarantineEligible, historicalFlaky } = standing;
  const deciding = environments.find(item => item.deciding);
  return (
    <section className="decision" data-mark={status === "current" ? classification : "withheld"} aria-labelledby="decision-title">
      <div>
        <p className="source">Statistical detection</p>
        <h2 id="decision-title">{status === "current" ? "Current label" : "No current label"}</h2>
        <p className="decision-label"><Verdict standing={standing} /></p>
        <p>{status === "pending" ? <>{standing.pendingUploads ? <>{plural(standing.pendingUploads, "newer upload")} waiting to be scored{standing.pendingSince && ` since ${dateTime(standing.pendingSince)}`}.</> : "Its evidence is being updated."} The label is withheld until that is done.</>
          : status === "unavailable" ? "Nothing valid is stored for this test, or the repository is being purged."
          : reason && reasons[reason]}</p>
        {previous && (
          <p className="quiet">Before this, the evidence said <strong>{labels[previous.classification].toLowerCase()}</strong> ({reasonNames[previous.reason].toLowerCase()}) as of {dateTime(previous.asOf)}. That is history, not a decision.</p>
        )}
        {status === "current" && historicalFlaky && <p className="quiet">It was flaky in an environment that is no longer current.</p>}
      </div>
      <dl className="decision-facts">
        <div><dt>Flakiness score</dt>
          <dd>{standing.score === null ? "None" : score(standing.score)}</dd>
          <dd className="quiet">{standing.score === null ? "No current evidence supports one." : "Model probability that the test is intermittent, given these counts. The highest of its current environments. It is not a measured chance that this label is right."}</dd></div>
        <div><dt>Decided by</dt>
          <dd className="small">{deciding ? environmentName(deciding.variant) : "No environment"}</dd>
          {deciding?.evidenceTo && <dd className="quiet">Newest evidence {ago(deciding.evidenceTo, asOf)}</dd>}</div>
        <div><dt>Quarantine eligibility</dt>
          <dd className="small">{quarantineEligible ? "Eligible" : "Not eligible"}</dd>
          <dd className="quiet">The evidence alone never quarantines a test. An operator decides.</dd></div>
      </dl>
    </section>
  );
}

function Environments({ title, note, rows, asOf, shown, onSelect, past }: {
  title: string; note: string; rows: EnvironmentDetail[]; asOf: string; shown: string | undefined; onSelect: (id: string) => void; past: boolean;
}) {
  return (
    <section className="environments" aria-label={title}>
      <h2>{title}</h2>
      <table>
        <caption>{note}</caption>
        <thead><tr><th scope="col">Environment</th><th scope="col">{past ? "Label at the time" : "Label"}</th><th scope="col" className="numeric">Score</th><th scope="col">Failed / passed</th>
          <th scope="col">Estimated failure rate <span className="axis" aria-hidden="true"><span>0%</span><span>50%</span><span>100%</span></span></th><th scope="col">Newest evidence</th></tr></thead>
        <tbody>
          {rows.map(row => {
            const { passed, failed } = executions(row.evidence);
            return (
              <tr key={row.id} data-shown={row.id === shown || undefined}>
                <th scope="row"><button type="button" className="plain" aria-pressed={row.id === shown} title={row.variant} onClick={() => onSelect(row.id)}>{environmentName(row.variant)}</button>
                  {row.deciding && <span className="tag">decides</span>}</th>
                <td data-label="Label"><Badge mark={row.classification} past={past}>{labels[row.classification]}</Badge></td>
                <td data-label="Score" className="numeric">{row.evidence.eligible ? score(row.score) : <span className="quiet">None</span>}</td>
                <td data-label="Failed / passed">{number(failed)} / {number(passed)}</td>
                <td data-label="Estimated failure rate">{row.failureRate.basis === "none" ? <span className="quiet">No eligible execution</span> :
                  <span className="rate"><Interval {...row.failureRate} center={row.failureRate.mean} tone={past ? "past" : "accent"} description={describeRate(row.failureRate)} /><span>{percent(row.failureRate.mean)}</span></span>}</td>
                <td data-label="Newest evidence">{row.evidenceTo ? <time dateTime={row.evidenceTo} title={dateTime(row.evidenceTo)}>{ago(row.evidenceTo, asOf)}</time> : <span className="quiet">None</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function Fact({ name, children, note }: { name: string; children: ReactNode; note?: ReactNode }) {
  return <div><dt>{name}</dt><dd>{children}</dd>{note && <dd className="quiet">{note}</dd>}</div>;
}

function EvidenceView({ environment, past, target }: { environment: EnvironmentDetail; past: boolean; target: TimelineTarget | null }) {
  const { evidence, failureRate, scoreSensitivity, baseline, sourceEvidence, diagnostics, history, latest } = environment;
  const { passed, failed } = executions(evidence);
  const reproduced = failed - evidence.failures - evidence.streak - evidence.unresolved;
  const excluded = Object.entries(evidence.excluded).filter(([, count]) => count > 0);
  const tone = past ? "past" as const : "accent" as const;
  return (
    <section className="evidence" aria-labelledby="evidence-title">
      <h2 id="evidence-title">Evidence from {environmentName(environment.variant)}</h2>
      {past && <p className="quiet"><Glyph mark="historical" /> Context only. This does not support a current decision.</p>}
      {target && <Timeline key={environment.id} {...target} environmentId={environment.id} variant={environment.variant} basis={environment.scoredAt} />}
      {evidence.eligible === 0 ? (
        <p>No execution was eligible, so there is no score, failure rate or interval to show.</p>
      ) : (
        <div className="quantities">
          <div>
            <h3>Failure rate, if the test is intermittent</h3>
            <p className="figure">{percent(failureRate.mean)}</p>
            <Interval {...failureRate} center={failureRate.mean} tone={tone} description={describeRate(failureRate)} />
            <p className="axis" aria-hidden="true"><span>0%</span><span>50%</span><span>100%</span></p>
            <p>95% credible interval {percent(failureRate.lower)} to {percent(failureRate.upper)}</p>
            <p className="quiet">{failureRate.basis === "failing_code" ? "Estimated from the failing commits alone, because passes on other commits say nothing about them." : "Estimated from commits that have passed at least once."}
              {evidence.unresolved > 0 && " The upper end also covers the case that the unresolved failures were intermittent."} This interval is about the failure rate, not about the score.</p>
          </div>
          <div>
            <h3>Flakiness score in this environment</h3>
            <p className="figure">{score(environment.score)}</p>
            <Interval lower={scoreSensitivity.min} upper={scoreSensitivity.max} center={environment.score} tone={tone}
              description={`Score ${score(environment.score)}, from ${score(scoreSensitivity.min)} to ${score(scoreSensitivity.max)} depending on the unresolved failures`} />
            <p className="axis" aria-hidden="true"><span>0</span><span>0.5</span><span>1</span></p>
            <p>Sensitivity bounds {score(scoreSensitivity.min)} to {score(scoreSensitivity.max)}</p>
            <p className="quiet">{evidence.unresolved > 0 ? `The lowest and highest score, depending on how ${plural(evidence.unresolved, "unresolved failure")} would turn out.` : "There are no unresolved failures, so the bounds equal the score."} The bounds are scenarios and carry no probability.</p>
          </div>
        </div>
      )}
      <dl className="facts">
        <Fact name="Reason" note={past ? undefined : reasons[environment.reason]}>{reasonNames[environment.reason]}</Fact>
        <Fact name="Eligible executions" note={`On ${plural(evidence.commits, "commit")}. At most the latest 100 within 90 days are used.`}>{number(evidence.eligible)}: {number(passed)} passed, {number(failed)} failed</Fact>
        {failed > 0 && (
          <Fact name="Failures" note={evidence.streakSha && <>Newest failing commit <span className="mono">{evidence.streakSha.slice(0, 10)}</span></>}>
            <ul>
              {evidence.failures > 0 && <li>{number(evidence.failures)} on {plural(evidence.contradictoryCommits, "commit")} that also passed</li>}
              {evidence.streak > 0 && <li>{number(evidence.streak)} in the current streak</li>}
              {evidence.unresolved > 0 && <li>{number(evidence.unresolved)} unresolved, on commits run once</li>}
              {reproduced > 0 && <li>{number(reproduced)} on earlier commits that failed every time</li>}
            </ul>
          </Fact>
        )}
        <Fact name="Excluded executions">{excluded.length ? <ul>{excluded.map(([reason, count]) => <li key={reason}>{number(count)} {exclusions[reason]}</li>)}</ul> : "None"}</Fact>
        <Fact name="Observed" note={!history.complete ? "The history was too large to read completely." : undefined}>
          {environment.evidenceFrom && environment.evidenceTo ? <>{dateTime(environment.evidenceFrom)} to {dateTime(environment.evidenceTo)}</> : "No eligible execution"}</Fact>
        <Fact name="Newest workflow run" note={latest && `Attempt ${latest.runAttempt}, ${dateTime(latest.executedAt)}`}>{latest ? <span className="mono">{latest.runId}</span> : "Not known"}</Fact>
        {evidence.streak > 0 && <Fact name="Probability of breakage" note="From the same model, for the current failing streak.">{score(environment.pBroken)}</Fact>}
        <Fact name="Simple re-run rule" note="A baseline for comparison. It does not affect the label.">{reruns[baseline.rerun]}</Fact>
        {sourceEvidence && <Fact name="Source check">{sourceEvidence === "verified" ? "Test file hashes match" : "Same commit, without file hashes"}</Fact>}
        {diagnostics.medianPassMs !== null && <Fact name="Median passing time">{number(diagnostics.medianPassMs)} ms</Fact>}
        <Fact name="Scored" note={`Model version ${environment.modelVersion}, ${plural(history.scannedReports, "report")} read`}>{dateTime(environment.scoredAt)}</Fact>
        <Fact name="Environment ID"><span className="mono wrap">{environment.variant || "Not reported"}</span></Fact>
      </dl>
    </section>
  );
}
