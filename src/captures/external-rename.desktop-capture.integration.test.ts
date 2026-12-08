/**
 * @file
 *
 * Records the README's hero film: a note open in Obsidian is renamed on disk, behind Obsidian's back, and the
 * open tab and the Files pane follow it instead of losing it.
 *
 * The rename is REAL: the suite runs in Node and renames the file with `fs.rename` while Obsidian is running,
 * which is the situation the plugin exists for. Links are deliberately out of frame, as in the store
 * screenshots: since 4.0.0 `Advanced Rename and Delete Handler` rewrites them, and this vault has only this
 * plugin installed.
 *
 * It writes PNG frames and a manifest into `demo-films/external-rename/` through `startFilm()`, and
 * `npm run capture:films` then encodes them into `images/films/` with `encode-demo-films`. The frames are
 * ignored by git; the GIF, the MP4 and the poster are committed.
 *
 * **The film ends on the frame it began with**, so the GIF does not jump when it repeats: the last step renames
 * the file back, and `encode-demo-films --loop=fail` refuses the film otherwise. One round trip is made before
 * recording starts, so the opening frame already carries whatever state a rename leaves behind.
 *
 * Excluded from `npm run test:integration` by its file name, and routed by file to the `capture-films:desktop`
 * project in `scripts/vitest-config.ts`.
 */

import type { TAbstractFile } from 'obsidian';

import { startFilm } from '@mnaoumov/obsidian-dev-toolkit/demo-films/film-recorder';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import {
  applyObsidianTheme,
  captureObsidianScreenshot,
  evalInObsidian,
  pollInObsidian,
  readPngDimensions
} from 'obsidian-integration-testing';
import { getTemporaryVault } from 'obsidian-integration-testing/vitest-global-setup-plugin';
import {
  beforeAll,
  describe,
  expect,
  it
} from 'vitest';

interface FileExplorerLike {
  readonly revealInFolder: (abstractFile: TAbstractFile) => void;
}

/**
 * The README film shape: 1200x720 CSS pixels, shown at width 600.
 */
const WIDTH_IN_PIXELS = 1200;
const HEIGHT_IN_PIXELS = 720;

const FILMS_DIRECTORY = join(process.cwd(), 'demo-films');
const FILM_NAME = 'external-rename';

const FOLDER = 'Book';
const OLD_NOTE_PATH = `${FOLDER}/Chapter one.md`;
const NEW_NOTE_PATH = `${FOLDER}/The beginning.md`;

/**
 * A render settle: a poll can say the state behind a frame has arrived, never that its pixels have.
 */
const SETTLE_DELAY_IN_MILLISECONDS = 1200;

const WAIT_TIMEOUT_IN_MILLISECONDS = 60_000;

beforeAll(async () => {
  const vault = getTemporaryVault();

  vault.populate({
    [`${FOLDER}/Chapter two.md`]: 'The second chapter.\n',
    [`${FOLDER}/Notes.md`]: 'Ideas for later chapters.\n',
    // No heading: the NAME is the subject, and it is already on the tab, the inline title and the Files pane.
    [OLD_NOTE_PATH]: 'This note is open in Obsidian. Its file is about to be renamed on disk, by something that is not Obsidian.\n'
  });
  await vault.syncToDevice();

  await applyObsidianTheme({ theme: 'dark', vaultPath: vaultPath() });

  await pollInObsidian({
    input: { oldNotePath: OLD_NOTE_PATH },
    poll({ app, oldNotePath }): boolean {
      return app.workspace.getActiveFile()?.path === oldNotePath;
    },
    async start({ app, lib: { useVaultConfig }, oldNotePath }): Promise<void> {
      // The film's temporary vault is thrown away afterwards, so the override is never restored.
      await useVaultConfig({ values: { showInlineTitle: true } });
      app.workspace.rightSplit.collapse();
      app.workspace.leftSplit.expand();
      const fileExplorerLeaf = app.workspace.getLeavesOfType('file-explorer')[0];
      if (fileExplorerLeaf) {
        await app.workspace.revealLeaf(fileExplorerLeaf);
      }
      const note = app.vault.getFileByPath(oldNotePath);
      if (!note) {
        return;
      }
      const fileExplorer = app.internalPlugins.getEnabledPluginById('file-explorer') as FileExplorerLike | null;
      fileExplorer?.revealInFolder(note);
      await app.workspace.getLeaf(false).openFile(note, { active: true, state: { mode: 'source', source: false } });
    },
    timeoutInMilliseconds: WAIT_TIMEOUT_IN_MILLISECONDS,
    timeoutMessage: 'the staged note never opened',
    until: (isReady: boolean): boolean => isReady,
    vaultPath: vaultPath()
  });
});

