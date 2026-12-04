import { Plugin, Notice, Platform, requestUrl, apiVersion } from "obsidian";
import { normalizeBearerToken, parseSession, type Session } from "./credentials";
import { safeFolder } from "./paths";
import type { BooxSettings, Manifest } from "./types";
import { BooxClient, type HttpTransport } from "./client";
import { TabletSource, TabletUnavailableError, resolveTabletPath, type TabletFiles } from "./tablet";
import { tabletReport } from "./tablet-report";
import { SyncHistory, type SyncRun } from "./sync-history";
import { SyncLogModal } from "./sync-log-modal";
import { BooxSettingTab } from "./settings";
import { restorePreferences, tabletLayout } from "./preferences";
import type { VaultIO } from "./ports";
import { planSync, executeSync, healMissingFiles } from "./sync";
import { parseState, serializeState, emptyState, STATE_FILENAME } from "./state";

// Secret-storage id for the BOOX session (OS keychain, never in data.json).
const SESSION_SECRET = "boox-cloud-sync-session";
const TABLET_ELSEWHERE = "Source is This tablet: syncing runs in Obsidian on the BOOX tablet, and vault sync brings the exports here. To sync from this device, choose BOOX cloud in the plugin settings.";
const NOT_CONNECTED = "Not connected to the BOOX cloud. Open Settings → BOOX Notes Sync and select Connect.";
const BUSY = "A sync or tablet diagnostics run is in progress. Try again when it finishes.";
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

export default class BooxSyncPlugin extends Plugin {
  settings!: BooxSettings;
  syncing = false;
  status = "Ready to connect.";
  private session: Session | null = null;
  private unloaded = false;
  readonly history = new SyncHistory();
  diagnosing = false;
  private currentRun: SyncRun | null = null;
  private saving: Promise<void> = Promise.resolve();
  // Account IDs replaced in saved logs, which users paste into public issues.
  private hidden = new Map<string, string>();
  private logModal: SyncLogModal | null = null;
  // Each source has its own readiness. Local sources need no BOOX login; the
  // tablet source only runs on Android (Obsidian Sync copies its settings to
  // desktops, which must stay idle even with an old cloud session stored).
  get connected() {
    const s = this.settings;
    if (s.source === "tablet") return Platform.isAndroidApp;
    return !!this.session;
  }
  private intervalId: number | null = null;
  private lastRun = 0;
  private startupTimeout: number | null = null;

  // Uses Obsidian's requestUrl so requests bypass browser CORS in the Electron renderer.
  transport: HttpTransport = async (req) => {
    const r = await requestUrl({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      throw: false,
    });
    return { status: r.status, text: r.text, arrayBuffer: r.arrayBuffer };
  };

