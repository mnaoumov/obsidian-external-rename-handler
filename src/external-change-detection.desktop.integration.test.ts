import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import {
  dirname,
  join
} from 'node:path';
import { evalInObsidian } from 'obsidian-integration-testing';
import { getTemporaryVault } from 'obsidian-integration-testing/vitest-global-setup-plugin';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it
} from 'vitest';

/*
 * Under the transport's ~30s per-closure cap, not at it. Every closure in this file spends its whole
 * budget on this one ceiling, so at 30_000 the ceiling was unreachable: the eval is killed at the cap
 * first and reported as a bare transport timeout naming the harness rather than the wait that overran.
 * What is waited on is the vault noticing an external change, which takes one poll of the default
 * 2000 ms interval — so what is left is still a tenfold margin for a cold machine.
 */
const WAIT_TIMEOUT_IN_MILLISECONDS = 20_000;

const CREATED_NOTE_PATH = 'external-change-detection-created.md';
const RENAMED_NOTE_PATH = 'external-change-detection-renamed.md';
// A dot file, as editors name their temp files, so neither Obsidian nor the plugin indexes it.
const TEMP_NOTE_PATH = '.external-change-detection-created.md.tmp';

// Obsidian keys the vault by the NFC form of a name, while the file on disk keeps its decomposed (NFD) one.
const DECOMPOSED_CREATED_NOTE_PATH = 'external-change-detection-й-created.md';
const DECOMPOSED_RENAMED_NOTE_PATH = 'external-change-detection-й-renamed.md';

const INITIAL_CONTENT = 'initial content';
const APPENDED_CONTENT = 'appended content';

const PLUGIN_ID = 'external-rename-handler';
const DEFAULT_POLLING_MODE = 'auto';

// Each `chokidar` backend pairs the `unlink` and `add` of a rename on its own, so every case runs under both. The default
// automatic mode must pick the native backend on the local disk the temporary vault lives on.
const BACKENDS = [
  { backend: 'polling', pollingMode: 'always' },
  { backend: 'auto', pollingMode: DEFAULT_POLLING_MODE }
] as const;

// The slices of the plugin's component tree the tests read: the settings component and the handler's vault watcher.
interface ComponentTreeNode {
  readonly _children?: ComponentTreeNode[];
  readonly editAndSave?: (editor: (settings: PollingSettings) => void) => Promise<void>;
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The raw event probe keeps its record on the handler component.
  externalChangeDetectionRawEvents?: RawEventRecord[];
  readonly settings?: Partial<PollingSettings>;
  readonly watcher?: null | VaultWatcherSlice;
}

interface PollingSettings {
  // eslint-disable-next-line typescript-dev-toolkit/readonly-interface-members -- The settings editor switches watcher backends between test cases.
  pollingMode: string;
}

interface RawEventRecord {
  readonly path: null | string | undefined;
}

// The vault watcher keeps one `chokidar` watcher for the root alone and one per top-level folder.
interface VaultWatcherSlice {
  readonly folderWatchers: Map<string, WatcherSlice>;
  readonly rootWatcher: WatcherSlice;
}

interface WatcherOptionsSlice {
  readonly backend: string;
}

interface WatcherSlice {
  readonly on: ($event: 'raw', listener: (rawEvent: string, path: null | string | undefined) => void) => void;
  readonly options: WatcherOptionsSlice;
  readonly readyEmitted: boolean;
}

function getFullPath(path: string): string {
  return join(getTemporaryVault().path, path);
}

async function openInNewLeaf(path: string): Promise<void> {
  await evalInObsidian({
    async callback({ app, path: notePath }) {
      const file = app.vault.getFileByPath(notePath);
      if (!file) {
        throw new Error(`The note ${notePath} is not in the vault`);
      }
      await app.workspace.getLeaf('tab').openFile(file);
    },
    input: { path },
    vaultPath: getTemporaryVault().path
  });
}

async function removeExternally(path: string): Promise<void> {
  await rm(getFullPath(path), { force: true });
}

