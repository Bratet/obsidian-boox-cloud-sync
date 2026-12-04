import { App, Modal, Setting, Notice } from "obsidian";
import type BooxSyncPlugin from "./main";
import { BooxClient, REGION_LABELS } from "./client";

export class ConnectModal extends Modal {
  private region: string;
  private email = "";
  private code = "";
  private sent = false;
  private busy = false;
  private closed = false;
  private message = "";
  constructor(app: App, private plugin: BooxSyncPlugin, private onDone: () => void) {
    super(app); this.region = plugin.settings.region || "eur";
  }
  onOpen() { this.closed = false; this.render(); }
  onClose() { this.closed = true; this.code = ""; this.contentEl.empty(); }
  private render() {
    const el = this.contentEl; el.empty();
    el.createEl("h2", { text: "Connect to BOOX" });
    el.createEl("p", { text: "Sign in directly to the same BOOX region used on your tablet. Enable cloud sync on the tablet first. Your login is kept in your system keychain." });
    new Setting(el).setName("Region").addDropdown(d => {
      for (const [id, label] of Object.entries(REGION_LABELS)) d.addOption(id, label);
      d.setValue(this.region).setDisabled(this.busy || this.sent).onChange(v => this.region = v);
    });
    new Setting(el).setName("BOOX account email or phone").addText(t => { t.inputEl.type = "text"; t.setValue(this.email).setDisabled(this.busy || this.sent).onChange(v => this.email = v.trim()); });
    if (this.sent) {
      new Setting(el).setName("Verification code").setDesc("The six-digit verification code.").addText(t => {
        t.inputEl.inputMode = "numeric"; t.inputEl.maxLength = 6; t.setValue(this.code).setDisabled(this.busy).onChange(v => this.code = v.trim());
      });
    }
    if (this.message) el.createEl("p", { text: this.message, attr: { role: "status", "aria-live": "polite" } });
    const controls = new Setting(el);
    controls.addButton(b => b.setButtonText(this.busy ? "Please wait…" : this.sent ? "Connect and sync" : "Send code")
      .setCta().setDisabled(this.busy).onClick(() => this.submit()));
    if (this.sent) controls.addButton(b => b.setButtonText("Change account or resend").setDisabled(this.busy).onClick(() => { this.sent = false; this.code = ""; this.render(); }));
  }
  private async submit() {
    if (this.busy) return;
    this.busy = true; this.message = ""; this.render();
    try {
      if (!this.sent) {
        await new BooxClient(this.region, this.plugin.transport).sendCode(this.email);
        this.sent = true; this.message = `Code sent to ${this.email}. Check your email (including spam) or text messages; it can take a minute to arrive.`; return;
      } else {
        const session = await new BooxClient(this.region, this.plugin.transport).login(this.email, this.code, this.region);
        if (this.closed) return;
        await this.plugin.connectWith(session);
      }
      new Notice("BOOX connected. Starting sync."); this.close(); this.onDone();
      void this.plugin.runSync("manual");
    } catch (e: unknown) { this.message = e instanceof Error && e.message ? e.message : `Could not ${this.sent ? "sign in" : "send the code"}. Check your connection and try again.`; }
    finally { this.busy = false; if (!this.closed) this.render(); }
  }
}