describe('desktop demo film', () => {
  it('external-rename - a note renamed on disk keeps its open tab', async () => {
    // One round trip before recording, so the opening frame matches the closing one exactly.
    await renameOutsideObsidian(OLD_NOTE_PATH, NEW_NOTE_PATH);
    await renameOutsideObsidian(NEW_NOTE_PATH, OLD_NOTE_PATH);

    const film = await startFilm({ filmsFolder: FILMS_DIRECTORY, name: FILM_NAME, theme: 'dark' });

    await film.shot(await shoot(), { caption: 'A note open in Obsidian, named Chapter one', hold: 1.5 });

    await renameOutsideObsidian(OLD_NOTE_PATH, NEW_NOTE_PATH);
    await film.shot(await shoot(), { caption: 'Renamed in the file manager: the open note follows it', hold: 2 });

    await renameOutsideObsidian(NEW_NOTE_PATH, OLD_NOTE_PATH);
    await film.shot(await shoot(), { caption: 'A note open in Obsidian, named Chapter one', hold: 0.5 });

    const manifest = await film.finish();
    expect(manifest.frames).toHaveLength(3);
  });
});

/**
 * Renames the file with Node's own `fs`, behind Obsidian's back, and waits until the open tab names the new
 * path. Nothing here goes through the Obsidian API, so the app sees only what it would see in real life.
 */
async function renameOutsideObsidian(fromPath: string, toPath: string): Promise<void> {
  renameSync(join(vaultPath(), fromPath), join(vaultPath(), toPath));
  await pollInObsidian({
    input: { fromPath, toPath },
    poll({ app, fromPath: oldPath, toPath: newPath }): boolean {
      return app.workspace.getActiveFile()?.path === newPath && app.vault.getAbstractFileByPath(oldPath) === null;
    },
    timeoutInMilliseconds: WAIT_TIMEOUT_IN_MILLISECONDS,
    timeoutMessage: `the open note never followed the rename to ${toPath}`,
    until: (isDone: boolean): boolean => isDone,
    vaultPath: vaultPath()
  });
  await settle();
}

/**
 * Clears the floating notices and the focus ring, then waits for the frame to paint.
 *
 * The notice suggesting `Advanced Rename and Delete Handler` is persistent, since it carries buttons, and it
 * lands over the Files pane the film is about.
 */
async function settle(): Promise<void> {
  await evalInObsidian({
    async callback({ settleDelayInMilliseconds }): Promise<void> {
      for (const noticeEl of document.querySelectorAll('.notice')) {
        noticeEl.remove();
      }
      const focusedEl: unknown = document.activeElement;
      if (focusedEl instanceof HTMLElement) {
        focusedEl.blur();
      }
      await sleep(settleDelayInMilliseconds);
    },
    input: { settleDelayInMilliseconds: SETTLE_DELAY_IN_MILLISECONDS },
    vaultPath: vaultPath()
  });
}

async function shoot(): Promise<Uint8Array> {
  await settle();
  const bytes = await captureObsidianScreenshot({
    heightInPixels: HEIGHT_IN_PIXELS,
    vaultPath: vaultPath(),
    widthInPixels: WIDTH_IN_PIXELS
  });

  expect(readPngDimensions(bytes)).toStrictEqual({
    heightInPixels: HEIGHT_IN_PIXELS,
    widthInPixels: WIDTH_IN_PIXELS
  });

  return bytes;
}

function vaultPath(): string {
  return getTemporaryVault().path;
}
