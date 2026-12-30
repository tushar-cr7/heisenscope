import { useEffect, useRef, useState } from "react";
import { testQuerySchema, type BranchesResponse, type Repository } from "@heisenscope/shared/dashboard";
import type { Operator, Reader } from "./api-client";
import { Connect } from "./Connect";
import { Branch } from "./Branch";
import { TestDetail } from "./TestDetail";
import { Failure, Loading, Logo } from "./parts";
import { branches as branchesResource, branchesAddress } from "./resources";
import { href, navigate, parseRoute, useHash, type Route } from "./route";
import { useResource } from "./use-resource";
import { dateTime, number } from "./wording";

export interface Connection extends Repository {
  reader: Reader;
  /** Only after a management token was entered. */
  operator?: Operator;
}

const defaultBranch = ({ branches }: BranchesResponse) =>
  (branches.find(branch => branch.name === "main") ?? branches.find(branch => branch.name === "master") ?? branches[0])?.name;

/** A recording of synthetic data, in place of a server. */
export interface Demo { connection: Connection; recordedAt: string }

/** Credentials are held in memory, inside each connection's reader. Reloading the page forgets them.
 * The demo is another page load with its own reader, so it never holds a credential. */
export function App({ apiUrl, demo }: { apiUrl: string; demo?: Demo }) {
  const [connections, setConnections] = useState<Connection[]>(demo ? [demo.connection] : []);
  const [connecting, setConnecting] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);
  const route = parseRoute(useHash());
  // A demo link may name any repository. It only ever shows the recorded one.
  const connection = route.repo && !demo ? connections.find(item => item.repositoryId === route.repo) : connections[0];

  function disconnect(repositoryId: string) {
    setConnections(previous => previous.filter(item => item.repositoryId !== repositoryId));
  }
  function connected(added: Connection[]) {
    setConnections(previous => [...previous.filter(item => !added.some(({ repositoryId }) => repositoryId === item.repositoryId)), ...added]);
    setConnecting(false);
    setRejected(null);
    // A link opened before connecting is honoured if the token covers its repository.
    if (!added.some(item => item.repositoryId === route.repo)) navigate({ repo: added[0]!.repositoryId });
  }

  function setOperator(repositoryId: string, operator: Operator | null) {
    setConnections(previous => previous.map((item) => {
      if (item.repositoryId !== repositoryId) return item;
      const next = { ...item };
      delete next.operator;
      return operator ? { ...next, operator } : next;
    }));
  }

  if (!connection || connecting) {
    return (
      <Connect apiUrl={apiUrl} onConnected={connected}
        onRejected={({ repositoryId, owner, name }) => { disconnect(repositoryId); setRejected(`${owner}/${name}`); }}
        {...(connections.length > 0 && { onCancel: () => { setConnecting(false); if (!connection) navigate({ repo: connections[0]!.repositoryId }); } })}
        note={rejected ? `The read token for ${rejected} is no longer accepted. Enter a new one to continue.` :
          route.repo && !connection ? `This link needs a read token for repository ${route.repo}.` : null} />
    );
  }
  return (
    <Workspace connection={connection} connections={connections} route={route} apiUrl={apiUrl} demo={demo}
      onOperator={operator => setOperator(connection.repositoryId, operator)}
      onAdd={() => setConnecting(true)} onDisconnect={() => { disconnect(connection.repositoryId); navigate({}); }} />
  );
}

interface WorkspaceProps { connection: Connection; connections: Connection[]; route: Route; apiUrl: string; demo: Demo | undefined; onOperator: (operator: Operator | null) => void; onAdd: () => void; onDisconnect: () => void }

