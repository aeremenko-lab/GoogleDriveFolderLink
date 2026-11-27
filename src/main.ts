import { Menu, Notice, Plugin, TAbstractFile, TFile } from "obsidian";
import { PluginSettings, DEFAULT_SETTINGS, CachedFolder } from "./types";
import { startAuthFlow, refreshAccessToken, AuthFlowError, GoogleAuthorizationError, GoogleRequestError, CredentialSessionError } from "./auth";
import { CredentialStore, Credentials } from "./credentialStore";
import { buildFolderUrl } from "./driveApi";
import { DriveLinkSettingsTab } from "./settings";
import { FolderCache, CrawlOutcome } from "./folderCache";
import { AttachDriveFolderModal } from "./attachModal";
import { DriveSelectModal } from "./rootPickerModal";

export default class GoogleDriveFolderLinkPlugin extends Plugin {
  settings: PluginSettings = DEFAULT_SETTINGS;
  folderCache: FolderCache = new FolderCache();
  private credentials: Credentials | null = null;
  private accessToken: string | null = null;
  private tokenExpiry: number | null = null;
  private renewal: Promise<string> | null = null;
  private sessionLoad: Promise<void> | null = null;
  private store: CredentialStore | null = null;
  private generation = 0;
  private disconnectEpoch = 0;
  private legacy: Record<string, unknown> | null = null;
  private migration: Promise<void> | null = null;
  private migrationSource: Record<string, unknown> | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private unloaded = false;
  private authAttempt: Promise<void> | null = null;
  private disconnecting: Promise<void> | null = null;
  connectionProblem: "authorization" | "transient" | "credentials" | null = null;
  private sessionValidationPending = false;
  private sessionValidated = true;
  private credentialMessage = "Could not load credentials from 1Password. Unlock the app and check item access, then retry.";
  get sessionRevision(): number { return this.generation; }
  private authAbort: AbortController | null = null;

  get hasLegacyCredentials(): boolean { return this.legacy !== null; }
  private newStore(): CredentialStore {
    return new CredentialStore({ accountId: this.settings.accountId, vaultId: this.settings.vaultId, itemId: this.settings.itemId });
  }
  private clearSession(): void {
    this.generation++;
    this.authAbort?.abort();
    this.credentials = null; this.accessToken = null; this.tokenExpiry = null;
    this.store = null; this.renewal = null; this.sessionLoad = null; this.sessionValidationPending = false;
  }
  async loadCredentialSession(): Promise<void> {
    if (this.unloaded) throw new Error("Session ended.");
    if (!this.settings.connected) return;
    if (this.sessionLoad) return this.sessionLoad;
    if (this.authAttempt) { await this.authAttempt; return; }
    const load = this.performCredentialSessionLoad();
    this.sessionLoad = load;
    try { await load; } finally { if (this.sessionLoad === load) this.sessionLoad = null; }
  }

  private async performCredentialSessionLoad(): Promise<void> {
    const generation = this.generation;
    this.sessionValidationPending = true;
    this.sessionValidated = false;
    this.credentialMessage = "Could not load credentials from 1Password. Unlock the app and check item access, then retry.";
    try {
      const store = this.newStore();
      const credentials = await store.read();
      if (!credentials.refreshToken) { this.credentialMessage = "No saved refresh token was found in 1Password. Connect again."; throw new Error(this.credentialMessage); }
      if (generation !== this.generation || this.unloaded) return;
      this.store = store; this.credentials = credentials;
      await this.getAccessToken(true);
      if (generation === this.generation) { this.connectionProblem = null; this.sessionValidated = true; }
    } catch (error) {
      if (generation === this.generation) {
        this.connectionProblem = error instanceof GoogleAuthorizationError ? "authorization" : error instanceof GoogleRequestError ? "transient" : "credentials";
        if (this.connectionProblem !== "transient") { this.credentials = null; this.store = null; }
        this.accessToken = null; this.tokenExpiry = null;
      }
      throw error;
    } finally { if (generation === this.generation) { this.sessionValidationPending = false; this.folderCache.notify(); } }
  }

