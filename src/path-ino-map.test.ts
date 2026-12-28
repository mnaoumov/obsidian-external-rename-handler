/* eslint-disable @typescript-eslint/no-unnecessary-condition -- Test mocking patterns require type assertions and flexible typing. */
import type { App } from 'obsidian';

import { strictProxy } from '@mnaoumov/typescript-test-toolkit/strict-proxy';
import { IDBFactory } from 'fake-indexeddb';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import { PathInoMap } from './path-ino-map.ts';

const DEBOUNCE_MS = 5000;

function createMockApp(appId: string): App {
  return strictProxy<App>({ appId });
}

describe('PathInoMap', () => {
  let databaseCounter = 0;

  beforeAll(() => {
    if (!activeWindow.indexedDB) {
      Object.defineProperty(activeWindow, 'indexedDB', {
        configurable: true,
        value: new IDBFactory()
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function createUniqueApp(): App {
    return createMockApp(`test-${String(databaseCounter++)}`);
  }

  describe('before init', () => {
    it('should return null for getIno', () => {
      const map = new PathInoMap();
      expect(map.getIno('/test.md')).toBeNull();
    });

    it('should return undefined for getPath', () => {
      const map = new PathInoMap();
      expect(map.getPath(123n)).toBeNull();
    });

    it('should return empty array for getPaths', () => {
      const map = new PathInoMap();
      expect(map.getPaths()).toEqual([]);
    });

    it('should not throw out of the debounced flush when it runs before init', () => {
      vi.useFakeTimers();
      const map = new PathInoMap();
      map.set({ birthtimeMs: 0, ino: 1n, path: '/test.md' });
      // The throw used to escape the debounce as an uncaught error. It is reported through the real `printError` now.
      expect(() => {
        vi.advanceTimersByTime(DEBOUNCE_MS);
      }).not.toThrow();
    });
  });

  describe('after init', () => {
    let pathInoMap: PathInoMap;

    beforeEach(async () => {
      pathInoMap = new PathInoMap();
      await pathInoMap.init(createUniqueApp());
    });

    it('should set and retrieve path-ino mappings', () => {
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/test.md' });
      expect(pathInoMap.getIno('/test.md')).toBe(100n);
      expect(pathInoMap.getPath(100n)).toBe('/test.md');
    });

    it('should return all paths', () => {
      pathInoMap.set({ birthtimeMs: 0, ino: 1n, path: '/a.md' });
      pathInoMap.set({ birthtimeMs: 0, ino: 2n, path: '/b.md' });
      expect(pathInoMap.getPaths()).toEqual(['/a.md', '/b.md']);
    });

    it('should delete a path', () => {
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/test.md' });
      pathInoMap.deletePath('/test.md');
      expect(pathInoMap.getIno('/test.md')).toBeNull();
      expect(pathInoMap.getPath(100n)).toBeNull();
    });

    it('should clear all entries', () => {
      pathInoMap.set({ birthtimeMs: 0, ino: 1n, path: '/a.md' });
      pathInoMap.set({ birthtimeMs: 0, ino: 2n, path: '/b.md' });
      pathInoMap.clear();
      expect(pathInoMap.getPaths()).toEqual([]);
    });

    it('should handle rename by replacing old path for same ino', () => {
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/old.md' });
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/new.md' });
      expect(pathInoMap.getPath(100n)).toBe('/new.md');
      expect(pathInoMap.getIno('/old.md')).toBeNull();
    });

    it('should handle set when oldPath equals path', () => {
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/same.md' });
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/same.md' });
      expect(pathInoMap.getPath(100n)).toBe('/same.md');
    });

    it('should keep the birth time of a path', () => {
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/test.md' });
      expect(pathInoMap.getBirthtime('/test.md')).toBe(1234);
    });

    it('should move the birth time with a rename', () => {
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/old.md' });
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/new.md' });
      expect(pathInoMap.getBirthtime('/old.md')).toBeNull();
      expect(pathInoMap.getBirthtime('/new.md')).toBe(1234);
    });

    it('should forget the birth time of a deleted path', () => {
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/test.md' });
      pathInoMap.deletePath('/test.md');
      expect(pathInoMap.getBirthtime('/test.md')).toBeNull();
    });

    it('should forget every birth time on clear', () => {
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/test.md' });
      pathInoMap.clear();
      expect(pathInoMap.getBirthtime('/test.md')).toBeNull();
    });

    it('should keep the stamp of a file, and move it with a rename', () => {
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/old.md', stamp: { mtime: 5000, size: 42 } });
      expect(pathInoMap.getStamp('/old.md')).toEqual({ mtime: 5000, size: 42 });
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/new.md', stamp: { mtime: 5000, size: 42 } });
      expect(pathInoMap.getStamp('/old.md')).toBeNull();
      expect(pathInoMap.getStamp('/new.md')).toEqual({ mtime: 5000, size: 42 });
    });

    it('should drop the stamp of a path set without one, deleted or cleared', () => {
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/a', stamp: { mtime: 5000, size: 42 } });
      pathInoMap.set({ birthtimeMs: 1234, ino: 100n, path: '/a' });
      expect(pathInoMap.getStamp('/a')).toBeNull();
      pathInoMap.set({ birthtimeMs: 1234, ino: 101n, path: '/b.md', stamp: { mtime: 5000, size: 42 } });
      pathInoMap.deletePath('/b.md');
      expect(pathInoMap.getStamp('/b.md')).toBeNull();
      pathInoMap.set({ birthtimeMs: 1234, ino: 102n, path: '/c.md', stamp: { mtime: 5000, size: 42 } });
      pathInoMap.clear();
      expect(pathInoMap.getStamp('/c.md')).toBeNull();
    });

    it('should flush store actions on debounce', () => {
      vi.useFakeTimers();
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/test.md' });
      expect(() => {
        vi.advanceTimersByTime(DEBOUNCE_MS);
      }).not.toThrow();
    });

    it('should flush rename store actions including old path deletion', () => {
      vi.useFakeTimers();
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/old.md' });
      pathInoMap.set({ birthtimeMs: 0, ino: 100n, path: '/new.md' });
      expect(() => {
        vi.advanceTimersByTime(DEBOUNCE_MS);
      }).not.toThrow();
    });

    it('should flush clear and delete store actions', () => {
      vi.useFakeTimers();
      pathInoMap.set({ birthtimeMs: 0, ino: 1n, path: '/a.md' });
      pathInoMap.deletePath('/a.md');
      pathInoMap.clear();
      expect(() => {
        vi.advanceTimersByTime(DEBOUNCE_MS);
      }).not.toThrow();
    });
  });

  describe('init with existing data', () => {
    it('should load entries from a previously populated database', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const app = createUniqueApp();

      const map1 = new PathInoMap();
      await map1.init(app);
      map1.set({ birthtimeMs: 0, ino: 42n, path: '/existing.md' });
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

      vi.useRealTimers();

      const map2 = new PathInoMap();
      await map2.init(app);
      expect(map2.getIno('/existing.md')).toBe(42n);
      expect(map2.getPath(42n)).toBe('/existing.md');
    });

    it('should load the persisted birth time', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const app = createUniqueApp();

      const map1 = new PathInoMap();
      await map1.init(app);
      map1.set({ birthtimeMs: 1234, ino: 42n, path: '/existing.md' });
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

      vi.useRealTimers();

      const map2 = new PathInoMap();
      await map2.init(app);
      expect(map2.getBirthtime('/existing.md')).toBe(1234);
    });

    it('should load the persisted stamp, and none for a folder', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const app = createUniqueApp();

      const map1 = new PathInoMap();
      await map1.init(app);
      map1.set({ birthtimeMs: 1234, ino: 42n, path: '/existing.md', stamp: { mtime: 5000, size: 42 } });
      map1.set({ birthtimeMs: 1234, ino: 43n, path: '/folder' });
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

      vi.useRealTimers();

      const map2 = new PathInoMap();
      await map2.init(app);
      expect(map2.getStamp('/existing.md')).toEqual({ mtime: 5000, size: 42 });
      expect(map2.getStamp('/folder')).toBeNull();
    });

    // An entry written before 4.1.0 carries no birth time, and must not read as one recorded as 0.
    it('should leave the birth time unknown for an entry written without one', async () => {
      const app = createUniqueApp();

      const openRequest = window.indexedDB.open(`${app.appId}/external-rename-handler`, 1);
      openRequest.onupgradeneeded = (): void => {
        openRequest.result.createObjectStore('path-ino', { keyPath: 'path' });
      };
      await new Promise<void>((resolve) => {
        openRequest.addEventListener('success', () => {
          const database = openRequest.result;
          const transaction = database.transaction('path-ino', 'readwrite');
          transaction.objectStore('path-ino').add({ ino: 42, path: '/legacy.md' });
          transaction.addEventListener('complete', () => {
            database.close();
            resolve();
          });
        });
      });

      const map = new PathInoMap();
      await map.init(app);
      expect(map.getIno('/legacy.md')).toBe(42n);
      expect(map.getBirthtime('/legacy.md')).toBeNull();
      expect(map.getStamp('/legacy.md')).toBeNull();
      map.dispose();
    });
  });

  describe('dispose', () => {
    it('should keep a failed flush queued and write it once a connection exists', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const app = createUniqueApp();

      const map = new PathInoMap();
      map.set({ birthtimeMs: 0, ino: 1n, path: '/queued-before-init.md' });
      // The flush fails - there is no connection yet - and must NOT discard the action.
      vi.advanceTimersByTime(DEBOUNCE_MS);

      await map.init(app);
      map.dispose();

      vi.useRealTimers();

      const reopened = new PathInoMap();
      await reopened.init(app);
      expect(reopened.getIno('/queued-before-init.md')).toBe(1n);
      reopened.dispose();
    });

    it('should flush the pending actions instead of letting the debounce fire after teardown', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const app = createUniqueApp();

      const map = new PathInoMap();
      await map.init(app);
      map.set({ birthtimeMs: 0, ino: 7n, path: '/pending.md' });
      map.dispose();

      // The debouncer is cancelled, so nothing fires into the closed connection.
      expect(() => {
        vi.advanceTimersByTime(DEBOUNCE_MS);
      }).not.toThrow();

      vi.useRealTimers();

      const reopened = new PathInoMap();
      await reopened.init(app);
      expect(reopened.getIno('/pending.md')).toBe(7n);
      reopened.dispose();
    });

    it('should be idempotent and inert once disposed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const app = createUniqueApp();

      const map = new PathInoMap();
      await map.init(app);
      map.dispose();
      map.dispose();

      // A store action arriving after teardown is dropped rather than queued against a closed connection.
      map.set({ birthtimeMs: 0, ino: 9n, path: '/after-dispose.md' });
      expect(() => {
        vi.advanceTimersByTime(DEBOUNCE_MS);
      }).not.toThrow();

      vi.useRealTimers();

      const reopened = new PathInoMap();
      await reopened.init(app);
      expect(reopened.getIno('/after-dispose.md')).toBeNull();
      reopened.dispose();
    });
  });

  describe('window binding', () => {
    it('should open the database on the main window, not on the focused one', async () => {
      const originalActiveWindow = activeWindow;
      const popoutOpenSpy = vi.fn();
      Object.defineProperty(window, 'activeWindow', {
        configurable: true,
        value: { indexedDB: { open: popoutOpenSpy } }
      });

      try {
        const mainWindowOpenSpy = vi.spyOn(window.indexedDB, 'open');
        const map = new PathInoMap();
        await map.init(createUniqueApp());
        map.dispose();

        expect(mainWindowOpenSpy).toHaveBeenCalledTimes(2);
        expect(popoutOpenSpy).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(window, 'activeWindow', {
          configurable: true,
          value: originalActiveWindow
        });
      }
    });
  });
});
/* eslint-enable @typescript-eslint/no-unnecessary-condition -- End of test file. */