  async onload() {
    await this.loadSettings();
    const settingTab = new BooxSettingTab(this.app, this);
    this.addSettingTab(settingTab);
    this.register(() => settingTab.hide());
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.runSync("manual") });
    this.addCommand({ id: "sync-history", name: "View sync history", callback: () => this.showSyncHistory() });
    this.status = this.settings.source === "tablet" ? (Platform.isAndroidApp ? "Ready to read notes from this tablet." : TABLET_ELSEWHERE)
      : this.connected ? "Connected. Ready to sync." : "Ready to connect.";
    this.rescheduleInterval();
    // Startup sync after a short delay so the vault is ready.
    this.startupTimeout = window.setTimeout(() => {
      this.startupTimeout = null;
      if (this.connected && this.settings.syncOnStartup) void this.runSync("startup");
    }, 4000);
    // Android keeps Obsidian alive in the background: returning to it after
    // writing in the BOOX apps should pick up the new ink without a restart.
    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (activeDocument.visibilityState === "visible" && this.settings.source === "tablet" && this.connected && Date.now() - this.lastRun > 60_000) void this.runSync("resume");
    });
  }

  onunload() {
    this.unloaded = true; this.session = null;
    if (this.startupTimeout !== null) window.clearTimeout(this.startupTimeout);
    if (this.intervalId !== null) window.clearInterval(this.intervalId);
  }

  async loadSettings() {
    const data: unknown = await this.loadData();
    const restored = restorePreferences(data, parseSession(this.app.secretStorage?.getSecret(SESSION_SECRET) ?? null));
    this.settings = restored.settings;
    // On the tablet itself, read its own BOOX files unless told otherwise.
    if (Platform.isAndroidApp && !(data && typeof data === "object" && "source" in data && data.source)) this.settings.source = "tablet";
    this.session = restored.session;
    const legacy = data && typeof data === "object" && "syncHistory" in data ? data.syncHistory : undefined;
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(this.historyPath)) {
      // A damaged history file only costs old logs; start a new history.
      try { this.history.restore(JSON.parse(await adapter.read(this.historyPath))); } catch { this.history.clear(); }
    } else if (legacy !== undefined) {
      this.history.restore(legacy);
      await this.saveHistory();
    }
    // Earlier versions kept the history in data.json; drop it from there.
    if (legacy !== undefined) await this.saveSettings();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // The history lives beside data.json, not in it: Obsidian Sync copies
  // data.json between devices, so each device's saves would overwrite the
  // other's settings and logs. It copies only known plugin files, so this
  // file stays on the device that wrote it.
  private get historyPath() {
    return `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/sync-history.json`;
  }

  async saveHistory() {
    const save = this.saving.catch(() => {}).then(() => this.app.vault.adapter.write(this.historyPath, JSON.stringify(this.history.runs)));
    this.saving = save;
    await save;
  }

  private async saveHistoryOrWarn() {
    try { await this.saveHistory(); } catch (e: unknown) { new Notice(`BOOX: could not save sync history (${errorText(e)}). It stays visible until Obsidian restarts.`); }
  }

  rescheduleInterval() {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    const mins = this.settings.intervalMinutes;
    if (mins && mins > 0) {
      this.intervalId = window.setInterval(() => {
        if (this.connected) void this.runSync("interval");
      }, mins * 60_000);
      this.registerInterval(this.intervalId);
    }
  }

  private source(): { sources(): Promise<Manifest>; object(ref: string): Promise<ArrayBuffer> } {
    const progress = (message: string) => { this.status = message; this.log(message); };
    if (this.settings.source === "tablet") {
      if (!Platform.isAndroidApp) throw new Error(TABLET_ELSEWHERE);
      return new TabletSource(capacitorFiles(), progress, uids => uids.sort().forEach((uid, i) => this.hidden.set(uid, `account-${i + 1}`)), tabletLayout(this.settings));
    }
    if (!this.session) throw new Error(NOT_CONNECTED);
    return new BooxClient(this.session.region, this.transport, this.session.token, progress);
  }

  showSyncHistory() {
    if (!this.logModal) {
      this.logModal = new SyncLogModal(this.app, this);
      this.register(() => this.logModal?.close());
    }
    this.logModal.open();
  }

  private scrub(message: string) {
    let out = this.session?.token ? message.split(this.session.token).join("[redacted]") : message;
    // Whole IDs only: a numeric cloud ID must not rewrite sizes or counts that contain it.
    for (const [value, label] of this.hidden) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "g"), label);
    return out;
  }

  private log(message: string, level = "INFO") {
    if (this.currentRun) this.history.add(this.currentRun, this.scrub(message), level);
  }

  // Whether this device can use the BOOX folder settings: a warning when it
  // isn't the tablet, or when Obsidian sees no databases where they point.
  async checkTabletDevice(): Promise<{ ok: boolean; message: string }> {
    if (!Platform.isAndroidApp) return { ok: false, message: `This device isn't the BOOX tablet: Obsidian is running on ${platformName()}, so it never reads these folders. Changes here only reach the tablet if your vault sync copies plugin settings, and they apply there at the next sync.` };
    const layout = tabletLayout(this.settings), dir = resolveTabletPath(layout.root, layout.databases);
    try {
      const entries = await capacitorFiles().list(dir);
      if (entries.length) return { ok: true, message: `This device shows ${entries.length} ${entries.length === 1 ? "entry" : "entries"} in ${dir}. Run tablet diagnostics in sync history to check that the database names below match them.` };
      return { ok: false, message: `Obsidian sees nothing in ${dir} on this device. Either this isn't a BOOX tablet, Obsidian lacks "All files access", or the BOOX data folder and database folder below don't match this device.` };
    } catch (e: unknown) {
      return { ok: false, message: `Obsidian can't read ${dir} on this device: ${this.scrub(errorText(e))}` };
    }
  }

  async runTabletDiagnostics() {
    if (this.diagnosing || this.syncing) { new Notice(`BOOX: ${BUSY}`); return; }
    this.diagnosing = true;
    const run = this.history.start("tablet", "diagnostics");
    this.history.add(run, "Reading what Obsidian can see of the BOOX files in .ksync…");
    try {
      await this.saveHistoryOrWarn();
      const report = await tabletReport(capacitorFiles(), { obsidian: apiVersion, plugin: `${this.manifest.id} ${this.manifest.version}` }, tabletLayout(this.settings));
      this.history.add(run, report);
      this.history.finish(run, report.includes("Sync would fail:") ? "error" : "success");
    } catch (e: unknown) {
      this.history.add(run, `Tablet diagnostics failed: ${this.scrub(errorText(e))}`, "ERROR");
      this.history.finish(run, "error");
    } finally {
      this.diagnosing = false;
      await this.saveHistoryOrWarn();
    }
  }

  async connectWith(session: Session) {
    if (this.syncing) throw new Error("A sync is running. Wait for it to finish, then try again.");
    if (this.unloaded) return;
    if (!session.uid) {
      const account = await new BooxClient(session.region, this.transport, session.token).me();
      session.uid = String(account.uid);
      if (!session.email) session.email = account.email || account.phone || account.nickname || "";
    }
    this.app.secretStorage.setSecret(SESSION_SECRET, JSON.stringify(session));
    this.settings.region = session.region;
    this.settings.account = { uid: session.uid, email: session.email };
    await this.saveSettings();
    this.session = session; this.status = "Connected. Ready to sync.";
  }
  async connectWithToken(region: string, rawToken: string) {
    const token = normalizeBearerToken(rawToken);
    await this.connectWith({ region, token, uid: "", email: "" });
  }
  async disconnect() {
    if (this.syncing) throw new Error("A sync is running. Wait for it to finish, then try again.");
    this.session = null;
    this.app.secretStorage.setSecret(SESSION_SECRET, "");
    this.settings.account = null;
    await this.saveSettings(); this.status = "Disconnected. Local files are kept.";
  }

  private io(root: string): VaultIO {
    const adapter = this.app.vault.adapter;
    const checked = (path: string) => {
      if (this.unloaded) throw new Error("Plugin unloaded; sync stopped.");
      if (path !== safeFolder(path, this.app.vault.configDir) || (path !== root && !path.startsWith(`${root}/`))) throw new Error("Sync path is outside the configured BOOX folder.");
      return path;
    };
    // Create a directory and any missing ancestors (adapter.mkdir is single-level).
    const ensureDir = async (dir: string) => {
      let accumulated = "";
      for (const part of dir.split("/")) {
        if (!part) continue;
        accumulated = accumulated ? `${accumulated}/${part}` : part;
        if (!(await adapter.exists(accumulated))) await adapter.mkdir(accumulated);
      }
    };
    const ensureParent = (path: string) => ensureDir(path.split("/").slice(0, -1).join("/"));
    return {
      exists: (p) => adapter.exists(checked(p)),
      read: (p) => adapter.read(checked(p)),
      readBinary: (p) => adapter.readBinary(checked(p)),
      write: async (p, c) => {
        checked(p);
        await ensureParent(p);
        await adapter.write(checked(p), c);
      },
      writeBinary: async (p, d) => {
        checked(p);
        await ensureParent(p);
        await adapter.writeBinary(checked(p), d);
      },
      remove: (p) => adapter.remove(checked(p)),
      mkdir: p => ensureDir(checked(p)),
      rmdir: (p) => adapter.rmdir(checked(p), false),
      mtime: async (p) => (await adapter.stat(checked(p)))?.mtime ?? null,
    };
  }

  async runSync(trigger: "startup" | "interval" | "manual" | "resume") {
    if (this.syncing || this.diagnosing) return; // mutex — no overlapping reads
    const triggerMessage = {
      manual: "Sync requested with Sync now.",
      startup: "Automatic sync triggered when Obsidian started.",
      interval: "Automatic sync triggered by the scheduled interval.",
      resume: "Automatic sync triggered when Obsidian became active.",
    }[trigger];
    const sourceMessage = `Selected source: ${this.settings.source === "tablet" ? "This tablet" : "BOOX cloud"}.`;
    if (!this.connected) {
      // Only Sync now explains a skip. Automatic triggers stay silent and
      // write nothing on devices that can't sync, such as a desktop that
      // received the tablet's settings through vault sync.
      if (trigger !== "manual") return;
      const run = this.history.start(this.settings.source ?? "cloud", trigger);
      this.history.add(run, triggerMessage);
      this.history.add(run, sourceMessage);
      if (this.settings.source === "tablet") {
        const platform = platformName();
        this.history.add(run, `Sync skipped: direct tablet access requires Android; this Obsidian instance is running on ${platform}.`);
        this.history.add(run, "No notes were read or exported. To sync here, select BOOX cloud in the plugin settings. Otherwise, sync on your BOOX tablet and use vault sync to bring the exports here.");
      } else {
        this.history.add(run, "Sync skipped: no unlocked BOOX cloud session is available. Connect to BOOX in the plugin settings, then sync again.", "WARN");
      }
      this.history.finish(run, "skipped");
      await this.saveHistoryOrWarn();
      new Notice(`BOOX sync skipped. ${this.settings.source === "tablet" ? TABLET_ELSEWHERE : NOT_CONNECTED}`);
      return;
    }
    this.syncing = true; this.status = "Starting sync…"; this.lastRun = Date.now();
    const run = this.currentRun = this.history.start(this.settings.source ?? "cloud", trigger);
    if (this.settings.account?.uid) this.hidden.set(this.settings.account.uid, "[account]");
    this.log(`Starting sync (plugin ${this.manifest.version}).`);
    this.log(triggerMessage);
    this.log(sourceMessage);
    try {
      await this.saveHistoryOrWarn();
      const settings = { ...this.settings, syncFolder: safeFolder(this.settings.syncFolder, this.app.vault.configDir) };
      const client = this.source();
      const manifest = await client.sources();
      this.log(`Found ${manifest.notebooks.length} notebooks, ${manifest.memos.length} memos and ${manifest.highlights.length} highlights.`);
      const io = this.io(settings.syncFolder);
      const statePath = `${settings.syncFolder}/${STATE_FILENAME}`;
      const loaded = (await io.exists(statePath)) ? parseState(await io.read(statePath)) : emptyState();
      if (loaded.accountUid && loaded.accountUid !== manifest.account.uid) {
        if (!this.hidden.has(loaded.accountUid)) this.hidden.set(loaded.accountUid, "[other account]");
        throw new Error(`The sync folder "${settings.syncFolder}" holds exports from BOOX account ${loaded.accountUid}, but this sync read account ${manifest.account.uid ?? "(unknown)"}. To keep the two apart, choose a different sync folder in the plugin settings.`);
      }
      // Re-arm items whose vault files vanished since we wrote them — the
      // cloud is the source of truth, so they re-download this run.
      const prev = await healMissingFiles(loaded, io);
      const syncedAt = new Date().toISOString();
      const actions = planSync(manifest, prev, settings, syncedAt, this.app.vault.configDir);
      this.log(`Executing ${actions.length} sync actions (writes, downloads and removals in ${settings.syncFolder}).`);
      // Untracked files this run replaces are first copied here (hidden, so
      // Obsidian Sync does not spread the copies to other devices).
      const backupRoot = `${settings.syncFolder}/.boox-sync-replaced/${syncedAt.replace(/[:.]/g, "-")}`;
      const { state, summary } = await executeSync(actions, prev, io, { object: async key => {
        if (this.unloaded) throw new Error("Sync stopped because the plugin was disabled or Obsidian is closing. It continues at the next sync.");
        return client.object(key);
      } }, state => io.write(statePath, serializeState({ ...state, accountUid: manifest.account.uid || undefined })),
      path => `${backupRoot}/${path.slice(settings.syncFolder.length + 1)}`);
      state.lastSync = syncedAt;
      state.accountUid = manifest.account.uid || undefined;
      await io.write(statePath, serializeState(state));

      const parts = [`${summary.written} notes`, `${summary.downloaded} files`];
      if (summary.deleted) parts.push(`${summary.deleted} removed`);
      if (summary.skippedUserEdited.length) parts.push(`${summary.skippedUserEdited.length} kept (edited or unverified)`);
      if (summary.backedUp.length) parts.push(`${summary.backedUp.length} earlier exports replaced (originals in ${backupRoot})`);
      const docName = (path: string) => path.split("/").pop()!;
      const updated = summary.updated.length
        ? ` Updated: ${summary.updated.slice(0, 5).map(docName).join(", ")}${summary.updated.length > 5 ? ` and ${summary.updated.length - 5} more` : ""}.` : "";
      this.status = `Last sync: ${new Date().toLocaleString()} — ${parts.join(", ")}${summary.errors.length ? `; ${summary.errors.length} error(s)` : ""}.${updated}`;
      if (trigger === "manual" || summary.written || summary.downloaded || summary.deleted) {
        new Notice(`BOOX sync: ${parts.join(", ")}.${updated}`, summary.updated.length ? 10000 : undefined);
      }
      if (summary.errors.length) {
        for (const error of summary.errors) this.log(`${error.itemKey}: ${error.message}`, "ERROR");
        new Notice(`BOOX sync finished with ${summary.errors.length} error(s). Open sync history (Settings → BOOX Notes Sync) for details.`);
      }
      for (const path of summary.updated) this.log(`Updated: ${path}`);
      for (const path of summary.skippedUserEdited) this.log(`Kept edited or unverified file: ${path}`, "WARN");
      this.log(this.status);
      this.history.finish(run, summary.errors.length ? "error" : "success");
    } catch (e: unknown) {
      const message = errorText(e);
      this.status = `Sync failed: ${message}`;
      this.log(message, "ERROR");
      this.history.finish(run, "error");
      // Only "Sync now" reports a missing BOOX note store, so an Android phone
      // sharing the vault (and its synced settings) isn't nagged every run.
      if (trigger === "manual" || !(e instanceof TabletUnavailableError)) new Notice(`BOOX sync failed: ${message}`);
    } finally {
      this.syncing = false;
      this.currentRun = null;
      await this.saveHistoryOrWarn();
    }
  }
}

