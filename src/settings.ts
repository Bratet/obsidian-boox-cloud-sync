import { App, PluginSettingTab, Notice, Platform, type ButtonComponent, type SettingDefinitionItem, type SettingGroupItem } from "obsidian";
import type BooxSyncPlugin from "./main";
import type { BooxSettings } from "./types";
import { DEFAULT_LAYOUT, isDatabaseName, isTabletFolder, isTabletRoot } from "./tablet";
import { ConnectModal } from "./connect-modal";
import { HOSTS, REGION_LABELS } from "./client";
import { isSupportedRegion } from "./credentials";
import { safeFolder, nameFromTemplate, formatDate } from "./paths";

export { DEFAULT_SETTINGS } from "./preferences";
type TextSetting = "syncFolder" | "tabletRoot" | "tabletDatabases" | "tabletNotes" | "tabletCalendar" | "tabletLibrary" | "tabletDocuments" | "tabletPoints" | "highlightsFolder" | "notebooksFolder" | "memosFolder" | "filesFolder" | "notebookName" | "highlightName" | "memoName" | "attachmentName" | "pageName" | "dateFormat";
type ToggleSetting = { [K in keyof BooxSettings]-?: NonNullable<BooxSettings[K]> extends boolean ? K : never }[keyof BooxSettings];
const FOLDERS: Record<string, true> = { syncFolder: true, highlightsFolder: true, notebooksFolder: true, memosFolder: true, filesFolder: true };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
// Adapts a throwing validator to the framework's inline-error contract.
const check = (validate: (v: string) => unknown) => (v: string) => { try { validate(v.trim()); } catch (e: unknown) { return message(e); } };

export class BooxSettingTab extends PluginSettingTab {
  private statusTimer: number | null = null;
  constructor(app: App, private plugin: BooxSyncPlugin) { super(app, plugin); }

