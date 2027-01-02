import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { quarantineResponseSchema, type QuarantineEvent, type QuarantineResponse } from "@heisenscope/shared/quarantine";
import { ManageFailure } from "./api-client";
import { Unlock } from "./Controls";
import { explain, Loading } from "./parts";
import { decisionAddress, panelAddress, quarantine as quarantineResource } from "./resources";
import type { Target } from "./TestDetail";
import { useResource } from "./use-resource";
import { dateTime, effects, environmentName, manageFailures, number, plural, score } from "./wording";

/** An operator's decision about this test, who made it and why. */
export function QuarantinePanel(target: Target) {
  const { reader, repositoryId, branch, testId, scopeId, standing, controls } = target;
  const { data, error, unconfirmed, refresh } = useResource(reader, panelAddress(repositoryId, branch, testId, scopeId, "quarantine"), quarantineResource);
  // Kept here, because the form is replaced when the state it was made for is gone.
  const [problem, setProblem] = useState<string | null>(null);
  // Whether it is in effect follows from the label, so ask again whenever the label above changes.
  const basis = `${standing.status} ${standing.classification} ${standing.evidenceRevision}`, last = useRef(basis);
  useEffect(() => {
    if (last.current === basis) return;
    last.current = basis;
    refresh();
  }, [basis, refresh]);

  return (
    <section className="panel quarantine" aria-labelledby="quarantine-title" data-unconfirmed={unconfirmed || undefined}>
      <p className="source">Operator decision</p>
      <h2 id="quarantine-title">Quarantine</h2>
      {!data ? error ? <p role="alert">Whether this test is quarantined could not be read. {explain(error)} <button type="button" className="plain" onClick={refresh}>Try again</button></p> : <Loading what="quarantine" /> : <>
        {unconfirmed && <p className="quiet" role="status">Read at {dateTime(data.asOf)}, and could not be confirmed since.</p>}
        <p className="panel-state" role="status" data-quarantined={data.quarantined || undefined}><strong>{data.quarantined ? "Quarantined" : "Not quarantined"}</strong>
          {data.effect && <span className="tag" data-effect={data.effect}>{effects[data.effect][0]}</span>}</p>
        <p className="panel-meaning">{data.effect ? effects[data.effect][1] : "Failures of this test count as usual."}</p>
        {problem && <p className="problem" role="alert">{problem}</p>}
        {controls.operator ? <Decide key={`${data.revision} ${controls.operator.name}`} {...target} state={data} onProblem={setProblem} disabled={unconfirmed || !target.confirmed} reload={refresh} />
          : <Unlock controls={controls} repositoryId={repositoryId} purpose={data.quarantined ? "To release this test, with a management token." : "To quarantine this test, with a management token."} />}
        <History events={data.history} />
      </>}
    </section>
  );
}

function Decide({ repositoryId, branch, testId, scopeId, standing, controls, state, onProblem, disabled, refresh, reload }: Target & { state: QuarantineResponse; onProblem: (problem: string | null) => void; disabled: boolean; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [short, setShort] = useState(false);
  const reason = useRef<HTMLTextAreaElement>(null), id = useId();
  const { quarantined, revision } = state, { evidenceRevision } = standing;
  if (!quarantined && evidenceRevision === null) return <p className="quiet">It can be quarantined only while its current label is flaky.</p>;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = reason.current!.value.trim();
    onProblem(null);
    setShort(text.length < 10);
    if (text.length < 10) return;
    setBusy(true);
    try {
      await controls.operator!.send(decisionAddress(repositoryId, testId, "quarantine"), { branch, scope: scopeId, reason: text, revision,
        ...(quarantined ? { action: "release" } : { action: "quarantine", evidenceRevision }) }, quarantineResponseSchema,
      data => data.testId === testId && data.scopeId === scopeId && data.branch === branch && data.repositoryId === repositoryId);
      // Stays busy: the new state replaces this form.
    } catch (failure) {
      const code = failure instanceof ManageFailure ? failure.code : "INCOMPATIBLE";
      onProblem(manageFailures[code]);
      if (code === "UNAUTHORIZED") controls.onOperator(null);
      setBusy(false);
      refresh(); // The page may have been out of date.
    }
    reload();
  }
  return (
    <form className="control" onSubmit={event => void submit(event)}>
      <label htmlFor={id}>{quarantined ? "Reason for the release" : "Reason for the quarantine"}</label>
      <textarea id={id} ref={reason} rows={2} maxLength={500} aria-invalid={short} aria-describedby={`${id}-help ${id}-problem`} />
      <p id={id + "-problem"} className="problem" role="alert">{short && "Give a reason of at least 10 characters, for whoever finds this later."}</p>
      <div className="actions"><button type="submit" className="primary" disabled={busy || disabled}>{busy ? "Recording…" : quarantined ? "Release from quarantine" : "Quarantine this test"}</button></div>
      <p id={id + "-help"} className="quiet">{quarantined ? "Its failures count as usual again." : "Applies to this branch, workflow and job only. The test keeps running, and nothing about its evidence or score changes."} Recorded for good as {controls.operator!.name}, and visible to everyone who can read this repository.</p>
    </form>
  );
}

function History({ events }: { events: QuarantineEvent[] }) {
  if (!events.length) return null;
  return (
    <div className="history">
      <h3>Decision history</h3>
      <ol>
        {events.map(({ revision, action, at, operator, credential, reason, evidence }) => (
          <li key={revision} data-action={action}>
            <p><strong>{action === "quarantine" ? "Quarantined" : "Released"}</strong> by <span title={`Token ${credential}`}>{operator}</span> <time dateTime={at}>{dateTime(at)}</time></p>
            <p className="prose">{reason}</p>
            {evidence && <p className="quiet">Based on score {score(evidence.score)} (model version {evidence.modelVersion}), {evidence.environments.map(item =>
              `${environmentName(item.variant)}: ${number(item.eligible - item.passes)} failed, ${number(item.passes)} passed, ${plural(item.contradictoryCommits, "contradictory commit")}`).join("; ")}</p>}
          </li>
        ))}
      </ol>
    </div>
  );
}
