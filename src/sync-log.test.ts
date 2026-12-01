import { beforeEach, describe, expect, it, vi } from "vitest";
import { Platform, type App, type PluginManifest } from "obsidian";
import type * as TabletModule from "./tablet";
const mocks = vi.hoisted(() => {
  const saved: unknown = undefined;
  return { saved, files: new Map<string, string>(), sources: vi.fn<() => Promise<unknown>>(), report: vi.fn(), write: vi.fn<(path: string, data: string) => Promise<void>>(), create: vi.fn() };
});
vi.mock("obsidian", () => ({
  Plugin: class {
    constructor(public app: App, public manifest: PluginManifest) {}
    async saveData(data: unknown) { mocks.saved = structuredClone(data); }
    async loadData() { return mocks.saved; }
  },
  Notice: class {}, Modal: class {}, PluginSettingTab: class {}, Setting: class {},
  Platform: { isAndroidApp: true }, requestUrl: vi.fn(), apiVersion: "1.13.0",
}));
const ACCOUNT = "5f3e9a1c7d";
vi.mock("./tablet", async importOriginal => ({
  ...await importOriginal<typeof TabletModule>(),
  TabletUnavailableError: class extends Error {},
  TabletSource: class {
    constructor(_files: unknown, private progress: (message: string) => void, private onAccounts: (uids: string[]) => void) {}
    sources() {
      this.onAccounts([ACCOUNT]);
      this.progress(`Reading note databases… found ${ACCOUNT}-NOTE_TREE.cblite2`);
      return mocks.sources();
    }
  },
}));
vi.mock("./tablet-report", () => ({ tabletReport: mocks.report }));
import BooxSyncPlugin from "./main";
import { DEFAULT_SETTINGS } from "./preferences";
import { formatRun } from "./sync-history";

const HISTORY = ".obsidian/plugins/boox-cloud-sync/sync-history.json";

function plugin() {
  const adapter = {
    exists: async (path: string) => mocks.files.has(path),
    read: async (path: string) => mocks.files.get(path)!,
    write: mocks.write.mockImplementation(async (path: string, data: string) => { mocks.files.set(path, data); }),
    mkdir: async () => {},
  };
  const app = { vault: { configDir: ".obsidian", adapter, create: mocks.create } };
  const p = new BooxSyncPlugin(app as unknown as App, { id: "boox-cloud-sync", version: "1.1.2" } as PluginManifest);
  p.settings = { ...DEFAULT_SETTINGS, source: "tablet" };
  return p;
}
beforeEach(() => {
  mocks.saved = undefined; mocks.files.clear(); mocks.sources.mockReset(); mocks.report.mockReset(); mocks.write.mockReset(); mocks.create.mockReset();
  Platform.isAndroidApp = true; Platform.isMacOS = false;
  vi.stubGlobal("window", { Capacitor: { convertFileSrc: (s: string) => s, Plugins: { Filesystem: {} } } });
  mocks.sources.mockResolvedValue({ account: { uid: ACCOUNT }, notebooks: [], memos: [], highlights: [], files: [], folders: [] });
});