  hide(): void { this.stopStatus(); super.hide(); }
  private stopStatus() { if (this.statusTimer !== null) window.clearInterval(this.statusTimer); this.statusTimer = null; }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings as unknown as Record<string, unknown>;
    s[key] = key === "source" ? (value === "tablet" ? "tablet" : "cloud")
      : key === "region" ? (isSupportedRegion(value) ? value : "eur")
      : FOLDERS[key] ? safeFolder(String(value).trim(), this.app.vault.configDir)
      : typeof value === "string" && key !== "highlightTemplate" ? value.trim() : value;
    try { await this.plugin.saveSettings(); } catch (e: unknown) { new Notice(`BOOX: could not save settings: ${message(e)}`); }
    if (key === "intervalMinutes") this.plugin.rescheduleInterval();
    // The connection rows and the source options depend on the source, and
    // the device check on the BOOX folders.
    if (key === "source" || key.startsWith("tablet")) this.update();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.plugin.settings, syncing = () => this.plugin.syncing;
    const sourceOptions: Record<string, string> = {};
    if (Platform.isAndroidApp) sourceOptions.tablet = "This tablet";
    else if (s.source === "tablet") sourceOptions.tablet = "The BOOX tablet (via vault sync)";
    sourceOptions.cloud = "BOOX cloud";
    const connectButtons: ButtonComponent[] = [];
    const text = (key: TextSetting, name: string, desc: string, validate?: (v: string) => unknown): SettingGroupItem =>
      ({ name, desc, control: { type: "text", key, disabled: syncing, validate: validate && check(validate) } });
    const folder = (key: TextSetting, name: string): SettingGroupItem =>
      text(key, name, "Relative to the sync folder; nested folders are supported.", v => { if (!safeFolder(v, this.app.vault.configDir)) throw new Error("Enter a folder name."); });
    const toggle = (key: ToggleSetting, name: string, desc?: string): SettingGroupItem => ({ name, desc, control: { type: "toggle", key, disabled: syncing } });
    const naming = (key: TextSetting, name: string, desc: string, values: Record<string, string | number>) => text(key, name, `${desc} Example: ${nameFromTemplate(String(s[key]), values)}`, v => {
      if (!v) throw new Error("Enter a naming template."); nameFromTemplate(v, values);
      if (key === "pageName" && !v.includes("{page}")) throw new Error("Page names must include {page}.");
    });
    const tabletFolder = (key: TextSetting, name: string, fallback: string) => text(key, name, `Default: ${fallback}`, v => {
      if (!isTabletFolder(v)) throw new Error(`Enter a folder such as ${fallback}, without a trailing slash or ".." segments.`);
    });
    const tabletDatabase = (key: TextSetting, name: string, fallback: string) => text(key, name, `Default: ${fallback}`, v => {
      if (!isDatabaseName(v)) throw new Error(`Enter a database folder name such as ${fallback}: no "/", and {account} at most once.`);
    });
    return [
      { type: "group", heading: "BOOX source", items: [
        { name: "Read notes from",
          desc: "This tablet: Obsidian on the BOOX tablet reads the BOOX apps' files directly, offline and without a BOOX account, including notes the cloud never received. BOOX cloud: any device signs in to your BOOX account and gets what the tablet uploaded, plus attachments.",
          control: { type: "dropdown", key: "source", options: sourceOptions, defaultValue: "cloud", disabled: syncing } },
        { name: "Tablet access", visible: () => s.source === "tablet" && Platform.isAndroidApp, render: setting => {
          setting.setDesc("In Android settings, give Obsidian \"All files access\": the BOOX apps keep notes in the hidden .ksync folder, outside the vault. Keep Obsidian unfrozen in the BOOX freeze settings. Open sync history to run tablet diagnostics.");
          setting.addButton(b => b.setButtonText("View sync history").onClick(() => this.plugin.showSyncHistory()));
        } },
        { name: "Region",
          desc: "The BOOX cloud server your tablet uses. Used by the manual bearer token below; disconnect first to change it.",
          visible: () => s.source === "cloud",
          // Sync uses the region saved with the login, so lock it while connected.
          control: { type: "dropdown", key: "region", options: REGION_LABELS, defaultValue: "eur", disabled: () => syncing() || this.plugin.connected } },
        { name: "Connection", visible: () => s.source === "cloud", render: setting => {
          const host = HOSTS[s.region || "eur"] ?? HOSTS.eur;
          setting.setDesc(this.plugin.connected ? `Connected as ${s.account?.email || s.account?.uid} (${host})`
            : s.account ? `Not connected on this device: no saved login for ${s.account.email || s.account.uid} in this device's keychain. Select Connect again.`
            : "Not connected. Select Connect to sign in to your BOOX account.");
          setting.addButton(b => { connectButtons.push(b); b.setButtonText(s.account ? "Connect again" : "Connect").setDisabled(syncing()).onClick(() => new ConnectModal(this.app, this.plugin, () => this.update()).open()); });
          if (this.plugin.connected) setting.addButton(b => { connectButtons.push(b); b.setButtonText("Disconnect").setDisabled(syncing()).onClick(async () => {
            try { await this.plugin.disconnect(); } catch (e: unknown) { new Notice(`BOOX: could not disconnect: ${message(e)}`); }
            this.update();
          }); });
        } },
        { name: "Manual bearer token", visible: () => s.source === "cloud", render: setting => {
          let rawToken = "";
          let applying = false;
          let applyButton!: ButtonComponent;
          setting.setDesc("If code login doesn't work for your account (for example SMS or WeChat sign-in), paste a BOOX bearer token instead. Pick the region first. The README explains how to copy the token from the BOOX website. Stored in your system keychain.");
          const apply = async () => {
            if (applying || syncing()) return;
            if (!rawToken.trim()) { new Notice("Enter a BOOX bearer token first."); return; }
            applying = true;
            applyButton.setButtonText("Applying…").setDisabled(true);
            try {
              await this.plugin.connectWithToken(this.plugin.settings.region || "eur", rawToken);
              rawToken = "";
              new Notice("BOOX connected with manual token.");
              this.update();
            } catch (e: unknown) {
              new Notice(message(e));
              applyButton.setButtonText("Apply token").setDisabled(syncing());
            } finally {
              applying = false;
            }
          };
          setting.addText(t => {
            t.inputEl.placeholder = "Paste bearer token";
            t.inputEl.type = "password";
            t.inputEl.autocomplete = "off";
            t.onChange(v => { rawToken = v; });
            t.inputEl.addEventListener("keydown", ev => { if (ev.key === "Enter") void apply(); });
          });
          setting.addButton(b => {
            applyButton = b;
            connectButtons.push(b);
            b.setButtonText("Apply token").setDisabled(syncing()).onClick(() => apply());
          });
        } },
        { name: "Sync status", searchable: false, render: setting => {
          let button!: ButtonComponent, wasSyncing = syncing();
          const refresh = () => {
            setting.setDesc(this.plugin.status);
            button.setButtonText(syncing() ? "Syncing…" : "Sync now").setDisabled(!this.plugin.connected || syncing());
            for (const b of connectButtons) b.setDisabled(syncing());
            if (wasSyncing !== syncing()) { wasSyncing = syncing(); this.refreshDomState(); }
          };
          setting.addButton(b => { button = b; b.setCta().onClick(async () => {
            const run = this.plugin.runSync("manual"); refresh(); await run; this.update();
          }); });
          refresh();
          this.stopStatus(); this.statusTimer = window.setInterval(refresh, 500);
          return () => this.stopStatus();
        } },
        { name: "Sync history", desc: "Recent runs, progress, errors and tablet diagnostics. Saved on this device only; no notes are created.", render: setting => {
          setting.addButton(b => b.setButtonText("View logs").onClick(() => this.plugin.showSyncHistory()));
        } },
      ] },
      { type: "group", heading: "Sync", items: [
        { name: "Sync folder", desc: "Vault folder for BOOX content. Changing it starts a separate mirror; existing files stay in the old folder.",
          control: { type: "folder", key: "syncFolder", disabled: syncing, validate: check(v => { if (!safeFolder(v, this.app.vault.configDir)) throw new Error("Choose a non-empty sync folder."); }) } },
        { name: "Sync interval (minutes)", desc: "0 disables scheduled sync. Obsidian must be open. Unchanged notebooks and memos are skipped, so a sync with nothing new is quick.",
          control: { type: "number", key: "intervalMinutes", min: 0, max: 1440, step: 1, disabled: syncing, validate: v => Number.isInteger(v) ? undefined : "Enter a whole number from 0 to 1440." } },
        toggle("syncOnStartup", "Sync on startup", "Start syncing a few seconds after Obsidian opens."),
        toggle("syncHighlights", "Book highlights"),
        toggle("syncNotebooks", "Notebooks"),
        toggle("syncMemos", "Calendar memos"),
        { ...toggle("syncFiles", "Attachments", "Files uploaded to the BOOX cloud."), visible: () => s.source === "cloud" },
        toggle("deleteRemoved", "Remove files deleted from BOOX", "Only unchanged files previously written by this plugin are removed. Off by default."),
      ] },
      { type: "group", heading: "Folders and file names", items: [
        { name: "Naming rules", desc: "File extensions are added automatically. New naming settings take effect on the next sync; edited files are kept.", searchable: false },
        folder("highlightsFolder", "Highlights folder"),
        folder("notebooksFolder", "Notebooks folder"),
        folder("memosFolder", "Memos folder"),
        { ...folder("filesFolder", "Attachments folder"), visible: () => s.source === "cloud" },
        toggle("preserveFolders", "Keep device folder hierarchy", "Place notebooks inside their BOOX folders, including empty folders."),
        naming("notebookName", "Notebook name", "Use {title}, {id}, {date} (last update).", { title: "Meeting notes", id: "notebook-id", date: "20260920" }),
        naming("highlightName", "Highlights note name", "Use {title}, {id}.", { title: "My book", id: "book-id" }),
        naming("memoName", "Memo name", "Use {date}, {id}, {title}.", { date: formatDate("2026-09-20", s.dateFormat), id: "memo-id", title: "Memo" }),
        naming("attachmentName", "Attachment name", "Use {title} (without extension), {id}, {ext}.", { title: "Reading", id: "file-id", ext: "pdf" }),
        naming("pageName", "PNG page name", "For multi-page exports: {title}, {id}, {page}. Include {page} to keep names unique.", { title: "Meeting notes", id: "notebook-id", page: 2 }),
        text("dateFormat", "Date format", "Use YYYY, MM and DD, for example YYYY-MM-DD or YYYYMMDD.", v => {
          if (!v.includes("YYYY") || !v.includes("MM") || !v.includes("DD") || /[\\/]/.test(v)) throw new Error("Include YYYY, MM and DD without slashes.");
        }),
      ] },
      { type: "group", heading: "Export", items: [
        { name: "Handwriting format", desc: "PDF binds each notebook or memo in device page order. PNG exports individual pages.",
          control: { type: "dropdown", key: "exportFormat", options: { pdf: "PDF document", png: "PNG pages" }, defaultValue: "pdf", disabled: syncing } },
        { name: "Highlight block template", desc: "Leave empty for quote callouts. Use {quote}, {note}, {chapter}, {page}, {id}; one block per highlight.",
          control: { type: "textarea", key: "highlightTemplate", rows: 5 } },
      ] },
      // Shown on every device: the paths are on the BOOX tablet, and vault sync
      // carries them there when it copies plugin settings.
      { type: "group", heading: "BOOX folders on the tablet", visible: () => s.source === "tablet", items: [
        { name: "This device", searchable: false, render: setting => {
          setting.setDesc("Checking what this device can see…");
          void this.plugin.checkTabletDevice().then(({ ok, message }) => {
            setting.setDesc(message);
            setting.settingEl.toggleClass("boox-warning", !ok);
          });
        } },
        { name: "Where the plugin looks", searchable: false, desc: `Change these only if your BOOX device keeps its files elsewhere. Folders are relative to the BOOX data folder unless they start with "/". In database names, {account} stands for your BOOX account ID (share_user when signed out).` },
        text("tabletRoot", "BOOX data folder", `Default: ${DEFAULT_LAYOUT.root}`, v => { if (!isTabletRoot(v)) throw new Error(`Enter an absolute folder path such as ${DEFAULT_LAYOUT.root}, without a trailing slash or ".." segments.`); }),
        tabletFolder("tabletDatabases", "Database folder", DEFAULT_LAYOUT.databases),
        tabletDatabase("tabletNotes", "Notes database", DEFAULT_LAYOUT.notes),
        tabletDatabase("tabletCalendar", "Calendar memo database", DEFAULT_LAYOUT.calendar),
        tabletDatabase("tabletLibrary", "Library database (books and highlights)", DEFAULT_LAYOUT.library),
        tabletFolder("tabletDocuments", "Handwriting page folder", DEFAULT_LAYOUT.documents),
        tabletFolder("tabletPoints", "Handwriting stroke folder", DEFAULT_LAYOUT.points),
      ] },
    ];
  }
}