async function setPollingMode(pollingMode: string, expectedBackend: string): Promise<void> {
  await evalInObsidian({
    async callback({
      app,
      expectedBackend: backend,
      lib: { waitUntil },
      pluginId,
      pollingMode: mode,
      WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds
    }) {
      function findNode(isMatch: (node: ComponentTreeNode) => boolean): ComponentTreeNode {
        const queue: ComponentTreeNode[] = [app.plugins.getPlugin(pluginId) as ComponentTreeNode];
        for (let node = queue.shift(); node; node = queue.shift()) {
          if (isMatch(node)) {
            return node;
          }
          queue.push(...(node._children ?? []));
        }
        throw new Error('The component was not found.');
      }

      const settingsComponent = findNode((node) => typeof node.editAndSave === 'function' && typeof node.settings?.pollingMode === 'string');
      await settingsComponent.editAndSave?.((settings) => {
        settings.pollingMode = mode;
      });

      // Saving the settings re-creates the watcher, and an external change made before its initial scan is done can be missed.
      const handlerComponent = findNode((node) => node.watcher !== undefined);
      await waitUntil({
        message: `The watcher never became ready on the ${backend} backend`,
        predicate: () => {
          const { watcher } = handlerComponent;
          if (!watcher) {
            return false;
          }
          const watchers = [watcher.rootWatcher, ...watcher.folderWatchers.values()];
          return watchers.every((chokidarWatcher) => chokidarWatcher.options.backend === backend && chokidarWatcher.readyEmitted);
        },
        timeoutInMilliseconds
      });
    },
    input: {
      expectedBackend,
      pluginId: PLUGIN_ID,
      pollingMode,
      WAIT_TIMEOUT_IN_MILLISECONDS
    },
    vaultPath: getTemporaryVault().path
  });
}

