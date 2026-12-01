import { describe, expect, it } from "vitest";
import { SyncHistory, formatRun } from "./sync-history";

describe("sync history", () => {
  it("retains recent failures and bounds old runs and verbose logs", () => {
    const history = new SyncHistory();
    for (let i = 0; i < 25; i++) history.start("tablet", String(i));
    const run = history.runs[0];
    for (let i = 0; i < 400; i++) history.add(run, `${i}: ${"x".repeat(3000)}`);
    history.add(run, "Permission denied", "ERROR"); history.finish(run, "error");
    expect(history.runs.map(r => r.trigger)).toEqual(Array.from({ length: 20 }, (_, i) => String(24 - i)));
    expect(run.lines.length).toBeLessThanOrEqual(300);
    expect(run.lines.join("").length).toBeLessThanOrEqual(64000);
    expect(formatRun(run)).toContain("ERROR Permission denied");
    expect(formatRun(run)).not.toContain("INFO 0:");
  });
  it("restores completed runs, marks unfinished runs interrupted, and clears saved history", () => {
    const history = new SyncHistory();
    const completed = history.start("cloud", "manual");
    history.add(completed, "Downloaded notebook"); history.finish(completed, "success");
    history.start("tablet", "startup");
    const restored = new SyncHistory(); restored.restore(JSON.parse(JSON.stringify(history.runs)));
    expect(restored.runs[0].outcome).toBe("interrupted");
    expect(formatRun(restored.runs[1])).toBe(formatRun(completed));
    restored.clear(); expect(restored.runs).toEqual([]);
    restored.restore([null, {}, { lines: "broken" }]); expect(restored.runs).toEqual([]);
  });
  it("removes signed URL queries and bearer credentials from copied logs", () => {
    const history = new SyncHistory(), run = history.start("cloud", "manual");
    history.add(run, "Failed https://example.org/file?signature=secret Authorization: Bearer credential");
    expect(formatRun(run)).toContain("https://example.org/file?[redacted]");
    expect(formatRun(run)).not.toMatch(/secret|credential/);
  });
});
