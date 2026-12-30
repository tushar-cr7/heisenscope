import { Collection } from "mongodb";
import { vi } from "vitest";

type Method = "insertOne" | "insertMany" | "bulkWrite" | "updateOne" | "updateMany" | "deleteOne" | "deleteMany" | "findOneAndUpdate";

/** Block the first matching write until it is released, like a process that is suspended just
 * before sending it. `vi.restoreAllMocks()` removes the hook. */
export function hold(collection: string, method: Method, when: (...args: never[]) => boolean = () => true) {
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const original = Collection.prototype[method] as (...args: unknown[]) => Promise<unknown>;
  let used = false;
  vi.spyOn(Collection.prototype, method).mockImplementation(async function (this: Collection, ...args: unknown[]) {
    if (!used && this.collectionName === collection && when(...args as never[])) {
      used = true;
      arrived();
      await gate;
    }
    return original.apply(this, args) as never;
  });
  return { reached, release };
}
