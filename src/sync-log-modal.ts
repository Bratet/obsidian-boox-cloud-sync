import { App, Modal, Notice, Platform, Setting } from "obsidian";
import type BooxSyncPlugin from "./main";
import { formatRun } from "./sync-history";

export class SyncLogModal extends Modal {
  private timer: number | null = null;
  private revision = -1;
  constructor(app: App, private plugin: BooxSyncPlugin) { super(app); }

  onOpen() {
    const el = this.contentEl;
    el.createEl("h2", { text: "BOOX sync history" });
    el.createEl("p", { text: "Last 20 runs, saved on this device only. Each run keeps its latest 300 lines (up to 64,000 characters). Account IDs are replaced, but logs can contain note titles and file paths. Review before sharing." });
    const controls = new Setting(el);
    controls.addButton(b => b.setButtonText("Clear history").onClick(async () => {
      if (this.plugin.syncing || this.plugin.diagnosing) { new Notice("BOOX: a sync or tablet diagnostics run is in progress. Clear the history when it finishes."); return; }
      this.plugin.history.clear();
      try { await this.plugin.saveHistory(); } catch { new Notice("BOOX: history cleared here, but saving it failed. It may reappear after Obsidian restarts."); }
      refresh();
    }));
    if (Platform.isAndroidApp) controls.addButton(b => b.setButtonText("Run tablet diagnostics").onClick(() => this.plugin.runTabletDiagnostics()));
    controls.addButton(b => b.setButtonText("Close").onClick(() => this.close()));
    const list = el.createDiv();
    const views = new Map<string, { summary: HTMLElement; text: HTMLTextAreaElement }>();
    let built = false;
    // Rebuild only when runs are added or removed. Otherwise update the text in
    // place: replacing every log each tick would drop a selection being copied.
    const refresh = () => {
      if (this.revision === this.plugin.history.revision) return;
      this.revision = this.plugin.history.revision;
      const runs = this.plugin.history.runs;
      if (!built || runs.length !== views.size || runs.some(r => !views.has(r.started))) {
        built = true;
        const opened = new Set(Array.from(list.querySelectorAll("details")).filter(d => d.open).map(d => d.dataset.run));
        list.empty(); views.clear();
        if (!runs.length) list.createEl("p", { text: "No sync history yet." });
        for (const run of runs) {
          const details = list.createEl("details"); details.dataset.run = run.started; details.open = opened.has(run.started);
          const summary = details.createEl("summary");
          new Setting(details).addButton(b => b.setButtonText("Copy log").onClick(async () => {
            try { await navigator.clipboard.writeText(formatRun(run)); new Notice("Log copied. Review before sharing."); }
            catch { new Notice("Clipboard unavailable. Select and copy the log below."); }
          }));
          const text = details.createEl("textarea", { cls: "boox-sync-log", attr: { "aria-label": "Run log", rows: "14", readonly: "", wrap: "soft" } });
          views.set(run.started, { summary, text });
        }
      }
      for (const run of runs) {
        const view = views.get(run.started)!, label = `${run.started} · ${run.source} · ${run.trigger} · ${run.outcome}`, log = formatRun(run);
        if (view.summary.textContent !== label) view.summary.setText(label);
        if (view.text.value !== log) view.text.value = log;
      }
    };
    refresh(); this.timer = window.setInterval(refresh, 500);
  }

  onClose() {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null; this.revision = -1; this.contentEl.empty();
  }
}
