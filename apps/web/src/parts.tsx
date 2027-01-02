import { Fragment, useEffect, useState, type ReactNode } from "react";
import type { Environment, Standing } from "@heisenscope/shared/dashboard";
import type { ApiError } from "./api-client";
import { labels, statuses } from "./wording";

export type Mark = Environment["classification"] | Exclude<Standing["status"], "current"> | "suspected";

// Shapes differ as well as colours, so a label never depends on colour alone.
const shapes: Record<Mark, ReactNode> = {
  broken: <path d="M3.5 3.5l5 5m0-5l-5 5" />,
  flaky: <path d="M1.5 6h2l1.5-3.5 2 7L8.5 6h2" />,
  suspected: <path d="M1.5 6h2l1.5-3.5 2 7L8.5 6h2" strokeDasharray="1.6 1.4" />,
  stable: <path d="M2.5 6.5l2.3 2.3L9.5 3.7" />,
  unknown: <path d="M4 4.3a2 2 0 1 1 2.9 1.8c-.6.3-.9.7-.9 1.3M6 9.7v.1" />,
  pending: <><circle cx="6" cy="6" r="4.25" /><path d="M6 3.6V6l1.6 1" /></>,
  incomplete: <><circle cx="6" cy="6" r="4.25" /><path d="M6 1.75a4.25 4.25 0 0 1 0 8.5z" fill="currentColor" /></>,
  historical: <><path d="M2 6a4 4 0 1 0 1.3-3M2 1.5V4h2.5" /><path d="M6 4v2.2l1.3.8" /></>,
  unavailable: <path d="M3 6h6" />,
};

export function Glyph({ mark }: { mark: Mark }) {
  return <svg className="glyph" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{shapes[mark]}</svg>;
}

/** `past` marks a label that is history or describes one environment only. It is drawn without colour. */
export function Badge({ mark, past = false, children }: { mark: Mark; past?: boolean; children: ReactNode }) {
  return <span className="badge" data-mark={past ? "past" : mark}><Glyph mark={mark} />{children}</span>;
}

/** The answer for one standing. A label appears only if the server says it is current. */
export function Verdict({ standing }: { standing: Pick<Standing, "status" | "classification" | "reason"> }) {
  if (standing.status !== "current") return <Badge mark={standing.status}>{statuses[standing.status]}</Badge>;
  if (standing.classification === "unknown" && standing.reason === "SUSPECTED_FLAKY") return <Badge mark="suspected">Unknown, suspected flaky</Badge>;
  return <Badge mark={standing.classification}>{labels[standing.classification]}</Badge>;
}

/** A path that breaks after a slash and not in the middle of a name. */
export function Path({ children }: { children: string }) {
  return <span className="mono">{children.split(/(?<=\/)/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)}</span>;
}

/** Something to say in place of results. */
export function Notice({ mark, title, children }: { mark: Mark; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="notice">
      <span className="notice-mark"><Glyph mark={mark} /></span>
      <p><strong>{title}</strong></p>
      {children}
    </div>
  );
}

const scan = "M1 4H12V16H23V4H34V16H47";

/** `rows` holds the place of a list, so that the page does not jump when it arrives. */
export function Loading({ what, rows = 0 }: { what: string; rows?: number }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 4_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <>
      <div className="notice loading" role="status">
        <p><svg className="scan" viewBox="0 0 48 20" aria-hidden="true"><path d={scan} pathLength="100" /><path d={scan} pathLength="100" /></svg>Loading {what}…</p>
        {slow && <p className="quiet">Waking the server. After a quiet period this can take up to a minute.</p>}
      </div>
      {rows > 0 && <div className="ghost" aria-hidden="true">{Array.from({ length: rows }, (_, i) => <span key={i} />)}</div>}
    </>
  );
}

const failures: Record<ApiError["kind"], string> = {
  unauthorized: "This read token is no longer accepted.",
  not_found: "This does not exist, or the read token does not cover it.",
  invalid: "The address contains something the server does not accept.",
  rate_limited: "Too many requests for this repository.",
  unavailable: "The server could not be reached or is temporarily unavailable.",
  incompatible: "The server sent an answer this dashboard cannot use safely. Reload the page to get the latest version.",
};
export const explain = (error: ApiError) => failures[error.kind];

export function Failure({ error, retry, children }: { error: ApiError; retry: () => void; children?: ReactNode }) {
  return (
    <div className="notice" role="alert" data-kind="failure">
      <span className="notice-mark"><Glyph mark="broken" /></span>
      <p><strong>{explain(error)}</strong></p>
      {error.retryable && <p className="quiet">Trying again automatically.</p>}
      <div className="actions"><button type="button" onClick={retry}>Try again</button>{children}</div>
    </div>
  );
}

/** Shown above results that could not be confirmed. */
export function Unconfirmed({ error, time, retry }: { error: ApiError | null; time: string; retry: () => void }) {
  return (
    <div className="banner" role="status">
      <p>{error ? <><strong>Could not refresh.</strong> {explain(error)}</> : <strong>Checking for newer results.</strong>} These results were read at {time} and may no longer be current.</p>
      <button type="button" onClick={retry}>Refresh now</button>
    </div>
  );
}

/** An H whose bar is a flip: one test, two outcomes. */
export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 3.5v17M19 3.5v17" stroke="currentColor" /><path d="M5 8.5h7v7h7" />
    </svg>
  );
}
