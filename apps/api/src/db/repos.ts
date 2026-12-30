import { ObjectId } from "mongodb";
import type { Binary, Collection } from "mongodb";
import type { AuthenticatedRepo, ManagedRepo, ReadableRepo, RepoDocument } from "./collections.js";
import { RETENTION_DAYS, DEFAULT_REPO_STORAGE_QUOTA_BYTES } from "./collections.js";
import { issueToken } from "../ingest/auth.js";

export interface PublicRepository {
  repositoryId: string;
  owner: string;
  name: string;
  visibility: "public";
}

type TokenList = "uploadTokens" | "readTokens" | "manageTokens";
const tokenKinds = {
  uploadTokens: { prefix: "hsc_", active: 2 },   // the old and the new one during a rotation
  readTokens: { prefix: "hsr_", active: 10 },    // one per person or display
  manageTokens: { prefix: "hsm_", active: 5 },   // one per operator, whose name goes into the history
} as const;

export class Repos {
  constructor(private readonly collection: Collection<RepoDocument>) {}

  async authenticate(hash: Binary): Promise<AuthenticatedRepo | null> {
    return this.collection.findOne<AuthenticatedRepo>(
      { visibility: "public", uploadTokens: { $elemMatch: { hash, revokedAt: { $exists: false } } } },
      { projection: { _id: 1, githubRepoId: 1, retentionDays: 1, storageQuotaBytes: 1 }, readConcern: { level: "majority" } },
    );
  }

  async authenticateReader(hash: Binary): Promise<ReadableRepo | null> {
    return this.collection.findOne<ReadableRepo>(
      { visibility: "public", readTokens: { $elemMatch: { hash, revokedAt: { $exists: false } } } },
      { projection: { _id: 1, githubRepoId: 1, owner: 1, name: 1 }, readConcern: { level: "majority" } },
    );
  }

  async authenticateManager(hash: Binary): Promise<ManagedRepo | null> {
    const repo = await this.collection.findOne(
      { visibility: "public", manageTokens: { $elemMatch: { hash, revokedAt: { $exists: false } } } },
      { projection: { _id: 1, githubRepoId: 1, "manageTokens.$": 1 }, readConcern: { level: "majority" } },
    );
    const token = repo?.manageTokens?.[0];
    return repo && token ? { _id: repo._id, githubRepoId: repo.githubRepoId, operator: { tokenId: token.id, name: token.operator } } : null;
  }

  async create(repository: PublicRepository, storageQuotaBytes = DEFAULT_REPO_STORAGE_QUOTA_BYTES) {
    const now = new Date();
    const token = issueToken(now);
    const repo: RepoDocument = {
      _id: new ObjectId(), githubRepoId: repository.repositoryId,
      owner: repository.owner, name: repository.name,
      ownerLower: repository.owner.toLowerCase(), nameLower: repository.name.toLowerCase(),
      visibility: repository.visibility, uploadTokens: [token.record], retentionDays: RETENTION_DAYS, storageQuotaBytes, createdAt: now,
    };
    await this.collection.insertOne(repo, { writeConcern: { w: "majority" } });
    return { token: token.plaintext, tokenId: token.record.id, repoId: repo._id };
  }

  async addToken(repository: PublicRepository, list: TokenList = "uploadTokens", operator?: string) {
    if ((list === "manageTokens") !== (operator !== undefined)) throw new Error("Exactly a management token names its operator.");
    const { prefix, active } = tokenKinds[list];
    const token = issueToken(new Date(), prefix);
    const { matchedCount } = await this.collection.updateOne({
      githubRepoId: repository.repositoryId,
      visibility: "public",
      $expr: { $lt: [{ $size: { $filter: {
        input: { $ifNull: ["$" + list, []] }, as: "token", cond: { $eq: [{ $type: "$$token.revokedAt" }, "missing"] },
      } } }, active] },
      [list + ".999"]: { $exists: false },
    }, {
      $push: { [list]: { ...token.record, ...(operator !== undefined && { operator }) } },
      $set: {
        owner: repository.owner, name: repository.name,
        ownerLower: repository.owner.toLowerCase(), nameLower: repository.name.toLowerCase(),
      },
    }, { writeConcern: { w: "majority" } });
    if (!matchedCount) return null;
    return { token: token.plaintext, tokenId: token.record.id };
  }

  async revoke(repositoryId: string, tokenId: string, list: TokenList = "uploadTokens"): Promise<boolean> {
    const result = await this.collection.updateOne({
      githubRepoId: repositoryId, [list]: { $elemMatch: { id: tokenId, revokedAt: { $exists: false } } },
    }, { $set: { [list + ".$.revokedAt"]: new Date() } }, { writeConcern: { w: "majority" } });
    return result.matchedCount === 1;
  }

  /** Allow failure excerpts of this repository to be sent to exactly these providers, or to none. */
  async setDisclosure(repositoryId: string, clearance: { providers: string[]; operator: string } | null): Promise<boolean> {
    const result = await this.collection.updateOne({ githubRepoId: repositoryId, visibility: "public" },
      clearance ? { $set: { disclosure: { ...clearance, grantedAt: new Date() } } } : { $unset: { disclosure: "" } }, { writeConcern: { w: "majority" } });
    return result.matchedCount === 1;
  }
}
