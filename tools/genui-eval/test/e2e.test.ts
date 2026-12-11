import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";

// The results folder is read when the CLI loads, so it is set before the imports.
const root = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "genui-eval-e2e-"));
  process.env.GENUI_EVAL_RESULTS = dir;
  delete process.env.OPENROUTER_API_KEY;
  return dir;
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.GENUI_EVAL_RESULTS;
});

/** Runs a CLI command and returns its stdout, parsed when it is JSON. */
async function cli(...argv: string[]) {
  let out = "";
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    });
  const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await main(argv);
  } finally {
    write.mockRestore();
    err.mockRestore();
  }
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

describe("the CLI, offline with no key", () => {
  it("runs, reports as text and HTML, lists failures, prints prompts, labels and calibrates", async () => {
    const report = await cli(
      "run",
      "--preset",
      "offline",
      "--cases",
      "tag:smoke",
      "--json",
    );
    expect(report.models[0].model).toBe("fake");
    expect(report.totals.samples).toBeGreaterThan(0);

    const again = await cli("report", "latest", "--json");
    expect(again.run.id).toBe(report.run.id);

    // --html writes both files to the run's folder and prints only their paths.
    const folder = join(root, report.run.id);
    const printed = await cli("report", "latest", "--html");
    expect(printed).toBe(
      `${join(folder, "report.json")}\n${join(folder, "report.html")}\n`,
    );
    const evidence = JSON.parse(
      readFileSync(join(folder, "report.json"), "utf8"),
    );
    expect(evidence.schema).toBe("genui-eval/report@1");
    expect(evidence.run.id).toBe(report.run.id);
    expect(evidence.setups.length).toBeGreaterThan(0);
    expect(evidence.cases.length).toBeGreaterThan(0);
    expect(readFileSync(join(folder, "report.html"), "utf8")).toMatch(
      /^<!doctype html>/,
    );

    // --out picks another folder, made when missing; --json prints the paths.
    const out = join(root, "shared", "report");
    const paths = await cli(
      "report",
      "latest",
      "--html",
      "--out",
      out,
      "--json",
    );
    expect(paths).toEqual({
      json: join(out, "report.json"),
      html: join(out, "report.html"),
    });
    expect(readFileSync(paths.html, "utf8")).toMatch(/^<!doctype html>/);

    const rows = await cli(
      "failures",
      "latest",
      "--tier",
      "judgement",
      "--json",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r: { case: string }) => r.case !== "hiking-map")).toBe(
      true,
    );

    // The exported spec round-trips through --spec.
    const exported = await cli("prompt", "--export-spec");
    const specFile = join(root, "spec.json");
    writeFileSync(specFile, JSON.stringify(exported));
    const fromSpec = await cli(
      "prompt",
      "--spec",
      specFile,
      "--transport",
      "markdown",
      "--json",
    );
    expect(fromSpec.markdown).toContain("Generative UI markdown guide");

    const prompts = await cli("prompt", "--transport", "tool", "--json");
    expect(prompts.tool).toContain("## Generative UI");

    const labelled = await cli("label", "latest", "--n", "3", "--json");
    const lines = readFileSync(labelled.file, "utf8")
      .trim()
      .split("\n")
      .map((l: string) => JSON.parse(l));
    for (const row of lines) row.human = { judgement: 1, quality: 1 };
    writeFileSync(
      labelled.file,
      lines.map((l: unknown) => JSON.stringify(l)).join("\n"),
    );
    const calibration = await cli("calibrate", labelled.file, "--json");
    expect(calibration.judgement.labelled).toBe(lines.length);
    rmSync(labelled.file);
  });

  it("refuses optimize, which is disabled for now", async () => {
    await expect(cli("optimize", "--preset", "offline")).rejects.toThrow(
      "optimize is disabled for now",
    );
  });

  it("refuses a flag the command does not take", async () => {
    await expect(
      cli("run", "--preset", "offline", "--case", "cafes-map"),
    ).rejects.toThrow("run does not take --case");
    await expect(
      cli("run", "--preset", "offline", "--transport", "tool"),
    ).rejects.toThrow("run does not take --transport");
    await expect(cli("report", "latest", "--limit", "3")).rejects.toThrow(
      "report does not take --limit",
    );
    await expect(cli("report", "latest", "--out", root)).rejects.toThrow(
      "--out goes with --html",
    );
  });

  it("refuses a budget that is not a number", async () => {
    await expect(
      cli("run", "--preset", "offline", "--budget", "abc"),
    ).rejects.toThrow('--budget must be a number, got "abc"');
  });

  it("refuses a real model without a key before any call", async () => {
    await expect(
      cli("run", "--preset", "smoke", "--split", "train"),
    ).rejects.toThrow("OPENROUTER_API_KEY is not set");
  });
});
