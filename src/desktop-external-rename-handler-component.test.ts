import type { AbortSignalComponent } from '@mnaoumov/obsidian-lib/components/abort-signal-component';
import type {
  PluginNoticeComponent,
  PluginNoticeComponentDelayedNotice
} from '@mnaoumov/obsidian-lib/components/plugin-notice-component';
import type {
  BigIntStats,
  Stats
} from 'node:fs';
import type {
  App as AppOriginal,
  FileSystemAdapter as FileSystemAdapterOriginal,
  TAbstractFile
} from 'obsidian';
import type {
  Mock,
  MockInstance
} from 'vitest';

import { drainCollectedUnhandledAsyncErrors } from '@mnaoumov/typescript-lib/error';
import {
  noop,
  noopAsync
} from '@mnaoumov/typescript-lib/function';
import { castTo } from '@mnaoumov/typescript-lib/object-utils';
import { ensureNonNullable } from '@mnaoumov/typescript-lib/type-guards';
import { resolveValue } from '@mnaoumov/typescript-lib/value-provider';
import { waitForAllAsyncOperations } from '@mnaoumov/typescript-test-toolkit/async-operation-tracking';
import { strictProxy } from '@mnaoumov/typescript-test-toolkit/strict-proxy';
import { join } from 'node:path';
import {
  App,
  TFile,
  Vault
} from 'obsidian-test-mocks/obsidian';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type {
  VaultWatcherEvent,
  WatchVaultParams
} from './desktop-vault-watcher.ts';
import type { PluginSettingsComponent } from './plugin-settings-component.ts';

const STRICT_PROXY_TARGET_SYMBOL = Symbol.for('strictProxyTarget');
const ROOT_INO = 100n;

interface AppGlobal {
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- Each fixture installs its app on the global window.
  app: AppOriginal;
}

interface AsyncEventSource {
  readonly offref: (eventRef: unknown) => void;
}

interface ComponentPrivate {
  readonly onLayoutReady: () => Promise<void>;
  readonly originalOnFileChange: (path: null | string) => void;
}

interface EventRef {
  readonly asyncEventSource: AsyncEventSource;
}

interface FileEntry {
  readonly realpath: string;
}

interface LayoutReadyWorkspaceMock {
  readonly onLayoutReady: (callback: () => void) => void;
}

interface MutablePathFile {
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The rename fixture updates the file path in place.
  path: string;
}

interface PathInoMapStub {
  readonly clear: Mock<() => void>;
  readonly deletePath: Mock<(path: string) => void>;
  readonly getBirthtime: Mock<(path: string) => null | number>;
  readonly getIno: Mock<(path: string) => bigint | null>;
  readonly getPath: Mock<(ino: bigint) => null | string>;
  readonly getPaths: Mock<() => string[]>;
  readonly getStamp: Mock<(path: string) => null | Stamp>;
  readonly init: Mock<(app: AppOriginal) => Promise<void>>;
  readonly [Symbol.dispose]: Mock<() => void>;
  readonly set: Mock<(params: SetParams) => void>;
}

interface SetParams {
  readonly birthtimeMs: number;
  readonly ino: bigint;
  readonly path: string;
  readonly stamp?: Stamp | undefined;
}

interface Stamp {
  readonly mtime: number;
  readonly size: number;
}

interface StartedWatch {
  readonly params: WatchVaultParams;
  readonly watcher: WatcherMock;
}

interface StatSyncOptions {
  readonly bigint: true;
}

interface TestAdapter {
  readonly basePath: string;
  readonly files: Record<string, FileEntry>;
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The startup test replaces path resolution for decomposed names.
  getFullPath: (path: string) => string;
  readonly onFileChange: (path: null | string) => void;
}

/* eslint-disable typescript-dev-toolkit/readonly-interface-members -- The tests change the settings the component reads. */
interface TestSettings {
  deletionRenameDetectionTimeoutInMilliseconds: number;
  pollingIntervalInMilliseconds: number;
  pollingMode?: PollingMode;
  shouldDetectOfflineRenames: boolean;
}
/* eslint-enable typescript-dev-toolkit/readonly-interface-members -- The tests change the settings the component reads. */

interface WatcherMock {
  readonly close: Mock<() => Promise<void>>;
}

// --- Hoisted shared state ---

const hoisted = vi.hoisted(() => {
  type StatResult = Partial<Pick<Stats, 'mtimeMs' | 'size'>> & Pick<BigIntStats, 'ino'> & Pick<Stats, 'birthtimeMs'>;
  const pathInoMapStub: PathInoMapStub = {
    clear: vi.fn(),
    deletePath: vi.fn(),
    getBirthtime: vi.fn((): null | number => null),
    getIno: vi.fn((): bigint | null => null),
    getPath: vi.fn((): null | string => null),
    getPaths: vi.fn((): string[] => []),
    getStamp: vi.fn((): null | Stamp => null),
    init: vi.fn((): Promise<void> => noopAsync()),
    set: vi.fn(),
    [Symbol.dispose]: vi.fn()
  };
  // The polling mode is set before every test, from the enum, which is not loaded yet when this runs.
  const settings: TestSettings = {
    deletionRenameDetectionTimeoutInMilliseconds: 500,
    pollingIntervalInMilliseconds: 2000,
    shouldDetectOfflineRenames: true
  };

  return {
    capturedLoadSettingsHandlers: [] as (() => Promise<void>)[],
    capturedSaveSettingsHandlers: [] as (() => Promise<void>)[],
    doesFolderMtimeTrackNewEntries: vi.fn((_parentPath: string): Promise<boolean> => Promise.resolve(true)),
    doesNativeWatcherSeeNewEntries: vi.fn((_parentPath: string): Promise<boolean> => Promise.resolve(true)),
    pathInoMapStub,
    settings,
    stat: vi.fn<(path: string) => Promise<StatResult>>(() => Promise.resolve({ birthtimeMs: 0, ino: ROOT_INO })),
    statSync: vi.fn<(path: string, options: StatSyncOptions) => StatResult>(),
    watchers: [] as StartedWatch[],
    watchVault: vi.fn()
  };
});

// --- Allowed mocks: non obsidian-lib / non test-mocks modules ---

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  statSync: hoisted.statSync
}));

vi.mock('node:fs/promises', () => {
  const mock = { stat: hoisted.stat };
  return { ...mock, default: mock };
});

vi.mock('@obsidian-typings/obsidian-public-latest/implementations', () => ({
  getDataAdapterEx: vi.fn(() => ({ basePath: '/test-vault' })),
  // `LayoutReadyComponent` waits through `onLayoutReadyEx`, which hands the workspace to Obsidian's own callback.
  onLayoutReadyEx: vi.fn((workspace: LayoutReadyWorkspaceMock, callback: (workspace: unknown) => void) => {
    workspace.onLayoutReady(() => {
      callback(workspace);
    });
  })
}));

// --- Allowed mocks: the plugin's OWN sibling modules ---

vi.mock('./desktop-folder-mtime-probe.ts', () => ({
  doesFolderMtimeTrackNewEntries: hoisted.doesFolderMtimeTrackNewEntries
}));

vi.mock('./desktop-native-watch-probe.ts', () => ({
  doesNativeWatcherSeeNewEntries: hoisted.doesNativeWatcherSeeNewEntries
}));

vi.mock('./desktop-vault-watcher.ts', () => ({
  watchVault: hoisted.watchVault
}));

vi.mock('./path-ino-map.ts', () => ({
  PathInoMap: class {
    public clear = hoisted.pathInoMapStub.clear;
    public deletePath = hoisted.pathInoMapStub.deletePath;
    public dispose = hoisted.pathInoMapStub[Symbol.dispose];
    public getBirthtime = hoisted.pathInoMapStub.getBirthtime;
    public getIno = hoisted.pathInoMapStub.getIno;
    public getPath = hoisted.pathInoMapStub.getPath;
    public getPaths = hoisted.pathInoMapStub.getPaths;
    public getStamp = hoisted.pathInoMapStub.getStamp;
    public init = hoisted.pathInoMapStub.init;
    public set = hoisted.pathInoMapStub.set;
    public [Symbol.dispose] = hoisted.pathInoMapStub[Symbol.dispose];
    public async disposeAsync(): Promise<void> {
      this.dispose();
      await noopAsync();
    }
  }
}));

