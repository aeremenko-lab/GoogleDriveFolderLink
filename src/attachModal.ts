import { FuzzySuggestModal, FuzzyMatch, TFile } from "obsidian";
import type GoogleDriveFolderLinkPlugin from "./main";
import type { CachedFolder } from "./types";

export class AttachDriveFolderModal extends FuzzySuggestModal<CachedFolder> {
  plugin: GoogleDriveFolderLinkPlugin;
  file: TFile;
  private unsubscribe: (() => void) | null = null;

  constructor(plugin: GoogleDriveFolderLinkPlugin, file: TFile) {
    super(plugin.app);
    this.plugin = plugin;
    this.file = file;
    this.setPlaceholder("Search Google Drive folders...");
    this.setInstructions(this.buildInstructions());
    this.emptyStateText = this.getEmptyStateText();
  }

  onOpen(): void {
    void super.onOpen();
    this.unsubscribe = this.plugin.folderCache.subscribe(() => {
      this.emptyStateText = this.getEmptyStateText();
      this.setInstructions(this.buildInstructions());
      this.refreshFolderSuggestions();
    });
  }

  private refreshFolderSuggestions(): void {
    // SuggestModal resets its chooser and scrolls to row zero on every refresh.
    // Its refresh and selection APIs are internal to Obsidian.
    const modal = this as unknown as {
      updateSuggestions?: () => void;
      chooser?: {
        values: FuzzyMatch<CachedFolder>[] | null;
        selectedItem: number;
        setSelectedItem(index: number, event: null): void;
      };
    };
    const chooser = modal.chooser;
    const selectedId = chooser?.values?.[chooser.selectedItem]?.item.id;
    const scrollTop = this.resultContainerEl?.scrollTop;
    modal.updateSuggestions?.();
    if (!selectedId || !chooser?.values) return;
    const index = chooser.values.findIndex(match => match.item.id === selectedId);
    if (index < 0) return;
    chooser.setSelectedItem(index, null);
    if (scrollTop !== undefined) this.resultContainerEl.scrollTop = scrollTop;
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    super.onClose();
  }

  private buildInstructions(): { command: string; purpose: string }[] {
    const frontmatter =
      this.app.metadataCache.getFileCache(this.file)?.frontmatter;
    const currentUrl = frontmatter?.["googleDriveFolderUrl"] as string | undefined;
    const instructions = currentUrl ? [{ command: "", purpose: `Currently attached: ${currentUrl}` }] : [];
    if (this.plugin.folderCache.state === "error") instructions.push({ command: "", purpose: this.incompleteText() });
    return instructions;
  }

  private incompleteText(): string {
    return this.plugin.folderCache.failure === "authorization" ? "Folder tree is incomplete. Reconnect in settings." : "Folder tree is incomplete. Retry in settings.";
  }

  private getEmptyStateText(): string {
    const enabledRoots = this.plugin.settings.roots.filter((r) => r.enabled);
    if (enabledRoots.length === 0) {
      return "No Drive roots configured. Open plugin settings to add roots.";
    }
    if (this.plugin.folderCache.state === "crawling") {
      return "Loading folder tree...";
    }
    if (this.plugin.folderCache.state === "error") return this.incompleteText();
    return "No folders found under configured roots.";
  }

  getItems(): CachedFolder[] {
    return this.plugin.folderCache.getAllFolders().filter((folder) => this.plugin.isSelectableFolder(folder));
  }

  getItemText(item: CachedFolder): string {
    return item.name;
  }

  renderSuggestion(match: FuzzyMatch<CachedFolder>, el: HTMLElement): void {
    const folder = match.item;
    el.createDiv({ text: folder.name, cls: "suggestion-title" });
    el.createEl("small", { text: folder.path, cls: "suggestion-note" });
  }

  onChooseItem(item: CachedFolder): void {
    void this.plugin.attachFolderToFile(this.file, item);
  }
}
