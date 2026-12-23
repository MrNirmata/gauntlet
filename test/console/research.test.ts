import {
  cpSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { digest, type JsonObject } from "../../src/base/json.ts";
import type { Page, ResearchView, TrialRow } from "../../src/console/index.ts";
import { openBrowser } from "./browser.ts";
import { openPage, tempDir } from "./support.ts";

// The study and the ledger of this repository.
const STUDIES = path.join(import.meta.dirname, "../../studies");
const BUNDLE = "study/results/bundles/ts-momentum.json";

function copied(): string {
  const dir = tempDir();
  cpSync(
    path.join(STUDIES, "hyperliquid-1h/results/bundles"),
    path.join(dir, "study/results/bundles"),
    { recursive: true },
  );
  cpSync(path.join(STUDIES, "ledger"), path.join(dir, "ledger"), {
    recursive: true,
  });
  return dir;
}

const bundleOf = (dir: string): JsonObject =>
  JSON.parse(readFileSync(path.join(dir, BUNDLE), "utf8"));

function change(dir: string, changes: JsonObject, isSigned: boolean): void {
  const { digest: claimed = null, ...body } = bundleOf(dir);
  const next = { ...body, ...changes };
  writeFileSync(
    path.join(dir, BUNDLE),
    JSON.stringify({ ...next, digest: isSigned ? digest(next) : claimed }),
  );
}

describe("the research view", () => {
  it("says that the study rejected everything, and by which gates", async () => {
    const dir = copied();
    const page = await openPage(dir);
    const browser = openBrowser(page);
    await browser.open("/research");
    const list = browser.text();
    expect(list).toContain("all 5 rejected");
    const { body } = await page.get<ResearchView>("research");
    const id = body.studies[0]?.id;
    await browser.open(`/study?id=${id}`);
    const text = browser.text();
    expect(text).toContain("Nothing passed");
    expect(text).toContain("There is no evidence here for trading any of it");
    const failed = (bundleOf(dir).gates as JsonObject[])
      .filter(({ passed }) => !passed)
      .map(({ gate }) => gate);
    expect(failed.length).toBeGreaterThan(0);
    expect(text).toContain(`rejected by ${failed.join(", ")}`);
    // A ratio does not stand without how many it is the best of.
    expect(text).toMatch(/1\.92, the best of its grid .* 38 trials/);
  });

  it("counts the trials of the ledger and lists each one", async () => {
    const page = await openPage(copied());
    const { body } = await page.get<ResearchView>("research");
    const [ledger] = body.ledgers;
    const trials = await page.get<Page<TrialRow>>("trials");
    expect(trials.body.rows).toHaveLength(ledger?.trials ?? -1);
    expect(ledger?.trials).toBe(38);
  });

  it("does not believe a bundle that was changed", async () => {
    const dir = copied();
    const gates = (bundleOf(dir).gates as JsonObject[]).map((gate) => ({
      ...gate,
      passed: true,
    }));
    change(dir, { passed: true, gates }, false);
    const page = await openPage(dir);
    const { body } = await page.get<ResearchView>("research");
    expect(body.studies[0]?.passed).toBe(0);
    const browser = openBrowser(page);
    await browser.open(`/study?id=${body.studies[0]?.id}`);
    expect(browser.text()).toContain("The bundle was changed");
  });

  it("does not believe a pass that the gates of the bundle do not give", async () => {
    const dir = copied();
    change(dir, { passed: true }, true);
    const page = await openPage(dir);
    const { body } = await page.get<ResearchView>("research");
    expect(body.studies[0]?.passed).toBe(0);
    const study = await page.get(`study?id=${body.studies[0]?.id}`);
    expect(study.text).toContain(
      "says that it passed, and a gate in it says no",
    );
  });

  it("follows no link and reads no file that is too large", async () => {
    const outside = path.join(tempDir(), "private.json");
    writeFileSync(outside, '{"private":"words"}');
    const linked = path.join(tempDir());
    mkdirSync(path.join(linked, "study/bundles"), { recursive: true });
    symlinkSync(outside, path.join(linked, "study/bundles/a.json"));
    mkdirSync(path.join(linked, "large/bundles"), { recursive: true });
    writeFileSync(
      path.join(linked, "large/bundles/a.json"),
      " ".repeat(2 * 1024 * 1024),
    );
    const page = await openPage(linked);
    const { body, text } = await page.get<ResearchView>("research");
    expect(text).not.toContain("words");
    const problems = body.studies.map(({ problem }) => problem);
    expect(problems.sort()).toEqual([
      "a.json is not a file",
      "a.json is too large",
    ]);
  });

  it("names the command that fills it when it is empty", async () => {
    const browser = openBrowser(await openPage(tempDir()));
    await browser.open("/research");
    expect(browser.text()).toContain("gauntlet research run");
  });
});
