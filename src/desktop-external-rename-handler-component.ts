import type { AbortSignalComponent } from '@mnaoumov/obsidian-lib/components/abort-signal-component';
import type { PluginNoticeComponent } from '@mnaoumov/obsidian-lib/components/plugin-notice-component';
import type {
  BigIntStats,
  Stats
} from 'node:fs';
import type {
  App,
  FileSystemAdapter,
  TAbstractFile
} from 'obsidian';

import { registerAsyncEvent } from '@mnaoumov/obsidian-lib/components/async-events-component';
import { LayoutReadyComponent } from '@mnaoumov/obsidian-lib/components/layout-ready-component';
import { CallbackMetadataCacheReadyComponent } from '@mnaoumov/obsidian-lib/components/metadata-cache-ready-component';
import { loop } from '@mnaoumov/obsidian-lib/loop';
import { convertAsyncToSync } from '@mnaoumov/typescript-lib/async';
import { getDebugger } from '@mnaoumov/typescript-lib/debug';
import { printError } from '@mnaoumov/typescript-lib/error';
import {
  noop,
  noopAsync
} from '@mnaoumov/typescript-lib/function';
import { toPosixPath } from '@mnaoumov/typescript-lib/path';
import { ensureNonNullable } from '@mnaoumov/typescript-lib/type-guards';
import { getDataAdapterEx } from '@obsidian-typings/obsidian-public-latest/implementations';
import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  normalizePath,
  TFile
} from 'obsidian';

import type {
  VaultWatcher,
  VaultWatcherEvent
} from './desktop-vault-watcher.ts';
import type { OnFileChangeFunction } from './patches/file-system-adapter-on-file-change-patch-component.ts';
import type { FileStamp } from './path-ino-map.ts';
import type { PluginSettingsComponent } from './plugin-settings-component.ts';

import { doesFolderMtimeTrackNewEntries } from './desktop-folder-mtime-probe.ts';
import { doesNativeWatcherSeeNewEntries } from './desktop-native-watch-probe.ts';
import { watchVault } from './desktop-vault-watcher.ts';
import { isDotFile } from './dot-file.ts';
import { triggerOfflineRename } from './offline-rename-trigger.ts';
import { FileSystemAdapterOnFileChangePatchComponent } from './patches/file-system-adapter-on-file-change-patch-component.ts';
import { PathInoMap } from './path-ino-map.ts';
import { PollingMode } from './plugin-settings.ts';

const NANOSECONDS_PER_MILLISECOND = 1_000_000;

// Logs each file that vanished before the startup pass could `stat` it.
const STARTUP_DEBUG_NAMESPACE = 'external-rename-handler:startup';

interface ExternalRenameHandlerComponentConstructorParams {
  readonly abortSignalComponent: AbortSignalComponent;
  readonly app: App;
  readonly fileSystemAdapter: FileSystemAdapter;
  readonly pluginNoticeComponent: PluginNoticeComponent;
  readonly pluginSettingsComponent: PluginSettingsComponent;
}

interface ExternalRenameHandlerComponentHandleDeletionParams {
  readonly ino: bigint;
  readonly path: string;
  readonly realPath: string;
}

interface ExternalRenameHandlerComponentHandleRenameParams {
  readonly oldPath: string;
  readonly path: string;
  readonly realPath: string;
}

type ExternalRenameHandlerComponentHandleWatcherEventParams = VaultWatcherEvent;

interface ExternalRenameHandlerComponentIndexFileParams {
  readonly file: TAbstractFile;
  readonly isCached: boolean;
  // The path the file object had when the startup pass listed the vault, or `undefined` for one Obsidian added later.
  readonly listedPath: string | undefined;
  readonly offlineRenames: OfflineRename[];
}

interface ExternalRenameHandlerComponentIndexFilesChangedDuringWalkParams {
  // The files whose turn in the walk failed, which are reported already.
  readonly failedFiles: ReadonlySet<TAbstractFile>;
  // The files the walk listed, with the paths they had then.
  readonly listedPaths: ReadonlyMap<TAbstractFile, string>;
  // The renames found so far, to which the ones found here are added.
  readonly offlineRenames: OfflineRename[];
}