// The OS this Obsidian runs on, for messages about the tablet source.
function platformName(): string {
  return Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : Platform.isIosApp ? "iOS" : "a non-Android device";
}

// Files on the tablet's shared storage, through Obsidian mobile's Capacitor
// bridge. Obsidian holds Android's "All files access", so it can read the
// hidden folder where the BOOX apps keep notes.
interface CapacitorBridge {
  convertFileSrc(fileUri: string): string;
  Plugins?: { Filesystem?: { readdir(options: { path: string }): Promise<{ files: { name: string; type: string; size: number; mtime: number }[] }> } };
}
function capacitorFiles(): TabletFiles {
  // Obsidian mobile's runtime global; absent on desktop. Its members are checked below.
  const cap = "Capacitor" in window ? window.Capacitor as CapacitorBridge : undefined;
  const fs = cap?.Plugins?.Filesystem;
  if (!cap || !fs || typeof cap.convertFileSrc !== "function") throw new TabletUnavailableError("This Obsidian app cannot read files outside the vault, so it cannot read the BOOX apps' files. Reading from the tablet needs Obsidian for Android on the BOOX tablet.");
  return {
    async list(path) {
      try {
        const { files } = await fs.readdir({ path: `file://${path}` });
        return files.map(f => ({ name: f.name, type: f.type === "directory" ? "directory" : "file", size: Number(f.size) || 0, mtime: Number(f.mtime) || 0 }));
      } catch (e) {
        const message = errorText(e);
        if (/does not exist/i.test(message)) return [];
        throw new Error(`Cannot list ${path}: ${message}. Check that Obsidian has "All files access" in Android settings, then sync again.`);
      }
    },
    async read(path) {
      // Stroke file names contain '#'; encode each segment so it stays in the path.
      const response = await window.fetch(cap.convertFileSrc(`file://${path.split("/").map(encodeURIComponent).join("/")}`));
      if (!response.ok) throw new Error(`Cannot read ${path} (HTTP ${response.status} from Obsidian's file access). BOOX may have moved the file, or Obsidian lost "All files access". Sync again; if it keeps failing, check the permission in Android settings.`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}
