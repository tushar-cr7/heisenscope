import type { TestResponse, TestsResponse } from "@heisenscope/shared/dashboard";
import { ApiError, type Reader, type Resource } from "../api-client";
import type { Connection } from "../App";
import recording from "./recording.json";

/** Answers the dashboard from a recording of the real API over invented test reports
 * (apps/api/test/record-demo.ts). There is no token, no address and no request: the demo cannot reach
 * a server, so it cannot show anything that is not in the file. */
const answers = recording.answers as Record<string, unknown>;

/** The order of parameters carries no meaning. */
const key = (path: string, query: URLSearchParams) => {
  const sorted = new URLSearchParams(query);
  sorted.sort();
  return `${path}?${sorted}`;
};
const recorded = new Map(Object.entries(answers).map(([address, answer]) => {
  const [path = "", query] = address.split("?");
  return [key(path, new URLSearchParams(query)), answer];
}));

function answer(path: string, query: URLSearchParams): unknown {
  const asked = new URLSearchParams(query);
  // The recording holds each list whole. Filter it as the server would: the totals stay those of the branch.
  if (path.endsWith("/tests")) {
    asked.delete("status");
    asked.delete("classification");
    const list = recorded.get(key(path, asked)) as TestsResponse | undefined;
    const status = query.get("status"), label = query.get("classification");
    return list && { ...list, items: list.items.filter(item => (!status || item.status === status) && (!label || (item.status === "current" && item.classification === label))) };
  }
  const found = recorded.get(key(path, asked));
  if (found || !asked.has("scope") || !/\/tests\/[a-f0-9]{32}$/.test(path)) return found;
  // A workflow and job that the recording does not have gets no other one in its place.
  asked.delete("scope");
  const test = recorded.get(key(path, asked)) as TestResponse | undefined;
  return test && { ...test, standing: null };
}

export const demoReader: Reader = {
  repositoryId: recording.repository.repositoryId,
  async read<T>(address: string, resource: Resource<T>): Promise<T> {
    const [path = "", search] = address.split("?");
    const query = new URLSearchParams(search);
    const found = answer(path, query);
    if (found === undefined) throw new ApiError("not_found");
    // Checked like an answer from a server, so a stale recording cannot put anything odd on the screen.
    const body = resource.schema.safeParse(found);
    if (!body.success || !resource.matches(body.data, { path, query, repositoryId: recording.repository.repositoryId })) throw new ApiError("incompatible");
    return body.data;
  },
};

export const demoConnection: Connection = { ...recording.repository, reader: demoReader };
export const recordedAt = recording.recordedAt;
