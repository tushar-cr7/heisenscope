import { useState } from "react";
import { testQuerySchema, type BranchesResponse } from "@heisenscope/shared/dashboard";
import { href, navigate } from "./route";
import { dateTime, number } from "./wording";

/** Shown before the rest is asked for, so that Tab does not lead through hundreds of links. */
const SHOWN = 10;

/** Every listed branch with its last upload, newest first. If the server left older ones out, any
 * other is opened by its exact name and read like the rest, within the same repository. */
export function BranchNav({ repositoryId, list: { branches, truncated }, current }: { repositoryId: string; list: BranchesResponse; current: string | undefined }) {
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [all, setAll] = useState(false);
  const sought = text.trim().toLowerCase();
  const found = sought ? branches.filter(branch => branch.name.toLowerCase().includes(sought)) : branches;
  const shown = all ? found : found.filter((branch, i) => i < SHOWN || branch.name === current);
  if (!branches.length) return null;

  return (
    <nav className="branches" aria-label="Branches">
      <h2>Branches <span>{number(branches.length)}{truncated && "+"}</span></h2>
      {(truncated || branches.length > SHOWN) && (
        <form data-truncated={truncated || undefined} onSubmit={event => {
          event.preventDefault();
          // Of a complete list only what is on it can be opened, and only if the text leaves one choice.
          const name = truncated ? text.trim() : found.length === 1 ? found[0]!.name : null;
          if (name === null) return;
          const branch = testQuerySchema.shape.branch.safeParse(name);
          setInvalid(!branch.success);
          if (branch.success) { navigate({ repo: repositoryId, branch: branch.data }); setText(""); }
        }}>
          {truncated && <p>Only the {number(branches.length)} most recently uploaded branches are listed. Open any other by name.</p>}
          <label><span>{truncated ? "Branch name" : "Find a branch"}</span>
            <input value={text} maxLength={256} spellCheck={false} autoComplete="off" autoCapitalize="none" aria-invalid={invalid || undefined}
              onChange={event => { setText(event.target.value); setInvalid(false); }} /></label>
          {truncated && <button type="submit">Open branch</button>}
          {invalid && <p className="problem" role="alert">Enter a branch name of at most 256 characters.</p>}
        </form>
      )}
      <ul>
        {shown.map(({ name, lastUploadAt }) => (
          <li key={name}>
            <a href={href({ repo: repositoryId, branch: name })} aria-current={name === current ? "page" : undefined}>
              <span className="branch-name">{name}</span><span className="branch-time">Last upload <time dateTime={lastUploadAt}>{dateTime(lastUploadAt)}</time></span>
            </a>
          </li>
        ))}
      </ul>
      {found.length === 0 && <p className="quiet">No listed branch matches.</p>}
      {found.length > shown.length && <button type="button" className="plain" onClick={() => setAll(true)}>Show all {number(found.length)}</button>}
    </nav>
  );
}
