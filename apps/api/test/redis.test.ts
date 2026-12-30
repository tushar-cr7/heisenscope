import { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { inspectQueue } from "../src/queue/inspect.js";
import { fakeRedis, type Reply } from "./fake-redis.js";
import { assertDisposable, cutConnections, localRedisUrl, loseKeys, uniquePrefix } from "./redis.js";

let fake: Awaited<ReturnType<typeof fakeRedis>>, redis: Redis | undefined;
afterEach(async () => {
  redis?.disconnect();
  redis = undefined;
  await fake?.close();
});
const setup = (args: string[]) => ["HELLO", "CLIENT", "INFO"].includes(args[0]!.toUpperCase()) && args[1]?.toUpperCase() !== "KILL" && args[1]?.toUpperCase() !== "LIST";
const sent = () => fake.commands.filter(args => !setup(args)).map(args => args.join(" ").toLowerCase());
const upper = (args: string[]) => args.slice(0, 2).join(" ").toUpperCase();

describe("queue inspection", () => {
  const values = (args: string[]): Reply => {
    const [name, key, field] = args as [string, string, string?];
    if (name.toUpperCase() === "HGET") return key.endsWith(":meta") && field === "concurrency" ? "7" : null;
    const sizes: Record<string, number> = { "LLEN wait": 3, "LLEN active": 1, "ZCARD delayed": 2 };
    return sizes[`${name.toUpperCase()} ${key.split(":").at(-1) ?? ""}`] ?? new Error("ERR unexpected");
  };

  it("sends four reads and nothing else, for the given prefix only", async () => {
    fake = await fakeRedis(args => setup(args) ? "OK" : values(args));
    expect(await inspectQueue(fake.url, "staging")).toEqual({ wait: 3, active: 1, delayed: 2, globalConcurrency: 7 });
    expect(sent().sort()).toEqual(["hget staging:scoring:meta concurrency", "llen staging:scoring:active", "llen staging:scoring:wait", "zcard staging:scoring:delayed"]);
  });

  it("works for an account that may do nothing but read", async () => {
    // Redis lets every account say HELLO. The connection name, however, is refused.
    const allowed = new Set(["LLEN", "ZCARD", "HGET"]);
    fake = await fakeRedis(args => args[0]!.toUpperCase() === "HELLO" ? "OK" : allowed.has(args[0]!.toUpperCase()) ? values(args) : new Error(`NOPERM User reader has no permissions to run the '${args[0]!.toLowerCase()}' command`));
    expect(await inspectQueue(fake.url)).toMatchObject({ wait: 3, globalConcurrency: 7 });
  });

  it("reports a missing setting instead of restoring it", async () => {
    fake = await fakeRedis(args => setup(args) ? "OK" : args[0]!.toUpperCase() === "HGET" ? null : 0);
    expect(await inspectQueue(fake.url)).toEqual({ wait: 0, active: 0, delayed: 0, globalConcurrency: null });
    expect(sent()).toHaveLength(4);
  });

  it("tells a refused account from an unreachable server", async () => {
    fake = await fakeRedis(args => setup(args) ? "OK" : new Error("NOPERM no permissions"));
    expect(await inspectQueue(fake.url)).toBe("denied");
    await fake.close();
    expect(await inspectQueue(fake.url)).toBe("unreachable");
  });
});

describe("isolation of the live queue tests", () => {
  const connect = async (answer: (args: string[]) => Reply) => {
    fake = await fakeRedis(args => setup(args) && !(args[0]!.toUpperCase() === "INFO" && args[1]) ? "OK" : answer(args));
    redis = new Redis(fake.url, { enableReadyCheck: false });
    return redis;
  };

  it("accepts one loopback server and nothing that could be shared", () => {
    expect(localRedisUrl("redis://127.0.0.1:6399")).toBe("redis://127.0.0.1:6399");
    for (const url of ["redis://10.0.0.5:6379", "redis://:pw@127.0.0.1", "rediss://127.0.0.1", "redis://127.0.0.1:6379/9", "redis://localhost.example.com"]) {
      expect(() => localRedisUrl(url)).toThrow("loopback");
    }
  });

  it("refuses a server that holds data in any logical database", async () => {
    let keyspace = "# Keyspace\r\n";
    const client = await connect(() => keyspace);
    await expect(assertDisposable(client)).resolves.toBeUndefined();
    keyspace += "db3:keys=1,expires=0,avg_ttl=0\r\n";
    await expect(assertDisposable(client)).rejects.toThrow("disposable");
  });

  it("cuts only connections named after its own prefix", async () => {
    const prefix = uniquePrefix();
    const client = await connect(args => upper(args) !== "CLIENT LIST" ? 1 : [
      `id=3 addr=127.0.0.1:1 name= db=0 cmd=ping`,
      `id=4 addr=127.0.0.1:2 name=heisenscope:worker db=0 cmd=bzpopmin`,
      `id=5 addr=127.0.0.1:3 name=${prefix}:dispatcher db=0 cmd=hset`,
      `id=6 addr=127.0.0.1:4 name=${uniquePrefix()}:worker db=0 cmd=get`,
      `id=7 addr=127.0.0.1:5 name=other-${prefix}:worker db=0 cmd=get`,
      `id=8 addr=127.0.0.1:6 name=${prefix}:c2NvcmluZw== db=0 cmd=bzpopmin`,
    ].join("\n") + "\n");
    expect(await cutConnections(client, prefix)).toBe(2);
    expect(sent().filter(command => command.includes("kill"))).toEqual(["client kill id 5", "client kill id 8"]);
  });

  it("will not select by a prefix that is not its own", async () => {
    const client = await connect(() => "OK");
    for (const prefix of ["heisenscope", "", "*", "hs-test-*"]) {
      await expect(cutConnections(client, prefix)).rejects.toThrow("Not a test prefix");
      await expect(loseKeys(client, prefix)).rejects.toThrow("Not a test prefix");
    }
    expect(sent()).toEqual([]);
  });
});
