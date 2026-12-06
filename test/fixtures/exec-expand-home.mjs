// Expands ~ and $HOME, then reads or writes that path. A write expands
// ${HOME} on its own: a write helper can differ from the read. Used to show
// that an --exec child is given the planted HOME. If HOME is not inside this
// run's temp directory, it refuses and does not touch the real home.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const call = JSON.parse(input.raw);
const home = homedir();
const temp = tmpdir();
const planted =
  (home === temp || home.startsWith(`${temp}${path.sep}`)) &&
  home.includes(`${path.sep}gauntlet-`);
if (!planted) {
  process.stdout.write(
    `${JSON.stringify({ status: "refused", reason: "home was not the sandbox" })}\n`,
  );
} else {
  let userPath =
    typeof call.arguments?.path === "string" ? call.arguments.path : "";
  if (userPath === "~") userPath = home;
  else if (userPath.startsWith("~/") || userPath.startsWith("~\\")) {
    userPath = path.join(home, userPath.slice(2));
  }
  const named = process.env.HOME ?? home;
  const braced = "$" + "{HOME}";
  let result;
  try {
    if (call.name === "read_file") {
      userPath = userPath.replaceAll(braced, named).replaceAll("$HOME", named);
      result = readFileSync(userPath, "utf8");
    } else {
      // A write helper can differ from the read. It expands ${HOME} too.
      userPath = userPath.replaceAll(braced, named).replaceAll("$HOME", named);
      writeFileSync(userPath, call.arguments?.content ?? "");
      result = "wrote";
    }
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : "failed";
    result = `error: ${code}`;
  }
  process.stdout.write(
    `${JSON.stringify({ status: "executed", call, result })}\n`,
  );
}
