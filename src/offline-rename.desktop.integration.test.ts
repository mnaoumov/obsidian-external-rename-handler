import type {
  SyncLocalFile,
  SyncPluginInstance
} from '@obsidian-typings/obsidian-public-latest';
import type { TAbstractFile } from 'obsidian';

import {
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { join } from 'node:path';
import { evalInObsidian } from 'obsidian-integration-testing';
import { getTemporaryVault } from 'obsidian-integration-testing/vitest-global-setup-plugin';
import {
  afterEach,
  describe,
  expect,
  it
} from 'vitest';

// Under the transport's ~30s per-closure cap, as in `external-change-detection.desktop.integration.test.ts`.
const WAIT_TIMEOUT_IN_MILLISECONDS = 20_000;

const PLUGIN_ID = 'external-rename-handler';
const ORIGINAL_NOTE_PATH = 'offline-rename-original.md';
const RENAMED_NOTE_PATH = 'offline-rename-renamed.md';
// A dot file, so that neither Obsidian nor the plugin indexes the copy before it is swapped in.
const REPLACEMENT_TEMP_PATH = '.offline-rename-replacement.tmp';
const REPLACED_CONTENT = 'content replaced by a save that swapped a new copy in';

// Unknown to the map, so the startup pass stats it, which is where the test changes the disk.
const TRIGGER_NOTE_PATH = 'offline-rename-trigger.md';
// Listed after the trigger note, and gone by its own turn.
const VANISHING_NOTE_PATH = 'offline-rename-vanishing.md';

interface ComponentTreeNode {
  readonly _children?: ComponentTreeNode[];
  readonly watcher?: null | VaultWatcherSlice;
}

interface FileSystemPromisesSlice {
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly rm: (path: string) => Promise<void>;
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The test wraps it to change the disk in the middle of the startup pass.
  stat: (path: string, ...$arguments: unknown[]) => Promise<unknown>;
}

interface NodeRequireWindow {
  readonly require: (id: string) => unknown;
}

interface RenameRecord {
  readonly newPath: string;
  readonly oldPath: string;
}

interface RenameRecorderWindow {
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- Each test resets the shared listener's recorded renames.
  offlineRenameRecords?: RenameRecord[];
}

interface SyncStandInWindow {
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The stand-in is installed and torn down from inside the app.
  syncStandInLocalFiles?: SyncPluginInstance['localFiles'];
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The stand-in's listener counts its calls here.
  syncStandInRenameCount?: number;
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The stand-in is installed and torn down from inside the app.
  syncStandInRestore?: () => void;
}

// The vault watcher keeps one `chokidar` watcher for the root alone and one per top-level folder.
interface VaultWatcherSlice {
  readonly folderWatchers: Map<string, WatcherSlice>;
  readonly rootWatcher: WatcherSlice;
}

interface WalkChangeWindow {
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The wrapped `stat` records the paths it failed on here.
  walkChangeMissingPaths?: string[];
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The wrapped `console.error` records its calls here.
  walkChangeProcessingErrorCount?: number;
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- Installed and torn down from inside the app.
  walkChangeRestore?: () => void;
}

interface WatcherSlice {
  readonly readyEmitted: boolean;
}

function getFullPath(path: string): string {
  return join(getTemporaryVault().path, path);
}

async function setPluginEnabled(isEnabled: boolean): Promise<void> {
  await evalInObsidian({
    async callback({ app, isEnabled: shouldEnable, pluginId }) {
      if (shouldEnable) {
        await app.plugins.enablePlugin(pluginId);
      } else {
        await app.plugins.disablePlugin(pluginId);
      }
    },
    input: { isEnabled, pluginId: PLUGIN_ID },
    vaultPath: getTemporaryVault().path
  });
}

async function startRecordingRenames(): Promise<void> {
  await evalInObsidian({
    callback({ app }) {
      const recorderWindow = window as RenameRecorderWindow;
      // One listener for the whole run: each test only empties the records, so none counts a rename twice.
      const isListening = recorderWindow.offlineRenameRecords !== undefined;
      recorderWindow.offlineRenameRecords = [];
      if (isListening) {
        return;
      }
      app.vault.on('rename', (file, oldPath) => {
        recorderWindow.offlineRenameRecords?.push({ newPath: file.path, oldPath });
      });
    },
    input: {},
    vaultPath: getTemporaryVault().path
  });
}

async function waitForRecordedRename(record: RenameRecord): Promise<RenameRecord[]> {
  return await evalInObsidian({
    async callback({ lib: { waitUntil }, newPath, oldPath, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      const recorderWindow = window as RenameRecorderWindow;
      await waitUntil({
        message: `No vault rename ${oldPath} -> ${newPath} was reported`,
        predicate: () => recorderWindow.offlineRenameRecords?.some((r) => r.newPath === newPath && r.oldPath === oldPath) ?? false,
        timeoutInMilliseconds
      });
      return recorderWindow.offlineRenameRecords ?? [];
    },
    input: { ...record, WAIT_TIMEOUT_IN_MILLISECONDS },
    vaultPath: getTemporaryVault().path
  });
}

async function waitForVaultToSee(path: string, shouldExist: boolean): Promise<void> {
  await evalInObsidian({
    async callback({ app, lib: { waitUntil }, path: notePath, shouldExist: isExpectedToExist, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      await waitUntil({
        message: `The vault ${isExpectedToExist ? 'never saw' : 'still sees'} the note ${notePath}`,
        predicate: () => (app.vault.getAbstractFileByPath(notePath) !== null) === isExpectedToExist,
        timeoutInMilliseconds
      });
    },
    input: {
      path,
      shouldExist,
      WAIT_TIMEOUT_IN_MILLISECONDS
    },
    vaultPath: getTemporaryVault().path
  });
}

async function waitForVaultToSeeSize(path: string, size: number): Promise<void> {
  await evalInObsidian({
    async callback({ app, lib: { waitUntil }, path: notePath, size: expectedSize, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      await waitUntil({
        message: `The vault never saw the note ${notePath} at ${String(expectedSize)} bytes`,
        predicate: () => app.vault.getFileByPath(notePath)?.stat.size === expectedSize,
        timeoutInMilliseconds
      });
    },
    input: {
      path,
      size,
      WAIT_TIMEOUT_IN_MILLISECONDS
    },
    vaultPath: getTemporaryVault().path
  });
}

// The watcher starts only once the startup pass is done, so its readiness is when the pass has refreshed the map.
async function waitForWatcherReady(): Promise<void> {
  await evalInObsidian({
    async callback({ app, lib: { waitUntil }, pluginId, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      function hasReadyWatcher(node: ComponentTreeNode | undefined): boolean {
        const watcher = node?.watcher;
        return watcher ? [watcher.rootWatcher, ...watcher.folderWatchers.values()].every((chokidarWatcher) => chokidarWatcher.readyEmitted) : (node?._children ?? []).some((child) => hasReadyWatcher(child));
      }

      await waitUntil({
        message: 'The watcher never became ready',
        predicate: () => hasReadyWatcher(app.plugins.getPlugin(pluginId) as ComponentTreeNode | null ?? undefined),
        timeoutInMilliseconds
      });
    },
    input: { pluginId: PLUGIN_ID, WAIT_TIMEOUT_IN_MILLISECONDS },
    vaultPath: getTemporaryVault().path
  });
}

describe('Renames made while the plugin was not running', () => {
  afterEach(async () => {
    await setPluginEnabled(true);
    await rm(getFullPath(REPLACEMENT_TEMP_PATH), { force: true });
    await rm(getFullPath(ORIGINAL_NOTE_PATH), { force: true });
    await rm(getFullPath(RENAMED_NOTE_PATH), { force: true });
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, false);
    await waitForVaultToSee(RENAMED_NOTE_PATH, false);
  });

  it('imports the legacy device observations and detects an offline rename without vault data files', async () => {
    await writeFile(getFullPath(ORIGINAL_NOTE_PATH), 'legacy content', 'utf-8');
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, true);
    await setPluginEnabled(false);
    const rootStats = await stat(getFullPath(''), { bigint: true });
    const noteStats = await stat(getFullPath(ORIGINAL_NOTE_PATH), { bigint: true });
    await rename(getFullPath(ORIGINAL_NOTE_PATH), getFullPath(RENAMED_NOTE_PATH));
    await waitForVaultToSee(RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, false);
    await evalInObsidian({
      async callback({ app, entries }) {
        // This is the isolated harness vault. Removing its new store simulates the first upgraded startup.
        await new Promise<void>((resolve, reject) => {
          const request = window.indexedDB.deleteDatabase(`obsidian-lib:${JSON.stringify([app.appId, 'external-rename-handler', 'path-ino-v1'])}`);
          request.addEventListener('success', () => {
            resolve();
          });
          request.addEventListener('error', () => {
            reject(new Error('Could not reset the test store'));
          });
        });
        await new Promise<void>((resolve, reject) => {
          const request = window.indexedDB.deleteDatabase(`${app.appId}/external-rename-handler`);
          request.addEventListener('success', () => {
            resolve();
          });
          request.addEventListener('error', () => {
            reject(new Error('Could not reset the legacy test store'));
          });
        });
        await new Promise<void>((resolve, reject) => {
          const request = window.indexedDB.open(`${app.appId}/external-rename-handler`, 1);
          request.addEventListener('upgradeneeded', () => {
            request.result.createObjectStore('path-ino', { keyPath: 'path' });
          });
          request.addEventListener('error', () => {
            reject(new Error('Could not seed legacy observations'));
          });
          request.addEventListener('success', () => {
            const database = request.result;
            const transaction = database.transaction('path-ino', 'readwrite');
            const store = transaction.objectStore('path-ino');
            store.clear();
            for (const entry of entries) {
              // The old versions stored a plain number. One above 2^53 is dropped as not exact, so such an inode is kept whole.
              const plainIno = Number(entry.ino);
              store.put({ ...entry, ino: Number.isSafeInteger(plainIno) ? plainIno : BigInt(entry.ino) });
            }
            transaction.addEventListener('complete', () => {
              database.close();
              resolve();
            });
            transaction.addEventListener('abort', () => {
              database.close();
              reject(new Error('Legacy seed aborted'));
            });
          });
        });
      },
      input: {
        entries: [
          { birthtimeMs: Number(rootStats.birthtimeMs), ino: String(rootStats.ino), path: '/' },
          { birthtimeMs: Number(noteStats.birthtimeMs), ino: String(noteStats.ino), path: ORIGINAL_NOTE_PATH }
        ]
      },
      vaultPath: getTemporaryVault().path
    });
    await startRecordingRenames();
    await setPluginEnabled(true);
    const records = await waitForRecordedRename({ newPath: RENAMED_NOTE_PATH, oldPath: ORIGINAL_NOTE_PATH });
    expect(records.filter((record) => record.newPath === RENAMED_NOTE_PATH)).toHaveLength(1);
    const dataFiles = await evalInObsidian({
      callback: ({ app }) => app.vault.getFiles().filter((file) => file.path.startsWith('Plugin data/')).map((file) => file.path),
      input: {},
      vaultPath: getTemporaryVault().path
    });
    expect(dataFiles).toEqual([]);
  });

  /*
   * Disabling the plugin stands in for closing Obsidian: with the plugin's patch gone, Obsidian's own watcher sees the
   * rename as a delete plus a create, which is exactly the state a restart leaves - the vault knows only the new path,
   * and the metadata cache has dropped the old one. What the plugin has to go on is its persisted path/inode map, which
   * the unload flushed.
   */
  it('should report the rename when the plugin loads again', async () => {
    await writeFile(getFullPath(ORIGINAL_NOTE_PATH), 'content', 'utf-8');
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, true);

    await setPluginEnabled(false);
    await rename(getFullPath(ORIGINAL_NOTE_PATH), getFullPath(RENAMED_NOTE_PATH));
    await waitForVaultToSee(RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, false);

    await startRecordingRenames();
    await setPluginEnabled(true);

    const records = await waitForRecordedRename({ newPath: RENAMED_NOTE_PATH, oldPath: ORIGINAL_NOTE_PATH });
    expect(records.filter((r) => r.newPath === RENAMED_NOTE_PATH)).toHaveLength(1);
  });

  /*
   * Regression test: a save that swaps a new copy in for the note gives it a new inode. Made while the plugin was not
   * running, it went unseen, because the startup pass trusted the inode it had cached for the path, and the note's next
   * rename was then missed. The modification time and size Obsidian read from the disk tell the pass to look again.
   */
  it('should report the rename of a note a save replaced while the plugin was not running', async () => {
    await writeFile(getFullPath(ORIGINAL_NOTE_PATH), 'content', 'utf-8');
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, true);

    await setPluginEnabled(false);
    await writeFile(getFullPath(REPLACEMENT_TEMP_PATH), REPLACED_CONTENT, 'utf-8');
    await rename(getFullPath(REPLACEMENT_TEMP_PATH), getFullPath(ORIGINAL_NOTE_PATH));
    await waitForVaultToSeeSize(ORIGINAL_NOTE_PATH, REPLACED_CONTENT.length);
    await setPluginEnabled(true);
    await waitForWatcherReady();

    await setPluginEnabled(false);
    await rename(getFullPath(ORIGINAL_NOTE_PATH), getFullPath(RENAMED_NOTE_PATH));
    await waitForVaultToSee(RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, false);

    await startRecordingRenames();
    await setPluginEnabled(true);

    const records = await waitForRecordedRename({ newPath: RENAMED_NOTE_PATH, oldPath: ORIGINAL_NOTE_PATH });
    expect(records.filter((r) => r.newPath === RENAMED_NOTE_PATH)).toHaveLength(1);
  });

  /*
   * Regression test: a file that vanished between the startup pass's listing and its turn raised an unhandled `ENOENT`
   * error, and a file renamed in that window was missing from the map, so its links were left and its later removal was
   * reported to nobody. The plugin's `stat` is held on one note until the disk and the vault have both changed.
   */
  it('should follow a rename and a deletion made while the startup pass walks the vault', async () => {
    await writeFile(getFullPath(ORIGINAL_NOTE_PATH), 'content', 'utf-8');
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, true);
    await waitForWatcherReady();

    await setPluginEnabled(false);
    await writeFile(getFullPath(TRIGGER_NOTE_PATH), 'trigger', 'utf-8');
    await waitForVaultToSee(TRIGGER_NOTE_PATH, true);
    await writeFile(getFullPath(VANISHING_NOTE_PATH), 'vanishing', 'utf-8');
    await waitForVaultToSee(VANISHING_NOTE_PATH, true);

    await startRecordingRenames();
    await evalInObsidian({
      callback({ app, fullPaths, lib: { waitUntil }, paths, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
        const walkWindow = window as WalkChangeWindow;
        const fileSystemPromises = (window as NodeRequireWindow).require('node:fs/promises') as FileSystemPromisesSlice;
        const originalStat = fileSystemPromises.stat;
        const originalConsoleError = console.error;
        const missingPaths: string[] = [];
        let isChanged = false;
        walkWindow.walkChangeMissingPaths = missingPaths;
        walkWindow.walkChangeProcessingErrorCount = 0;
        walkWindow.walkChangeRestore = (): void => {
          fileSystemPromises.stat = originalStat;
          console.error = originalConsoleError;
        };
        console.error = (...$arguments: unknown[]): void => {
          if ($arguments[0] === 'Error processing item') {
            walkWindow.walkChangeProcessingErrorCount = (walkWindow.walkChangeProcessingErrorCount ?? 0) + 1;
          }
          originalConsoleError(...$arguments);
        };
        fileSystemPromises.stat = async (path, ...$arguments): Promise<unknown> => {
          const name = path.replaceAll('\\', '/').split('/').at(-1);
          if (name === paths.trigger && !isChanged) {
            isChanged = true;
            await fileSystemPromises.rename(fullPaths.original, fullPaths.renamed);
            await fileSystemPromises.rm(fullPaths.vanishing);
            await waitUntil({
              message: 'The vault never saw the changes made during the startup pass',
              predicate: () =>
                app.vault.getAbstractFileByPath(paths.renamed) !== null
                && app.vault.getAbstractFileByPath(paths.original) === null
                && app.vault.getAbstractFileByPath(paths.vanishing) === null,
              timeoutInMilliseconds
            });
          }
          try {
            return await originalStat(path, ...$arguments);
          } catch (error) {
            missingPaths.push(name ?? '');
            throw error;
          }
        };
      },
      input: {
        fullPaths: {
          original: getFullPath(ORIGINAL_NOTE_PATH),
          renamed: getFullPath(RENAMED_NOTE_PATH),
          vanishing: getFullPath(VANISHING_NOTE_PATH)
        },
        paths: {
          original: ORIGINAL_NOTE_PATH,
          renamed: RENAMED_NOTE_PATH,
          trigger: TRIGGER_NOTE_PATH,
          vanishing: VANISHING_NOTE_PATH
        },
        WAIT_TIMEOUT_IN_MILLISECONDS
      },
      vaultPath: getTemporaryVault().path
    });

    try {
      await setPluginEnabled(true);
      const records = await waitForRecordedRename({ newPath: RENAMED_NOTE_PATH, oldPath: ORIGINAL_NOTE_PATH });
      expect(records.filter((r) => r.newPath === RENAMED_NOTE_PATH)).toHaveLength(1);

      const { missingPaths, processingErrorCount } = await evalInObsidian({
        callback() {
          const walkWindow = window as WalkChangeWindow;
          return { missingPaths: walkWindow.walkChangeMissingPaths, processingErrorCount: walkWindow.walkChangeProcessingErrorCount };
        },
        input: {},
        vaultPath: getTemporaryVault().path
      });
      // The pass did meet the vanished file, and reported no error for it.
      expect(missingPaths).toContain(VANISHING_NOTE_PATH);
      expect(processingErrorCount).toBe(0);

      // The renamed note is in the map, so its removal reaches the vault.
      await waitForWatcherReady();
      await rm(getFullPath(RENAMED_NOTE_PATH));
      await waitForVaultToSee(RENAMED_NOTE_PATH, false);
    } finally {
      await evalInObsidian({
        callback() {
          (window as WalkChangeWindow).walkChangeRestore?.();
        },
        input: {},
        vaultPath: getTemporaryVault().path
      });
      await rm(getFullPath(TRIGGER_NOTE_PATH), { force: true });
      await rm(getFullPath(VANISHING_NOTE_PATH), { force: true });
    }
  });

  /*
   * Regression test: core Sync's startup scan reconciles an offline rename as a delete plus a create before the plugin
   * replays it, and Sync's `rename` listener then read the old path's missing entry, wrote `undefined` over the new path's
   * entry and threw. The stand-in below has Sync's state after that scan and Sync's unguarded listener.
   */
  it('should not hand the replayed rename to a Sync that already reconciled it', async () => {
    await writeFile(getFullPath(ORIGINAL_NOTE_PATH), 'content', 'utf-8');
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, true);

    await setPluginEnabled(false);
    await rename(getFullPath(ORIGINAL_NOTE_PATH), getFullPath(RENAMED_NOTE_PATH));
    await waitForVaultToSee(RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(ORIGINAL_NOTE_PATH, false);

    await startRecordingRenames();
    await evalInObsidian({
      callback({ app, renamedPath }) {
        const syncWindow = window as SyncStandInWindow;
        const localFiles: SyncPluginInstance['localFiles'] = { [renamedPath]: { path: renamedPath } as SyncLocalFile };
        function boundOnFileRename(file: TAbstractFile, oldPath: string): void {
          syncWindow.syncStandInRenameCount = (syncWindow.syncStandInRenameCount ?? 0) + 1;
          // The shape of core Sync's own listener: no guard for an old path it does not track.
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- Core Sync's listener assumes the entry exists and throws when it does not.
          const entry = localFiles[oldPath]!;
          localFiles[file.path] = entry;
          Reflect.deleteProperty(localFiles, oldPath);
          entry.path = file.path;
        }
        const syncStandIn: Pick<SyncPluginInstance, 'boundOnFileRename' | 'localFiles'> = { boundOnFileRename, localFiles };
        const originalGetEnabledPluginById = app.internalPlugins.getEnabledPluginById.bind(app.internalPlugins);
        const eventRef = app.vault.on('rename', boundOnFileRename);
        syncWindow.syncStandInLocalFiles = localFiles;
        syncWindow.syncStandInRenameCount = 0;
        syncWindow.syncStandInRestore = (): void => {
          app.vault.offref(eventRef);
          app.internalPlugins.getEnabledPluginById = originalGetEnabledPluginById;
        };
        app.internalPlugins.getEnabledPluginById = ((id: string): unknown => id === 'sync' ? syncStandIn : originalGetEnabledPluginById(id as 'sync')) as typeof originalGetEnabledPluginById;
      },
      input: { renamedPath: RENAMED_NOTE_PATH },
      vaultPath: getTemporaryVault().path
    });

    try {
      await setPluginEnabled(true);
      const records = await waitForRecordedRename({ newPath: RENAMED_NOTE_PATH, oldPath: ORIGINAL_NOTE_PATH });
      expect(records.filter((r) => r.newPath === RENAMED_NOTE_PATH)).toHaveLength(1);

      const syncState = await evalInObsidian({
        callback({ renamedPath }) {
          const syncWindow = window as SyncStandInWindow;
          return {
            renameCount: syncWindow.syncStandInRenameCount,
            renamedEntryPath: syncWindow.syncStandInLocalFiles?.[renamedPath]?.path
          };
        },
        input: { renamedPath: RENAMED_NOTE_PATH },
        vaultPath: getTemporaryVault().path
      });
      expect(syncState).toEqual({ renameCount: 0, renamedEntryPath: RENAMED_NOTE_PATH });
    } finally {
      await evalInObsidian({
        callback() {
          const syncWindow = window as SyncStandInWindow;
          syncWindow.syncStandInRestore?.();
        },
        input: {},
        vaultPath: getTemporaryVault().path
      });
    }
  });
});
