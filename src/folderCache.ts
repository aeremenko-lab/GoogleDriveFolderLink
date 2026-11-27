import type { CachedFolder, DriveRoot } from "./types";
import { listFolders } from "./driveApi";
import { GoogleAuthorizationError, CredentialSessionError } from "./auth";

export type CrawlOutcome = "success" | "failed" | "canceled";
export type CrawlState = "idle" | "crawling" | "error";

export class FolderCache {
  private cache = new Map<string, CachedFolder>();
  private _state: CrawlState = "idle";
  private _error: string | null = null;
  failure: "authorization" | "credentials" | "transient" | null = null;
  private generation = 0;
  private listeners = new Set<() => void>();

  get revision(): number { return this.generation; }
  get state(): CrawlState { return this._state; }
  get error(): string | null { return this._error; }
  getAllFolders(): CachedFolder[] { return Array.from(this.cache.values()); }
  contains(folder: CachedFolder): boolean { return this.cache.get(folder.id) === folder; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  notify(): void { for (const listener of [...this.listeners]) listener(); }
  private changed(): void { this.notify(); }

  clear(): void { this.cache.clear(); this.changed(); }
  abort(): void {
    this.generation++;
    this._state = "idle";
    this._error = null;
    this.failure = null;
  }

  async crawlRoots(roots: DriveRoot[], getAccessToken: () => Promise<string>): Promise<CrawlOutcome> {
    this.abort();
    const generation = this.generation;
    const current = () => generation === this.generation;
    const enabled = roots.filter((root) => root.enabled).map((root) => ({ ...root }));
    if (enabled.length) this._state = "crawling";
    this.clear();
    if (!enabled.length) return "success";
    try {
      for (const root of enabled) {
        if (!current()) return "canceled";
        await this.crawlRoot(root, getAccessToken, current);
        if (!current()) return "canceled";
      }
      if (current()) { this._state = "idle"; this.changed(); }
      return "success";
    } catch (e) {
      if (current()) {
        this._state = "error";
        this.failure = e instanceof GoogleAuthorizationError ? "authorization" : e instanceof CredentialSessionError ? "credentials" : "transient";
        this._error = this.failure === "authorization" ? "Google authorization expired or was revoked. Reconnect to Google Drive." : this.failure === "credentials" ? "Could not save the replacement refresh token in 1Password. Unlock the app and check item access, then retry." : "Could not reach Google Drive. Check your connection and retry.";
        this.changed();
        return "failed";
      }
      return "canceled";
    }
  }

  private async crawlRoot(root: DriveRoot, getAccessToken: () => Promise<string>, current: () => boolean): Promise<void> {
    const queue = [{ parentId: root.id, parentPath: root.name }];
    const visited = new Set<string>();
    while (queue.length > 0 && current()) {
      const batch = queue.splice(0, 5);
      const results = await Promise.all(batch.map(async ({ parentId, parentPath }) => {
        const token = await getAccessToken();
        if (!current()) return [];
        const folders = await listFolders(token, parentId, root.driveId);
        if (!current()) return [];
        return folders.map((folder) => ({ folder, path: `${parentPath}/${folder.name}` }));
      }));
      if (!current()) return;
      for (const entries of results) {
        for (const { folder, path } of entries) {
          if (!current()) return;
          if (visited.has(folder.id)) continue;
          visited.add(folder.id);
          const cached: CachedFolder = {
            id: folder.id, name: folder.name,
            parentId: folder.parents?.[0] ?? null, rootId: root.id, path,
          };
          this.cache.set(folder.id, cached);
          queue.push({ parentId: folder.id, parentPath: path });
        }
      }
      this.changed();
      if (queue.length > 0) {
        await new Promise((resolve) => activeWindow.setTimeout(resolve, 100));
        if (!current()) return;
      }
    }
  }
}
