export interface SyncRun {
  started: string;
  source: string;
  trigger: string;
  outcome: "running" | "success" | "error" | "skipped" | "interrupted";
  finished?: string;
  lines: string[];
}

// Logs intentionally exclude request bodies and headers. Review paths and titles before sharing.
export class SyncHistory {
  runs: SyncRun[] = [];
  revision = 0;

  start(source: string, trigger: string): SyncRun {
    const run: SyncRun = { started: new Date().toISOString(), source, trigger, outcome: "running", lines: [] };
    this.runs.unshift(run);
    this.runs.length = Math.min(this.runs.length, 20);
    this.revision++;
    return run;
  }

  add(run: SyncRun, message: string, level = "INFO") {
    const safe = message.replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, "$1?[redacted]")
      .replace(/(bearer\s+)[^\s]+/gi, "$1[redacted]");
    for (const line of safe.split("\n")) run.lines.push(`${new Date().toISOString()} ${level} ${line.slice(0, 2000)}`);
    let length = run.lines.reduce((n, line) => n + line.length, 0);
    while (run.lines.length > 300 || length > 64000) length -= run.lines.shift()!.length;
    this.revision++;
  }

  finish(run: SyncRun, outcome: SyncRun["outcome"]) {
    run.outcome = outcome; run.finished = new Date().toISOString(); this.revision++;
  }

  clear() { this.runs = []; this.revision++; }

  restore(value: unknown) {
    if (!Array.isArray(value)) return;
    this.runs = value.slice(0, 20).flatMap((v: unknown): SyncRun[] => {
      if (!v || typeof v !== "object") return [];
      const r = v as Partial<SyncRun>;
      if (typeof r.started !== "string" || typeof r.source !== "string" || typeof r.trigger !== "string" || !Array.isArray(r.lines)) return [];
      const outcome = r.outcome === "running" ? "interrupted" : r.outcome;
      if (!["success", "error", "skipped", "interrupted"].includes(outcome ?? "")) return [];
      const run: SyncRun = { started: r.started.slice(0, 40), source: r.source.slice(0, 40), trigger: r.trigger.slice(0, 40), outcome: outcome!, lines: [] };
      if (typeof r.finished === "string") run.finished = r.finished.slice(0, 40);
      let length = 0;
      for (const line of r.lines.slice(-300)) {
        if (typeof line !== "string") continue;
        const bounded = line.slice(0, 2100); length += bounded.length; run.lines.push(bounded);
        while (length > 64000) length -= run.lines.shift()!.length;
      }
      return [run];
    });
    this.revision++;
  }
}

export function formatRun(run: SyncRun): string {
  return [`${run.started} | ${run.source} | ${run.trigger} | ${run.outcome}`, run.finished ? `Finished: ${run.finished}` : "", ...run.lines].filter(Boolean).join("\n");
}