// eslint-disable-next-line import-x/first -- vi.mock must precede the import of the module under test.
import { ExternalRenameHandlerComponent } from './desktop-external-rename-handler-component.ts';
// eslint-disable-next-line import-x/first -- vi.mock must precede the import of the module under test.
import { PollingMode } from './plugin-settings.ts';

let app: AppOriginal;
let adapter: TestAdapter;
let originalOnFileChangeSpy: Mock<(path: null | string) => void>;
let capturedLayoutReadyCallback: (() => void) | undefined;
let isLayoutReady = false;
let showNoticeAfterDelayMock: Mock<PluginNoticeComponent['showNoticeAfterDelay']>;
let onChangeMock: ReturnType<typeof vi.fn>;
let triggerMock: ReturnType<typeof vi.fn>;
let showNoticeMock: Mock<PluginNoticeComponent['showNotice']>;
let loadedFiles: TAbstractFile[];
let abortController: AbortController;

// The component's progress loops start delayed notices too, so the indexing one is told apart by its text.
async function countIndexingNotices(): Promise<number> {
  const contents = await Promise.all(showNoticeAfterDelayMock.mock.calls.map(([params]) => resolveValue(params.content, {})));
  return contents.filter((content) => content === 'Waiting for Obsidian indexing to finish...').length;
}

function createAdapter(): TestAdapter {
  originalOnFileChangeSpy = vi.fn();
  return {
    basePath: '/test-vault',
    files: {},
    getFullPath: (path: string): string => `/test-vault/${path}`,
    onFileChange: originalOnFileChangeSpy
  };
}

function createApp(): AppOriginal {
  adapter = createAdapter();
  const appMock = App.createConfigured__({ adapter: castTo<FileSystemAdapterOriginal>(adapter) });
  appMock.workspace.onLayoutReady = vi.fn((callback: () => void) => {
    // As in Obsidian, a callback added once the layout is ready runs at once.
    if (isLayoutReady) {
      callback();
      return;
    }
    capturedLayoutReadyCallback = callback;
  });
  const newApp = appMock.asOriginalType__();

  onChangeMock = vi.fn();
  seedOnRawTarget(newApp.vault, 'onChange', onChangeMock);
  seedOnRawTarget(newApp.vault, 'getAllLoadedFiles', vi.fn(() => loadedFiles));
  seedOnRawTarget(newApp.vault, 'getAbstractFileByPath', vi.fn((path: string) => loadedFiles.find((file) => file.path === path) ?? null));
  triggerMock = vi.fn();
  seedOnRawTarget(newApp.vault, 'trigger', triggerMock);
  seedOnRawTarget(newApp, 'internalPlugins', { getEnabledPluginById: vi.fn(() => null) });
  seedOnRawTarget(newApp.metadataCache, 'initialized', true);
  // Still indexing at layout ready, so the component has to wait for the `onCleanCache` callback.
  seedOnRawTarget(newApp.metadataCache, 'isCacheClean', vi.fn().mockReturnValueOnce(false).mockReturnValue(true));
  seedOnRawTarget(
    newApp.metadataCache,
    'onCleanCache',
    vi.fn((callback: () => void) => {
      callback();
    })
  );

  castTo<AppGlobal>(window).app = newApp;
  return newApp;
}

function createComponent(): ExternalRenameHandlerComponent {
  abortController = new AbortController();
  const on = castTo<PluginSettingsComponent['on']>(vi.fn(($event: string, handler: () => Promise<void>): EventRef => {
    if ($event === 'loadSettings') {
      hoisted.capturedLoadSettingsHandlers.push(handler);
    } else {
      hoisted.capturedSaveSettingsHandlers.push(handler);
    }
    // The real registerAsyncEvent calls eventRef.asyncEventSource.offref(eventRef) on unload.
    return { asyncEventSource: { offref: vi.fn() } };
  }));
  const pluginSettingsComponent = strictProxy<PluginSettingsComponent>({
    on,
    settings: hoisted.settings
  });

  showNoticeMock = vi.fn<PluginNoticeComponent['showNotice']>();
  showNoticeAfterDelayMock = vi.fn<PluginNoticeComponent['showNoticeAfterDelay']>(() =>
    strictProxy<PluginNoticeComponentDelayedNotice>({
      dispose: vi.fn(),
      setContent: vi.fn(),
      [Symbol.dispose]: vi.fn()
    })
  );
  const pluginNoticeComponent = strictProxy<PluginNoticeComponent>({
    showNotice: showNoticeMock,
    showNoticeAfterDelay: showNoticeAfterDelayMock
  });

  return new ExternalRenameHandlerComponent({
    abortSignalComponent: strictProxy<AbortSignalComponent>({ abortSignal: abortController.signal }),
    app,
    fileSystemAdapter: castTo<FileSystemAdapterOriginal>(adapter),
    pluginNoticeComponent,
    pluginSettingsComponent
  });
}

function createFile(path: string, stamp: Stamp): TAbstractFile {
  const file = TFile.create__(Vault.fromOriginalType2__(app.vault), path).asOriginalType2__();
  file.stat = { ctime: 0, ...stamp };
  return file;
}

async function createReadyComponent(): Promise<ExternalRenameHandlerComponent> {
  const component = createComponent();
  component.load();
  await triggerLayoutReady();
  return component;
}

async function flush(): Promise<void> {
  // Tick one real macrotask so the LayoutReadyComponent's setTimeout(0) guard fires and registers its invokeAsyncSafely operation with the async-operation tracker.
  await sleep(0);
  // Await every fire-and-forget operation scheduled via invokeAsyncSafely / convertAsyncToSync (onLayoutReady, watcher cleanup).
  await waitForAllAsyncOperations();
}

function getLastWatch(): StartedWatch {
  const last = hoisted.watchers.at(-1);
  if (!last) {
    throw new Error('Watcher was not created.');
  }
  return last;
}

function getWatcher(): WatcherMock {
  return getLastWatch().watcher;
}

function getWatcherHandler(handlerName: 'all' | 'error'): (...$arguments: unknown[]) => void {
  const { params } = getLastWatch();
  if (handlerName === 'error') {
    return params.onError;
  }
  return ($event: unknown, path: unknown, stats?: unknown): void => {
    params.onEvent(castTo<VaultWatcherEvent>(stats === undefined ? { event: $event, path } : { event: $event, path, stats }));
  };
}

function getWatchOptions(): WatchVaultParams['options'] {
  return getLastWatch().params.options;
}

/**
 * Makes the map stub keep what is written to it, for the startup pass, which reads its own writes back.
 *
 * @param entries - The entries persisted by the previous session.
 */
function seedMap(entries: readonly SetParams[]): void {
  const map = new Map<string, SetParams>();
  function getPath(ino: bigint): null | string {
    return [...map.values()].find((entry) => entry.ino === ino)?.path ?? null;
  }
  function set(entry: SetParams): void {
    const oldPath = getPath(entry.ino);
    if (oldPath !== null) {
      map.delete(oldPath);
    }
    map.set(entry.path, entry);
  }
  for (const entry of entries) {
    set(entry);
  }
  const stub = hoisted.pathInoMapStub;
  stub.deletePath.mockImplementation((path) => {
    map.delete(path);
  });
  stub.getBirthtime.mockImplementation((path) => map.get(path)?.birthtimeMs ?? null);
  // The root's inode is matched here, or the pass would clear the map.
  stub.getIno.mockImplementation((path) => path === '/' ? ROOT_INO : map.get(path)?.ino ?? null);
  stub.getPath.mockImplementation(getPath);
  stub.getPaths.mockImplementation(() => [...map.keys()]);
  stub.getStamp.mockImplementation((path) => map.get(path)?.stamp ?? null);
  stub.set.mockImplementation(set);
}

function seedOnRawTarget(strictProxiedObject: object, key: string, value: unknown): void {
  const rawTarget = castTo<object | undefined>(Reflect.get(strictProxiedObject, STRICT_PROXY_TARGET_SYMBOL)) ?? strictProxiedObject;
  Reflect.set(rawTarget, key, value);
}