interface ExternalRenameHandlerComponentRefreshChangedFileParams {
  readonly path: string;
  readonly realPath: string;
  readonly watcherStats: BigIntStats | Stats;
}

interface OfflineRename {
  readonly file: TAbstractFile;
  readonly newPath: string;
  readonly oldPath: string;
}

export class ExternalRenameHandlerComponent extends LayoutReadyComponent {
  private _originalOnFileChange?: OnFileChangeFunction;

  private readonly abortSignalComponent: AbortSignalComponent;
  private canNativeWatcherSeeNewEntriesPromise?: Promise<boolean>;
  private canPollingSeeNewEntriesPromise?: Promise<boolean>;
  private readonly debug = getDebugger(STARTUP_DEBUG_NAMESPACE);
  private readonly fileSystemAdapter: FileSystemAdapter;

  private pathInoMap = new PathInoMap();

  private readonly pluginNoticeComponent: PluginNoticeComponent;
  private readonly pluginSettingsComponent: PluginSettingsComponent;

  private registerWatcherQueue: Promise<void> = noopAsync();

  private watcher: null | VaultWatcher = null;

  private get originalOnFileChange(): OnFileChangeFunction {
    return ensureNonNullable(this._originalOnFileChange);
  }

  public constructor(params: ExternalRenameHandlerComponentConstructorParams) {
    super(params.app);
    this.abortSignalComponent = params.abortSignalComponent;
    this.fileSystemAdapter = params.fileSystemAdapter;
    this.pluginNoticeComponent = params.pluginNoticeComponent;
    this.pluginSettingsComponent = params.pluginSettingsComponent;
  }

  protected override async onLayoutReady(): Promise<void> {
    // A reload of this component registers a second `onLayoutReady` callback, so this method can run again over a map
    // that already owns an open IndexedDB connection and an armed debounced flush. Dispose the outgoing one before
    // replacing it, and hand the incoming one to the component's own teardown, or the orphan keeps its connection open
    // and fires its flush into a database nobody owns any more.
    await this.pathInoMap.disposeAsync();
    const { abortSignal } = this.abortSignalComponent;
    if (abortSignal.aborted) {
      return;
    }
    this.pathInoMap = this.registerDisposable(new PathInoMap());
    await this.pathInoMap.init(this.app);
    if (this.abortSignalComponent.abortSignal.aborted) {
      return;
    }
    const rootIno = this.pathInoMap.getIno('/');
    const rootStats = await stat(this.fileSystemAdapter.basePath, { bigint: true });
    if (rootIno !== rootStats.ino) {
      this.pathInoMap.clear();
    }

    const cachedPaths = new Set<string>(this.pathInoMap.getPaths());
    const offlineRenames: OfflineRename[] = [];

    // eslint-disable-next-line obsidian-dev-toolkit/no-vault-walk-before-metadata-cache-ready -- The path-inode map must be current before the watcher starts, or an external rename during indexing is read as a delete plus a create; this walk stats paths only, never getFileCache().
    const files = this.app.vault.getAllLoadedFiles();
    const listedPaths = new Map<TAbstractFile, string>(files.map((file) => [file, file.path]));
    const failedFiles = new Set<TAbstractFile>();

    await loop({
      abortSignal: this.abortSignalComponent.abortSignal,
      buildNoticeMessage: ({ item, iterationString }) => `Preparing files ${iterationString} - ${item.path}`,
      items: files,
      pluginNoticeComponent: this.pluginNoticeComponent,
      processItem: async (file) => {
        // The loop reports a file whose turn fails, so the second look below leaves it out and it is not reported twice.
        failedFiles.add(file);
        await this.indexFile({ file, isCached: cachedPaths.has(file.path), listedPath: listedPaths.get(file), offlineRenames });
        failedFiles.delete(file);
      },
      progressBarTitle: 'Initializing...',
      shouldShowProgressBar: true
    });

    // Changes made from the patch below until the watcher runs reach nobody, so the probes, which can take seconds, run
    // before it. Their answers are kept, so starting the watcher does not wait for them again.
    await this.shouldPoll();
    await this.indexFilesChangedDuringWalk({ failedFiles, listedPaths, offlineRenames });
    await this.cleanGonePaths();

    // A patch added once unloading has started would never be removed.
    if (this.isAborted()) {
      return;
    }

    const patch = this.addChild(new FileSystemAdapterOnFileChangePatchComponent(this.fileSystemAdapter));
    this._originalOnFileChange = patch.originalOnFileChange;

    // The patch above suppresses Obsidian's own file-change notifications, so the watcher registered here is the only thing left that
    // reaches the UI. The settings are already loaded by the time the layout is ready, which means the `loadSettings` handler below has
    // missed its event and can no longer be relied on to start the watcher.
    await this.registerWatcher();

    registerAsyncEvent(
      this,
      this.pluginSettingsComponent.on('loadSettings', async () => {
        await this.registerWatcher();
      })
    );

    registerAsyncEvent(
      this,
      this.pluginSettingsComponent.on('saveSettings', async () => {
        await this.registerWatcher();
      })
    );

    this.reportOfflineRenamesOnceIndexed(offlineRenames);
  }

