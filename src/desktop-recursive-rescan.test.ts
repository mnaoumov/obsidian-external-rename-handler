import type { FSWatcher } from 'chokidar';

import { noopAsync } from '@mnaoumov/typescript-lib/function';
import { castTo } from '@mnaoumov/typescript-lib/object-utils';
import { join } from 'node:path';
import {
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

const ROOT = join('/vault', 'root');
const BASE_DEPTH = 0;

const hoisted = vi.hoisted(() => ({
  // Error codes by absolute path, for an entry that is listed but cannot be read.
  errorCodes: new Map<string, string>(),
  // Directory listings by absolute path.
  folders: new Map<string, Record<string, 'file' | 'folder' | 'link'>>(),
  pendingReadCounts: { current: 0, max: 0 }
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
      return { isFile: (): boolean => true, path };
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
  const trackedFolders = new Map<string, string[]>();
  const isHelperActive = vi.fn(() => true);
  const reconcileNativeTrigger = vi.fn<ReconcileNativeTrigger>(() => noopAsync());

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.errorCodes.clear();
    hoisted.folders.clear();
    hoisted.pendingReadCounts.max = 0;
    changedPaths.clear();
    trackedFolders.clear();
    isHelperActive.mockReturnValue(true);
  });

  function setFolder(path: string, entries: Record<string, EntryKind>, trackedNames: string[] = Object.keys(entries)): void {
    hoisted.folders.set(join(ROOT, path), entries);
    trackedFolders.set(join(ROOT, path), trackedNames);
  }

  async function rescan(): Promise<(null | string)[]> {
    const watcher = castTo<FSWatcher>({
      handler: { isHelperActive, reconcileNativeTrigger },
      tree: {
        changedSinceObserved: (path: string): boolean => changedPaths.has(path),
        peekDirectory: (path: string): unknown => {
          const names = trackedFolders.get(path);
          return names && { getChildren: (): string[] => names };
        }
      }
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
