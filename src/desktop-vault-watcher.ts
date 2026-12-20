import type {
  ChokidarOptions,
  FSWatcher,
  FSWatcherEventMap
} from 'chokidar';
import type {
  BigIntStats,
  Stats
} from 'node:fs';

import { invokeAsyncSafely } from '@mnaoumov/typescript-lib/async';
import { getDebugger } from '@mnaoumov/typescript-lib/debug';
import { normalizeOptionalProperties } from '@mnaoumov/typescript-lib/object-utils';
import {
  readdir,
  stat
} from 'node:fs/promises';
import {
  isAbsolute,
  join,
  relative,
  sep
} from 'node:path';

import { watch } from './desktop-chokidar-watch.ts';
import { isDotFile } from './dot-file.ts';

/**
 * A change the vault watcher reports.
 */
export interface VaultWatcherEvent {
  readonly event: VaultWatcherEventName;
  // The path relative to the vault root, in the platform's separators, as `chokidar` reports it.
  readonly path: string;
  // `chokidar` 6 declares `Stats`, but on Windows an `add` from a directory scan carries `BigIntStats`, on either backend.
  readonly stats?: BigIntStats | Stats;
}

// `chokidar` 6 no longer exports `EventName` from any public entry point.
export type VaultWatcherEventName = FSWatcherEventMap['all'][0];

/**
 * The `chokidar` options the vault watcher passes through. It sets `cwd` and `ignored` itself, over any given, and
 * `depth` must be left out, since a depth makes `chokidar` 6 watch every folder on its own.
 */
export type VaultWatcherOptions = ChokidarOptions;

/**
 * The parameters of {@link watchVault}.
 */
export interface WatchVaultParams {
  readonly basePath: string;
  readonly onError: (error: unknown) => void;
  readonly onEvent: ($event: VaultWatcherEvent) => void;
  readonly options: VaultWatcherOptions;
}

interface RawEventDetails {
  readonly watchedPath?: string;
}

type VaultWatcherConstructorParams = WatchVaultParams;

type VaultWatcherCreateWatcherOptions = ChokidarOptions;

/**
 * The debug namespace that logs each nameless invalidation, after which `chokidar` reconciles the whole watched scope.
 */
export const WATCHER_DEBUG_NAMESPACE = 'external-rename-handler:watcher';

/**
 * Watches the vault without one recursive watch over its root.
 *
 * A recursive `fs.watch` over the root receives every change under the dot folders too, which `ignored` can only hide
 * after the fact. A burst of them, such as a commit or a `git annex sync` writing `.git/objects`, overflows the
 * operating system's buffer, and Node reports the overflow as one change with no file name. `chokidar` 6 cannot tell
 * what such a change was about, so it walks the whole vault again, which on a vault of 91,000 files allocated 3.7 GB.
 *
 * So the root itself is watched alone (`depth: 0`, which makes `chokidar` 6 pick a per-directory watch), and every
 * top-level folder that is not a dot folder gets a watcher of its own, recursive where the platform has one. Nothing
 * watches a dot folder, so its bursts never reach this process, and an overflow inside one content folder walks only
 * that folder.
 *
 * The root watch owns the top-level folders' own `addDir` and `unlinkDir`. A folder that appears gets a watcher that
 * reports what is already in it (`ignoreInitial: false`), exactly as a single recursive watch reports a new folder's
 * tree, and with `chokidar`'s own ordering of its subscription and its scan. A folder that disappears loses its watcher
 * at once: on Windows the watch handle follows the folder to its new name and would go on reporting changes under the
 * old one.
 */
export class VaultWatcher {
  private readonly debug = getDebugger(WATCHER_DEBUG_NAMESPACE);
  private readonly folderWatchers = new Map<string, FSWatcher>();
  private isClosed = false;
  private readonly options: ChokidarOptions;
  private readonly rootWatcher: FSWatcher;

  public constructor(private readonly params: VaultWatcherConstructorParams) {
    this.options = {
      ...params.options,
      cwd: params.basePath,
      ignored: (path: string): boolean => isIgnoredInVault(params.basePath, path)
    };

    this.rootWatcher = this.createWatcher('.', { ...this.options, depth: 0 });
    this.rootWatcher.on('all', ($event: VaultWatcherEventName, path: string, stats?: Stats) => {
      this.handleRootEvent(normalizeOptionalProperties<VaultWatcherEvent>({ event: $event, path, stats }));
    });
  }

