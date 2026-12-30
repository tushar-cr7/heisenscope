import { z } from "zod";
import { githubIdSchema, repositorySchema } from "@heisenscope/shared/ingest";
import type { PublicRepository } from "../db/repos.js";

const publicRepoResponse = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  full_name: repositorySchema,
  private: z.literal(false),
  visibility: z.literal("public"),
});

export async function verifyPublicRepository(repositoryId: string, name?: string, fetcher = fetch): Promise<PublicRepository> {
  if (!githubIdSchema.safeParse(repositoryId).success || (name !== undefined && !repositorySchema.safeParse(name).success)) {
    throw new Error("Invalid repository identity.");
  }
  const path = name ? "repos/" + name : "repositories/" + repositoryId;
  const response = await fetcher("https://api.github.com/" + path, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Heisenscope-admin", "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Public repository verification failed.");
  const result = publicRepoResponse.safeParse(await response.json());
  if (!result.success || String(result.data.id) !== repositoryId ||
    (name && result.data.full_name.toLowerCase() !== name.toLowerCase())) throw new Error("Public repository verification failed.");
  const [owner, repo] = result.data.full_name.split("/");
  if (!owner || !repo) throw new Error("Public repository verification failed.");
  return { repositoryId, owner, name: repo, visibility: "public" };
}
