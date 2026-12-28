import type {
  ChokidarOptions,
  Scheduler
} from 'chokidar';

import { noopAsync } from '@mnaoumov/typescript-lib/function';
import { castTo } from '@mnaoumov/typescript-lib/object-utils';
import { FSWatcher } from 'chokidar';
import { join } from 'node:path';
import {
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type {
  VaultWatcher,
  VaultWatcherEvent
} from './desktop-vault-watcher.ts';

const BASE_PATH = '/vault';

interface FakeEntry {
  readonly isFolder?: boolean;
  readonly isLink?: boolean;
  readonly name: string;
}

type Handler = (...$arguments: unknown[]) => void;

interface Started {
  readonly events: VaultWatcherEvent[];
  readonly onError: ReturnType<typeof vi.fn>;
  readonly watcher: VaultWatcher;
}

interface WatcherMock {
  readonly add: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly handlers: Map<string, Handler>;
  readonly on: ReturnType<typeof vi.fn>;
}

const hoisted = vi.hoisted(() => ({
  debug: vi.fn(),
  // Directory listings by absolute path; a missing key throws as a missing folder does.
  directories: new Map<string, FakeEntry[]>(),
  // What `stat` sees by absolute path: `dir`, `file`, or missing.
  statKinds: new Map<string, 'dir' | 'file'>()
}));

vi.mock('chokidar', () => ({
  FSWatcher: vi.fn(
    class MockFSWatcher implements WatcherMock {
      public add = vi.fn((): this => this);
      public close = vi.fn((): Promise<void> => noopAsync());
      public readonly handler = {};
      public readonly handlers = new Map<string, Handler>();
      public on = vi.fn(($event: string, handler: Handler): this => {
        this.handlers.set($event, handler);
        return this;
      });
    }
  )
}));

vi.mock('node:fs/promises', () => {
  const mock = {
    readdir: vi.fn((path: string) => {
      const entries = hoisted.directories.get(path);
      if (!entries) {
        return Promise.reject(new Error(`ENOENT: ${path}`));
      }
      return Promise.resolve(entries.map((entry) => ({
        isDirectory: (): boolean => Boolean(entry.isFolder) && !entry.isLink,
        isSymbolicLink: (): boolean => Boolean(entry.isLink),
        name: entry.name
      })));
    }),
    stat: vi.fn((path: string) => {
      const kind = hoisted.statKinds.get(path);
      return kind ? Promise.resolve({ isDirectory: (): boolean => kind === 'dir' }) : Promise.reject(new Error(`ENOENT: ${path}`));
    })
  };
  return { ...mock, default: mock };
});

vi.mock('@mnaoumov/typescript-lib/debug', () => ({
  getDebugger: vi.fn(() => hoisted.debug)
}));

// eslint-disable-next-line import-x/first -- vi.mock must precede the import of the module under test.
import {
  toVaultPath,
  WATCHER_DEBUG_NAMESPACE,
  watchVault
} from './desktop-vault-watcher.ts';

function abs(path: string): string {
  return join(BASE_PATH, path);
}

function fire(watcher: WatcherMock, $event: string, ...$arguments: unknown[]): void {
  const handler = watcher.handlers.get($event);
  if (!handler) {
    throw new Error(`No '${$event}' handler.`);
  }
  handler(...$arguments);
}

function getOptions(path: string): ChokidarOptions {
  const index = getWatcherIndices(path).at(-1);
  const call = index === undefined ? undefined : vi.mocked(FSWatcher).mock.calls[index];
  if (!call?.[0]) {
    throw new Error(`No watcher for ${path}.`);
  }
  return call[0];
}

function getWatchedPaths(): unknown[] {
  return vi.mocked(FSWatcher).mock.instances.map((instance) => castTo<unknown>(castTo<WatcherMock>(instance).add.mock.calls[0]?.[0]));
}

function getWatcher(path: string): WatcherMock {
  const index = getWatcherIndices(path).at(-1);
  const instance = index === undefined ? undefined : vi.mocked(FSWatcher).mock.instances[index];
  if (!instance) {
    throw new Error(`No watcher for ${path}.`);
  }
  return castTo<WatcherMock>(instance);
}

function getWatcherIndices(path: string): number[] {
  const indices: number[] = [];
  for (const [index, instance] of vi.mocked(FSWatcher).mock.instances.entries()) {
    if (castTo<WatcherMock>(instance).add.mock.calls.some((call) => call[0] === path)) {
      indices.push(index);
    }
  }
  return indices;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index++) {
    await noopAsync();
  }
}

