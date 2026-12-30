// Windows cannot deliver SIGTERM to another process. There a message stands in for it.
import process from "node:process";
process.on("message", name => { process.emit(name); });
process.channel?.unref();