async function triggerLayoutReady(): Promise<void> {
  if (!capturedLayoutReadyCallback) {
    throw new Error('Layout-ready callback was not captured.');
  }
  // LayoutReadyComponent.onload registers this callback; it schedules a setTimeout(0) that invokes onLayoutReady.
  isLayoutReady = true;
  capturedLayoutReadyCallback();
  await flush();
  // The offline renames wait in a child component, which starts with a `setTimeout(0)` of its own.
  await flush();
}

// --- Tests ---

describe('ExternalRenameHandlerComponent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.watchers.length = 0;
    hoisted.watchVault.mockImplementation((params: WatchVaultParams) => {
      const watcher: WatcherMock = { close: vi.fn(noopAsync) };
      hoisted.watchers.push({ params, watcher });
      return Promise.resolve(watcher);
    });
    hoisted.pathInoMapStub.getBirthtime.mockReturnValue(null);
    hoisted.capturedLoadSettingsHandlers.length = 0;
    hoisted.capturedSaveSettingsHandlers.length = 0;
    hoisted.pathInoMapStub.getIno.mockReturnValue(null);
    hoisted.pathInoMapStub.getPath.mockReturnValue(null);
    hoisted.pathInoMapStub.getPaths.mockReturnValue([]);
    hoisted.pathInoMapStub.getStamp.mockReturnValue(null);
    hoisted.pathInoMapStub.init.mockResolvedValue(undefined);
    hoisted.pathInoMapStub.deletePath.mockImplementation(noop);
    hoisted.pathInoMapStub.set.mockImplementation(noop);
    hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: ROOT_INO });
    hoisted.doesFolderMtimeTrackNewEntries.mockResolvedValue(true);
    hoisted.doesNativeWatcherSeeNewEntries.mockResolvedValue(true);
    hoisted.settings.deletionRenameDetectionTimeoutInMilliseconds = 500;
    hoisted.settings.pollingIntervalInMilliseconds = 2000;
    hoisted.settings.pollingMode = PollingMode.Always;
    hoisted.settings.shouldDetectOfflineRenames = true;
    capturedLayoutReadyCallback = undefined;
    isLayoutReady = false;
    loadedFiles = [];
    app = createApp();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('originalOnFileChange', () => {
    it('should throw when not initialized', () => {
      const component = createComponent();
      function readOriginalOnFileChange(): void {
        castTo<ComponentPrivate>(component).originalOnFileChange('test.md');
      }
      expect(readOriginalOnFileChange).toThrow('Value is undefined');
    });
  });

  describe('onLayoutReady', () => {
    it('should not initialize another map once unloading has started', async () => {
      const component = createComponent();
      abortController.abort();
      await castTo<ComponentPrivate>(component).onLayoutReady();
      expect(hoisted.pathInoMapStub.init).not.toHaveBeenCalled();
    });

    it('should not install a watcher when unloading starts during map initialization', async () => {
      hoisted.pathInoMapStub.init.mockImplementationOnce(async () => {
        abortController.abort();
        await noopAsync();
      });
      const component = createComponent();
      await castTo<ComponentPrivate>(component).onLayoutReady();
      expect(hoisted.watchVault).not.toHaveBeenCalled();
    });

    it('should initialize the path/ino map', async () => {
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.init).toHaveBeenCalled();
    });

    it('should dispose the outgoing map before replacing it on a second layout ready', async () => {
      await createReadyComponent();
      // The first run disposes the field-initialized map it replaces.
      expect(hoisted.pathInoMapStub[Symbol.dispose]).toHaveBeenCalledTimes(1);

      await triggerLayoutReady();

      // The second run disposes the map the first run opened, so no orphan keeps its connection open with its
      // debounced flush armed.
      expect(hoisted.pathInoMapStub[Symbol.dispose]).toHaveBeenCalledTimes(2);
      expect(hoisted.pathInoMapStub.init).toHaveBeenCalledTimes(2);
    });

    it('should dispose the path/ino map when the component unloads', async () => {
      const component = await createReadyComponent();
      expect(hoisted.pathInoMapStub[Symbol.dispose]).toHaveBeenCalledTimes(1);

      component.unload();

      expect(hoisted.pathInoMapStub[Symbol.dispose]).toHaveBeenCalledTimes(2);
    });

    it('should clear the map when the root ino does not match', async () => {
      hoisted.pathInoMapStub.getIno.mockReturnValue(999n);
      hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: ROOT_INO });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.clear).toHaveBeenCalled();
    });

    it('should not clear the map when the root ino matches', async () => {
      hoisted.pathInoMapStub.getIno.mockReturnValue(ROOT_INO);
      hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: ROOT_INO });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.clear).not.toHaveBeenCalled();
    });

    it('should skip cached paths while indexing loaded files', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: '/cached.md' }), castTo<TAbstractFile>({ path: '/new.md' })];
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['/cached.md']);
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(0);
      hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: 200n });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 200n, path: '/new.md' }));
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalledWith(expect.objectContaining({ ino: 200n, path: '/cached.md' }));
    });

    // Regression test for GH #5: `file.path` is normalized (NFC), so a decomposed (NFD) name on disk exists only under
    // the real path the adapter's file entry maps it to. Calling `stat` on the joined normalized path threw ENOENT once
    // per such file, each one surfacing as an unhandled error.
    it('should stat the real on-disk path the adapter maps a normalized path to', async () => {
      const normalizedPath = 'folder-й/note-й.jpg';
      const realPath = normalizedPath.normalize('NFD');
      adapter.getFullPath = (path: string): string => `/test-vault/${path === normalizedPath ? realPath : path}`;
      loadedFiles = [castTo<TAbstractFile>({ path: normalizedPath })];
      hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: 200n });
      await createReadyComponent();
      expect(hoisted.stat).toHaveBeenCalledWith(`/test-vault/${realPath}`, { bigint: true });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 200n, path: normalizedPath }));
    });

    it('should skip dot files while indexing loaded files', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: '.dot-folder/config' })];
      hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: 200n });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
    });

    it('should clean up stale cached paths', async () => {
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['/stale.md']);
      hoisted.stat.mockResolvedValue({ birthtimeMs: 0, ino: ROOT_INO });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('/stale.md');
    });

    it('should set up the monkey patch for onFileChange', async () => {
      await createReadyComponent();
      // The real MonkeyAroundComponent replaced the original onFileChange spy with the patch wrapper.
      expect(adapter.onFileChange).not.toBe(originalOnFileChangeSpy);
      expect(typeof adapter.onFileChange).toBe('function');
    });

    // Regression test for GH #7: the settings are already loaded by the time the layout is ready, so the `loadSettings` handler
    // registered below never receives its event. When starting the watcher was left to that handler alone, no watcher was ever created
    // while the patch still suppressed Obsidian's own notifications, and every external change was silently dropped.
    it('should start the watcher without waiting for a settings event', async () => {
      await createReadyComponent();
      expect(hoisted.watchVault).toHaveBeenCalled();
    });

    it('should register the settings event handlers so later settings changes re-register the watcher', async () => {
      await createReadyComponent();
      expect(hoisted.capturedLoadSettingsHandlers).toHaveLength(1);
      expect(hoisted.capturedSaveSettingsHandlers).toHaveLength(1);
    });
  });

  describe('offline renames', () => {
    const BIRTHTIME_MS = 1234;
    const RENAMED_INO = 200n;

    function seedRename(oldPath: string, birthtimeMs: null | number = BIRTHTIME_MS): void {
      seedMap([{ birthtimeMs: castTo<number>(birthtimeMs), ino: RENAMED_INO, path: oldPath }]);
      // The plain `stat` carries a fraction of a millisecond, which the map does not keep.
      hoisted.stat.mockResolvedValue({ birthtimeMs: BIRTHTIME_MS + 0.75, ino: RENAMED_INO });
    }

    it('should report a file renamed while Obsidian was closed as a vault rename', async () => {
      const file = castTo<TAbstractFile>({ path: 'folder/new.md' });
      loadedFiles = [file];
      seedRename('old.md');
      await createReadyComponent();
      expect(triggerMock).toHaveBeenCalledWith('rename', file, 'old.md');
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({ birthtimeMs: BIRTHTIME_MS, ino: RENAMED_INO, path: 'folder/new.md' });
      expect(showNoticeMock).toHaveBeenCalledWith('Detected 1 rename made while Obsidian was closed or starting.');
    });

    it('should count several renames in one notice', async () => {
      const folder = castTo<TAbstractFile>({ path: 'new-folder' });
      const file = castTo<TAbstractFile>({ path: 'new-folder/note.md' });
      loadedFiles = [folder, file];
      seedMap([
        { birthtimeMs: BIRTHTIME_MS, ino: 1n, path: 'old-folder' },
        { birthtimeMs: BIRTHTIME_MS, ino: 2n, path: 'old-folder/note.md' }
      ]);
      hoisted.stat.mockImplementation((path: string) => Promise.resolve({ birthtimeMs: BIRTHTIME_MS, ino: path.endsWith('note.md') ? 2n : (path.endsWith('new-folder') ? 1n : ROOT_INO) }));
      await createReadyComponent();
      expect(triggerMock.mock.calls).toEqual([['rename', folder, 'old-folder'], ['rename', file, 'old-folder/note.md']]);
      expect(showNoticeMock).toHaveBeenCalledWith('Detected 2 renames made while Obsidian was closed or starting.');
    });

    it('should wait for the metadata cache to be clean before reporting', async () => {
      const file = castTo<TAbstractFile>({ path: 'new.md' });
      loadedFiles = [file];
      seedRename('old.md');
      let markCacheClean: (() => void) | undefined;
      seedOnRawTarget(
        app.metadataCache,
        'onCleanCache',
        vi.fn((callback: () => void) => {
          markCacheClean = callback;
        })
      );
      const component = createComponent();
      component.load();
      isLayoutReady = true;
      capturedLayoutReadyCallback?.();
      // Not `flush()`: the layout-ready work is parked on the cache on purpose, so waiting for it would never end. Not a fixed delay
      // either: on a busy machine the work was not parked yet when it ended, and the operation this test then left behind timed out
      // every test after it.
      await vi.waitFor(() => {
        expect(markCacheClean).toBeDefined();
      }, { interval: 5, timeout: 4000 });
      expect(triggerMock).not.toHaveBeenCalled();
      expect(await countIndexingNotices()).toBe(1);
      markCacheClean?.();
      await flush();
      expect(triggerMock).toHaveBeenCalledWith('rename', file, 'old.md');
    });

    it('should show no indexing notice when no file was renamed while Obsidian was closed', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'new.md' })];
      await createReadyComponent();
      expect(await countIndexingNotices()).toBe(0);
    });

    it('should not wait for the cache when unloading started before the renames could be reported', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'new.md' })];
      seedRename('old.md');
      const component = createComponent();
      hoisted.watchVault.mockImplementationOnce((params: WatchVaultParams) => {
        const watcher: WatcherMock = { close: vi.fn(noopAsync) };
        hoisted.watchers.push({ params, watcher });
        abortController.abort();
        return Promise.resolve(watcher);
      });
      component.load();
      await triggerLayoutReady();
      expect(await countIndexingNotices()).toBe(0);
      expect(triggerMock).not.toHaveBeenCalled();
    });

    // Ext4 hands a freed inode to the next new file, so a deleted note and an unrelated new one share it.
    it('should not report a reused inode whose birth time differs', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'unrelated.md' })];
      seedRename('deleted.md', BIRTHTIME_MS - 1);
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
      expect(showNoticeMock).not.toHaveBeenCalled();
    });

    it('should not report an entry written before birth times were persisted', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'new.md' })];
      seedRename('old.md', null);
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
    });

    // A hard link, or a new file created where the renamed one used to be: links to the old path still resolve.
    it('should not report a rename whose old path is still in the vault', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'old.md' }), castTo<TAbstractFile>({ path: 'new.md' })];
      seedRename('old.md');
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
    });

    it('should not report a rename when the setting is off, but still record the new path', async () => {
      hoisted.settings.shouldDetectOfflineRenames = false;
      loadedFiles = [castTo<TAbstractFile>({ path: 'new.md' })];
      seedRename('old.md');
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({ birthtimeMs: BIRTHTIME_MS, ino: RENAMED_INO, path: 'new.md' });
    });

    it('should not report a file a live change moved on while the cache was being built', async () => {
      const file = castTo<TAbstractFile>({ path: 'new.md' });
      loadedFiles = [file];
      seedRename('old.md');
      seedOnRawTarget(
        app.metadataCache,
        'onCleanCache',
        vi.fn((callback: () => void) => {
          castTo<MutablePathFile>(file).path = 'moved-again.md';
          callback();
        })
      );
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
      expect(showNoticeMock).not.toHaveBeenCalled();
    });

    it('should not report a rename whose old path was taken again while the cache was being built', async () => {
      const file = castTo<TAbstractFile>({ path: 'new.md' });
      loadedFiles = [file];
      seedRename('old.md');
      seedOnRawTarget(
        app.metadataCache,
        'onCleanCache',
        vi.fn((callback: () => void) => {
          loadedFiles.push(castTo<TAbstractFile>({ path: 'old.md' }));
          callback();
        })
      );
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
    });

    it('should not report anything once the plugin has started unloading', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'new.md' })];
      seedRename('old.md');
      seedOnRawTarget(
        app.metadataCache,
        'onCleanCache',
        vi.fn((callback: () => void) => {
          abortController.abort();
          callback();
        })
      );
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
      expect(showNoticeMock).not.toHaveBeenCalled();
    });

    it('should stat a cached path once more when it has no birth time yet', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'cached.md' })];
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['cached.md']);
      hoisted.stat.mockResolvedValue({ birthtimeMs: BIRTHTIME_MS, ino: RENAMED_INO });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({ birthtimeMs: BIRTHTIME_MS, ino: RENAMED_INO, path: 'cached.md' });
      expect(triggerMock).not.toHaveBeenCalled();
    });

    it('should not stat a cached folder that already has a birth time', async () => {
      loadedFiles = [castTo<TAbstractFile>({ path: 'cached' })];
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['cached']);
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(BIRTHTIME_MS);
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
    });

    it('should not stat a cached file whose modification time and size are unchanged', async () => {
      const stamp = { mtime: 5000, size: 42 };
      loadedFiles = [createFile('cached.md', stamp)];
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['cached.md']);
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(BIRTHTIME_MS);
      hoisted.pathInoMapStub.getStamp.mockReturnValue(stamp);
      await createReadyComponent();
      expect(hoisted.stat).not.toHaveBeenCalledWith('/test-vault/cached.md');
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
    });

    // Regression test: a save that swapped a new copy in for the note while Obsidian was closed gave it a new inode, and
    // the startup pass trusted the cached one, so the note's next external rename read as a delete plus a create.
    it('should record the new inode of a cached file a save replaced while Obsidian was closed', async () => {
      loadedFiles = [createFile('keep.md', { mtime: 6000, size: 43 })];
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['keep.md']);
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(BIRTHTIME_MS);
      hoisted.pathInoMapStub.getStamp.mockReturnValue({ mtime: 5000, size: 42 });
      hoisted.stat.mockResolvedValue({ birthtimeMs: BIRTHTIME_MS + 1, ino: 801n, mtimeMs: 6000.4, size: 43 });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({
        birthtimeMs: BIRTHTIME_MS + 1,
        ino: 801n,
        path: 'keep.md',
        stamp: { mtime: 6000, size: 43 }
      });
      expect(triggerMock).not.toHaveBeenCalled();
    });

    it('should stat a cached file once more when it has no stamp yet', async () => {
      loadedFiles = [createFile('cached.md', { mtime: 5000, size: 42 })];
      hoisted.pathInoMapStub.getPaths.mockReturnValue(['cached.md']);
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(BIRTHTIME_MS);
      hoisted.stat.mockResolvedValue({ birthtimeMs: BIRTHTIME_MS, ino: RENAMED_INO, mtimeMs: 5000, size: 42 });
      await createReadyComponent();
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({
        birthtimeMs: BIRTHTIME_MS,
        ino: RENAMED_INO,
        path: 'cached.md',
        stamp: { mtime: 5000, size: 42 }
      });
    });

    // A bigint `birthtimeMs` is whole milliseconds, so the plain one is truncated to match it.
    it('should record the whole milliseconds of a live add, plain or bigint', async () => {
      await createReadyComponent();
      getWatcherHandler('all')('add', 'plain.md', { birthtimeMs: BIRTHTIME_MS + 0.75, ino: 300 });
      getWatcherHandler('all')('add', 'bigint.md', { birthtimeMs: BigInt(BIRTHTIME_MS), ino: 301n });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ birthtimeMs: BIRTHTIME_MS, ino: 300n, path: 'plain.md' }));
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ birthtimeMs: BIRTHTIME_MS, ino: 301n, path: 'bigint.md' }));
    });
  });

  describe('changes made while the startup pass walks the vault', () => {
    const BIRTHTIME_MS = 1234;
    const FIRST_PATH = 'a-first.md';
    const OLD_PATH = 'old.md';
    const NEW_PATH = 'new.md';
    const OLD_INO = 200n;
    const OLD_ENTRY: SetParams = { birthtimeMs: BIRTHTIME_MS, ino: OLD_INO, path: OLD_PATH };

    let consoleErrorSpy: MockInstance<typeof console.error>;
    let inosOnDisk: Map<string, bigint>;
    let changeDuringWalk: () => void;

    beforeEach(() => {
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(noop);
      inosOnDisk = new Map([[FIRST_PATH, 150n], [OLD_PATH, OLD_INO]]);
      changeDuringWalk = noop;
      // The first listed file is always stat-ed, and the disk and the vault change right after that.
      hoisted.stat.mockImplementation((fullPath: string) => {
        const path = fullPath.replace(/^\/test-vault\/?/, '');
        if (path === '') {
          return Promise.resolve({ birthtimeMs: 0, ino: ROOT_INO });
        }
        const ino = inosOnDisk.get(path);
        if (path === FIRST_PATH) {
          changeDuringWalk();
        }
        return ino === undefined
          ? Promise.reject(createFileSystemError('ENOENT'))
          : Promise.resolve({ birthtimeMs: BIRTHTIME_MS, ino });
      });
      loadedFiles = [castTo<TAbstractFile>({ path: FIRST_PATH }), castTo<TAbstractFile>({ path: OLD_PATH })];
      seedMap([]);
    });

    afterEach(() => {
      consoleErrorSpy.mockRestore();
    });

    function createFileSystemError(code: string): Error {
      return Object.assign(new Error(`${code}: stat`), { code });
    }

    function renameOutsideObsidian(): TAbstractFile {
      const newFile = castTo<TAbstractFile>({ path: NEW_PATH });
      inosOnDisk.delete(OLD_PATH);
      inosOnDisk.set(NEW_PATH, OLD_INO);
      // Obsidian reads it as a delete plus a create, and the walk goes on over the list it took before.
      loadedFiles = [...loadedFiles.filter((file) => file.path !== OLD_PATH), newFile];
      return newFile;
    }

    // Regression test: the temp file of a save, listed at the start of the walk and gone by its turn, raised an unhandled
    // `ENOENT` error.
    it('should skip a file deleted before its turn and index the rest', async () => {
      loadedFiles.push(castTo<TAbstractFile>({ path: 'last.md' }));
      inosOnDisk.set('last.md', 300n);
      changeDuringWalk = (): void => {
        inosOnDisk.delete(OLD_PATH);
        loadedFiles = loadedFiles.filter((file) => file.path !== OLD_PATH);
      };
      await createReadyComponent();
      expect(hoisted.stat).toHaveBeenCalledWith(`/test-vault/${OLD_PATH}`, { bigint: true });
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(hoisted.pathInoMapStub.getPaths()).toEqual([FIRST_PATH, 'last.md']);
      expect(hoisted.watchVault).toHaveBeenCalled();
    });

    it('should still report another error of a file, and index the rest', async () => {
      const unreadableFile = castTo<TAbstractFile>({ path: 'unreadable.md' });
      loadedFiles.unshift(unreadableFile);
      const fileError = createFileSystemError('EPERM');
      const statOnDisk = ensureNonNullable(hoisted.stat.getMockImplementation());
      hoisted.stat.mockImplementation((fullPath: string) => fullPath.endsWith(unreadableFile.path) ? Promise.reject(fileError) : statOnDisk(fullPath));
      await createReadyComponent();
      // Once, although the vault is looked at a second time after the walk.
      expect(drainCollectedUnhandledAsyncErrors()).toEqual([expect.objectContaining({ cause: fileError })]);
      expect(consoleErrorSpy).toHaveBeenCalledWith('Error processing item', unreadableFile);
      expect(hoisted.pathInoMapStub.getPaths()).toEqual([FIRST_PATH, OLD_PATH]);
    });

    it('should report a file renamed away before its turn as a vault rename', async () => {
      // A file the previous session recorded, edited since, so the walk has to look at it again.
      loadedFiles = [castTo<TAbstractFile>({ path: FIRST_PATH }), createFile(OLD_PATH, { mtime: 6000, size: 43 })];
      seedMap([{ ...OLD_ENTRY, stamp: { mtime: 5000, size: 42 } }]);
      let newFile: TAbstractFile | undefined;
      changeDuringWalk = (): void => {
        newFile = renameOutsideObsidian();
      };
      await createReadyComponent();
      expect(triggerMock.mock.calls).toEqual([['rename', newFile, OLD_PATH]]);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(hoisted.pathInoMapStub.getPaths()).toEqual([FIRST_PATH, NEW_PATH]);
    });

    it('should report a file renamed away after its turn as a vault rename', async () => {
      loadedFiles.reverse();
      let newFile: TAbstractFile | undefined;
      changeDuringWalk = (): void => {
        newFile = renameOutsideObsidian();
      };
      await createReadyComponent();
      expect(triggerMock.mock.calls).toEqual([['rename', newFile, OLD_PATH]]);
      expect(hoisted.pathInoMapStub.getIno(NEW_PATH)).toBe(OLD_INO);
    });

    it('should record a file renamed inside Obsidian without reporting it again', async () => {
      seedMap([OLD_ENTRY]);
      const file = ensureNonNullable(loadedFiles[1]);
      changeDuringWalk = (): void => {
        inosOnDisk.delete(OLD_PATH);
        inosOnDisk.set(NEW_PATH, OLD_INO);
        castTo<MutablePathFile>(file).path = NEW_PATH;
      };
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
      expect(hoisted.pathInoMapStub.getPaths()).toEqual([FIRST_PATH, NEW_PATH]);
    });

    // An unlink of a path the map does not hold is reported to nobody, so the vault kept such a file after it was deleted.
    it('should record a file created during the walk, so its later removal is reported', async () => {
      changeDuringWalk = (): void => {
        inosOnDisk.set(NEW_PATH, 400n);
        loadedFiles = [...loadedFiles, castTo<TAbstractFile>({ path: NEW_PATH })];
      };
      hoisted.settings.deletionRenameDetectionTimeoutInMilliseconds = 0;
      await createReadyComponent();
      expect(triggerMock).not.toHaveBeenCalled();
      getWatcherHandler('all')('unlink', NEW_PATH);
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith(NEW_PATH);
    });

    it('should cover the changes made while the drive is probed', async () => {
      let newFile: TAbstractFile | undefined;
      hoisted.doesFolderMtimeTrackNewEntries.mockImplementationOnce(async () => {
        newFile = renameOutsideObsidian();
        await noopAsync();
        return true;
      });
      await createReadyComponent();
      expect(triggerMock.mock.calls).toEqual([['rename', newFile, OLD_PATH]]);
    });

    it('should not patch the adapter when unloading starts while the drive is probed', async () => {
      const { onFileChange } = adapter;
      hoisted.doesFolderMtimeTrackNewEntries.mockImplementationOnce(async () => {
        abortController.abort();
        await noopAsync();
        return true;
      });
      await createReadyComponent();
      expect(adapter.onFileChange).toBe(onFileChange);
      expect(hoisted.watchVault).not.toHaveBeenCalled();
    });
  });

  describe('handleWatcherEvent', () => {
    const BIRTHTIME_MS = 1234;

    // An inode a plain number cannot hold.
    const UNSAFE_INO = 2n ** 60n + 1n;

    function mockMissingFile(): void {
      hoisted.statSync.mockImplementation(() => {
        throw new Error('ENOENT: stat');
      });
    }

    async function setup(): Promise<void> {
      hoisted.statSync.mockReset();
      await createReadyComponent();
    }

    it('should forward dot files to the original onFileChange', async () => {
      await setup();
      getWatcherHandler('all')('add', '.hidden/file.md', { ino: 1 });
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('.hidden/file.md');
    });

    it('should return early for an add event on the root path', async () => {
      await setup();
      getWatcherHandler('all')('add', '', { ino: 1 });
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
    });

    it('should forward to the original onFileChange when an add event has no stats', async () => {
      await setup();
      getWatcherHandler('all')('add', 'test.md', undefined);
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('test.md');
    });

    it('should skip when the existing path equals the new path on add', async () => {
      await setup();
      hoisted.pathInoMapStub.getPath.mockReturnValue('test.md');
      getWatcherHandler('all')('add', 'test.md', { ino: 200 });
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalledWith(expect.objectContaining({ ino: 200n, path: 'test.md' }));
    });

    it('should index a new file add', async () => {
      await setup();
      getWatcherHandler('all')('add', 'new.md', { ino: 300 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 300n, path: 'new.md' }));
    });

    it('should index a new addDir', async () => {
      await setup();
      getWatcherHandler('all')('addDir', 'newfolder', { ino: 400 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 400n, path: 'newfolder' }));
    });

    it('should handle a rename with a file entry', async () => {
      await setup();
      hoisted.pathInoMapStub.getPath.mockReturnValue('old.md');
      adapter.files['old.md'] = { realpath: '/test-vault/old.md' };
      getWatcherHandler('all')('add', 'renamed.md', { ino: 500 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 500n, path: 'renamed.md' }));
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('old.md');
      expect(adapter.files['renamed.md']).toEqual({ realpath: 'renamed.md' });
      expect(adapter.files['old.md']).toBeUndefined();
      expect(onChangeMock).toHaveBeenCalledWith('renamed', 'renamed.md', 'old.md');
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('old.md');
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('renamed.md');
    });

    // Regression test for GH #5: the watcher reports the real on-disk name, which can be decomposed (NFD), while the map,
    // `adapter.files` and the vault are keyed by the normalized (NFC) one. Keying the map by the real name read an
    // external rename of such a file as a delete plus a create.
    it('should key a rename by the normalized path and hand the original onFileChange the real one', async () => {
      await setup();
      const normalizedPath = 'folder-й/renamed-й.md';
      const realPath = normalizedPath.normalize('NFD');
      hoisted.pathInoMapStub.getPath.mockReturnValue('old.md');
      adapter.files['old.md'] = { realpath: '/test-vault/old.md' };
      getWatcherHandler('all')('add', realPath, { ino: 500 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 500n, path: normalizedPath }));
      expect(adapter.files[normalizedPath]).toEqual({ realpath: realPath });
      expect(adapter.files[realPath]).toBeUndefined();
      expect(onChangeMock).toHaveBeenCalledWith('renamed', normalizedPath, 'old.md');
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith(realPath);
    });

    it('should look up an unlink by the normalized path', async () => {
      await setup();
      hoisted.settings.deletionRenameDetectionTimeoutInMilliseconds = 0;
      const normalizedPath = 'deleted-й.md';
      const realPath = normalizedPath.normalize('NFD');
      hoisted.pathInoMapStub.getIno.mockReturnValue(600n);
      hoisted.pathInoMapStub.getPath.mockReturnValue(normalizedPath);
      getWatcherHandler('all')('unlink', realPath);
      expect(hoisted.pathInoMapStub.getIno).toHaveBeenCalledWith(normalizedPath);
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith(normalizedPath);
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith(realPath);
    });

    // A directory scan of `chokidar` 6 reports a bigint inode, and its other events a plain one.
    it('should match a bigint inode as it is', async () => {
      await setup();
      hoisted.pathInoMapStub.getPath.mockReturnValue('old.md');
      getWatcherHandler('all')('add', 'renamed.md', { ino: 500n });
      expect(hoisted.pathInoMapStub.getPath).toHaveBeenCalledWith(500n);
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: 500n, path: 'renamed.md' }));
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('old.md');
    });

    // Regression test: NTFS inodes above 2^53 are rounded in a plain `Stats`, so neighboring notes shared one, and all but
    // one of them dropped out of the map.
    it('should look at the file again when the plain inode of an add is not exact', async () => {
      await setup();
      hoisted.statSync.mockReturnValue({ birthtimeMs: BIRTHTIME_MS, ino: UNSAFE_INO });
      getWatcherHandler('all')('add', 'new.md', { birthtimeMs: BIRTHTIME_MS, ino: Number(UNSAFE_INO) });
      expect(hoisted.statSync).toHaveBeenCalledWith(join('/test-vault', 'new.md'), { bigint: true });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: UNSAFE_INO, path: 'new.md' }));
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('new.md');
    });

    it('should not look at the file again when the bigint inode of an add is above 2^53', async () => {
      await setup();
      getWatcherHandler('all')('add', 'new.md', { birthtimeMs: BIRTHTIME_MS, ino: UNSAFE_INO });
      expect(hoisted.statSync).not.toHaveBeenCalled();
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ ino: UNSAFE_INO, path: 'new.md' }));
    });

    it('should leave an add to the original onFileChange when the file has moved on already', async () => {
      await setup();
      mockMissingFile();
      getWatcherHandler('all')('add', 'new.md', { birthtimeMs: BIRTHTIME_MS, ino: Number(UNSAFE_INO) });
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('new.md');
    });

    it('should handle a rename whose birth time matches the stored one', async () => {
      await setup();
      hoisted.pathInoMapStub.getPath.mockReturnValue('old.md');
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(BIRTHTIME_MS);
      adapter.files['old.md'] = { realpath: '/test-vault/old.md' };
      getWatcherHandler('all')('add', 'renamed.md', { birthtimeMs: BIRTHTIME_MS + 0.5, ino: 500 });
      expect(hoisted.pathInoMapStub.getBirthtime).toHaveBeenCalledWith('old.md');
      expect(onChangeMock).toHaveBeenCalledWith('renamed', 'renamed.md', 'old.md');
    });

    // Regression test: ext4 hands the inode of a note deleted moments ago to the next new file, and reading that as a
    // rename sent the links to the deleted note to an unrelated one.
    it('should read a reused inode whose birth time differs as a delete plus a create', async () => {
      await setup();
      hoisted.pathInoMapStub.getPath.mockReturnValue('deleted.md');
      hoisted.pathInoMapStub.getBirthtime.mockReturnValue(BIRTHTIME_MS);
      adapter.files['deleted.md'] = { realpath: '/test-vault/deleted.md' };
      getWatcherHandler('all')('add', 'created.md', { birthtimeMs: BIRTHTIME_MS + 1, ino: 500 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith(expect.objectContaining({ birthtimeMs: BIRTHTIME_MS + 1, ino: 500n, path: 'created.md' }));
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('deleted.md');
      expect(onChangeMock).not.toHaveBeenCalled();
      expect(adapter.files['deleted.md']).toEqual({ realpath: '/test-vault/deleted.md' });
      expect(adapter.files['created.md']).toBeUndefined();
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('deleted.md');
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('created.md');
    });

    it('should handle a rename without a file entry', async () => {
      await setup();
      hoisted.pathInoMapStub.getPath.mockReturnValue('old.md');
      getWatcherHandler('all')('add', 'renamed.md', { ino: 500 });
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('old.md');
      expect(onChangeMock).not.toHaveBeenCalled();
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('renamed.md');
    });

    it('should delete after the timeout on unlink', async () => {
      await setup();
      vi.useFakeTimers();
      hoisted.pathInoMapStub.getIno.mockReturnValue(600n);
      hoisted.pathInoMapStub.getPath.mockReturnValue('deleted.md');
      getWatcherHandler('all')('unlink', 'deleted.md');
      expect(hoisted.pathInoMapStub.deletePath).not.toHaveBeenCalledWith('deleted.md');
      vi.advanceTimersByTime(500);
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('deleted.md');
    });

    it('should delete after the timeout on unlinkDir', async () => {
      await setup();
      vi.useFakeTimers();
      hoisted.pathInoMapStub.getIno.mockReturnValue(700n);
      hoisted.pathInoMapStub.getPath.mockReturnValue('deleted-dir');
      getWatcherHandler('all')('unlinkDir', 'deleted-dir');
      vi.advanceTimersByTime(500);
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('deleted-dir');
    });

    // A top-level folder has a watch of its own that is dropped when the folder goes, so nothing else reports its entries.
    it('should report every mapped entry below a removed top-level folder, the deepest first', async () => {
      await setup();
      hoisted.settings.deletionRenameDetectionTimeoutInMilliseconds = 0;
      const inos = new Map<string, bigint>([['Top', 1n], ['Top/a.md', 2n], ['Top/sub', 3n], ['Top/sub/b.md', 4n], ['Topper.md', 5n]]);
      hoisted.pathInoMapStub.getPaths.mockReturnValue([...inos.keys()]);
      hoisted.pathInoMapStub.getIno.mockImplementation((path: string) => inos.get(path) ?? null);
      hoisted.pathInoMapStub.getPath.mockImplementation((ino: bigint) => [...inos].find(([, value]) => value === ino)?.[0] ?? null);
      getWatcherHandler('all')('unlinkDir', 'Top');
      expect(hoisted.pathInoMapStub.deletePath.mock.calls.map(([path]) => path)).toEqual(['Top/sub/b.md', 'Top/a.md', 'Top/sub', 'Top']);
    });

    it('should leave the entries below a removed nested folder to the watcher', async () => {
      await setup();
      hoisted.settings.deletionRenameDetectionTimeoutInMilliseconds = 0;
      hoisted.pathInoMapStub.getPaths.mockClear();
      getWatcherHandler('all')('unlinkDir', 'Top/sub');
      expect(hoisted.pathInoMapStub.getPaths).not.toHaveBeenCalled();
    });

    it('should delete immediately on unlink when the timeout is zero', async () => {
      await setup();
      hoisted.settings.deletionRenameDetectionTimeoutInMilliseconds = 0;
      hoisted.pathInoMapStub.getIno.mockReturnValue(600n);
      hoisted.pathInoMapStub.getPath.mockReturnValue('deleted.md');
      getWatcherHandler('all')('unlink', 'deleted.md');
      expect(hoisted.pathInoMapStub.deletePath).toHaveBeenCalledWith('deleted.md');
    });

    it('should skip unlink when the ino is unknown', async () => {
      await setup();
      hoisted.pathInoMapStub.getIno.mockReturnValue(null);
      getWatcherHandler('all')('unlink', 'unknown.md');
      expect(hoisted.pathInoMapStub.deletePath).not.toHaveBeenCalled();
    });

    // Regression test: the map holds one path per inode, so it lacks all but one name of a hard-linked file. The unlink of
    // such a name was reported to nobody, and the vault kept the deleted note.
    it('should report the unlink of a path the map lacks but the vault still has', async () => {
      await setup();
      loadedFiles = [castTo<TAbstractFile>({ path: 'unmapped.md' })];
      getWatcherHandler('all')('unlink', 'unmapped.md');
      expect(hoisted.pathInoMapStub.deletePath).not.toHaveBeenCalled();
      expect(originalOnFileChangeSpy).toHaveBeenCalledExactlyOnceWith('unmapped.md');
    });

    it('should skip deletion when the path no longer matches the ino', async () => {
      await setup();
      vi.useFakeTimers();
      hoisted.pathInoMapStub.getIno.mockReturnValue(600n);
      hoisted.pathInoMapStub.getPath.mockReturnValue('different.md');
      getWatcherHandler('all')('unlink', 'deleted.md');
      vi.advanceTimersByTime(500);
      expect(hoisted.pathInoMapStub.deletePath).not.toHaveBeenCalled();
    });

    it('should forward a change without stats to the original onFileChange', async () => {
      await setup();
      getWatcherHandler('all')('change', 'changed.md');
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('changed.md');
    });

    it('should leave the map alone on a change that kept the inode and the stamp', async () => {
      await setup();
      hoisted.pathInoMapStub.getIno.mockReturnValue(800n);
      hoisted.pathInoMapStub.getStamp.mockReturnValue({ mtime: 5000, size: 42 });
      getWatcherHandler('all')('change', 'changed.md', { birthtimeMs: BIRTHTIME_MS, ino: 800, mtimeMs: 5000.2, size: 42 });
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('changed.md');
    });

    // Kept current, the stamp spares the note a `stat` at the next start.
    it('should record the new stamp of an edit that kept the inode', async () => {
      await setup();
      hoisted.pathInoMapStub.getIno.mockReturnValue(800n);
      hoisted.pathInoMapStub.getStamp.mockReturnValue({ mtime: 5000, size: 42 });
      getWatcherHandler('all')('change', 'changed.md', { birthtimeMs: BIRTHTIME_MS, ino: 800, mtimeMs: 6000, size: 50 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({
        birthtimeMs: BIRTHTIME_MS,
        ino: 800n,
        path: 'changed.md',
        stamp: { mtime: 6000, size: 50 }
      });
    });

    // A bigint `mtimeMs` is truncated, so the stamp is rounded from the nanoseconds, as Obsidian rounds the plain one.
    it('should not look at the file again on a change that kept an inode above 2^53 and the stamp', async () => {
      await setup();
      hoisted.pathInoMapStub.getIno.mockReturnValue(UNSAFE_INO);
      hoisted.pathInoMapStub.getStamp.mockReturnValue({ mtime: 5000, size: 42 });
      getWatcherHandler('all')('change', 'changed.md', { birthtimeMs: BIRTHTIME_MS, ino: Number(UNSAFE_INO), mtimeMs: 5000, size: 42 });
      expect(hoisted.statSync).not.toHaveBeenCalled();
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
    });

    it('should record the exact inode of a changed file whose plain one is not exact', async () => {
      await setup();
      hoisted.statSync.mockReturnValue({ birthtimeMs: BIRTHTIME_MS, ino: UNSAFE_INO, mtimeMs: 6000, size: 50 });
      getWatcherHandler('all')('change', 'changed.md', { birthtimeMs: BIRTHTIME_MS, ino: Number(UNSAFE_INO), mtimeMs: 6000, size: 50 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({
        birthtimeMs: BIRTHTIME_MS,
        ino: UNSAFE_INO,
        path: 'changed.md',
        stamp: { mtime: 6000, size: 50 }
      });
    });

    it('should leave the map alone when a changed file has moved on already', async () => {
      await setup();
      mockMissingFile();
      getWatcherHandler('all')('change', 'changed.md', { birthtimeMs: BIRTHTIME_MS, ino: Number(UNSAFE_INO), mtimeMs: 6000, size: 50 });
      expect(hoisted.pathInoMapStub.set).not.toHaveBeenCalled();
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('changed.md');
    });

    it('should round a bigint modification time from its nanoseconds', async () => {
      await setup();
      getWatcherHandler('all')('add', 'new.md', { birthtimeMs: BigInt(BIRTHTIME_MS), ino: 900n, mtimeMs: 5000n, mtimeNs: 5_000_600_000n, size: 42n });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({
        birthtimeMs: BIRTHTIME_MS,
        ino: 900n,
        path: 'new.md',
        stamp: { mtime: 5001, size: 42 }
      });
    });

    it('should record no stamp for a folder', async () => {
      await setup();
      getWatcherHandler('all')('addDir', 'folder', { birthtimeMs: BIRTHTIME_MS, ino: 901, mtimeMs: 5000, size: 0 });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({ birthtimeMs: BIRTHTIME_MS, ino: 901n, path: 'folder', stamp: undefined });
    });

    // Regression test: a save that renames a temp file over the note gives it a new inode, reported as a `change`. The map
    // kept the old one, so the note's next external rename arrived as an `add` of an unknown inode: a delete plus a create.
    it('should record the new inode of a note a save replaced, so its next rename is still a rename', async () => {
      await setup();
      hoisted.pathInoMapStub.getIno.mockReturnValue(800n);
      getWatcherHandler('all')('change', 'keep.md', { birthtimeMs: BIRTHTIME_MS + 0.75, ino: 801n, mtimeMs: 5000n, mtimeNs: 5_000_000_000n, size: 42n });
      expect(hoisted.pathInoMapStub.set).toHaveBeenCalledWith({ birthtimeMs: BIRTHTIME_MS, ino: 801n, path: 'keep.md', stamp: { mtime: 5000, size: 42 } });
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('keep.md');
    });

    it('should forward unknown events to the original onFileChange', async () => {
      await setup();
      getWatcherHandler('all')('raw', 'changed.md');
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('changed.md');
    });
  });

  describe('handleWatcherError', () => {
    it('should print the error and forward to the original onFileChange', async () => {
      await createReadyComponent();
      getWatcherHandler('error')(new Error('test error'));
      // The error handler runs the real printError (no throw) and forwards the root path to the original onFileChange.
      expect(originalOnFileChangeSpy).toHaveBeenCalledWith('/');
    });
  });

  describe('registerWatcher', () => {
    it('should create the watcher with the expected options', async () => {
      await createReadyComponent();
      expect(hoisted.watchVault).toHaveBeenCalledWith(expect.objectContaining({ basePath: '/test-vault' }));
      expect(getWatchOptions()).toEqual({
        alwaysStat: true,
        atomic: true,
        backend: 'polling',
        ignoreInitial: true,
        persistent: false,
        pollingBinaryInterval: 2000,
        pollingInterval: 2000
      });
    });

    it('should use the native backend when polling is disabled', async () => {
      hoisted.settings.pollingIntervalInMilliseconds = 0;
      await createReadyComponent();
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'auto' }));
      // `chokidar` 6 throws on a polling interval of 0 whatever the backend.
      expect(getWatchOptions()).not.toHaveProperty('pollingInterval');
      expect(getWatchOptions()).not.toHaveProperty('pollingBinaryInterval');
    });

    // The FAT32 and exFAT drivers of Windows never change a folder's modification time, so polling would see no new file.
    it('should use the native backend when a folder\'s modification time does not track new entries', async () => {
      hoisted.doesFolderMtimeTrackNewEntries.mockResolvedValue(false);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(noop);
      await createReadyComponent();
      expect(hoisted.doesFolderMtimeTrackNewEntries).toHaveBeenCalledWith(join('/test-vault', app.vault.configDir));
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'auto' }));
      expect(getWatchOptions()).not.toHaveProperty('pollingInterval');
      expect(warnSpy).toHaveBeenCalledOnce();
    });

    it('should probe the volume once, not on every settings save', async () => {
      await createReadyComponent();
      await hoisted.capturedSaveSettingsHandlers[0]?.();
      expect(hoisted.doesFolderMtimeTrackNewEntries).toHaveBeenCalledOnce();
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'polling' }));
    });

    it('should not probe when polling is disabled', async () => {
      hoisted.settings.pollingIntervalInMilliseconds = 0;
      await createReadyComponent();
      expect(hoisted.doesFolderMtimeTrackNewEntries).not.toHaveBeenCalled();
      expect(hoisted.doesNativeWatcherSeeNewEntries).not.toHaveBeenCalled();
    });

    it('should use the native backend and probe nothing when the polling mode is never', async () => {
      hoisted.settings.pollingMode = PollingMode.Never;
      await createReadyComponent();
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'auto' }));
      expect(getWatchOptions()).not.toHaveProperty('pollingInterval');
      expect(hoisted.doesNativeWatcherSeeNewEntries).not.toHaveBeenCalled();
      expect(hoisted.doesFolderMtimeTrackNewEntries).not.toHaveBeenCalled();
    });

    it('should not ask the native watcher when the polling mode is always', async () => {
      await createReadyComponent();
      expect(hoisted.doesNativeWatcherSeeNewEntries).not.toHaveBeenCalled();
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'polling' }));
    });

    // On a local disk the native backend sees every change, bursts included, and polling would `stat` every vault file.
    it('should use the native backend in automatic mode when the native watcher sees new entries', async () => {
      hoisted.settings.pollingMode = PollingMode.Auto;
      await createReadyComponent();
      expect(hoisted.doesNativeWatcherSeeNewEntries).toHaveBeenCalledWith(join('/test-vault', app.vault.configDir));
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'auto' }));
      expect(getWatchOptions()).not.toHaveProperty('pollingInterval');
      expect(hoisted.doesFolderMtimeTrackNewEntries).not.toHaveBeenCalled();
    });

    // A network share or `\\wsl.localhost`.
    it('should poll in automatic mode when the native watcher reports nothing', async () => {
      hoisted.settings.pollingMode = PollingMode.Auto;
      hoisted.doesNativeWatcherSeeNewEntries.mockResolvedValue(false);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(noop);
      await createReadyComponent();
      expect(getWatchOptions()).toEqual(expect.objectContaining({ backend: 'polling', pollingInterval: 2000 }));
      expect(warnSpy).toHaveBeenCalledOnce();
    });

    it('should ask the native watcher once, not on every settings save', async () => {
      hoisted.settings.pollingMode = PollingMode.Auto;
      await createReadyComponent();
      await hoisted.capturedSaveSettingsHandlers[0]?.();
      expect(hoisted.doesNativeWatcherSeeNewEntries).toHaveBeenCalledOnce();
    });

    it('should not start a watcher when unloaded while probing', async () => {
      let resolveProbe: (canSee: boolean) => void = noop;
      hoisted.doesFolderMtimeTrackNewEntries.mockReturnValue(
        new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        })
      );
      const component = createComponent();
      component.load();
      capturedLayoutReadyCallback?.();
      await sleep(0);
      abortController.abort();
      resolveProbe(true);
      await flush();
      expect(hoisted.watchVault).not.toHaveBeenCalled();
      component.unload();
    });

    it('should not replace the watcher when unloaded while a settings change probes the drive', async () => {
      hoisted.settings.pollingMode = PollingMode.Never;
      await createReadyComponent();
      hoisted.doesFolderMtimeTrackNewEntries.mockImplementationOnce(async () => {
        abortController.abort();
        await noopAsync();
        return true;
      });
      hoisted.settings.pollingMode = PollingMode.Always;
      await hoisted.capturedSaveSettingsHandlers[0]?.();
      expect(hoisted.doesFolderMtimeTrackNewEntries).toHaveBeenCalledTimes(1);
      expect(hoisted.watchVault).toHaveBeenCalledTimes(1);
      expect(getWatcher().close).not.toHaveBeenCalled();
    });

    it('should close a watcher that finished starting after unloading began', async () => {
      const component = createComponent();
      hoisted.watchVault.mockImplementationOnce((params: WatchVaultParams) => {
        const watcher: WatcherMock = { close: vi.fn(noopAsync) };
        hoisted.watchers.push({ params, watcher });
        abortController.abort();
        return Promise.resolve(watcher);
      });
      component.load();
      await triggerLayoutReady();
      expect(getWatcher().close).toHaveBeenCalled();
      component.unload();
    });

    it('should replace the watcher one call after the other when two settings events overlap', async () => {
      await createReadyComponent();
      await Promise.all([hoisted.capturedLoadSettingsHandlers[0]?.(), hoisted.capturedSaveSettingsHandlers[0]?.()]);
      const [first, second, third] = hoisted.watchers;
      expect(hoisted.watchers).toHaveLength(3);
      expect(first?.watcher.close).toHaveBeenCalledOnce();
      expect(second?.watcher.close).toHaveBeenCalledOnce();
      expect(third?.watcher.close).not.toHaveBeenCalled();
    });

    it('should register a cleanup that closes the watcher on the first call', async () => {
      const component = await createReadyComponent();
      const watcher = getWatcher();
      component.unload();
      await flush();
      expect(watcher.close).toHaveBeenCalled();
    });

    it('should close the previous watcher when the settings are reloaded', async () => {
      await createReadyComponent();
      const firstWatcher = getWatcher();
      await hoisted.capturedLoadSettingsHandlers[0]?.();
      expect(firstWatcher.close).toHaveBeenCalled();
    });

    it('should close the previous watcher when the settings are saved', async () => {
      await createReadyComponent();
      const firstWatcher = getWatcher();
      await hoisted.capturedSaveSettingsHandlers[0]?.();
      expect(firstWatcher.close).toHaveBeenCalled();
    });
  });
});
