import { useState, type KeyboardEvent } from "react";
import type { Standing, Summary, TestsResponse } from "@heisenscope/shared/dashboard";
import type { QuarantinesResponse } from "@heisenscope/shared/quarantine";
import type { Reader } from "./api-client";
import { Outcomes, ScoreGauge } from "./instruments";
import { Failure, Glyph, Loading, Notice, Path, Unconfirmed, Verdict } from "./parts";
import { quarantines as quarantinesResource, quarantinesAddress, tests as testsResource, testsAddress } from "./resources";
import { href, navigate, type Route } from "./route";
import { useResource } from "./use-resource";
import { ago, dateTime, effects, environmentName, executions, labels, number, plural, reasonNames, score, scopeName, scopeSource, statuses, timeOfDay } from "./wording";

interface Props { reader: Reader; repositoryId: string; branch: string; route: Route; /** A recording cannot be read anew. */ demo: boolean }

/** Totals and table of one branch, always drawn from one answer so that they agree. */
export function Branch({ reader, repositoryId, branch, route, demo }: Props) {
  const { data, superseded, error, unconfirmed, refresh } = useResource(reader, testsAddress(repositoryId, branch, route), testsResource);
  // Read separately. If it is missing, the table says nothing about quarantine instead of something old.
  const quarantined = useResource(reader, quarantinesAddress(repositoryId, branch), quarantinesResource);
  // Which page led to which, for this visit. A page opened from a link has no known predecessor.
  const [previousPages, setPreviousPages] = useState<Record<string, string>>({});
  const base: Route = { repo: repositoryId, branch };
  // A new filter or page keeps the totals of this branch in place, without colour, so that the
  // layout and the keyboard focus stay where they are.
  const summary = data?.summary ?? (superseded?.branch === branch ? superseded.summary : null);

  if (!summary) {
    return <>
      <h1 className="branch-title">{branch}</h1>
      {error ? (
        <Failure error={error} retry={refresh}>
          {error.kind === "invalid" && <a className="button" href={href(base)}>Show all results</a>}
        </Failure>
      ) : <Loading what={`results for ${branch}`} rows={8} />}
    </>;
  }
  return (
    <div className="enter" data-unconfirmed={unconfirmed || !data || undefined} aria-busy={!data}>
      {unconfirmed && <Unconfirmed error={error} time={timeOfDay(summary.asOf)} retry={refresh} />}
      <Overview summary={summary} route={route} base={base} branch={branch} {...(!demo && { refresh })} />
      {quarantined.data && !quarantined.unconfirmed ? quarantined.data.items.length > 0 && <Quarantined data={quarantined.data} base={base} /> :
        quarantined.error && <p className="quarantine-missing quiet" role="status">Which tests are quarantined could not be read just now.</p>}
      <Explorer data={data} route={route} base={base} quarantined={new Set(quarantined.unconfirmed ? [] : quarantined.data?.items.map(item => `${item.testId} ${item.scopeId}`))} previous={route.after ? previousPages[route.after] : undefined}
        onNext={after => setPreviousPages(pages => ({ ...pages, [after]: route.after ?? "" }))} />
    </div>
  );
}

const decided = ["broken", "flaky", "unknown", "stable"] as const;
const withheld = ["pending", "incomplete", "historical", "unavailable"] as const;
const meanings: Record<typeof decided[number] | typeof withheld[number], string> = {
  broken: "Repeated failures on recent commits.", flaky: "Passes and fails on one commit.", unknown: "Not enough evidence.", stable: "Passes consistently.",
  pending: "Newer report waiting.", incomplete: "Evidence cannot settle it.", historical: "Evidence too old.", unavailable: "Nothing valid stored.",
};

