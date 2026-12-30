import {
  branchesResponseSchema, historyResponseSchema, repositoriesResponseSchema, testResponseSchema, testsResponseSchema,
  type BranchesResponse, type HistoryResponse, type RepositoriesResponse, type TestResponse, type TestsResponse,
} from "@heisenscope/shared/dashboard";
import { diagnosisResponseSchema, type DiagnosisResponse } from "@heisenscope/shared/diagnosis";
import { quarantineResponseSchema, quarantinesResponseSchema, type QuarantineResponse, type QuarantinesResponse } from "@heisenscope/shared/quarantine";
import type { Resource } from "./api-client";
import type { Route } from "./route";

// Waiting reports are usually scored within seconds. Otherwise little changes between CI runs.
const PENDING_MS = 5_000, SETTLED_MS = 15_000, BRANCHES_MS = 60_000;
const interval = ({ pendingUploads }: { pendingUploads: number }) => pendingUploads > 0 ? PENDING_MS : SETTLED_MS;

export const repositories: Resource<RepositoriesResponse> = {
  schema: repositoriesResponseSchema, matches: data => data.repositories.length > 0, interval: () => Infinity,
};
export const branches: Resource<BranchesResponse> = {
  schema: branchesResponseSchema, matches: (data, { repositoryId }) => data.repositoryId === repositoryId, interval: () => BRANCHES_MS,
};
export const tests: Resource<TestsResponse> = {
  schema: testsResponseSchema, interval: data => interval(data.summary),
  matches: (data, { repositoryId, query }) => data.repositoryId === repositoryId && data.branch === query.get("branch"),
};
export const test: Resource<TestResponse> = {
  schema: testResponseSchema, interval,
  matches: (data, { repositoryId, path, query }) => data.repositoryId === repositoryId && data.branch === query.get("branch") && path.endsWith(`/${data.testId}`) &&
    (!query.has("scope") || data.standing === null || data.standing.scopeId === query.get("scope")),
};
export const history: Resource<HistoryResponse> = {
  schema: historyResponseSchema, interval: ({ pendingUploads }) => pendingUploads > 0 ? PENDING_MS : BRANCHES_MS,
  matches: (data, { repositoryId, path, query }) => data.repositoryId === repositoryId && data.branch === query.get("branch") && path.includes(`/tests/${data.testId}/`) &&
    data.scopeId === query.get("scope") && data.environmentId === query.get("environment"),
};
interface Target { repositoryId: string; branch: string; testId: string; scopeId: string }
const matchesTarget = (data: Target, { repositoryId, path, query }: Parameters<Resource<Target>["matches"]>[1]) =>
  data.repositoryId === repositoryId && data.branch === query.get("branch") && path.includes(`/tests/${data.testId}/`) && data.scopeId === query.get("scope");
export const quarantine: Resource<QuarantineResponse> = {
  schema: quarantineResponseSchema, matches: matchesTarget, interval: ({ effect }) => effect === "pending" ? PENDING_MS : SETTLED_MS,
};
export const diagnosis: Resource<DiagnosisResponse> = { schema: diagnosisResponseSchema, matches: matchesTarget, interval: () => BRANCHES_MS };
export const quarantines: Resource<QuarantinesResponse> = {
  schema: quarantinesResponseSchema, interval: ({ items }) => items.some(item => item.effect === "pending") ? PENDING_MS : SETTLED_MS,
  matches: (data, { repositoryId, query }) => data.repositoryId === repositoryId && data.branch === query.get("branch"),
};

const repository = (id: string) => `/v1/repositories/${encodeURIComponent(id)}`;
export const branchesAddress = (repositoryId: string) => `${repository(repositoryId)}/branches`;
export function testsAddress(repositoryId: string, branch: string, { status, classification, after }: Route) {
  const query = new URLSearchParams({ branch, ...(status && { status }), ...(classification && { classification }), ...(after && { after }) });
  return `${repository(repositoryId)}/tests?${query}`;
}
export function testAddress(repositoryId: string, branch: string, testId: string, scope?: string, after?: string) {
  const query = new URLSearchParams({ branch, ...(scope && { scope }), ...(after && { after }) });
  return `${repository(repositoryId)}/tests/${testId}?${query}`;
}
export const historyAddress = (repositoryId: string, branch: string, testId: string, scope: string, environment: string) =>
  `${repository(repositoryId)}/tests/${testId}/history?${new URLSearchParams({ branch, scope, environment })}`;
export const quarantinesAddress = (repositoryId: string, branch: string) => `${repository(repositoryId)}/quarantines?${new URLSearchParams({ branch })}`;
/** Without parameters, where an operator's request goes. */
export const decisionAddress = (repositoryId: string, testId: string, kind: "quarantine" | "diagnosis") => `${repository(repositoryId)}/tests/${testId}/${kind}`;
export const panelAddress = (repositoryId: string, branch: string, testId: string, scope: string, kind: "quarantine" | "diagnosis") =>
  `${decisionAddress(repositoryId, testId, kind)}?${new URLSearchParams({ branch, scope })}`;