  private async canNativeWatcherSeeNewEntries(): Promise<boolean> {
    // Like the folder time probe below, the answer belongs to the vault's volume and is found once per component.
    this.canNativeWatcherSeeNewEntriesPromise ??= (async (): Promise<boolean> => {
      const canSee = await doesNativeWatcherSeeNewEntries(join(this.fileSystemAdapter.basePath, this.app.vault.configDir));
      if (!canSee) {
        console.warn(
          'External Rename Handler: the native file system watcher reports no change on this drive, such as a network share, so the vault is polled.'
        );
      }
      return canSee;
    })();
    return this.canNativeWatcherSeeNewEntriesPromise;
  }

  private async canPollingSeeNewEntries(): Promise<boolean> {
    // The answer belongs to the vault's volume, so it is found once and not again on every settings save. The probe
    // folder goes in the config folder, which Obsidian hides from the vault, on the volume of the vault root.
    this.canPollingSeeNewEntriesPromise ??= (async (): Promise<boolean> => {
      const canSee = await doesFolderMtimeTrackNewEntries(join(this.fileSystemAdapter.basePath, this.app.vault.configDir));
      if (!canSee) {
        console.warn(
          'External Rename Handler: this drive does not update a folder\'s modification time when a file is created in it, so polling would see no new file. Using the native watcher instead.'
        );
      }
      return canSee;
    })();
    return this.canPollingSeeNewEntriesPromise;
  }

  private async cleanGonePaths(): Promise<void> {
    const gonePaths = this.pathInoMap.getPaths().filter((path) => !this.app.vault.getAbstractFileByPath(path));
    if (gonePaths.length === 0) {
      return;
    }
    await loop({
      abortSignal: this.abortSignalComponent.abortSignal,
      buildNoticeMessage: ({ item, iterationString }) => `Cleaning paths ${iterationString} - ${item}`,
      items: gonePaths,
      pluginNoticeComponent: this.pluginNoticeComponent,
      processItem: (path) => {
        this.pathInoMap.deletePath(path);
      },
      progressBarTitle: 'Cleanup...',
      shouldShowProgressBar: true
    });
  }

  /**
   * Makes sure the inode of a watcher event is exact.
   *
   * NTFS inodes are 64-bit, with a reuse counter in the upper 16 bits, so on a disk in use many are above 2^53. A plain
   * `Stats` rounds those to the nearest number, which neighboring files then share: 60 of 300 notes created in a row did.
   * `chokidar` hands over a plain one for every change that does not come from a directory scan, so the file is looked at
   * once more. That is synchronous, or the event would lose its place among the others.
   *
   * @param realPath - The on-disk path, relative to the vault root.
   * @param stats - The stats the watcher reported.
   * @returns The stats with an exact inode, or `null` when the file cannot be looked at, as when it has moved on already.
   */
  private getExactStats(realPath: string, stats: BigIntStats | Stats): BigIntStats | null | Stats {
    if (typeof stats.ino === 'bigint' || Number.isSafeInteger(stats.ino)) {
      return stats;
    }
    try {
      return statSync(join(this.fileSystemAdapter.basePath, realPath), { bigint: true });
    } catch {
      return null;
    }
  }