function Overview({ summary, route, base, branch, refresh }: {
  summary: Summary; route: Route; base: Route; branch: string; refresh?: () => void;
}) {
  const { counts, classifications, pendingUploads, asOf, lastUploadAt, quarantineEligible } = summary;
  const undecided = counts.total - counts.current;
  return (
    <section className="overview" aria-labelledby="overview-title">
      <div className="overview-head">
        <h1 id="overview-title">{branch}</h1>
        <p className="freshness"><span>Read at <time dateTime={asOf}>{timeOfDay(asOf)}</time></span>
          {lastUploadAt && <span>Last upload <time dateTime={lastUploadAt} title={dateTime(lastUploadAt)}>{ago(lastUploadAt, asOf)}</time></span>}
          {refresh && <button type="button" className="plain" onClick={refresh}>Refresh</button>}</p>
        <p className="overview-lead">{plural(counts.total, "test standing")}. A test counts once for each workflow and job it runs in.</p>
      </div>
      <p className="waiting" role="status" data-active={pendingUploads > 0 || undefined}>
        {pendingUploads > 0 ? <><Glyph mark="pending" />{plural(pendingUploads, "upload")} waiting to be scored. Affected tests show no label until then.</> : lastUploadAt ? "All uploads are scored." : "No uploads are stored for this branch."}
      </p>
      <div className="board">
        <div className="composition" aria-hidden="true">
          {decided.map(name => classifications[name] > 0 && <span key={name} data-mark={name} style={{ flexGrow: classifications[name] }} title={`${labels[name]}: ${classifications[name]}`} />)}
          {withheld.map(name => counts[name] > 0 && <span key={name} data-mark={name} data-withheld="true" style={{ flexGrow: counts[name] }} title={`${statuses[name]}: ${counts[name]}`} />)}
        </div>
        <div className="totals">
          <div className="totals-group">
            <h2 id="decided">Current label <span>{number(counts.current)}</span></h2>
            <ul aria-labelledby="decided">
              {decided.map(name => (
                <li key={name}><Total mark={name} label={labels[name]} value={classifications[name]} active={route.classification === name}
                  to={{ ...base, classification: name }} clear={base} /></li>
              ))}
            </ul>
          </div>
          <div className="totals-group" data-withheld="true">
            <h2 id="withheld">No current label <span>{number(undecided)}</span></h2>
            <ul aria-labelledby="withheld">
              {withheld.map(name => (
                <li key={name}><Total mark={name} label={statuses[name]} value={counts[name]} active={route.status === name}
                  to={{ ...base, status: name }} clear={base} /></li>
              ))}
            </ul>
          </div>
        </div>
        {quarantineEligible > 0 && <p className="board-note">The evidence makes <strong>{plural(quarantineEligible, "standing")}</strong> eligible for quarantine. Only an operator can decide on one.</p>}
      </div>
    </section>
  );
}

function Total({ mark, label, value, active, to, clear }: {
  mark: typeof decided[number] | typeof withheld[number]; label: string; value: number; active: boolean; to: Route; clear: Route;
}) {
  return (
    <a className="total" data-mark={mark} data-zero={value === 0 || undefined} href={href(active ? clear : to)} aria-current={active || undefined}
      title={active ? "Show all" : `Show only ${label.toLowerCase()}`}>
      <span className="total-label"><Glyph mark={mark} />{label}</span>
      <span className="total-value">{number(value)}</span>
      <span className="total-meaning">{meanings[mark]}</span>
    </a>
  );
}

/** How many standings match, from the server's totals. A label filter only ever matches current ones. */
function matching({ counts, classifications }: Summary, { status, classification }: Route) {
  if (classification) return !status || status === "current" ? classifications[classification] : 0;
  return status ? counts[status] : counts.total;
}

