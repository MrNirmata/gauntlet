import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { STYLE } from "./page/style.ts";

// What the browser gets besides data. The modules of the page are files of
// this package. In a checkout they are TypeScript, and the types are taken out
// here. In the package they were compiled along with everything else. The list
// is fixed, so no name from a request ever gets to the disk.

const PAGE_FILES = [
  "api",
  "app",
  "chart",
  "desk",
  "dom",
  "evals",
  "format",
  "guard",
  "journals",
  "research",
  "router",
  "runs",
  "shell",
  "stream",
  "tree",
  "waiting",
] as const;

const EXTENSION = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const SCRIPT = "text/javascript; charset=utf-8";

// Pages of the console. Which of them it is, the page finds out itself.
export const PAGES: ReadonlySet<string> = new Set([
  "/",
  "/runs",
  "/run",
  "/guard",
  "/evals",
  "/eval",
  "/research",
  "/study",
  "/trials",
  "/desks",
  "/desk",
  "/order",
  "/journals",
  "/journal",
  "/record",
]);

export const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>gauntlet console</title>
<link rel="stylesheet" href="/assets/style.css">
<script type="module" src="/assets/console/page/app${EXTENSION}"></script>
</head>
<body>
<div id="app"><p class="boot">Loading the console.</p></div>
<noscript><p class="boot">The console needs JavaScript. gauntlet agent list and gauntlet risk status show the same on the command line.</p></noscript>
</body>
</html>
`;

export type Asset = { readonly type: string; readonly body: string };

function script(relative: string): Asset {
  const source = readFileSync(
    new URL(`../${relative}${EXTENSION}`, import.meta.url),
    "utf8",
  );
  return {
    type: SCRIPT,
    body: EXTENSION === ".ts" ? stripTypeScriptTypes(source) : source,
  };
}

// Read once, at the start.
export function loadAssets(): ReadonlyMap<string, Asset> {
  const files = ["text", ...PAGE_FILES.map((name) => `console/page/${name}`)];
  return new Map([
    ["/assets/style.css", { type: "text/css; charset=utf-8", body: STYLE }],
    ...files.map(
      (file) => [`/assets/${file}${EXTENSION}`, script(file)] as const,
    ),
  ]);
}