function Workspace({ connection, connections, route, apiUrl, demo, onOperator, onAdd, onDisconnect }: WorkspaceProps) {
  const { reader, operator, repositoryId, owner, name } = connection;
  const list = useResource(reader, branchesAddress(repositoryId), branchesResource);
  const branch = route.branch ?? (list.data ? defaultBranch(list.data) : undefined);
  const here: Route = { ...route, repo: repositoryId, ...(branch && { branch }) };
  const known = list.data?.branches.map(item => item.name) ?? [];

  // The control that led here is gone, so move the focus to the new content.
  const main = useRef<HTMLElement>(null), view = route.test ?? "";
  useEffect(() => {
    main.current?.focus();
    window.scrollTo(0, 0);
  }, [view]);
  useEffect(() => { document.title = `${demo ? "Demo · " : ""}${owner}/${name}${branch ? ` · ${branch}` : ""} · Heisenscope`; }, [demo, owner, name, branch]);

  return (
    <>
      <a className="skip" href="#content" onClick={event => { event.preventDefault(); main.current?.focus(); }}>Skip to content</a>
      <header className="topbar">
        <a className="brand" href={href({ repo: repositoryId, ...(branch && { branch }) })}><Logo />Heisenscope</a>
        <label className="picker"><span>Repository</span>
          <select value={repositoryId} onChange={event => navigate({ repo: event.target.value })}>
            {connections.map(item => <option key={item.repositoryId} value={item.repositoryId}>{item.owner}/{item.name}</option>)}
          </select>
        </label>
        <label className="picker"><span>Branch</span>
          <select value={branch ?? ""} disabled={!branch} onChange={event => navigate({ repo: repositoryId, branch: event.target.value })}>
            {!branch && <option value="">{list.data ? "No branches" : "Loading…"}</option>}
            {branch && !known.includes(branch) && <option value={branch}>{branch}</option>}
            {known.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <div className="topbar-end">
          {operator && <span className="operator">Controls unlocked for {operator.name} <button type="button" className="plain" onClick={() => onOperator(null)}>Lock</button></span>}
          {demo ? <a href={window.location.pathname}>Exit demo</a> : <>
            <button type="button" className="plain" onClick={onAdd}>Add repository</button>
            <button type="button" className="plain" onClick={onDisconnect}>Disconnect</button>
          </>}
        </div>
      </header>
      {demo && <p className="demo-banner" role="note"><strong>Demo with synthetic data.</strong> Invented test reports, scored by the real model and recorded on {dateTime(demo.recordedAt)}. Nothing here comes from a real repository, and nothing can be changed.</p>}
      {list.data?.truncated && <BranchEntry listed={list.data.branches.length} onOpen={name => navigate({ repo: repositoryId, branch: name })} />}
      <main id="content" ref={main} tabIndex={-1}>
        {!branch ? (
          list.error ? <Failure error={list.error} retry={list.refresh} /> :
          !list.data ? <Loading what="branches" /> :
          <div className="notice"><p><strong>No reports yet.</strong></p>
            <p className="quiet">{owner}/{name} has not uploaded a test report in the last 90 days. Add the Heisenscope upload step to its workflow to begin.</p></div>
        ) : route.test ? <TestDetail reader={reader} repositoryId={repositoryId} branch={branch} testId={route.test} route={here}
          controls={{ apiUrl, operator: operator ?? null, onOperator, demo: demo !== undefined }} />
          : <Branch reader={reader} repositoryId={repositoryId} branch={branch} route={here} />}
      </main>
    </>
  );
}

/** For a branch too old to be in the list. It is read like any other, within the same repository. */
function BranchEntry({ listed, onOpen }: { listed: number; onOpen: (name: string) => void }) {
  const [name, setName] = useState("");
  const [invalid, setInvalid] = useState(false);
  return (
    <form className="branch-entry" onSubmit={event => {
      event.preventDefault();
      const branch = testQuerySchema.shape.branch.safeParse(name.trim());
      setInvalid(!branch.success);
      if (branch.success) { onOpen(branch.data); setName(""); }
    }}>
      <p>Only the {number(listed)} most recently uploaded branches are listed.</p>
      <label><span>Branch name</span>
        <input value={name} maxLength={256} spellCheck={false} autoComplete="off" aria-invalid={invalid || undefined}
          onChange={event => { setName(event.target.value); setInvalid(false); }} /></label>
      <button type="submit">Open branch</button>
      {invalid && <p className="problem" role="alert">Enter a branch name of at most 256 characters.</p>}
    </form>
  );
}
