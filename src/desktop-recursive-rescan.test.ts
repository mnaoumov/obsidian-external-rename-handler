import type { FSWatcher } from 'chokidar';

import { noopAsync } from '@mnaoumov/typescript-lib/function';
import { castTo } from '@mnaoumov/typescript-lib/object-utils';
import {
  join,
  resolve,
  sep
} from 'node:path';
import {
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

const ROOT = resolve('/vault', 'root');
const BASE_DEPTH = 0;

const hoisted = vi.hoisted(() => ({
  // Error codes by absolute path, for an entry that is listed but cannot be read.
  errorCodes: new Map<string, string>(),
  // Directory listings by absolute path.
  folders: new Map<string, Record<string, 'file' | 'folder' | 'link'>>(),
  pendingReadCounts: { current: 0, max: 0 },
  // What every file on the disk looks like.
  stats: { ino: 1, mtimeMs: 1000, size: 10 }
}));

vi.mock('node:fs/promises', () => {
  function fail(code: string): never {
    throw Object.assign(new Error(code), code === 'NO_CODE' ? {} : { code });
  }

  const mock = {
    lstat: vi.fn(async (path: string) => {
      hoisted.pendingReadCounts.current++;
      hoisted.pendingReadCounts.max = Math.max(hoisted.pendingReadCounts.max, hoisted.pendingReadCounts.current);
      await noopAsync();
      hoisted.pendingReadCounts.current--;
      const code = hoisted.errorCodes.get(path);
      if (code) {
        fail(code);
      }
      return { ...hoisted.stats, isFile: (): boolean => true };
    }),
    readdir: vi.fn(async (path: string) => {
      await noopAsync();
      const code = hoisted.errorCodes.get(path);
      if (code) {
        fail(code);
      }
      return Object.entries(hoisted.folders.get(path) ?? fail('ENOENT')).map(([name, kind]) => ({
        isDirectory: (): boolean => kind === 'folder',
        isFile: (): boolean => kind === 'file',
        name
      }));
    })
  };
  return { ...mock, default: mock };
});

// eslint-disable-next-line import-x/first -- vi.mock must precede the import of the module under test.
import { replaceRecursiveRescan } from './desktop-recursive-rescan.ts';

describe('replaceRecursiveRescan', () => {
  type ReconcileNativeTrigger = FSWatcher['handler']['reconcileNativeTrigger'];
  type WatchHelper = Parameters<ReconcileNativeTrigger>[1];
  type EntryKind = 'file' | 'folder' | 'link';
  const helper = castTo<WatchHelper>({});
  const changedPaths = new Set<string>();
  const hasChangedSinceObserved = vi.fn((path: string) => changedPaths.has(path));
  const observed = new Map<string>();
  const trackedFolders = new Map<string, string[]>();
  const isHelperActive = vi.fn(() => true);
  const peekDirectory = vi.fn((path: string) => toDirectory(trackedFolders.get(path)));
  const reconcileNativeTrigger = vi.fn<ReconcileNativeTrigger>(() => noopAsync());

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.errorCodes.clear();
    hoisted.folders.clear();
    hoisted.pendingReadCounts.max = 0;
    changedPaths.clear();
    observed.clear();
    trackedFolders.clear();
    isHelperActive.mockReturnValue(true);
  });

  function setFolder(path: string, entries: Record<string, EntryKind>, trackedNames: string[] = Object.keys(entries)): void {
    hoisted.folders.set(join(ROOT, path), entries);
    trackedFolders.set(join(ROOT, path), trackedNames);
  }

  function toDirectory(names: string[] | undefined): unknown {
    return names && { getChildren: (): string[] => names };
  }

  // `chokidar`'s own maps know a path by its absolute form with forward slashes.
  function toKey(path: string): string {
    return path.replaceAll(sep, '/');
  }

  async function rescan(watched = new Map([...trackedFolders].map(([path, names]) => [toKey(path), toDirectory(names)]))): Promise<(null | string)[]> {
    const watcher = castTo<FSWatcher>({
      handler: { isHelperActive, reconcileNativeTrigger },
      tree: { changedSinceObserved: hasChangedSinceObserved, observed, peekDirectory, watched }
    });
    replaceRecursiveRescan(watcher);
    await watcher.handler.rescanRecursiveTree(ROOT, helper, BASE_DEPTH);
    return reconcileNativeTrigger.mock.calls.map(([, , trigger]) => trigger.relativePath);
  }

  it('should reconcile nothing when nothing differs', async () => {
    setFolder('', { 'folder': 'folder', 'link': 'link', 'note.md': 'file' });
    setFolder('folder', { 'nested.md': 'file' });

    expect(await rescan()).toEqual([]);
  });

  it('should reconcile a changed file by its path', async () => {
    setFolder('', { folder: 'folder' });
    setFolder('folder', { 'changed.md': 'file', 'same.md': 'file' });
    changedPaths.add(join(ROOT, 'folder', 'changed.md'));

    expect(await rescan()).toEqual([join('folder', 'changed.md')]);
    expect(reconcileNativeTrigger).toHaveBeenCalledWith(
      ROOT,
      helper,
      expect.objectContaining({ kind: 'native', rawEvent: 'change', resource: ROOT }),
      undefined,
      BASE_DEPTH
    );
  });

  it('should look an unchanged entry up without having its path resolved', async () => {
    setFolder('', { folder: 'folder' });
    setFolder('folder', { 'same.md': 'file' });
    observed.set(toKey(join(ROOT, 'folder', 'same.md')), { kind: 'file', ...hoisted.stats });

    expect(await rescan()).toEqual([]);
    expect(hasChangedSinceObserved).not.toHaveBeenCalled();
    expect(peekDirectory).not.toHaveBeenCalled();
  });

  it.each([
    { ino: 2 },
    { kind: 'directory' },
    { mtimeMs: 2000 },
    { size: 20 }
  ])('should let the watcher judge a file that was last seen with %o', async (difference) => {
    setFolder('', { 'note.md': 'file' });
    const path = join(ROOT, 'note.md');
    observed.set(toKey(path), { kind: 'file', ...hoisted.stats, ...difference });

    expect(await rescan()).toEqual([]);

    changedPaths.add(path);
    expect(await rescan()).toEqual(['note.md']);
  });

  it('should ask the watcher for a folder it knows by another key', async () => {
    setFolder('', { 'note.md': 'file' });

    expect(await rescan(new Map())).toEqual([]);
    expect(peekDirectory).toHaveBeenCalledWith(ROOT);
  });

  it('should reconcile a new folder without listing it', async () => {
    setFolder('', { 'new': 'folder', 'new.md': 'file' }, []);

    expect(await rescan()).toEqual(['new', 'new.md']);
  });

  it('should list a folder that was not tracked as one', async () => {
    setFolder('', { folder: 'folder' });
    setFolder('folder', { 'note.md': 'file' });
    trackedFolders.delete(join(ROOT, 'folder'));

    expect(await rescan()).toEqual([join('folder', 'note.md')]);
  });

  it('should reconcile every new path before any missing one', async () => {
    setFolder('', { a: 'folder', b: 'folder' });
    setFolder('a', { 'from-b.md': 'file' }, ['to-b.md']);
    setFolder('b', { 'to-b.md': 'file' }, ['from-b.md']);

    const paths = await rescan();

    const NEW_PATH_COUNT = 2;
    expect(new Set(paths.slice(0, NEW_PATH_COUNT))).toEqual(new Set([join('a', 'from-b.md'), join('b', 'to-b.md')]));
    expect(new Set(paths.slice(NEW_PATH_COUNT))).toEqual(new Set([join('a', 'to-b.md'), join('b', 'from-b.md')]));
  });

  it('should reconcile an entry that disappears during the rescan', async () => {
    setFolder('', { 'folder': 'folder', 'note.md': 'file' });
    hoisted.errorCodes.set(join(ROOT, 'note.md'), 'ENOENT');

    expect(new Set(await rescan())).toEqual(new Set(['folder', 'note.md']));
  });

  it('should not take an entry it cannot read for a deleted one', async () => {
    setFolder('', { 'folder': 'folder', 'note.md': 'file' });
    hoisted.errorCodes.set(join(ROOT, 'folder'), 'EPERM');
    hoisted.errorCodes.set(join(ROOT, 'note.md'), 'EBUSY');

    expect(await rescan()).toEqual([]);
  });

  it('should leave the removal of the root and an error without a code alone', async () => {
    expect(await rescan()).toEqual([]);

    setFolder('', { 'note.md': 'file' });
    hoisted.errorCodes.set(join(ROOT, 'note.md'), 'NO_CODE');
    expect(await rescan()).toEqual([]);
  });

  it('should stop when the watch is no longer active', async () => {
    setFolder('', { 'new.md': 'file' }, ['missing.md']);
    isHelperActive.mockReturnValue(false);

    expect(await rescan()).toEqual([]);
  });

  it('should read a bounded number of entries at once', async () => {
    const FILE_COUNT = 1000;
    const MAX_PENDING_READ_COUNT = 32;
    setFolder('', Object.fromEntries(Array.from({ length: FILE_COUNT }, (_, index) => [`${String(index)}.md`, 'file' as const])));

    await rescan();

    expect(hoisted.pendingReadCounts.max).toBe(MAX_PENDING_READ_COUNT);
  });
});
