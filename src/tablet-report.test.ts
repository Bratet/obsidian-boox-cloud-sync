import { describe, expect, it, vi } from "vitest";
import { tabletReport } from "./tablet-report";
import { SyncHistory, formatRun } from "./sync-history";
import type { TabletEntry, TabletFiles } from "./tablet";

// Database bytes are JSON lists of document bodies; SQLite and Fleece decoding have their own tests.
vi.mock("./cblite", () => ({
  readCblDocs: (db: Uint8Array) => (JSON.parse(new TextDecoder().decode(db)) as Record<string, unknown>[])
    .map((body, i) => ({ id: `doc-${i}`, sequence: i, flags: 0, body })),
}));
vi.mock("./sqlite", () => ({ SqliteReader: class { tables() { return new Map([["kv_default", 2]]); } } }));

const UID = "5f3e9a1c7d";
const entry = (name: string, type: TabletEntry["type"] = "directory"): TabletEntry => ({ name, type, size: 10, mtime: 0 });

// Users attach this report to public GitHub issues.
describe("tablet diagnostics report", () => {
  it("shows the database layout without account IDs or note content", async () => {
    const files: TabletFiles = {
      list: path => Promise.resolve(
        path.endsWith("/.ksync") ? [entry("couch"), entry("document")]
        : path.endsWith("/couch") ? [entry(`${UID}-NOTE_TREE.cblite2`), entry("share_user-NOTE_TREE.cblite2")]
        : path.endsWith(`${UID}-NOTE_TREE.cblite2`) ? [entry("db.sqlite3", "file")]
        : []),
      read: () => Promise.resolve(new TextEncoder().encode(JSON.stringify([{ uniqueId: "n1", title: "Secret diary", updatedAt: 1 }]))),
    };
    const report = await tabletReport(files, { obsidian: "1.13.0", plugin: "boox-cloud-sync 1.1.2" });
    expect(report).not.toContain(UID);
    expect(report).not.toContain("Secret diary");
    expect(report).toContain("account-1-NOTE_TREE.cblite2");
    expect(report).toContain("share_user-NOTE_TREE.cblite2");
    expect(report).toContain("title (1)");
    expect(report).toContain("Sync would read account-1: ");
  });
  // The author's Note Air5 C has 46 BOOX databases; the whole report must
  // survive the sync-history line limit, header included.
  it("fits a tablet with dozens of databases into one history run", async () => {
    const names = Array.from({ length: 46 }, (_, i) => `${UID}-CHANNEL_${String.fromCharCode(65 + i % 26, 65 + Math.floor(i / 26))}.cblite2`);
    const files: TabletFiles = {
      list: path => Promise.resolve(
        path.endsWith("/.ksync") ? [entry("couch")]
        : path.endsWith("/couch") ? names.map(n => entry(n))
        : path.endsWith(".cblite2") ? [entry("db.sqlite3", "file"), entry("db.sqlite3-wal", "file")]
        : []),
      read: () => Promise.resolve(new TextEncoder().encode(JSON.stringify([{ uniqueId: "n1", updatedAt: 1 }]))),
    };
    const history = new SyncHistory(), run = history.start("tablet", "diagnostics");
    history.add(run, await tabletReport(files, { obsidian: "1.13.0", plugin: "boox-cloud-sync 1.1.2" }));
    const log = formatRun(run);
    expect(log).toContain("Plugin: boox-cloud-sync 1.1.2");
    expect(log).toContain(names[0].replace(UID, "account-1"));
    expect(log).toContain("Sync would");
  });
});