async function waitForAppendedContentOfCreatedNote(): Promise<string> {
  return await evalInObsidian({
    async callback({ app, expectedContent: content, lib: { waitUntil }, path: notePath, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      await waitUntil({
        message: `The vault never picked up the external edit of ${notePath}`,
        // `vault.read` reads the disk, so it sees an edit before the watcher does. The size is the vault's own record,
        // which only the watcher's event updates.
        predicate: async () => {
          const file = app.vault.getFileByPath(notePath);
          return file?.stat.size === new TextEncoder().encode(content).length && (await app.vault.read(file)) === content;
        },
        timeoutInMilliseconds
      });

      const file = app.vault.getFileByPath(notePath);
      return file ? await app.vault.read(file) : '';
    },
    input: {
      expectedContent: APPENDED_CONTENT,
      path: CREATED_NOTE_PATH,
      WAIT_TIMEOUT_IN_MILLISECONDS
    },
    vaultPath: getTemporaryVault().path
  });
}

async function waitForOpenLeafToShow(path: string): Promise<void> {
  await evalInObsidian({
    async callback({ app, lib: { waitUntil }, path: notePath, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      await waitUntil({
        message: `No open leaf followed the note to ${notePath}`,
        predicate: () => app.workspace.getLeavesOfType('markdown').some((leaf) => leaf.getViewState().state?.['file'] === notePath),
        timeoutInMilliseconds
      });
    },
    input: {
      path,
      WAIT_TIMEOUT_IN_MILLISECONDS
    },
    vaultPath: getTemporaryVault().path
  });
}

async function waitForVaultToSee(path: string, shouldExist: boolean): Promise<void> {
  await evalInObsidian({
    async callback({ app, lib: { waitUntil }, path: notePath, shouldExist: isExpectedToExist, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      await waitUntil({
        message: `The vault ${isExpectedToExist ? 'never saw' : 'still sees'} the externally changed note ${notePath}`,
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

/*
 * A burst this size overflows the buffer of a recursive `fs.watch` on Windows: measured on NTFS, an outside process
 * renaming 100 notes left 68 of the new names unreported, and Windows reported the rest only as a change with no
 * file name. Obsidian's own watcher drops that change, so its Files pane never sees the burst; `chokidar` answers it by
 * scanning the whole tree again. With the plugin disabled, Obsidian 1.15.1 saw 146 of 300 such renames.
 */
const BURST_NOTE_COUNT = 300;
const BURST_FOLDER_PATH = 'external-change-detection-burst';

/*
 * NTFS keeps a reuse counter of the file record in the upper 16 bits of the inode, so a record reused 32 times gives one
 * above 2^53. Measured on a disk with none, 20 rounds of creating and deleting 400 files made 87 of 300 new files collide.
 */
const INODE_RAISING_FILE_COUNT = 400;
const MAX_INODE_RAISING_ROUND_COUNT = 100;
const MIN_INODE_COLLISION_COUNT = 20;

async function countRoundedInodeCollisions(fullPaths: readonly string[]): Promise<number> {
  const allStats = await Promise.all(fullPaths.map((fullPath) => stat(fullPath, { bigint: true })));
  return allStats.length - new Set(allStats.map(({ ino }) => Number(ino))).size;
}

async function doesVolumeReachRoundedInodes(): Promise<boolean> {
  // Beside the vault, so on its volume, and unseen by the plugin.
  const folderPath = await mkdtemp(join(dirname(getTemporaryVault().path), 'raise-inodes-'));
  const fullPaths = Array.from({ length: INODE_RAISING_FILE_COUNT }, (_, index) => join(folderPath, String(index)));
  try {
    for (let round = 0; round < MAX_INODE_RAISING_ROUND_COUNT; round++) {
      for (const fullPath of fullPaths) {
        await writeFile(fullPath, '');
      }
      const collisionCount = await countRoundedInodeCollisions(fullPaths);
      for (const fullPath of fullPaths) {
        await rm(fullPath);
      }
      if (collisionCount >= MIN_INODE_COLLISION_COUNT) {
        return true;
      }
    }
    return false;
  } finally {
    await rm(folderPath, { force: true, recursive: true });
  }
}

function getBurstNotePaths(prefix: string): string[] {
  return Array.from({ length: BURST_NOTE_COUNT }, (_, index) => `${BURST_FOLDER_PATH}/${prefix}-${String(index).padStart(4, '0')}.md`);
}

async function renameBurstNotes(): Promise<void> {
  const oldPaths = getBurstNotePaths('old');
  const newPaths = getBurstNotePaths('new');
  try {
    for (const [index, oldPath] of oldPaths.entries()) {
      await rename(getFullPath(oldPath), getFullPath(newPaths[index] ?? ''));
    }

    await waitForVaultToSeeAll(newPaths, true);
    await waitForVaultToSeeAll(oldPaths, false);
  } finally {
    await rm(getFullPath(BURST_FOLDER_PATH), { force: true, recursive: true });
    await waitForVaultToSee(BURST_FOLDER_PATH, false);
  }
}

async function waitForVaultToSeeAll(paths: readonly string[], shouldExist: boolean): Promise<void> {
  await evalInObsidian({
    async callback({ app, lib: { waitUntil }, paths: notePaths, shouldExist: isExpectedToExist, WAIT_TIMEOUT_IN_MILLISECONDS: timeoutInMilliseconds }) {
      await waitUntil({
        message: `The vault ${isExpectedToExist ? 'never saw' : 'still sees'} some of the ${String(notePaths.length)} notes of the burst`,
        predicate: () => notePaths.every((notePath) => (app.vault.getAbstractFileByPath(notePath) !== null) === isExpectedToExist),
        timeoutInMilliseconds
      });
    },
    input: {
      paths,
      shouldExist,
      WAIT_TIMEOUT_IN_MILLISECONDS
    },
    vaultPath: getTemporaryVault().path
  });
}

/*
 * More files than the 1,024 triggers `chokidar` 6 buffers, written as fast as the test process can. On a recursive
 * `fs.watch` over the vault root such a burst under `.git` reached the watcher, and on NTFS it overflowed into a
 * change with no file name, which made `chokidar` walk the whole vault again.
 */
const DOT_FOLDER_BURST_FILE_COUNT = 1500;
const DOT_FOLDER_BURST_PATH = '.git/objects';
// Long enough for any event of the burst to have arrived, under one poll of the default interval.
const DOT_FOLDER_BURST_SETTLE_IN_MILLISECONDS = 3000;

const TOP_LEVEL_FOLDER_PATH = 'external-change-detection-top';
const RENAMED_TOP_LEVEL_FOLDER_PATH = 'external-change-detection-top-renamed';

async function readRawEvents(): Promise<RawEventRecord[]> {
  return await evalInObsidian({
    callback({ app, pluginId }) {
      const queue: ComponentTreeNode[] = [app.plugins.getPlugin(pluginId) as ComponentTreeNode];
      for (let node = queue.shift(); node; node = queue.shift()) {
        if (node.externalChangeDetectionRawEvents) {
          const events = node.externalChangeDetectionRawEvents;
          delete node.externalChangeDetectionRawEvents;
          return events;
        }
        queue.push(...(node._children ?? []));
      }
      throw new Error('No raw events were being recorded.');
    },
    input: { pluginId: PLUGIN_ID },
    vaultPath: getTemporaryVault().path
  });
}

async function startRecordingRawEvents(): Promise<void> {
  await evalInObsidian({
    callback({ app, pluginId }) {
      const queue: ComponentTreeNode[] = [app.plugins.getPlugin(pluginId) as ComponentTreeNode];
      let handlerComponent: ComponentTreeNode | undefined;
      for (let node = queue.shift(); node; node = queue.shift()) {
        if (node.watcher !== undefined) {
          handlerComponent = node;
          break;
        }
        queue.push(...(node._children ?? []));
      }
      const watcher = handlerComponent?.watcher;
      if (!handlerComponent || !watcher) {
        throw new Error('The vault watcher was not found.');
      }
      const events: RawEventRecord[] = [];
      handlerComponent.externalChangeDetectionRawEvents = events;
      for (const chokidarWatcher of [watcher.rootWatcher, ...watcher.folderWatchers.values()]) {
        chokidarWatcher.on('raw', (_rawEvent, path) => {
          events.push({ path });
        });
      }
    },
    input: { pluginId: PLUGIN_ID },
    vaultPath: getTemporaryVault().path
  });
}

async function writeBurstNotes(): Promise<void> {
  const paths = getBurstNotePaths('old');
  await mkdir(getFullPath(BURST_FOLDER_PATH), { recursive: true });
  for (const path of paths) {
    await writeExternally(path, INITIAL_CONTENT);
  }
  await waitForVaultToSeeAll(paths, true);
}

async function writeExternally(path: string, content: string): Promise<void> {
  await writeFile(getFullPath(path), content, 'utf-8');
}

describe.each(BACKENDS)('External change detection on the $backend backend', ({ backend, pollingMode }) => {
  beforeAll(async () => {
    await setPollingMode(pollingMode, backend);
  });

  afterAll(async () => {
    await setPollingMode(DEFAULT_POLLING_MODE, 'auto');
  });

  afterEach(async () => {
    await removeExternally(CREATED_NOTE_PATH);
    await removeExternally(RENAMED_NOTE_PATH);
    await removeExternally(TEMP_NOTE_PATH);
    await removeExternally(DECOMPOSED_CREATED_NOTE_PATH.normalize('NFD'));
    await removeExternally(DECOMPOSED_RENAMED_NOTE_PATH.normalize('NFD'));
    await waitForVaultToSee(CREATED_NOTE_PATH, false);
    await waitForVaultToSee(RENAMED_NOTE_PATH, false);
    await waitForVaultToSee(DECOMPOSED_CREATED_NOTE_PATH, false);
    await waitForVaultToSee(DECOMPOSED_RENAMED_NOTE_PATH, false);
  });

  it('should reflect an externally renamed note with a decomposed name under its normalized path', async () => {
    await writeExternally(DECOMPOSED_CREATED_NOTE_PATH.normalize('NFD'), INITIAL_CONTENT);
    await waitForVaultToSee(DECOMPOSED_CREATED_NOTE_PATH, true);
    await openInNewLeaf(DECOMPOSED_CREATED_NOTE_PATH);

    await rename(getFullPath(DECOMPOSED_CREATED_NOTE_PATH.normalize('NFD')), getFullPath(DECOMPOSED_RENAMED_NOTE_PATH.normalize('NFD')));

    await waitForVaultToSee(DECOMPOSED_RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(DECOMPOSED_CREATED_NOTE_PATH, false);

    // A real rename keeps the file's identity, so the leaf showing it follows it to the new path. A delete plus create, which
    // is what mixing the decomposed and normalized forms produced, closes the note in the leaf instead.
    await waitForOpenLeafToShow(DECOMPOSED_RENAMED_NOTE_PATH);
  });

  it('should reflect an externally created note', async () => {
    await writeExternally(CREATED_NOTE_PATH, INITIAL_CONTENT);
    await waitForVaultToSee(CREATED_NOTE_PATH, true);
  });

  it('should reflect an externally edited note', async () => {
    await writeExternally(CREATED_NOTE_PATH, INITIAL_CONTENT);
    await waitForVaultToSee(CREATED_NOTE_PATH, true);

    await writeExternally(CREATED_NOTE_PATH, APPENDED_CONTENT);

    expect(await waitForAppendedContentOfCreatedNote()).toBe(APPENDED_CONTENT);
  });

  // A save that writes a temp file and renames it over the note gives the note a new inode. The plugin used to keep the old
  // one, so the note's next external rename arrived as a delete plus a create, and the leaf showing it was closed.
  it('should reflect an externally renamed note after a save that replaced it', async () => {
    await writeExternally(CREATED_NOTE_PATH, INITIAL_CONTENT);
    await waitForVaultToSee(CREATED_NOTE_PATH, true);
    await openInNewLeaf(CREATED_NOTE_PATH);

    await writeExternally(TEMP_NOTE_PATH, APPENDED_CONTENT);
    await rename(getFullPath(TEMP_NOTE_PATH), getFullPath(CREATED_NOTE_PATH));
    await waitForAppendedContentOfCreatedNote();

    await rename(getFullPath(CREATED_NOTE_PATH), getFullPath(RENAMED_NOTE_PATH));

    await waitForVaultToSee(RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(CREATED_NOTE_PATH, false);
    await waitForOpenLeafToShow(RENAMED_NOTE_PATH);
  });

  it('should reflect an externally renamed note', async () => {
    await writeExternally(CREATED_NOTE_PATH, INITIAL_CONTENT);
    await waitForVaultToSee(CREATED_NOTE_PATH, true);
    await openInNewLeaf(CREATED_NOTE_PATH);

    await rename(getFullPath(CREATED_NOTE_PATH), getFullPath(RENAMED_NOTE_PATH));

    await waitForVaultToSee(RENAMED_NOTE_PATH, true);
    await waitForVaultToSee(CREATED_NOTE_PATH, false);
    await waitForOpenLeafToShow(RENAMED_NOTE_PATH);
  });

  it('should reflect every note of a burst of external renames', async () => {
    await writeBurstNotes();
    await renameBurstNotes();
  });

  /*
   * Regression test: a plain-number inode above 2^53 is rounded, so neighboring notes shared one, all but one of them
   * dropped out of the plugin's map, and the vault kept their old names for good. The case above meets such inodes only on
   * a disk that has reused its file records often enough, so this one makes the disk reuse them first. Without the fix 1 to
   * 13 of 300 old names stayed in most runs, though not in every one, so the unit tests guard the logic itself.
   */
  it.skipIf(process.platform !== 'win32')('should reflect every note of a burst whose inodes a plain number cannot tell apart', async ({ skip }) => {
    if (!await doesVolumeReachRoundedInodes()) {
      skip('The volume of the vault gave out no such inodes in time, or never does, as when it is not NTFS.');
    }
    await writeBurstNotes();
    expect(await countRoundedInodeCollisions(getBurstNotePaths('old').map((path) => getFullPath(path)))).toBeGreaterThan(0);
    await renameBurstNotes();
  });

  // Nothing watches a dot folder any more, so a burst under `.git` never reaches a watcher, let alone overflows one. The
  // folders exist first, as in a real vault: the root watch does report its own entries, `.git` among them, being
  // created or deleted.
  it('should not hear a burst of writes under .git', async () => {
    await mkdir(getFullPath(DOT_FOLDER_BURST_PATH), { recursive: true });
    let events: RawEventRecord[];
    try {
      await startRecordingRawEvents();
      for (let index = 0; index < DOT_FOLDER_BURST_FILE_COUNT; index++) {
        const folderPath = getFullPath(`${DOT_FOLDER_BURST_PATH}/${String(index % 256).padStart(2, '0')}`);
        await mkdir(folderPath, { recursive: true });
        await writeFile(join(folderPath, `object-${String(index)}`), INITIAL_CONTENT, 'utf-8');
      }
      await new Promise((resolve) => {
        setTimeout(resolve, DOT_FOLDER_BURST_SETTLE_IN_MILLISECONDS);
      });
      events = await readRawEvents();
    } finally {
      await rm(getFullPath('.git'), { force: true, recursive: true });
    }
    expect(events.filter(({ path }) => !path)).toEqual([]);
    expect(events.filter(({ path }) => path?.startsWith('.git') === true)).toEqual([]);
  });

  // A top-level folder has a watcher of its own, so its rename hands its notes to a new watcher.
  it('should reflect an externally renamed top-level folder, and a later rename inside it', async () => {
    const notePath = `${TOP_LEVEL_FOLDER_PATH}/${CREATED_NOTE_PATH}`;
    const movedNotePath = `${RENAMED_TOP_LEVEL_FOLDER_PATH}/${CREATED_NOTE_PATH}`;
    const renamedNotePath = `${RENAMED_TOP_LEVEL_FOLDER_PATH}/${RENAMED_NOTE_PATH}`;
    try {
      await mkdir(getFullPath(TOP_LEVEL_FOLDER_PATH), { recursive: true });
      await writeExternally(notePath, INITIAL_CONTENT);
      await waitForVaultToSee(notePath, true);
      await openInNewLeaf(notePath);

      await rename(getFullPath(TOP_LEVEL_FOLDER_PATH), getFullPath(RENAMED_TOP_LEVEL_FOLDER_PATH));

      await waitForVaultToSee(movedNotePath, true);
      await waitForVaultToSee(TOP_LEVEL_FOLDER_PATH, false);
      await waitForOpenLeafToShow(movedNotePath);

      await rename(getFullPath(movedNotePath), getFullPath(renamedNotePath));

      await waitForVaultToSee(renamedNotePath, true);
      await waitForOpenLeafToShow(renamedNotePath);
    } finally {
      await rm(getFullPath(TOP_LEVEL_FOLDER_PATH), { force: true, recursive: true });
      await rm(getFullPath(RENAMED_TOP_LEVEL_FOLDER_PATH), { force: true, recursive: true });
      await waitForVaultToSee(TOP_LEVEL_FOLDER_PATH, false);
      await waitForVaultToSee(RENAMED_TOP_LEVEL_FOLDER_PATH, false);
    }
  });

  it('should reflect an externally deleted note', async () => {
    await writeExternally(CREATED_NOTE_PATH, INITIAL_CONTENT);
    await waitForVaultToSee(CREATED_NOTE_PATH, true);

    await removeExternally(CREATED_NOTE_PATH);

    await waitForVaultToSee(CREATED_NOTE_PATH, false);
  });
});