describe("plugin sync logs", () => {
  it("keeps history in its own file, out of the settings that vault sync copies", async () => {
    const p = plugin(); await p.runSync("manual");
    expect(p.history.runs[0].outcome).toBe("success");
    expect(formatRun(p.history.runs[0])).toContain("Reading note databases");
    expect(formatRun(p.history.runs[0])).toContain("Executing 0 sync actions");
    expect(JSON.stringify(mocks.saved ?? {})).not.toContain("syncHistory");
    const reloaded = plugin(); await reloaded.loadSettings();
    expect(reloaded.history.runs).toEqual(p.history.runs);
  });
  it("moves history saved by earlier versions out of data.json", async () => {
    const old = plugin(); await old.runSync("manual");
    const runs = old.history.runs;
    mocks.files.clear(); mocks.saved = { ...DEFAULT_SETTINGS, source: "tablet", syncHistory: runs };
    const p = plugin(); await p.loadSettings();
    expect(p.history.runs).toEqual(runs);
    expect(JSON.parse(mocks.files.get(HISTORY)!)).toEqual(runs);
    expect(mocks.saved).not.toHaveProperty("syncHistory");
    expect(p.settings.source).toBe("tablet");
  });
  it("replaces tablet account IDs in saved logs", async () => {
    const p = plugin(); await p.runSync("manual");
    const log = formatRun(p.history.runs[0]);
    expect(log).toContain("account-1-NOTE_TREE.cblite2");
    expect(log).not.toContain(ACCOUNT);
  });
  it("retains failed sync details and releases the sync lock", async () => {
    mocks.sources.mockRejectedValue(new Error("No BOOX note database found"));
    const p = plugin(); await p.runSync("interval");
    expect(p.history.runs[0].outcome).toBe("error");
    expect(formatRun(p.history.runs[0])).toContain("ERROR No BOOX note database found");
    expect(p.syncing).toBe(false);
    expect(JSON.parse(mocks.files.get(HISTORY)!)).toEqual(p.history.runs);
  });
  it("keeps diagnostics in plugin history without creating a vault note", async () => {
    mocks.report.mockResolvedValue("## Sync result\nSync would fail: permission denied");
    const p = plugin(); await p.runTabletDiagnostics();
    expect(p.history.runs[0].outcome).toBe("error");
    expect(formatRun(p.history.runs[0])).toContain("permission denied");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(p.diagnosing).toBe(false);
  });
  it("records a skipped Sync now when cloud login is missing", async () => {
    const p = plugin(); p.settings.source = "cloud";
    await p.runSync("manual");
    expect(p.history.runs[0].outcome).toBe("skipped");
    expect(formatRun(p.history.runs[0])).toContain("Selected source: BOOX cloud.");
    expect(formatRun(p.history.runs[0])).toContain("WARN Sync skipped: no unlocked BOOX cloud session is available.");
  });
  it("explains a Sync now skip of the tablet source on macOS", async () => {
    Platform.isAndroidApp = false; Platform.isMacOS = true;
    const p = plugin(); await p.runSync("manual");
    const log = formatRun(p.history.runs[0]);
    expect(p.history.runs[0].outcome).toBe("skipped");
    expect(log).toContain("INFO Sync requested with Sync now.");
    expect(log).toContain("INFO Selected source: This tablet.");
    expect(log).toContain("direct tablet access requires Android; this Obsidian instance is running on macOS.");
    expect(log).toContain("select BOOX cloud in the plugin settings");
    expect(mocks.sources).not.toHaveBeenCalled();
  });
  // A desktop that received the tablet's settings must not log or write
  // anything each time its window gains focus.
  it.each(["startup", "interval", "resume"] as const)("records and writes nothing for a %s trigger on a device that can't sync", async trigger => {
    Platform.isAndroidApp = false; Platform.isMacOS = true;
    const p = plugin(); await p.runSync(trigger);
    expect(p.history.runs).toEqual([]);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.saved).toBeUndefined();
  });
});

// The BOOX folder settings show this check, so users know when the device
// they edit them on can't use them.
describe("tablet device check", () => {
  const android = (readdir: (o: { path: string }) => Promise<{ files: { name: string; type: string; size: number; mtime: number }[] }>) =>
    vi.stubGlobal("window", { Capacitor: { convertFileSrc: (s: string) => s, Plugins: { Filesystem: { readdir } } } });
  it("warns that a computer isn't the tablet", async () => {
    Platform.isAndroidApp = false; Platform.isMacOS = true;
    const check = await plugin().checkTabletDevice();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("isn't the BOOX tablet: Obsidian is running on macOS");
  });
  it("warns when an Android device shows nothing in the database folder", async () => {
    android(() => Promise.reject(new Error("Directory does not exist")));
    const check = await plugin().checkTabletDevice();
    expect(check).toMatchObject({ ok: false });
    expect(check.message).toContain("sees nothing in /storage/emulated/0/.ksync/couch");
  });
  it("confirms databases at the configured folder", async () => {
    const paths: string[] = [];
    android(o => { paths.push(o.path); return Promise.resolve({ files: [{ name: "x-NOTE_TREE.cblite2", type: "directory", size: 0, mtime: 0 }] }); });
    const p = plugin(); p.settings.tabletRoot = "/sdcard/boox";
    expect(await p.checkTabletDevice()).toMatchObject({ ok: true });
    expect(paths).toEqual(["file:///sdcard/boox/couch"]);
  });
});