function Explorer({ data, route, base, quarantined, previous, onNext }: {
  data: TestsResponse | null; quarantined: ReadonlySet<string>; route: Route; base: Route; previous: string | undefined; onNext: (after: string) => void;
}) {
  const { status, classification, after } = route;
  const query: Route = { ...base, ...(status && { status }), ...(classification && { classification }) };
  const filtered = Boolean(status || classification);

  return (
    <section className="explorer fluid" aria-labelledby="explorer-title">
      <div className="toolbar">
        <h2 id="explorer-title">Tests</h2>
        <label className="picker"><span>Label</span>
          <span className="select"><select value={classification ?? ""} onChange={event => navigate({ ...base, ...(event.target.value && { classification: event.target.value as NonNullable<Route["classification"]> }) })}>
            <option value="">Any</option>
            {decided.map(name => <option key={name} value={name}>{labels[name]}</option>)}
          </select></span>
        </label>
        <label className="picker"><span>Evidence</span>
          <span className="select"><select value={status ?? ""} onChange={event => navigate({ ...base, ...(event.target.value && { status: event.target.value as NonNullable<Route["status"]> }) })}>
            <option value="">Any</option>
            {Object.entries(statuses).map(([name, label]) => <option key={name} value={name}>{label}</option>)}
          </select></span>
        </label>
        {filtered && <a href={href(base)}>Clear filter</a>}
        <p className="toolbar-count" role="status">{data && `${number(data.items.length)} of ${number(matching(data.summary, route))} shown`}</p>
      </div>
      {!data ? <Loading what="tests" rows={6} /> : data.items.length === 0 ?
        <Empty summary={data.summary} filtered={filtered} paged={Boolean(after)} base={base} query={query} /> : (
          <table onKeyDown={moveBetweenRows}>
            <caption>Current results first, then by flakiness score from high to low. Broken tests usually have a low flakiness score, so use the Broken filter to find them.</caption>
            <thead>
              <tr><th scope="col">Test</th><th scope="col">Workflow / job</th><th scope="col">Label</th><th scope="col" className="numeric">Flakiness score</th><th scope="col">Evidence</th></tr>
            </thead>
            <tbody>
              {data.items.map(item => <Row key={`${item.testId} ${item.scopeId}`} item={item} asOf={data.summary.asOf} quarantined={quarantined.has(`${item.testId} ${item.scopeId}`)}
                to={{ ...query, ...(after && { after }), test: item.testId, ...(item.scopeId && { scope: item.scopeId }) }} />)}
            </tbody>
          </table>
        )}
      {(data?.next || after) && (
        <nav className="pages" aria-label="Pages">
          {after && (previous ? <a className="button" href={href({ ...query, after: previous })}>Previous page</a> : <a className="button" href={href(query)}>First page</a>)}
          {data?.next && <a className="button" href={href({ ...query, after: data.next })} onClick={() => onNext(data.next!)}>Next page</a>}
          <p className="quiet">Each page is read separately, so a test can move between pages when its score changes.</p>
        </nav>
      )}
    </section>
  );
}