  /**
   * Finds the path a file had before it was renamed or moved while Obsidian was closed.
   *
   * Obsidian builds its vault from the disk at startup, so such a file simply exists at its new path, and the links to
   * its old path are left unresolved. Its inode is what still ties the two paths together.
   *
   * @param path - The path of a file the map did not know.
   * @param stats - The stats of that file.
   * @returns The old path, or `null` when the file is not a clean offline rename.
   */
  private getOfflineRenameOldPath(path: string, stats: BigIntStats): null | string {
    const oldPath = this.pathInoMap.getPath(stats.ino);
    // The old path still taken means a hard link, or a new file created where the renamed one used to be. Either way
    // the links to the old path still resolve, and there is nothing to report.
    if (oldPath === null || oldPath === path || this.app.vault.getAbstractFileByPath(oldPath)) {
      return null;
    }

    // A different birth time means the file system handed a freed inode to an unrelated new file, as ext4 readily does.
    // An entry written before birth times were persisted cannot vouch for anything.
    return this.pathInoMap.getBirthtime(oldPath) === toBirthtimeMs(stats) ? oldPath : null;
  }

  private handleDeletion(params: ExternalRenameHandlerComponentHandleDeletionParams): void {
    const { ino, path, realPath } = params;
    if (this.pathInoMap.getPath(ino) !== path) {
      return;
    }
    this.pathInoMap.deletePath(path);
    this.originalOnFileChange(realPath);
  }

