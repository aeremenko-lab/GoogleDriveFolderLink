import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import type GoogleDriveFolderLinkPlugin from "./main";
import type { DriveRoot } from "./types";

export class DriveLinkSettingsTab extends PluginSettingTab {
  plugin: GoogleDriveFolderLinkPlugin;
  private displayGeneration = 0;
  private unsubscribe: (() => void) | null = null;
  private manualRefreshRevision: number | null = null;
  hide(): void { this.displayGeneration++; this.unsubscribe?.(); this.unsubscribe = null; }

  constructor(app: App, plugin: GoogleDriveFolderLinkPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    this.unsubscribe?.();
    const status = () => `${this.plugin.isConnected}:${this.plugin.connectionProblem ?? ""}:${this.plugin.connectionMessage}`;
    const initialStatus = status();
    this.unsubscribe = this.plugin.folderCache.subscribe(() => {
      if (this.manualRefreshRevision !== this.plugin.folderCache.revision && status() !== initialStatus) this.display();
    });
    const displayGeneration = ++this.displayGeneration;
    const current = () => displayGeneration === this.displayGeneration;
    const { containerEl } = this;
    containerEl.empty();

    // --- Connection section ---
    new Setting(containerEl).setName("Google Drive connection").setHeading();

    if (this.plugin.hasLegacyCredentials) {
      new Setting(containerEl).setName("Legacy credentials detected")
        .setDesc("Existing credentials remain in this vault until you explicitly migrate or sign out. Settings cannot be saved until then.");
    }
    if (!this.plugin.isConnected) {
      const refs = [
        ["accountId", "1Password account ID"], ["vaultId", "1Password vault ID"], ["itemId", "1Password item ID"],
      ] as const;
      for (const [key, label] of refs) {
        new Setting(containerEl).setName(label).addText((text) => {
          text.setValue(this.plugin.settings[key]).setDisabled(this.plugin.authInProgress).onChange(async (value) => {
            await this.plugin.setCredentialRef(key, value);
          });
        });
      }
      if (this.plugin.hasLegacyCredentials) {
    // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
        new Setting(containerEl).setName("Migrate to 1Password")
          .setDesc("Validate the dedicated item and Google refresh before removing legacy settings.")
          .addButton((btn) => btn.setButtonText("Migrate").onClick(async () => { await this.plugin.migrateLegacy(); if (current()) this.display(); }));
      } else {
        if (this.plugin.connectionProblem) new Setting(containerEl).setName("Status").setDesc(this.plugin.connectionMessage);
        new Setting(containerEl).setName(this.plugin.connectionProblem === "authorization" ? "Reconnect" : "Connect")
    // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
          .setDesc("Google can read and download all files your account can access. Root folders only filter searches. Authenticate using the dedicated 1Password item.")
          .addButton((btn) => btn.setButtonText(this.plugin.connectionProblem === "authorization" ? "Reconnect" : "Connect").setCta().onClick(async () => { await this.plugin.startDriveAuthFlow(); if (current()) this.display(); }));
        if (this.plugin.settings.connected && this.plugin.connectionProblem !== "authorization") {
          new Setting(containerEl).setName("Retry connection").setDesc(this.plugin.connectionMessage)
            .addButton((btn) => btn.setButtonText("Retry").onClick(async () => {
              btn.setDisabled(true);
              try { await this.plugin.retryConnection(); } finally { btn.setDisabled(false); if (current()) this.display(); }
            }));
        }
      }
    } else {
      new Setting(containerEl).setName("Status").setDesc(this.plugin.connectionProblem ? this.plugin.connectionMessage : `Connected as ${this.plugin.settings.accountEmail ?? "unknown"}`);
      if (this.plugin.connectionProblem === "transient" || this.plugin.connectionProblem === "credentials") new Setting(containerEl).setName("Retry connection")
        .addButton((btn) => btn.setButtonText("Retry").onClick(async () => {
          btn.setDisabled(true);
          try { await this.plugin.retryConnection(); } finally { btn.setDisabled(false); if (current()) this.display(); }
        }));
    }
    new Setting(containerEl).setName("Disconnect / sign out")
      .setDesc("Disconnect locally and remove the saved refresh token. This does not revoke Google access.")
      .addButton((btn) => btn.setButtonText("Disconnect").setWarning().onClick(async () => { await this.plugin.disconnect(); if (current()) this.display(); }));

    if (this.plugin.hasLegacyCredentials) return;

    // --- Root folders section ---
    new Setting(containerEl).setName("Search root folders").setHeading();

    if (this.plugin.settings.roots.length === 0) {
      containerEl.createEl("p", {
        text: "No root folders configured. Add a root folder to start searching.",
        cls: "setting-item-description",
      });
    }

    this.plugin.settings.roots.forEach((root: DriveRoot) => {
      const desc = root.driveName
        ? `${root.driveName} — ${root.id}`
        : `My Drive — ${root.id}`;

      new Setting(containerEl)
        .setName(root.name)
        .setDesc(desc)
        .addToggle((toggle) => {
          toggle.setValue(root.enabled).onChange(async (value) => {
            root.enabled = value;
            void this.plugin.refreshFolderCache();
            await this.plugin.saveSettings();
          });
        })
        .addExtraButton((btn) => {
          btn.setIcon("trash").setTooltip("Remove root").onClick(() => {
            this.plugin.removeRoot(root.id);
            this.display();
          });
        });
    });

    new Setting(containerEl)
      .setName("Add root folder")
      .setDesc("Select a Google Drive folder as a search root.")
      .addButton((btn) => {
        btn
          .setButtonText("Add root")
          .setDisabled(!this.plugin.isConnected)
          .onClick(() => {
            this.plugin.openRootPickerModal(() => { if (current()) this.display(); });
          });
      });

    new Setting(containerEl)
      .setName("Refresh folder tree")
      .setDesc("Re-crawl all enabled root folders.")
      .addButton((btn) => {
        btn
          .setButtonText("Refresh")
          .setDisabled(!this.plugin.isConnected)
          .onClick(async () => {
            btn.setButtonText("Refreshing...");
            btn.setDisabled(true);
            try {
              const pending = this.plugin.refreshFolderCache();
              const revision = this.plugin.folderCache.revision;
              this.manualRefreshRevision = revision;
              const outcome = await pending;
              if (current() && revision === this.plugin.folderCache.revision && outcome === "success") new Notice("Folder tree refreshed.");
              if (current() && revision === this.plugin.folderCache.revision && outcome === "failed") { new Notice(this.plugin.connectionMessage); this.display(); }
            } finally {
              this.manualRefreshRevision = null;
              btn.setButtonText("Refresh");
              btn.setDisabled(false);
            }
          });
      });
  }
}