  async onload() {
    this.unloaded = false;
    const generation = this.generation;
    await this.loadSettings();
    if (this.unloaded || generation !== this.generation) return;
    this.addSettingTab(new DriveLinkSettingsTab(this.app, this));

    this.addCommand({
      id: "attach-google-drive-folder",
      name: "Attach Google Drive folder...",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file && file.extension === "md") {
          if (!checking) {
            new AttachDriveFolderModal(this, file).open();
          }
          return true;
        }
        return false;
      },
    });

    this.addCommand({
      id: "open-google-drive-folder",
      name: "Open attached Google Drive folder",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file && file.extension === "md") {
          const frontmatter =
            this.app.metadataCache.getFileCache(file)?.frontmatter;
          if (frontmatter?.googleDriveFolderUrl) {
            if (!checking) {
              this.openAttachedFolder(file);
            }
            return true;
          }
        }
        return false;
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
        if (file instanceof TFile && file.extension === "md") {
          menu.addItem((item) => {
            item
              .setTitle("Attach Google Drive folder...")
              .setIcon("link")
              .onClick(() => {
                new AttachDriveFolderModal(this, file).open();
              });
          });

          const frontmatter =
            this.app.metadataCache.getFileCache(file)?.frontmatter;
          if (frontmatter?.googleDriveFolderUrl) {
            menu.addItem((item) => {
              item
                .setTitle("Open Google Drive folder")
                .setIcon("external-link")
                .onClick(() => {
                  this.openAttachedFolder(file);
                });
            });
          }
        }
      })
    );

    if (this.settings.connected && !this.hasLegacyCredentials) {
      try { await this.loadCredentialSession(); }
      catch { new Notice(this.connectionMessage); }
    }
    if (!this.unloaded && generation === this.generation && this.isConnected) {
      this.refreshFolderCache().catch((e) => {
        console.error("Initial folder cache refresh failed:", e);
      });
    }
  }

  onunload() {
    this.folderCache.abort();
    this.folderCache.clear();
    this.clearSession();
    this.unloaded = true;
    this.legacy = null;
  }

  async loadSettings() {
    const raw = (await this.loadData() || {}) as Record<string, unknown>;
    if (this.unloaded) return;
    this.legacy = ["clientId", "clientSecret", "accessToken", "refreshToken", "tokenExpiry"].some((key) => raw[key] != null && raw[key] !== "") ? raw : null;
    this.settings = {
      accountId: typeof raw.accountId === "string" ? raw.accountId : "",
      vaultId: typeof raw.vaultId === "string" ? raw.vaultId : "",
      itemId: typeof raw.itemId === "string" ? raw.itemId : "",
      connected: raw.connected === true,
      accountEmail: typeof raw.accountEmail === "string" ? raw.accountEmail : null,
      roots: Array.isArray(raw.roots) ? raw.roots.map((root: Record<string, unknown>) => ({
        id: typeof root.id === "string" ? root.id : "", name: typeof root.name === "string" ? root.name : "",
        driveId: typeof root.driveId === "string" ? root.driveId : null,
        driveName: typeof root.driveName === "string" ? root.driveName : null,
        enabled: root.enabled === true,
      })) : [],
    };
  }

  async saveSettings() {
    if (this.legacy) throw new Error("Migrate or sign out of the legacy credentials before saving settings.");
    const snapshot = {
      accountId: this.settings.accountId, vaultId: this.settings.vaultId, itemId: this.settings.itemId,
      connected: this.settings.connected, accountEmail: this.settings.accountEmail,
      roots: this.settings.roots.map(({ id, name, driveId, driveName, enabled }) => ({ id, name, driveId, driveName, enabled })),
    };
    const save = this.saveQueue.catch(() => {}).then(() => this.saveData(snapshot));
    this.saveQueue = save;
    await save;
  }

  get isConnected(): boolean { return this.settings.connected && this.credentials !== null && !this.sessionValidationPending && this.sessionValidated && this.connectionProblem !== "authorization"; }
  get connectionMessage(): string {
    if (this.connectionProblem === "authorization") return "Google authorization expired or was revoked. Reconnect to Google Drive.";
    if (this.connectionProblem === "transient") return "Could not reach Google Drive. Check your connection and retry.";
    return this.credentialMessage;
  }
  async retryConnection(): Promise<void> {
    const generation = this.generation;
    const loadingCredentials = !this.credentials || this.sessionLoad !== null;
    try {
      if (loadingCredentials) await this.loadCredentialSession();
      else { await this.getAccessToken(); if (generation !== this.generation) return; this.connectionProblem = null; this.sessionValidated = true; }
      if (generation !== this.generation) return;
      if (this.isConnected) await this.refreshFolderCache();
    } catch (error) {
      if (generation === this.generation) {
        if (!loadingCredentials) {
          this.connectionProblem = error instanceof GoogleAuthorizationError ? "authorization" : error instanceof CredentialSessionError ? "credentials" : "transient";
          if (error instanceof CredentialSessionError) this.credentialMessage = error.message;
        }
        new Notice(this.connectionMessage); this.folderCache.notify();
      }
    }
  }

  async migrateLegacy(): Promise<void> {
    if (this.migration) return this.migration;
    if (!this.legacy) return;
    this.migrationSource = this.legacy;
    const attempt = this.performMigration(this.legacy, this.generation);
    this.migration = attempt;
    try { await attempt; } finally { if (this.migration === attempt) { this.migration = null; this.migrationSource = null; } }
  }

  private async performMigration(legacy: Record<string, unknown>, generation: number): Promise<void> {
    const disconnectEpoch = this.disconnectEpoch;
    const check = () => { if (generation !== this.generation) throw new Error("Migration canceled."); };
    const previousConnected = this.settings.connected;
    try {
      const credentials: Credentials = {
        clientId: typeof legacy.clientId === "string" ? legacy.clientId : "", clientSecret: typeof legacy.clientSecret === "string" ? legacy.clientSecret : "",
        refreshToken: typeof legacy.refreshToken === "string" ? legacy.refreshToken : null,
      };
      const store = this.newStore();
      const existing = await store.read(); check();
      if (existing.clientId !== credentials.clientId || existing.clientSecret !== credentials.clientSecret)
        throw new Error("The selected item credentials do not match the legacy credentials.");
      const candidate = existing.refreshToken || credentials.refreshToken;
      if (!candidate) throw new Error("No refresh token is available for migration.");
      let refreshed = await refreshAccessToken(candidate, existing.clientId, existing.clientSecret); check();
      if (!refreshed.accessToken) throw new Error("Google did not return an access token.");
      let targetToken = refreshed.refreshToken || candidate;
      let saved = existing.refreshToken === targetToken ? existing : await store.writeRefreshToken(targetToken, check);
      check();
      if (existing.refreshToken !== saved.refreshToken) {
        refreshed = await refreshAccessToken(saved.refreshToken!, saved.clientId, saved.clientSecret); check();
        if (!refreshed.accessToken) throw new Error("Google did not return an access token.");
        targetToken = refreshed.refreshToken || saved.refreshToken!;
        if (targetToken !== saved.refreshToken) saved = await store.writeRefreshToken(targetToken, check);
        check();
      }
      this.legacy = null;
      this.settings.connected = true;
      try {
        await this.saveSettings();
        if (generation !== this.generation) {
          // Restore the existing record if teardown occurred during the save.
          try { if (this.unloaded && disconnectEpoch === this.disconnectEpoch) await this.saveData(legacy); }
          catch {
            new Notice("Could not restore settings after canceled migration. Check plugin settings before reconnecting.");
            throw new Error("Could not restore canceled migration.");
          }
          check();
        }
      } catch (error) {
        if (generation === this.generation) { this.legacy = legacy; this.settings.connected = previousConnected; }
        throw error;
      }
      this.store = store; this.credentials = saved;
      this.accessToken = refreshed.accessToken; this.tokenExpiry = refreshed.expiresAt;
      // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
      new Notice("Legacy credentials migrated to 1Password.");
    } catch {
      if (generation === this.generation) {
        // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
        new Notice("Migration failed. Check the 1Password item and Google credentials, then retry. Legacy settings remain unchanged.");
      }
    }
  }

  get authInProgress(): boolean { return this.authAttempt !== null; }
  async setCredentialRef(key: "accountId" | "vaultId" | "itemId", value: string): Promise<void> {
    if (this.authInProgress || this.disconnecting || this.unloaded) return;
    const next = value.trim();
    if (this.settings[key] === next) return;
    this.folderCache.abort(); this.folderCache.clear(); this.clearSession();
    this.settings[key] = next;
    if (!this.hasLegacyCredentials) {
      this.settings.connected = false; this.settings.accountEmail = null; this.connectionProblem = null;
      this.folderCache.notify();
      await this.saveSettings();
    }
  }

  async startDriveAuthFlow(): Promise<void> {
    if (this.disconnecting || this.unloaded) return;
    if (this.authAttempt) return this.authAttempt;
    if (this.legacy) { new Notice("Migrate or sign out of the legacy credentials first."); return; }
    const controller = new AbortController();
    this.authAbort = controller;
    const attempt = this.connect(controller);
    this.authAttempt = attempt;
    try { await attempt; } finally {
      if (this.authAttempt === attempt) this.authAttempt = null;
      if (this.authAbort === controller) this.authAbort = null;
    }
  }

  private async connect(controller: AbortController): Promise<void> {
    const generation = this.generation;
    const disconnectEpoch = this.disconnectEpoch;
    const refs = { accountId: this.settings.accountId, vaultId: this.settings.vaultId, itemId: this.settings.itemId };
    const check = () => {
      if (generation !== this.generation || controller.signal.aborted) throw new Error("Authorization canceled.");
      if (this.settings.accountId !== refs.accountId || this.settings.vaultId !== refs.vaultId || this.settings.itemId !== refs.itemId)
        throw new Error("Credential references changed.");
    };
    let store: CredentialStore | null = null;
    let previousToken: string | null = null;
    let candidate: string | null = null;
    let writeStarted = false;
    const previousConnected = this.settings.connected;
    const previousEmail = this.settings.accountEmail;
    try {
      // Existing startup/renewal writes must finish before this attempt can write.
      // New callers wait for auth, so they cannot start a competing renewal.
      const pendingLoad = this.sessionLoad;
      if (pendingLoad) { await pendingLoad.catch(() => {}); check(); }
      const pendingRenewal = this.renewal;
      if (pendingRenewal) { await pendingRenewal.catch(() => {}); check(); }
      store = this.store || this.newStore();
      const credentials = this.credentials || await store.read(); check();
      previousToken = credentials.refreshToken;
      const result = await startAuthFlow(credentials.clientId, credentials.clientSecret, controller.signal); check();
      if (!result.tokens.refreshToken) throw new Error("Google did not return a refresh token.");
      candidate = result.tokens.refreshToken;
      let saved = credentials;
      if (candidate !== previousToken) {
        writeStarted = true;
        saved = await store.writeRefreshToken(candidate, check); check();
      }
      this.settings.connected = true; this.settings.accountEmail = result.email;
      try { await this.saveSettings(); check(); }
      catch (error) {
        if (generation === this.generation || (this.unloaded && disconnectEpoch === this.disconnectEpoch)) {
          this.settings.connected = previousConnected; this.settings.accountEmail = previousEmail;
          // Undo an in-flight save after unload or changed references.
          if (generation !== this.generation || this.settings.accountId !== refs.accountId || this.settings.vaultId !== refs.vaultId || this.settings.itemId !== refs.itemId)
            await this.saveSettings();
        }
        throw error;
      }
      this.folderCache.abort();
      this.generation++;
      this.sessionValidationPending = false;
      this.renewal = null;
      this.store = store; this.credentials = saved;
      this.accessToken = result.tokens.accessToken; this.tokenExpiry = result.tokens.expiresAt;
      this.connectionProblem = null; this.sessionValidated = true;
      this.folderCache.notify();
      void this.refreshFolderCache();
      new Notice(`Connected as ${result.email}`);
    } catch (error) {
      // Disconnect waits for this operation and removes the token itself. On unload or
      // local save failure, restore only a token still owned by this attempt.
      if (writeStarted && store && (generation === this.generation || (this.unloaded && disconnectEpoch === this.disconnectEpoch))) {
        try {
          const current = await store.read();
          if (current.refreshToken === candidate) await store.writeRefreshToken(previousToken);
        } catch {
          // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
          new Notice("Connection failed and the saved 1Password token could not be restored. Check the dedicated item.");
          return;
        }
      }
      if (generation === this.generation) {
        const messages = { denied: "Google authorization was denied or canceled. Please retry.", timeout: "Authorization timed out after 120 seconds.", listener: "Could not start the local authorization listener.", canceled: "Authorization canceled." };
        const message = error instanceof AuthFlowError ? messages[error.reason] : "Connection failed. Check Google authorization and 1Password access, then retry.";
        new Notice(message);
      }
    }
  }

  async disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting;
    const operation = this.performDisconnect();
    this.disconnecting = operation;
    try { await operation; } finally { if (this.disconnecting === operation) this.disconnecting = null; }
  }

  private async performDisconnect(): Promise<void> {
    this.disconnectEpoch++;
    const store = this.store;
    const authAttempt = this.authAttempt;
    const renewal = this.renewal;
    this.folderCache.abort(); this.folderCache.clear(); this.clearSession();
    this.settings.connected = false; this.settings.accountEmail = null; this.connectionProblem = null;
    this.folderCache.notify();
    const legacy = this.legacy || this.migrationSource; this.legacy = null;
    const refs = { accountId: this.settings.accountId, vaultId: this.settings.vaultId, itemId: this.settings.itemId };
    // Legacy settings have never established ownership of the selected item.
    // Persist no target until it has been checked against the legacy credentials.
    if (legacy) { this.settings.accountId = ""; this.settings.vaultId = ""; this.settings.itemId = ""; }
    try { await this.saveSettings(); }
    catch {
      this.legacy = legacy; Object.assign(this.settings, refs);
      new Notice("Could not save disconnected state. Retry disconnect."); return;
    }
    if (authAttempt) await authAttempt;
    if (renewal) await renewal.catch(() => {});
    if (this.migration) await this.migration;
    if (legacy && !refs.accountId && !refs.vaultId && !refs.itemId) {
      new Notice("Legacy credentials removed locally. No item was selected for token cleanup."); return;
    }
    try {
      const target = store || new CredentialStore(refs);
      if (legacy) {
        const item = await target.read();
        if (item.clientId !== legacy.clientId || item.clientSecret !== legacy.clientSecret)
          throw new Error("The selected item does not match the legacy credentials.");
        Object.assign(this.settings, refs);
        try { await this.saveSettings(); }
        catch { this.settings.accountId = ""; this.settings.vaultId = ""; this.settings.itemId = ""; throw new Error("Could not save the verified item."); }
      }
      await target.writeRefreshToken(null);
      new Notice("Disconnected. Google access was not revoked.");
      // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
    } catch { new Notice("Disconnected locally, but the saved 1Password refresh token could not be removed. Check the item before retrying."); }
  }

  openRootPickerModal(onDone: () => void): void {
    new DriveSelectModal(this, onDone).open();
  }

  removeRoot(rootId: string): void {
    this.settings.roots = this.settings.roots.filter((r) => r.id !== rootId);
    void this.refreshFolderCache();
    void this.saveSettings();
  }

  openAttachedFolder(file: TFile): void {
    const frontmatter =
      this.app.metadataCache.getFileCache(file)?.frontmatter;
    const url = frontmatter?.["googleDriveFolderUrl"] as string | undefined;
    if (!url) {
      new Notice("No Google Drive folder attached to this note.");
      return;
    }
    window.open(url);
  }

  async attachFolderToFile(file: TFile, folder: CachedFolder): Promise<void> {
    if (!this.isSelectableFolder(folder)) return;
    const url = buildFolderUrl(folder.id);
    const staleSelection = new Error("Folder selection is no longer available.");
    try {
      await this.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
        if (!this.isSelectableFolder(folder)) throw staleSelection;
        frontmatter["googleDriveFolderUrl"] = url;
      });
    } catch (error) {
      if (error === staleSelection) return;
      throw error;
    }
    new Notice(`Attached: ${folder.name}`);
  }

  isSelectableFolder(folder: CachedFolder): boolean {
    return this.isConnected && this.settings.roots.some((root) => root.enabled && root.id === folder.rootId) && this.folderCache.contains(folder);
  }

  async refreshFolderCache(): Promise<CrawlOutcome> {
    const enabledRoots = this.settings.roots.filter((r) => r.enabled);
    if (!this.isConnected) { this.folderCache.abort(); this.folderCache.clear(); return "canceled"; }
    const pending = this.folderCache.crawlRoots(enabledRoots, () => this.getAccessToken());
    const revision = this.folderCache.revision;
    const outcome = await pending;
    if (revision !== this.folderCache.revision) return "canceled";
    if (outcome === "failed") {
      this.connectionProblem = this.folderCache.failure;
      if (this.connectionProblem === "credentials") this.credentialMessage = this.folderCache.error!;
    } else if (outcome === "success" && this.connectionProblem === "transient") this.connectionProblem = null;
    this.folderCache.notify();
    return outcome;
  }

  async getAccessToken(allowDuringAuth = false): Promise<string> {
    if (!this.credentials?.refreshToken) throw new Error("Credentials unavailable. Unlock 1Password and reload the plugin.");
    if (this.accessToken && this.tokenExpiry && Date.now() < this.tokenExpiry - 60_000) return this.accessToken;
    if (this.renewal) return this.renewal;
    if (this.authAttempt && !allowDuringAuth) {
      const generation = this.generation;
      await this.authAttempt;
      if (generation !== this.generation || this.unloaded) throw new Error("Session ended.");
      return this.getAccessToken(true);
    }
    const credentials = this.credentials;
    const generation = this.generation;
    const disconnectEpoch = this.disconnectEpoch;
    const renewal = (async () => {
      let refreshed: Awaited<ReturnType<typeof refreshAccessToken>>;
      try { refreshed = await refreshAccessToken(credentials.refreshToken!, credentials.clientId, credentials.clientSecret); }
      catch (error) {
        if (generation !== this.generation) throw new Error("Session ended.");
        if (error instanceof GoogleAuthorizationError) throw error;
        throw new GoogleRequestError();
      }
      if (!refreshed.accessToken) throw new GoogleRequestError();
      if (generation !== this.generation) throw new Error("Session ended.");
      if (refreshed.refreshToken && refreshed.refreshToken !== credentials.refreshToken) {
        if (!this.store) throw new Error("Credential session unavailable. Reload the plugin.");
        const store = this.store;
        const check = () => { if (generation !== this.generation) throw new Error("Session ended."); };
        try { await store.writeRefreshToken(refreshed.refreshToken, check); check(); }
        catch (error) {
          if (this.unloaded && disconnectEpoch === this.disconnectEpoch) {
            try {
              const current = await store.read();
              if (current.refreshToken === refreshed.refreshToken) await store.writeRefreshToken(credentials.refreshToken);
            } catch {
              // eslint-disable-next-line obsidianmd/ui/sentence-case -- 1Password is a product name.
              new Notice("Could not restore the saved 1Password token after unload. Check the dedicated item.");
            }
          }
          if (generation !== this.generation) throw error;
          throw new CredentialSessionError();
        }
        credentials.refreshToken = refreshed.refreshToken;
      }
      this.accessToken = refreshed.accessToken; this.tokenExpiry = refreshed.expiresAt;
      return refreshed.accessToken;
    })();
    this.renewal = renewal;
    try { return await renewal; } finally { if (this.renewal === renewal) this.renewal = null; }
  }
}