  private handleRename(params: ExternalRenameHandlerComponentHandleRenameParams): void {
    const { oldPath, path, realPath } = params;
    const fileEntry = this.fileSystemAdapter.files[oldPath];
    if (!fileEntry) {
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- Need to delete file entry.
    delete this.fileSystemAdapter.files[oldPath];
    fileEntry.realpath = realPath;
    this.fileSystemAdapter.files[path] = fileEntry;
    this.app.vault.onChange('renamed', path, oldPath);

    this.originalOnFileChange(oldPath);
  }

  private handleTopLevelFolderRemoval(folderPath: string): void {
    // A top-level folder has a watch of its own, which is dropped the moment the folder goes, so nothing reports the
    // entries below it. They are reported from the map instead, the deepest first, as `chokidar` reports a removed tree.
    const prefix = `${folderPath}/`;
    const paths = this.pathInoMap.getPaths().filter((path) => path.startsWith(prefix)).sort((a, b) => getDepth(b) - getDepth(a));
    for (const path of paths) {
      this.handleWatcherEvent({ event: 'unlink', path });
    }
  }

  private handleWatcherError(error: unknown): void {
    printError(new Error('File system watcher error', { cause: error }));
    this.originalOnFileChange('/');
  }

  private handleWatcherEvent(params: ExternalRenameHandlerComponentHandleWatcherEventParams): void {
    const { event: $event } = params;
    // The watcher reports the real on-disk path, which can be decomposed (NFD). The map, `adapter.files` and the vault are
    // keyed by the normalized path, as Obsidian's own indexing keys them, while the original `onFileChange` takes the real
    // one and normalizes it itself.
    const realPath = toPosixPath(params.path) || '/';
    const path = normalizePath(realPath);

    if (isDotFile(path)) {
      this.originalOnFileChange(realPath);
      return;
    }

    switch ($event) {
      case 'add':
      case 'addDir': {
        if (path === '/') {
          return;
        }
        const stats = params.stats && this.getExactStats(realPath, params.stats);
        if (!stats) {
          this.originalOnFileChange(realPath);
          return;
        }
        const ino = BigInt(stats.ino);
        const oldPath = this.pathInoMap.getPath(ino);

        if (oldPath === path) {
          return;
        }

        const birthtimeMs = toBirthtimeMs(stats);
        const oldBirthtimeMs = oldPath === null ? null : this.pathInoMap.getBirthtime(oldPath);
        // A different birth time means the file system handed the inode of a file deleted moments ago to an unrelated new
        // one, as ext4 readily does. That is a delete plus a create, and the delete is reported now, because the map no
        // longer leads the pending deletion back to the old path. Reuse within the same millisecond still passes as a
        // rename.
        const isReusedIno = oldBirthtimeMs !== null && oldBirthtimeMs !== birthtimeMs;
        this.pathInoMap.set({ birthtimeMs, ino, path, stamp: $event === 'add' ? toFileStamp(stats) : undefined });

        if (oldPath !== null) {
          this.pathInoMap.deletePath(oldPath);
          if (isReusedIno) {
            this.originalOnFileChange(oldPath);
          } else {
            this.handleRename({ oldPath, path, realPath });
          }
        }

        this.originalOnFileChange(realPath);

        break;
      }
      case 'change': {
        if (params.stats) {
          this.refreshChangedFile({ path, realPath, watcherStats: params.stats });
        }
        this.originalOnFileChange(realPath);
        break;
      }
      case 'unlink':
      case 'unlinkDir': {
        if ($event === 'unlinkDir' && !path.includes('/')) {
          this.handleTopLevelFolderRemoval(path);
        }
        this.scheduleDeletion(path, realPath);
        break;
      }
      default: {
        this.originalOnFileChange(realPath);
        break;
      }
    }
  }

  private async indexFile(params: ExternalRenameHandlerComponentIndexFileParams): Promise<void> {
    const { file, isCached, listedPath, offlineRenames } = params;
    // A rename made inside Obsidian moves the same file object to its new path, even while its `stat` below is awaited.
    const { path } = file;
    if (isDotFile(path) || (isCached && this.isCachedEntryCurrent(file))) {
      return;
    }

    let stats: BigIntStats;
    try {
      // `getFullPath`, never `getFullRealPath`: `file.path` is normalized (NFC), and only `getFullPath` maps it back to
      // the real on-disk name. A decomposed (NFD) name would otherwise point at a file that does not exist.
      stats = await stat(this.fileSystemAdapter.getFullPath(path), { bigint: true });
    } catch (error) {
      if (!isFileNotFoundError(error)) {
        throw error;
      }
      // On a large vault the walk takes a while, and a file listed at its start, such as the temp file of a save, can be
      // gone by its turn. Its old entry stays for now, so that a file renamed away is recognized at its new path.
      this.debug('"%s" is gone since the vault was listed, so it is skipped.', path);
      return;
    }

    // Obsidian has already reported a rename of its own.
    const isRenamedInObsidian = listedPath !== undefined && listedPath !== path;
    if (!isCached && !isRenamedInObsidian) {
      const oldPath = this.getOfflineRenameOldPath(path, stats);
      if (oldPath !== null) {
        offlineRenames.push({ file, newPath: path, oldPath });
      }
    }
    this.pathInoMap.set({
      birthtimeMs: toBirthtimeMs(stats),
      ino: stats.ino,
      path,
      stamp: file instanceof TFile ? toFileStamp(stats) : undefined
    });
  }

  /**
   * Indexes what changed on disk while the startup pass was walking the vault.
   *
   * Until the patch is installed Obsidian's own watcher keeps the vault current, but it reads an external rename as a
   * delete plus a create, and the file at the new path is not in the walk's list. Left out of the map, that file loses its
   * links, and its later removal is reported to nobody. So the vault is compared with the map once more, which stats only
   * the files the map does not describe.
   *
   * @param params - The parameters.
   */
  private async indexFilesChangedDuringWalk(params: ExternalRenameHandlerComponentIndexFilesChangedDuringWalkParams): Promise<void> {
    const { failedFiles, listedPaths, offlineRenames } = params;
    // eslint-disable-next-line obsidian-dev-toolkit/no-vault-walk-before-metadata-cache-ready -- Like the walk before it, this one stats paths only, never getFileCache().
    const files = this.app.vault.getAllLoadedFiles().filter((file) => !isDotFile(file.path) && !failedFiles.has(file) && !this.isCachedEntryCurrent(file));
    if (files.length === 0) {
      return;
    }
    await loop({
      abortSignal: this.abortSignalComponent.abortSignal,
      buildNoticeMessage: ({ item, iterationString }) => `Preparing changed files ${iterationString} - ${item.path}`,
      items: files,
      pluginNoticeComponent: this.pluginNoticeComponent,
      processItem: async (file) => {
        await this.indexFile({
          file,
          isCached: this.pathInoMap.getIno(file.path) !== null,
          listedPath: listedPaths.get(file),
          offlineRenames
        });
      },
      progressBarTitle: 'Initializing...',
      shouldShowProgressBar: true
    });
  }

  private isAborted(): boolean {
    return this.abortSignalComponent.abortSignal.aborted;
  }

  private isCachedEntryCurrent(file: TAbstractFile): boolean {
    // A path recorded before birth times were persisted is stat-ed once more, so that a later offline rename of it can be
    // vouched for. A save that swapped a new copy in for the note while Obsidian was closed gave it a new inode. Obsidian
    // read the note's modification time and size from the disk at startup, so a stamp that still matches them rules that
    // out without a `stat` of ours.
    return this.pathInoMap.getBirthtime(file.path) !== null
      && (!(file instanceof TFile) || isSameStamp(this.pathInoMap.getStamp(file.path), file.stat));
  }

  private refreshChangedFile(params: ExternalRenameHandlerComponentRefreshChangedFileParams): void {
    const { path, realPath, watcherStats } = params;
    // A save that writes a temp file and renames it over the note gives the note a new inode, which `atomic` reports as a
    // `change`. Left stale, the old inode turns the note's next external rename into a delete plus a create. The stamp is
    // kept current too, so the next start does not stat the note again.
    const knownIno = this.pathInoMap.getIno(path);
    if (knownIno !== null && Number(knownIno) === Number(watcherStats.ino) && isSameStamp(this.pathInoMap.getStamp(path), toFileStamp(watcherStats))) {
      return;
    }
    const stats = this.getExactStats(realPath, watcherStats);
    if (stats) {
      this.pathInoMap.set({ birthtimeMs: toBirthtimeMs(stats), ino: BigInt(stats.ino), path, stamp: toFileStamp(stats) });
    }
  }

  private async registerWatcher(): Promise<void> {
    // Starting the watcher awaits the top-level folders, so two calls running at once would each close the same old
    // watcher and leave one of the new ones running unowned. They run one after the other instead.
    const previous = this.registerWatcherQueue;
    const current = previous.then(async () => this.registerWatcherNow());
    this.registerWatcherQueue = current.catch(noop);
    await current;
  }

  private async registerWatcherNow(): Promise<void> {
    const isPolling = await this.shouldPoll();
    if (this.abortSignalComponent.abortSignal.aborted) {
      return;
    }

    if (this.watcher) {
      await this.watcher.close();
    } else {
      this.register(convertAsyncToSync(async () => this.watcher?.close()));
    }

    const adapter = getDataAdapterEx(this.app);
    const { pollingIntervalInMilliseconds } = this.pluginSettingsComponent.settings;

    const watcher = await watchVault({
      basePath: adapter.basePath,
      onError: this.handleWatcherError.bind(this),
      onEvent: this.handleWatcherEvent.bind(this),
      options: {
        // `chokidar` 6 rejects a polling interval that is not positive even on a native backend, so it goes to polling alone.
        ...(isPolling && {
          pollingBinaryInterval: pollingIntervalInMilliseconds,
          pollingInterval: pollingIntervalInMilliseconds
        }),
        // Rename detection reads the inode off every `add`, and `chokidar` 6 passes `stats` only when its backend has them.
        alwaysStat: true,
        // `chokidar` 6 defaults `atomic` to `false` under polling, so it is set explicitly to keep both backends alike.
        atomic: true,
        // `auto` is a recursive `fs.watch` per top-level folder on Windows and macOS, and one per directory elsewhere.
        backend: isPolling ? 'polling' : 'auto',
        ignoreInitial: true,
        persistent: false
      }
    });
    // Unloading may have begun while the top-level folders were read.
    if (this.isAborted()) {
      await watcher.close();
      return;
    }
    this.watcher = watcher;
  }

  /**
   * Reports the renames made while Obsidian was closed, or before the watcher started, the way a live rename is reported: as a vault `rename` event fired
   * once the file is already at its new path, which is what the link handler, bookmarks and the recent files react to.
   *
   * @param offlineRenames - The renames found while indexing the vault.
   */
  private reportOfflineRenames(offlineRenames: readonly OfflineRename[]): void {
    if (this.abortSignalComponent.abortSignal.aborted) {
      return;
    }

    let reportedCount = 0;
    for (const { file, newPath, oldPath } of offlineRenames) {
      // A live change made while the cache was still being built can have moved either path on.
      if (file.path !== newPath || this.app.vault.getAbstractFileByPath(oldPath)) {
        continue;
      }
      triggerOfflineRename(this.app, file, oldPath);
      reportedCount++;
    }

    if (reportedCount > 0) {
      this.pluginNoticeComponent.showNotice(
        `Detected ${String(reportedCount)} ${reportedCount === 1 ? 'rename' : 'renames'} made while Obsidian was closed or starting.`
      );
    }
  }

  /**
   * Reports the offline renames once the metadata cache is clean. Obsidian's own startup pass drops the cache entry of every
   * path that is gone, so by then nothing in the cache still describes the old path, and its `rename` handler has nothing to
   * undo.
   *
   * With nothing to report it does not wait at all, so the indexing notice shows only when a rename is being held back.
   *
   * @param offlineRenames - The renames found while indexing the vault.
   */
  private reportOfflineRenamesOnceIndexed(offlineRenames: readonly OfflineRename[]): void {
    // A child added once unloading has started would never be unloaded itself.
    if (this.isAborted() || offlineRenames.length === 0 || !this.pluginSettingsComponent.settings.shouldDetectOfflineRenames) {
      return;
    }

    this.addChild(
      new CallbackMetadataCacheReadyComponent(this.app, () => {
        this.reportOfflineRenames(offlineRenames);
      }, { pluginNoticeComponent: this.pluginNoticeComponent })
    );
  }

  private scheduleDeletion(path: string, realPath: string): void {
    const ino = this.pathInoMap.getIno(path);
    if (ino === null) {
      // The map keeps one path per inode, so it lacks all but one name of a hard-linked file, and a file that could not be
      // looked at in time. Nobody else reports that such a path is gone, and the vault would keep it for good.
      if (this.app.vault.getAbstractFileByPath(path)) {
        this.originalOnFileChange(realPath);
      }
      return;
    }

    if (this.pluginSettingsComponent.settings.deletionRenameDetectionTimeoutInMilliseconds > 0) {
      window.setTimeout(() => {
        this.handleDeletion({ ino, path, realPath });
      }, this.pluginSettingsComponent.settings.deletionRenameDetectionTimeoutInMilliseconds);
    } else {
      this.handleDeletion({ ino, path, realPath });
    }
  }

  /**
   * Decides between the polling and the native backend.
   *
   * Polling `stat`s every file of the vault per interval on the renderer's main thread, about half a core on a vault of
   * 71,000 files at a 20 s interval. On a local disk the native backend sees every external change, bursts included, so
   * `Auto` polls only where the native watcher reports nothing, such as a network share. Polling itself sees a new entry
   * only through its folder's modification time, which the FAT32 and exFAT drivers of Windows never change, so it is not
   * used there in any mode.
   *
   * @returns Whether to poll.
   */
  private async shouldPoll(): Promise<boolean> {
    const { pollingIntervalInMilliseconds, pollingMode } = this.pluginSettingsComponent.settings;
    if (pollingMode === PollingMode.Never || pollingIntervalInMilliseconds <= 0) {
      return false;
    }
    if (pollingMode === PollingMode.Auto && await this.canNativeWatcherSeeNewEntries()) {
      return false;
    }
    return this.canPollingSeeNewEntries();
  }
}

function getDepth(path: string): number {
  return path.split('/').length;
}

function isFileNotFoundError(error: unknown): boolean {
  return (error as null | Partial<NodeJS.ErrnoException>)?.code === 'ENOENT';
}

function isSameStamp(stamp: FileStamp | null, other: FileStamp): boolean {
  return stamp?.mtime === other.mtime && stamp.size === other.size;
}

// Whole milliseconds, because a bigint `birthtimeMs` is truncated to them while the plain one carries a fraction, and the
// two must compare equal for the same file.
function toBirthtimeMs(stats: BigIntStats | Stats): number {
  return Math.floor(Number(stats.birthtimeMs));
}

// Rounded the way Obsidian rounds `TFile.stat.mtime`. A bigint `mtimeMs` is truncated, so its nanoseconds are rounded
// instead.
function toFileStamp(stats: BigIntStats | Stats): FileStamp {
  return {
    mtime: Math.round('mtimeNs' in stats ? Number(stats.mtimeNs) / NANOSECONDS_PER_MILLISECOND : stats.mtimeMs),
    size: Number(stats.size)
  };
}