/** Every operator decision in force on this branch, whatever filter or page the table shows. */
function Quarantined({ data: { items, asOf }, base }: { data: QuarantinesResponse; base: Route }) {
  return (
    <details className="quarantined fluid" open={items.length <= 5}>
      <summary><h2>Quarantined by an operator <span>{number(items.length)}</span></h2></summary>
      <table>
        <caption>Their failures are still recorded and scored. A quarantine works only while the test is currently flaky.</caption>
        <thead><tr><th scope="col">Test</th><th scope="col">Workflow / job</th><th scope="col">Quarantine</th><th scope="col">Since</th><th scope="col">Reason</th></tr></thead>
        <tbody>
          {items.map(item => (
            <tr key={`${item.testId} ${item.scopeId}`}>
              <th scope="row"><a href={href({ ...base, test: item.testId, scope: item.scopeId })}>{item.identity?.name ?? "Unnamed test"}</a>
                <span className="identity"><Path>{item.identity?.file ?? item.testId}</Path></span></th>
              <td data-label="Workflow / job">{scopeName(item.scope)}<span className="quiet"><Path>{scopeSource(item.scope)}</Path></span></td>
              <td data-label="Quarantine"><span className="tag" data-effect={item.effect} title={effects[item.effect][1]}>{effects[item.effect][0]}</span></td>
              <td data-label="Since"><time dateTime={item.since} title={dateTime(item.since)}>{ago(item.since, asOf)}</time><span className="quiet">{item.operator}</span></td>
              <td data-label="Reason" className="prose">{item.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** Up and Down move between tests, in addition to Tab. */
function moveBetweenRows(event: KeyboardEvent<HTMLTableElement>) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
  const links = [...event.currentTarget.querySelectorAll<HTMLElement>("tbody a")];
  const target = links[links.indexOf(document.activeElement as HTMLElement) + step];
  if (!links.includes(document.activeElement as HTMLElement) || !target) return;
  event.preventDefault();
  target.focus();
}

function Row({ item, to, asOf, quarantined }: { item: Standing; to: Route; asOf: string; quarantined: boolean }) {
  const { identity, scope, testId } = item;
  return (
    <tr data-withheld={item.status !== "current" || undefined}>
      <th scope="row">
        <a href={href(to)}>{identity?.name ?? "Unnamed test"}</a>
        <span className="identity">{identity ? <>{identity.suite && <span>{identity.suite}</span>}<Path>{identity.file}</Path></> : <span className="mono">{testId}</span>}</span>
      </th>
      <td data-label="Workflow / job">{scope ? <>{scopeName(scope)}<span className="quiet"><Path>{scopeSource(scope)}</Path></span></> : <span className="quiet">None yet</span>}</td>
      <td data-label="Label"><span className="row-label"><Verdict standing={item} />{quarantined && <span className="tag">quarantined</span>}</span></td>
      <td data-label="Flakiness score" className="numeric">{item.score === null ? <span className="quiet">None</span> : <span className="row-score"><ScoreGauge score={item.score} />{score(item.score)}</span>}</td>
      <td data-label="Evidence"><Evidence item={item} asOf={asOf} /></td>
    </tr>
  );
}

/** What the answer rests on, or why there is none. Never pools environments. */
function Evidence({ item, asOf }: { item: Standing; asOf: string }) {
  const deciding = item.environments.find(environment => environment.deciding);
  const current = item.environments.filter(environment => environment.inNewestRun).length;
  const others = current > 1 ? `, 1 of ${current} current environments` : "";
  const was = item.previous && item.previous.classification !== "unknown" ? `, was ${labels[item.previous.classification].toLowerCase()} before` : "";
  if (item.status === "pending") return <>{item.pendingUploads ? `${plural(item.pendingUploads, "upload")} waiting` : "Being updated"}<span className="quiet">{was.replace(/^, /, "") || "no earlier label"}</span></>;
  if (item.status !== "current") {
    const newest = item.environments.map(environment => environment.evidenceTo).filter(time => time !== null).sort().at(-1);
    return <>{item.reason ? reasonNames[item.reason] : "None valid"}<span className="quiet">{newest ? `Last evidence ${ago(newest, asOf)}` : "No eligible execution"}{was}</span></>;
  }
  if (!deciding) return <>No eligible execution<span className="quiet">Skipped or excluded every time</span></>;
  const { passed, failed } = executions(deciding.evidence);
  return (
    <>
      <span className="row-counts"><Outcomes passed={passed} failed={failed} /><span>{number(failed)} failed, {number(passed)} passed</span></span>
      <span className="quiet">{environmentName(deciding.variant)}{others}{item.historicalFlaky && ", flaky in an earlier environment"}</span>
    </>
  );
}

function Empty({ summary, filtered, paged, base, query }: { summary: Summary; filtered: boolean; paged: boolean; base: Route; query: Route }) {
  if (paged) return <Notice mark="historical" title="Nothing left on this page."><p className="quiet">Scores have changed since the link was made.</p><p><a href={href(query)}>Go to the first page</a></p></Notice>;
  if (filtered) return <Notice mark="unavailable" title="No test matches this filter."><p><a href={href(base)}>Show all {number(summary.counts.total)}</a></p></Notice>;
  if (summary.pendingUploads) return <Notice mark="pending" title="Waiting for the first scores."><p className="quiet">{plural(summary.pendingUploads, "upload")} accepted. Tests appear here once they are scored.</p></Notice>;
  if (!summary.lastUploadAt) return <Notice mark="unknown" title={`No reports for branch ${base.branch}.`}><p className="quiet">Check the name, which is case-sensitive. Reports are kept for 90 days.</p></Notice>;
  return <Notice mark="unavailable" title="No scored tests on this branch."><p className="quiet">Reports are kept for 90 days. Choose another branch, or upload a report from this one.</p></Notice>;
}