async function start(): Promise<Started> {
  const events: VaultWatcherEvent[] = [];
  const onError = vi.fn();
  const watcher = await watchVault({
    basePath: BASE_PATH,
    onError,
    onEvent: ($event) => {
      events.push($event);
    },
    options: { alwaysStat: true, backend: 'auto', ignoreInitial: true, persistent: false }
  });
  return { events, onError, watcher };
}

describe('watchVault', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.directories.clear();
    hoisted.statKinds.clear();
    hoisted.directories.set(BASE_PATH, [
      { isFolder: true, name: '.git' },
      { isFolder: true, name: 'Notes' },
      { name: 'README.md' },
      { isLink: true, name: 'Linked' },
      { isLink: true, name: 'Dangling' },
      { isLink: true, name: 'linked-file.md' }
    ]);
    hoisted.statKinds.set(abs('Linked'), 'dir');
    hoisted.statKinds.set(abs('linked-file.md'), 'file');
  });

  describe('setup', () => {
    it('should watch the root alone and every top-level folder that is not a dot folder on its own', async () => {
      await start();
      expect(getWatchedPaths()).toEqual(['.', 'Notes', 'Linked']);
      expect(getOptions('.')).toEqual(expect.objectContaining({ alwaysStat: true, backend: 'auto', cwd: BASE_PATH, depth: 0, ignoreInitial: true }));
      expect(getOptions('Notes')).toEqual(expect.objectContaining({ alwaysStat: true, backend: 'auto', cwd: BASE_PATH, ignoreInitial: true }));
      expect(getOptions('Notes')).not.toHaveProperty('depth');
    });

    it('should report the errors of every watcher', async () => {
      const { onError } = await start();
      fire(getWatcher('.'), 'error', new Error('root'));
      fire(getWatcher('Notes'), 'error', new Error('folder'));
      expect(onError).toHaveBeenCalledTimes(2);
    });

    // `chokidar` 6 arms its timers with the DOM `setTimeout` unless handed a scheduler, and then fails on `unref()`.
    it('should hand every watcher a scheduler whose timers can be unreferenced and cleared', async () => {
      await start();
      for (const call of vi.mocked(FSWatcher).mock.calls) {
        const scheduler = castTo<Scheduler>(call[1]);
        const callback = vi.fn();
        const timer = scheduler.setTimeout(callback, 0);
        expect(timer.unref()).toBe(timer);
        expect(timer.ref()).toBe(timer);
        scheduler.clearTimeout(timer);
        scheduler.clearTimeout(undefined);
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        expect(callback).not.toHaveBeenCalled();
        expect(scheduler.now()).toBeGreaterThan(0);
      }
    });
  });

  describe('ignored', () => {
    type IgnoredPredicate = (path: string) => boolean;
    it('should treat an empty path as the root (not ignored)', async () => {
      await start();
      const isIgnored = castTo<IgnoredPredicate>(getOptions('.').ignored);
      expect(isIgnored('')).toBe(false);
    });

    // `chokidar` 6 hands `ignored` absolute paths.
    it('should judge an absolute path by its part inside the vault', async () => {
      await start();
      const isIgnored = castTo<IgnoredPredicate>(getOptions('Notes').ignored);
      expect(isIgnored(BASE_PATH)).toBe(false);
      expect(isIgnored(abs('note.md'))).toBe(false);
      expect(isIgnored(abs('.hidden-folder/config'))).toBe(true);
      expect(isIgnored('.hidden-folder/config')).toBe(true);
    });

    it('should not ignore the vault for a dot folder above it', () => {
      expect(toVaultPath('/.vaults/test-vault', '/.vaults/test-vault/note.md')).toBe('note.md');
      expect(toVaultPath('/.vaults/test-vault', '/.vaults')).toBe('');
    });
  });

  describe('events', () => {
    it('should forward the events below a top-level folder and drop the folder itself', async () => {
      const { events } = await start();
      const notes = getWatcher('Notes');
      fire(notes, 'all', 'add', join('Notes', 'a.md'), { ino: 1 });
      fire(notes, 'all', 'change', join('Notes', 'a.md'));
      fire(notes, 'all', 'unlinkDir', 'Notes');
      fire(notes, 'all', 'addDir', 'Notes', { ino: 2 });
      expect(events).toEqual([
        { event: 'add', path: join('Notes', 'a.md'), stats: { ino: 1 } },
        { event: 'change', path: join('Notes', 'a.md') }
      ]);
    });

    it('should forward the root events', async () => {
      const { events } = await start();
      const root = getWatcher('.');
      fire(root, 'all', 'add', 'new.md', { ino: 3 });
      fire(root, 'all', 'change', 'Notes');
      fire(root, 'all', 'unlink', 'new.md');
      fire(root, 'all', 'unlinkDir', '');
      expect(events).toEqual([
        { event: 'add', path: 'new.md', stats: { ino: 3 } },
        { event: 'change', path: 'Notes' },
        { event: 'unlink', path: 'new.md' },
        { event: 'unlinkDir', path: '' }
      ]);
    });

    it('should give a new top-level folder a watcher that reports what is already in it', async () => {
      const { events } = await start();
      fire(getWatcher('.'), 'all', 'addDir', 'New', { ino: 9 });
      expect(getOptions('New')).toEqual(expect.objectContaining({ cwd: BASE_PATH, ignoreInitial: false }));
      fire(getWatcher('New'), 'all', 'add', join('New', 'a.md'), { ino: 10 });
      expect(events).toEqual([
        { event: 'addDir', path: 'New', stats: { ino: 9 } },
        { event: 'add', path: join('New', 'a.md'), stats: { ino: 10 } }
      ]);
    });

    it('should not watch a top-level folder twice', async () => {
      await start();
      fire(getWatcher('.'), 'all', 'addDir', 'Notes', { ino: 9 });
      expect(getWatcherIndices('Notes')).toHaveLength(1);
    });

    it('should drop the watcher of a top-level folder the moment the folder is gone', async () => {
      const { events } = await start();
      const notes = getWatcher('Notes');
      fire(getWatcher('.'), 'all', 'unlinkDir', 'Notes');
      fire(getWatcher('.'), 'all', 'unlinkDir', 'Never-watched');
      await settle();
      expect(notes.close).toHaveBeenCalledOnce();
      fire(notes, 'all', 'change', join('Notes', 'a.md'));
      expect(events).toEqual([{ event: 'unlinkDir', path: 'Notes' }, { event: 'unlinkDir', path: 'Never-watched' }]);
    });

    it('should watch a folder again once it is back', async () => {
      await start();
      fire(getWatcher('.'), 'all', 'unlinkDir', 'Notes');
      fire(getWatcher('.'), 'all', 'addDir', 'Notes', { ino: 9 });
      expect(getWatcherIndices('Notes')).toHaveLength(2);
      expect(getOptions('Notes')).toEqual(expect.objectContaining({ ignoreInitial: false }));
    });
  });

  describe('close', () => {
    it('should close every watcher and report nothing afterwards', async () => {
      const { events, watcher } = await start();
      const root = getWatcher('.');
      const notes = getWatcher('Notes');
      await watcher.close();
      expect(root.close).toHaveBeenCalled();
      expect(notes.close).toHaveBeenCalled();
      fire(root, 'all', 'addDir', 'New', { ino: 9 });
      fire(root, 'all', 'add', 'new.md', { ino: 3 });
      expect(events).toEqual([]);
      expect(getWatcherIndices('New')).toHaveLength(0);
    });
  });

  describe('nameless invalidations', () => {
    it('should log the scope a nameless invalidation makes chokidar reconcile', async () => {
      await start();
      fire(getWatcher('Notes'), 'raw', 'change', null, { watchedPath: abs('Notes') });
      fire(getWatcher('.'), 'raw', 'rename', '', { watchedPath: BASE_PATH });
      fire(getWatcher('.'), 'raw', 'change', undefined, undefined);
      expect(hoisted.debug.mock.calls.map((call) => castTo<string>(call[2]))).toEqual(['Notes', '/', '/']);
    });

    it('should not log a named event', async () => {
      await start();
      fire(getWatcher('Notes'), 'raw', 'change', 'a.md', { watchedPath: abs('Notes') });
      expect(hoisted.debug).not.toHaveBeenCalled();
    });

    it('should use the watcher debug namespace', async () => {
      const { getDebugger } = await import('@mnaoumov/typescript-lib/debug');
      await start();
      expect(getDebugger).toHaveBeenCalledWith(WATCHER_DEBUG_NAMESPACE);
    });
  });
});
