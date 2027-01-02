import { useEffect, useRef, useState } from "react";
import { diagnosisResponseSchema, STEPS, type DiagnosisResponse, type Hypothesis } from "@heisenscope/shared/diagnosis";
import { ManageFailure } from "./api-client";
import { Unlock } from "./Controls";
import { explain, Loading } from "./parts";
import { decisionAddress, diagnosis as diagnosisResource, panelAddress } from "./resources";
import type { Target } from "./TestDetail";
import { useResource } from "./use-resource";
import { causes, confidences, dateTime, manageFailures, number } from "./wording";

const states: Record<Exclude<DiagnosisResponse["state"], "ready">, string> = {
  insufficient: "The test looks flaky, but no recorded failure left a message. There is nothing to reason about yet.",
  not_applicable: "The current label is not flaky, so there is no flakiness to explain.",
  withheld: "The evidence is being updated, too old or missing. Hypotheses return with a current label.",
};
const without: Record<DiagnosisResponse["external"], string> = {
  unconfigured: "No language model is configured on this server.",
  not_cleared: "This repository is not cleared to send failure messages to a language model. An administrator can allow it.",
  content_withheld: "A failure message reads like instructions to a language model, so nothing is sent to one.",
  available: "No language model has been asked about these observations.",
};
const outcomes: Record<NonNullable<DiagnosisResponse["outcome"]>, string> = {
  analysed: "The language model has answered.", cached: "These observations had already been analysed.", not_sent: "Nothing was sent.",
  limit_reached: "Nothing was sent. The daily limit for language-model requests is used up.", outage: "No language model could answer just now. The fixed rules do not need one.",
};

/** What the failures say and what that might mean. Hypotheses only: nothing here feeds back into the label. */
export function DiagnosisPanel({ reader, repositoryId, branch, testId, scopeId, standing, controls, confirmed }: Target) {
  const { data, error, unconfirmed, refresh } = useResource(reader, panelAddress(repositoryId, branch, testId, scopeId, "diagnosis"), diagnosisResource);
  const [busy, setBusy] = useState(false);
  /** Belongs to the observations it was given for. */
  const [message, setMessage] = useState<{ about: string | null; text: string } | null>(null);
  const basis = `${standing.status} ${standing.classification} ${standing.evidenceRevision}`, last = useRef(basis);
  useEffect(() => {
    if (last.current === basis) return;
    last.current = basis;
    refresh();
  }, [basis, refresh]);

  async function analyse(inputRevision: string) {
    setBusy(true);
    try {
      const answer = await controls.operator!.send(decisionAddress(repositoryId, testId, "diagnosis"), { branch, scope: scopeId, inputRevision }, diagnosisResponseSchema,
        value => value.testId === testId && value.scopeId === scopeId && value.branch === branch && value.repositoryId === repositoryId);
      setMessage({ about: inputRevision, text: outcomes[answer.outcome ?? "not_sent"] });
    } catch (failure) {
      const code = failure instanceof ManageFailure ? failure.code : "INCOMPATIBLE";
      setMessage({ about: null, text: code === "EVIDENCE_CHANGED" ? "Nothing was sent. There are newer observations than the ones you saw." : code === "NO_ANSWER" ? "No answer arrived in time." : manageFailures[code] });
      if (code === "UNAUTHORIZED") controls.onOperator(null);
    }
    setBusy(false);
    refresh();
  }

  return (
    <section className="panel diagnosis fluid" aria-labelledby="diagnosis-title" data-unconfirmed={unconfirmed || undefined}>
      <p className="source">Hypotheses</p>
      <h2 id="diagnosis-title">Why it might be flaky</h2>
      {!data ? error ? <p role="alert">Hypotheses could not be read. {explain(error)} <button type="button" className="plain" onClick={refresh}>Try again</button></p> : <Loading what="hypotheses" /> :
        data.state !== "ready" ? <p>{states[data.state]}</p> : <>
          <p className="quiet">Suggestions for a person to check. They change neither the label, the score nor a quarantine.</p>
          <h3>What was observed</h3>
          <ul className="observations">
            {data.observations.map(item => (
              <li key={item.id}><span className="mono observation-id" aria-label={`Observation ${item.id}`}>{item.id}</span>
                {item.kind === "failure" ? <div><pre>{item.text}</pre><span className="quiet">Seen in {number(item.count)} of the recorded failures</span></div> : <p>{item.text}</p>}</li>
            ))}
          </ul>
          <div className="hypotheses">
            <div>
              <h3>From a language model <span className="tag">AI-generated</span></h3>
              <p className="quiet">Optional and experimental. Its accuracy has not been measured.</p>
              {data.model ? <>
                <Suggestion hypothesis={data.model.hypothesis} />
                <p className="quiet">{data.model.provider}, {data.model.model}, {dateTime(data.model.analysedAt)}. It can be wrong.</p>
              </> : <p>{controls.demo ? "The demo asks no language model." : without[data.external]}</p>}
              {!data.model && data.external === "available" && (controls.operator ? <>
                <div className="actions"><button type="button" disabled={busy || unconfirmed || !confirmed} onClick={() => void analyse(data.inputRevision!)}>{busy ? "Asking…" : "Ask the language model"}</button></div>
                <p className="quiet">Sends exactly the observations above to {data.providers.join(", or if that fails to ")}, and nothing else.</p>
              </> : <Unlock controls={controls} repositoryId={repositoryId} purpose="To ask one, with a management token." />)}
              <p role="status">{message && (message.about === null || message.about === data.inputRevision) && message.text}</p>
            </div>
            {/* The rules answer only where no model has given a usable answer. Otherwise they are folded away. */}
            {data.rules && (data.model?.valid ? <details><summary>Experimental fallback: fixed rules, no AI</summary><Fallback hypothesis={data.rules} /></details>
              : <div><h3>Experimental fallback: fixed rules <span className="tag">no AI</span></h3><Fallback hypothesis={data.rules} /></div>)}
          </div>
        </>}
    </section>
  );
}

function Fallback({ hypothesis }: { hypothesis: Hypothesis }) {
  return (
    <>
      <p className="quiet">Keyword matching. In testing it rarely found a cause in a failure message, and it can be wrong.</p>
      <Suggestion hypothesis={hypothesis} />
    </>
  );
}

function Suggestion({ hypothesis: { cause, confidence, evidence, explanation, steps } }: { hypothesis: Hypothesis }) {
  return (
    <>
      <p className="cause"><strong>{causes[cause]}</strong>{cause !== "unknown" && <span className="tag">{confidences[confidence]}, not a probability</span>}</p>
      <p className="prose">{explanation}</p>
      {evidence.length > 0 && <p className="quiet">Based on {evidence.join(", ")}</p>}
      {steps.length > 0 && <><h4>What to try</h4><ul className="steps">{steps.map(step => <li key={step}>{STEPS[step]}</li>)}</ul></>}
    </>
  );
}
