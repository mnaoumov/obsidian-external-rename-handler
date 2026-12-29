import type { FSWatcher } from 'chokidar';
import type {
  Dirent,
  Stats
} from 'node:fs';

import { castTo } from '@mnaoumov/typescript-lib/object-utils';
import {
  lstat,
  readdir
} from 'node:fs/promises';
import {
  relative,
  resolve,
  sep
} from 'node:path';

type ObservationEngine = FSWatcher['handler'];

type ObservedPathFact = ReturnType<FSWatcher['tree']['observed']['get']>;

interface RecursiveRescanConstructorParams {
  readonly baseDepth: number;
  readonly helper: WatchHelper;
  readonly root: string;
  readonly watcher: FSWatcher;
}

interface RescanEntry {
  readonly isDirectory: boolean;
  // What `chokidar`'s maps know the entry by: its absolute path with forward slashes.
  readonly key: string;
  readonly path: string;
}

type RescanRecursiveTreeParameters = Parameters<ObservationEngine['rescanRecursiveTree']>;

type WatchHelper = RescanRecursiveTreeParameters[1];

/**
 * How many entries are read from the disk at once. All their callbacks can land in one turn of the event loop, so this
 * also bounds how long one turn takes.
 */
const BATCH_SIZE = 32;

const MISSING_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * Compares a recursively watched folder with what `chokidar` knows about it, and lets `chokidar` reconcile only the
 * paths that differ.
 */
class RecursiveRescan {
  private readonly baseDepth: number;
  private readonly helper: WatchHelper;
  private readonly missingPaths: string[] = [];
  private readonly pendingEntries: RescanEntry[];
  private readonly root: string;
  private readonly watcher: FSWatcher;

  public constructor(params: RecursiveRescanConstructorParams) {
    this.baseDepth = params.baseDepth;
    this.helper = params.helper;
    this.root = params.root;
    this.watcher = params.watcher;
    this.pendingEntries = [{ isDirectory: true, key: resolve(params.root).replaceAll(sep, '/'), path: params.root }];
  }

  public async run(): Promise<void> {
    while (this.pendingEntries.length > 0) {
      if (!this.isActive()) {
        return;
      }
      const changedPaths = await Promise.all(
        this.pendingEntries.splice(-BATCH_SIZE).map(async (entry) => entry.isDirectory ? this.checkFolder(entry) : this.checkFile(entry))
      );
      for (const path of changedPaths.flat()) {
        await this.reconcile(path);
      }
    }

    // A moved file is told from a deleted one by its new path being reported first, wherever in the tree that is.
    for (const path of this.missingPaths) {
      await this.reconcile(path);
    }
  }

  private async checkFile({ key, path }: RescanEntry): Promise<string[]> {
    const { tree } = this.watcher;
    try {
      const stats = await lstat(path);
      if (!stats.isFile() || isObservedFile(tree.observed.get(key), stats)) {
        return [];
      }
      return tree.changedSinceObserved(path, stats) ? [path] : [];
    } catch (error) {
      this.handleReadError(path, error);
      return [];
    }
  }

  private async checkFolder({ key, path }: RescanEntry): Promise<string[]> {
    let children: Dirent[];
    try {
      children = await readdir(path, { withFileTypes: true });
    } catch (error) {
      this.handleReadError(path, error);
      return [];
    }

    const { tree } = this.watcher;
    const trackedNames = new Set((tree.watched.get(key) ?? tree.peekDirectory(path))?.getChildren());
    const newPaths: string[] = [];
    for (const child of children) {
      const { name } = child;
      const childPath = path + sep + name;
      if (!trackedNames.delete(name)) {
        newPaths.push(childPath);
        continue;
      }
      const isDirectory = child.isDirectory();
      if (isDirectory || child.isFile()) {
        this.pendingEntries.push({ isDirectory, key: `${key}/${name}`, path: childPath });
      }
    }
    for (const name of trackedNames) {
      this.missingPaths.push(path + sep + name);
    }
    return newPaths;
  }

  private handleReadError(path: string, error: unknown): void {
    // An entry that is there but cannot be read has not been deleted, and the root's own removal is its parent's to report.
    if (path !== this.root && MISSING_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
      this.missingPaths.push(path);
    }
  }

  private isActive(): boolean {
    return this.watcher.handler.isHelperActive(this.helper, this.root);
  }

  private async reconcile(path: string): Promise<void> {
    type NativeTrigger = NonNullable<WatchHelper['observationTrigger']>;
    await this.watcher.handler.reconcileNativeTrigger(
      this.root,
      this.helper,
      {
        kind: 'native',
        observedAt: performance.now(),
        rawEvent: 'change',
        relativePath: relative(this.root, path),
        resource: castTo<NativeTrigger['resource']>(this.root),
        sequence: Number.MAX_SAFE_INTEGER
      },
      undefined,
      this.baseDepth
    );
  }
}

/**
 * Makes a watcher's rescan of a recursively watched folder cheap.
 *
 * A burst of changes overflows the operating system's buffer, which Node reports as one change with no file name, and
 * `chokidar` 6 then scans the whole folder again. Its own rescan resolves the path of every entry several times over, and
 * goes over all of them again at the end without yielding: on a folder of 35,000 files that alone took a
 * third of a second of processor time on the main thread.
 *
 * @param watcher - The watcher.
 */
export function replaceRecursiveRescan(watcher: FSWatcher): void {
  watcher.handler.rescanRecursiveTree = async (root, helper, baseDepth): Promise<void> => {
    await new RecursiveRescan({ baseDepth, helper, root, watcher }).run();
  };
}

/**
 * Checks whether a file is as `chokidar` last saw it, which nearly every file of a rescan is. Anything else is left for
 * `chokidar` itself to judge, which first resolves the file's path.
 *
 * @param fact - What `chokidar` last saw.
 * @param stats - The file's current stats.
 * @returns Whether the file is unchanged.
 */
function isObservedFile(fact: ObservedPathFact, stats: Stats): boolean {
  return fact?.kind === 'file' && fact.size === stats.size && fact.mtimeMs === stats.mtimeMs && fact.ino === stats.ino;
}
