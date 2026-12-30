import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ManageFailure, unlock, type Operator } from "./api-client";
import { manageFailures } from "./wording";

/** Who may act in this tab, if anybody. */
export interface Controls {
  apiUrl: string;
  operator: Operator | null;
  onOperator: (operator: Operator | null) => void;
  /** In the demo there is nothing to unlock, and no place to type a real token into. */
  demo?: boolean;
}

/** Asks for a management token. A read token never unlocks anything. */
export function Unlock({ controls: { apiUrl, onOperator, demo }, repositoryId, purpose }: { controls: Controls; repositoryId: string; purpose: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null), request = useRef<AbortController>(null), id = useId();
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const token = input.current!.value.trim();
    if (!/^hsm_[A-Za-z0-9_-]{43}$/.test(token)) { setProblem("A management token starts with hsm_ and is 47 characters long. Read and upload tokens do not work here."); return; }
    const controller = request.current = new AbortController();
    setBusy(true);
    setProblem(null);
    try {
      const operator = await unlock(apiUrl, token, repositoryId, controller.signal);
      if (!controller.signal.aborted) onOperator(operator);
    } catch (error) {
      if (controller.signal.aborted) return;
      const code = error instanceof ManageFailure ? error.code : "INCOMPATIBLE";
      setProblem(code === "UNAUTHORIZED" ? "The server does not accept this token. It may be mistyped or revoked." :
        code === "INCOMPATIBLE" ? "This token belongs to another repository." : code === "NO_ANSWER" ? "The server could not be reached." : manageFailures[code]);
      setBusy(false);
    }
  }

  if (demo) return <p className="unlock quiet">Controls are switched off in the demo.</p>;
  if (!open) return <p className="unlock"><button type="button" onClick={() => setOpen(true)}>Unlock controls</button><span className="quiet">{purpose}</span></p>;
  return (
    <form className="control" onSubmit={event => void submit(event)} noValidate>
      <label htmlFor={id}>Management token</label>
      {/* Not controlled, so the token stays out of component state. */}
      <input id={id} ref={input} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="hsm_…" aria-invalid={problem !== null} aria-describedby={id + "-problem"} autoFocus />
      <p id={id + "-problem"} className="problem" role="alert">{problem}</p>
      <div className="actions"><button type="submit" className="primary" disabled={busy}>{busy ? "Checking…" : "Unlock"}</button>
        <button type="button" onClick={() => setOpen(false)}>Cancel</button></div>
      <p className="quiet">An administrator issues it to one person, whose name is recorded with every decision. It stays in this tab's memory until you lock the controls or reload.</p>
    </form>
  );
}
