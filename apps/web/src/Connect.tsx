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
      <div className="connect-form">
        <h1>Connect a repository</h1>
        <p className="connect-lead">See which Jest and Vitest tests are flaky on GitHub Actions, and the evidence for it.</p>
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
      </div>
      <div className="connect-more">
        {!onCancel && <section className="connect-demo" aria-labelledby="demo-title">
          <div>
            <h2 id="demo-title">No token?</h2>
            <p>Look around with synthetic data. No account, token or running server needed.</p>
          </div>
          <a className="button" href="?demo">Explore the demo</a>
        </section>}
        <Flip />
        <Onboarding />
      </div>
    </main>
  );
}

/** What the word means here. A drawing of the definition, not of anybody's results. */
function Flip() {
  return (
    <figure className="flip">
      <svg viewBox="0 0 480 132" aria-hidden="true">
        <path className="flip-rail" d="M64 36H468M64 84H468" />
        <path className="flip-gap" d="M300 16V104" />
        <path className="flip-line" d="M96 36H148M148 84H200M200 36H252M348 84H400" />
        <path className="flip-turn" d="M148 36V84M200 84V36" />
        {[[96, 36], [174, 84], [252, 36], [348, 84], [400, 84]].map(([x, y]) => <circle key={x} cx={x} cy={y} r="4.5" data-failed={y === 84 || undefined} />)}
        <text x="0" y="40">passed</text><text x="0" y="88">failed</text>
        <text x="174" y="124" textAnchor="middle">one commit, two flips</text><text x="384" y="124" textAnchor="middle">next commit, no flip</text>
      </svg>
      <figcaption>A flaky test passes and fails on the same commit. Once is a suspicion, and the label needs more. Between two commits the code changed, so a different outcome there proves nothing.</figcaption>
    </figure>
  );
}
