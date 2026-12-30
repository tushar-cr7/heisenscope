import { useSyncExternalStore } from "react";
import { classificationSchema, statusSchema, testIdSchema } from "@heisenscope/shared/dashboard";
import type { z } from "zod";

/** What the address names. Never a credential. */
export interface Route {
  repo?: string;
  branch?: string;
  status?: z.infer<typeof statusSchema>;
  classification?: z.infer<typeof classificationSchema>;
  after?: string;
  test?: string;
  /** A link that mentions a scope gets that one or none, never another. "invalid" if it does not name
   * exactly one: absent from the address is the only way to ask for the default. */
  scope?: string;
  /** Page of the list of workflows and jobs on a test. */
  scopesAfter?: string;
}

export function parseRoute(hash: string): Route {
  const query = new URLSearchParams(hash.replace(/^#\/?\??/, ""));
  const text = (name: string) => query.get(name) || undefined;
  const checked = <T>(schema: z.ZodType<T>, name: string) => schema.safeParse(query.get(name)).data;
  const scopes = query.getAll("scope");
  const route = {
    repo: /^[1-9][0-9]{0,19}$/.exec(query.get("repo") ?? "")?.[0], branch: text("branch"),
    status: checked(statusSchema, "status"), classification: checked(classificationSchema, "label"), after: text("after"),
    test: checked(testIdSchema, "test"), scope: scopes.length ? (scopes.length === 1 && scopes[0]) || "invalid" : undefined, scopesAfter: text("scopesAfter"),
  };
  return Object.fromEntries(Object.entries(route).filter(([, value]) => value !== undefined)) as Route;
}

export function href({ classification, ...rest }: Route): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...rest, label: classification })) if (value) query.set(name, value);
  return `#/?${query}`;
}

export function navigate(route: Route) { window.location.hash = href(route).slice(1); }

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}
export function useHash() { return useSyncExternalStore(subscribe, () => window.location.hash); }