  /**
   * Stops watching.
   */
  public async close(): Promise<void> {
    this.isClosed = true;
    const watchers = [this.rootWatcher, ...this.folderWatchers.values()];
    this.folderWatchers.clear();
    await Promise.all(watchers.map(async (watcher) => watcher.close()));
  }

  /**
   * Watches the top-level folders there are now.
   *
   * The root watch is already running, so a folder created from here on arrives as its `addDir`, and a folder is never
   * watched twice.
   */
  public async watchTopLevelFolders(): Promise<void> {
    for (const folder of await readTopLevelFolders(this.params.basePath)) {
      this.watchFolder(folder, false);
    }
  }

  private createWatcher(paths: string, options: VaultWatcherCreateWatcherOptions): FSWatcher {
    const watcher = watch(paths, options);
    watcher.on('error', this.params.onError);
    watcher.on('raw', this.logNamelessInvalidation.bind(this));
    return watcher;
  }

  private emit($event: VaultWatcherEvent): void {
    if (this.isClosed) {
      return;
    }
    this.params.onEvent($event);
  }

  private handleRootEvent($event: VaultWatcherEvent): void {
    const { event: name, path } = $event;
    if (isTopLevelEntry(path)) {
      if (name === 'unlinkDir') {
        this.unwatchFolder(path);
      }
      this.emit($event);
      if (name === 'addDir') {
        this.watchFolder(path, true);
      }
      return;
    }
    this.emit($event);
  }

  private logNamelessInvalidation(rawEvent: string, path: null | string | undefined, details: unknown): void {
    if (path) {
      return;
    }
    const watchedPath = (details as RawEventDetails | undefined)?.watchedPath ?? '';
    const scope = toVaultPath(this.params.basePath, watchedPath) || '/';
    this.debug('A nameless %s invalidated "%s": chokidar reconciles all of it again.', rawEvent, scope);
  }

  private unwatchFolder(folder: string): void {
    const watcher = this.folderWatchers.get(folder);
    if (!watcher) {
      return;
    }
    this.folderWatchers.delete(folder);
    invokeAsyncSafely(async () => watcher.close());
  }

  private watchFolder(folder: string, isNew: boolean): void {
    if (this.isClosed || this.folderWatchers.has(folder)) {
      return;
    }
    const watcher = this.createWatcher(folder, isNew ? { ...this.options, ignoreInitial: false } : this.options);
    watcher.on('all', ($event: VaultWatcherEventName, path: string, stats?: Stats) => {
      // The root watch reports the folder itself, and a watcher already replaced reports nothing more.
      if (isTopLevelEntry(path) || this.folderWatchers.get(folder) !== watcher) {
        return;
      }
      this.emit(normalizeOptionalProperties<VaultWatcherEvent>({ event: $event, path, stats }));
    });
    this.folderWatchers.set(folder, watcher);
  }
}

/**
 * Reduces a path `chokidar` hands `ignored` to its part inside the vault.
 *
 * `chokidar` 6 hands `ignored` absolute paths, so a dot folder anywhere above the vault would hide the whole vault, and
 * it also asks about the vault's own ancestors, which are outside the vault and never a dot file of it.
 *
 * @param basePath - The vault root.
 * @param path - The path.
 * @returns The path inside the vault, or an empty string for a path outside it.
 */
export function toVaultPath(basePath: string, path: string): string {
  if (!isAbsolute(path)) {
    return path;
  }
  const vaultPath = relative(basePath, path);
  return vaultPath === '..' || vaultPath.startsWith(`..${sep}`) || isAbsolute(vaultPath) ? '' : vaultPath;
}

/**
 * Starts watching a vault.
 *
 * @param params - The parameters.
 * @returns The watcher.
 */
export async function watchVault(params: WatchVaultParams): Promise<VaultWatcher> {
  const vaultWatcher = new VaultWatcher(params);
  await vaultWatcher.watchTopLevelFolders();
  return vaultWatcher;
}

function isIgnoredInVault(basePath: string, path: string): boolean {
  return isDotFile(toVaultPath(basePath, path));
}

function isTopLevelEntry(path: string): boolean {
  return path !== '' && path !== '.' && !path.includes('/') && !path.includes('\\');
}

async function readTopLevelFolders(basePath: string): Promise<string[]> {
  const folders: string[] = [];
  for (const entry of await readdir(basePath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    if (entry.isDirectory()) {
      folders.push(entry.name);
    } else if (entry.isSymbolicLink()) {
      try {
        const stats = await stat(join(basePath, entry.name));
        if (stats.isDirectory()) {
          folders.push(entry.name);
        }
      } catch {
        // A dangling link watches nothing.
      }
    }
  }
  return folders;
}
