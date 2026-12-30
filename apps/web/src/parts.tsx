import { useEffect, useState, type ReactNode } from "react";
import type { Environment, Standing } from "@heisenscope/shared/dashboard";
import type { ApiError } from "./api-client";
import { labels, percent, statuses } from "./wording";

type Mark = Environment["classification"] | Exclude<Standing["status"], "current"> | "suspected";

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

/** An interval and its central value on a fixed scale from 0 to 1. The numbers are printed next to it. */
export function Interval({ lower, upper, center, tone = "accent", description }: { lower: number; upper: number; center: number; tone?: "accent" | "past"; description: string }) {
  return (
    <span className="interval" data-tone={tone} role="img" aria-label={description} title={description}>
      <span className="interval-band" style={{ left: percentage(lower), width: percentage(Math.max(upper - lower, 0)) }} />
      <span className="interval-center" style={{ left: percentage(center) }} />
    </span>
  );
}
const percentage = (value: number) => `${value * 100}%`;
export const describeRate = ({ mean, lower, upper }: { mean: number; lower: number; upper: number }) =>
  `Estimate ${percent(mean)}, 95% credible interval ${percent(lower)} to ${percent(upper)}`;

export function Loading({ what }: { what: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 4_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="notice" role="status">
      <p><span className="spinner" aria-hidden="true" />Loading {what}…</p>
      {slow && <p className="quiet">Waking the server. After a quiet period this can take up to a minute.</p>}
    </div>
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
    <div className="notice" role="alert">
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

export function Logo() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="10" cy="10" r="8.2" /><path d="M4.5 10H7l1.8-4 2.6 8 1.6-4h2.5" />
    </svg>
  );
}
