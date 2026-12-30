// Loaded into a measured process with --import. Samples memory and answers the runner over IPC.
import process from "node:process";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setInterval } from "node:timers";

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
let peak, cpu, since;
const sample = () => {
  const { rss, heapUsed, external } = process.memoryUsage();
  peak = { rss: Math.max(peak.rss, rss), heapUsed: Math.max(peak.heapUsed, heapUsed), external: Math.max(peak.external, external) };
};
const reset = () => {
  peak = { rss: 0, heapUsed: 0, external: 0 };
  cpu = process.cpuUsage();
  since = performance.now();
  delay.reset();
  sample();
};
reset();
setInterval(sample, 50).unref();
process.on("message", message => {
  if (message !== "mark") return;
  sample();
  const used = process.cpuUsage(cpu), wallMs = performance.now() - since;
  process.send({ mark: { rssMb: process.memoryUsage().rss / 2 ** 20, peakRssMb: peak.rss / 2 ** 20, peakHeapMb: peak.heapUsed / 2 ** 20,
    peakExternalMb: peak.external / 2 ** 20, cpuCores: (used.user + used.system) / 1000 / wallMs, loopDelayP99Ms: delay.percentile(99) / 1e6 } });
  reset();
});
process.channel?.unref();
