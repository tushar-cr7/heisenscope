import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Repository } from "@heisenscope/shared/dashboard";
import { ApiError, Reader } from "./api-client";
import type { Connection } from "./App";
import { explain, Logo } from "./parts";
import { Onboarding } from "./Onboarding";
import { repositories } from "./resources";

interface Props {
  apiUrl: string;
  note: string | null;
  onConnected: (connections: Connection[]) => void;
  onRejected: (repository: Repository) => void;
  onCancel?: () => void;
}

export function Connect({ apiUrl, note, onConnected, onRejected, onCancel }: Props) {
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null), request = useRef<AbortController>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const token = input.current!.value.trim();
    if (/^hsc_/.test(token)) { setProblem("That is an upload token. The dashboard needs a read token, which starts with hsr_."); return; }
    if (!/^hsr_[A-Za-z0-9_-]{43}$/.test(token)) { setProblem("A read token starts with hsr_ and is 47 characters long."); return; }
    const controller = request.current = new AbortController();
    setBusy(true);
    setProblem(null);
    try {
      const answer = await new Reader(apiUrl, token).read("/v1/repositories", repositories, controller.signal);
      if (controller.signal.aborted) return;
      onConnected(answer.repositories.map(repository => ({
        ...repository, reader: new Reader(apiUrl, token, repository.repositoryId, () => onRejected(repository)),
      })));
    } catch (error) {
      if (controller.signal.aborted) return;
      setProblem(error instanceof ApiError && error.kind === "unauthorized" ? "The server does not accept this read token. It may be mistyped or revoked." :
        explain(error instanceof ApiError ? error : new ApiError("unavailable")));
      setBusy(false);
    }
  }

  return (
    <main className="connect">
      <p className="brand"><Logo />Heisenscope</p>
      <h1>Connect a repository</h1>
      {note && <p className="connect-note" role="status">{note}</p>}
      <form onSubmit={event => void submit(event)} noValidate>
        <label htmlFor="token">Read token</label>
        {/* Not controlled: the value stays out of component state and is discarded with the form. */}
        <input id="token" ref={input} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="hsr_…"
          aria-invalid={problem !== null} aria-describedby="token-help token-problem" autoFocus />
        <p id="token-problem" className="problem" role="alert">{problem}</p>
        <div className="actions">
          <button type="submit" className="primary" disabled={busy}>{busy ? "Connecting…" : "Connect"}</button>
          {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
        </div>
      </form>
      <p id="token-help" className="quiet">An administrator issues read tokens. Each one covers one repository and cannot upload or change anything. It stays in this tab's memory, so you enter it again after a reload.</p>
      {!onCancel && <section className="connect-more" aria-labelledby="demo-title">
        <h2 id="demo-title">No token?</h2>
        <p><a className="button" href="?demo">Explore the demo</a></p>
        <p className="quiet">Synthetic data. No account, token or running server needed.</p>
      </section>}
      <Onboarding />
    </main>
  );
}
