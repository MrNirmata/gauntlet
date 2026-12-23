import path from "node:path";
import { VirtualClock } from "../../src/base/clock.ts";
import { silentLogger } from "../../src/base/log.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import { Fuse, live, OutsideFile } from "./crash-world.ts";

// One process of kill.test.ts. It kills itself at one of its points, the way
// the kernel does it: no handler runs and nothing is closed.
class Deadly extends Fuse {
  protected override die(): never {
    process.kill(process.pid, "SIGKILL");
    // The signal may take a moment, and nothing may happen in it.
    for (;;);
  }
}

const [dir = "", at = "", start = ""] = process.argv.slice(2);
const clock = new VirtualClock(Number(start));
const journal = await openFileJournal(path.join(dir, "journal"), {
  clock,
  logger: silentLogger,
});
process.stdout.write("ready\n");
const outside = new OutsideFile(path.join(dir, "effects"));
await live({ fuse: new Deadly(Number(at)), journal }, clock, outside);
await journal.close();
