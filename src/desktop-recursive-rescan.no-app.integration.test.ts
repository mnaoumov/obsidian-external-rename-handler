import type { FSWatcher } from 'chokidar';

import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  join,
  relative
} from 'node:path';
import process from 'node:process';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import { watch } from './desktop-chokidar-watch.ts';

const TIMEOUT_IN_MILLISECONDS = 600_000;

// Enough changes, made without a turn of the event loop between them, to overflow the buffer of a recursive `fs.watch`.
const BURST_SIZE = 400;

// The size of the largest top-level folder of the vault the blocking was measured in.
const LARGE_FOLDER_COUNT = 8000;
const LARGE_FILE_COUNT = 35_000;
const SUBFOLDERS_PER_FOLDER = 6;

/*
 * `chokidar` 6.0.1's own rescan held the main thread for 233 to 343 ms at once in a folder like this, and the replacement for no
 * more than the 16 ms resolution of the clock. Processor time is measured, so a busy machine does not fail the test.
 */
const MAX_BLOCK_IN_MILLISECONDS = 100;

const QUIET_PERIOD_IN_MILLISECONDS = 1000;
const TICK_IN_MILLISECONDS = 5;
const MICROSECONDS_IN_MILLISECOND = 1000;

interface BurstResult {
  readonly events: string[];
  readonly longestBlockInMilliseconds: number;
  readonly rescanCount: number;
}

function getThreadCpuTimeInMilliseconds(): number {
  const { system, user } = process.threadCpuUsage();
  return (system + user) / MICROSECONDS_IN_MILLISECOND;
}

async function sleep(milliseconds: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

// Only Windows reports an overflow as a change with no file name on a buffer this small.
describe.skipIf(process.platform !== 'win32')('replaceRecursiveRescan', () => {
  let basePath: string;
  let root: string;
  const watchers: FSWatcher[] = [];

  beforeEach(() => {
    basePath = mkdtempSync(join(tmpdir(), 'recursive-rescan-'));
    root = join(basePath, 'root');
    mkdirSync(root);
  });

  afterEach(async () => {
    await Promise.all(watchers.splice(0).map(async (watcher) => watcher.close()));
    rmSync(basePath, { force: true, recursive: true });
  }, TIMEOUT_IN_MILLISECONDS);

  async function startWatching(): Promise<FSWatcher> {
    const watcher = watch(root, { ignoreInitial: true });
    watchers.push(watcher);
    await new Promise<void>((resolve) => {
      watcher.on('ready', resolve);
    });
    await sleep(QUIET_PERIOD_IN_MILLISECONDS);
    return watcher;
  }

  async function runBurst(startedWatcher: FSWatcher, burst: () => void): Promise<BurstResult> {
    const events: string[] = [];
    startedWatcher.removeAllListeners('all');
    startedWatcher.on('all', ($event, path) => {
      events.push(`${$event} ${relative(root, path).replaceAll('\\', '/')}`);
    });

    const rescanSpy = vi.spyOn(startedWatcher.handler, 'rescanRecursiveTree');

    burst();
    await sleep(TICK_IN_MILLISECONDS);

    let longestBlockInMilliseconds = 0;
    let lastCpuTime = getThreadCpuTimeInMilliseconds();
    let quietSince = performance.now();
    while (performance.now() - quietSince < QUIET_PERIOD_IN_MILLISECONDS) {
      await sleep(TICK_IN_MILLISECONDS);
      const cpuTime = getThreadCpuTimeInMilliseconds();
      longestBlockInMilliseconds = Math.max(longestBlockInMilliseconds, cpuTime - lastCpuTime);
      lastCpuTime = cpuTime;
      if (startedWatcher.lifecycle.tasks.size > 0) {
        quietSince = performance.now();
      }
    }

    return { events, longestBlockInMilliseconds, rescanCount: rescanSpy.mock.calls.length };
  }

  it('should report every change of an overflowing burst once', async () => {
    const indices = Array.from({ length: BURST_SIZE }, (_, index) => index);
    for (const folder of ['a', 'b', 'c', 'gone/nested']) {
      mkdirSync(join(root, folder), { recursive: true });
    }
    for (const index of indices) {
      writeFileSync(join(root, 'a', `forward-${String(index)}.md`), '');
      writeFileSync(join(root, 'b', `backward-${String(index)}.md`), '');
      writeFileSync(join(root, 'c', `edited-${String(index)}.md`), '');
    }
    writeFileSync(join(root, 'gone/nested/note.md'), '');
    writeFileSync(join(root, 'untouched.md'), '');
    mkdirSync(join(basePath, 'link-target'));
    writeFileSync(join(basePath, 'link-target/linked.md'), '');
    symlinkSync(join(basePath, 'link-target'), join(root, 'link'), 'junction');
    const startedWatcher = await startWatching();

    const { events, rescanCount } = await runBurst(startedWatcher, () => {
      for (const index of indices) {
        renameSync(join(root, 'a', `forward-${String(index)}.md`), join(root, 'b', `forward-${String(index)}.md`));
        renameSync(join(root, 'b', `backward-${String(index)}.md`), join(root, 'a', `backward-${String(index)}.md`));
        writeFileSync(join(root, 'c', `edited-${String(index)}.md`), 'edited');
      }
      rmSync(join(root, 'gone'), { recursive: true });
      mkdirSync(join(root, 'new/nested'), { recursive: true });
      writeFileSync(join(root, 'new/nested/note.md'), '');
    });

    expect(rescanCount).toBeGreaterThan(0);
    expect(new Set(events)).toEqual(
      new Set([
        ...indices.flatMap((index) => [
          `add a/backward-${String(index)}.md`,
          `add b/forward-${String(index)}.md`,
          `change c/edited-${String(index)}.md`,
          `unlink a/forward-${String(index)}.md`,
          `unlink b/backward-${String(index)}.md`
        ]),
        'addDir new',
        'addDir new/nested',
        'add new/nested/note.md',
        'unlinkDir gone',
        'unlinkDir gone/nested',
        'unlink gone/nested/note.md'
      ])
    );
    expect(events).toHaveLength(new Set(events).size);
  }, TIMEOUT_IN_MILLISECONDS);

  it('should not block the main thread in a large folder', async () => {
    const folders = [root];
    for (let index = 0; index < LARGE_FOLDER_COUNT; index++) {
      const folder = join(folders[Math.floor(index / SUBFOLDERS_PER_FOLDER)] ?? root, `Folder ${String(index)}`);
      mkdirSync(folder);
      folders.push(folder);
    }
    for (let index = 0; index < LARGE_FILE_COUNT; index++) {
      writeFileSync(join(folders[index % folders.length] ?? root, `Note ${String(index)}.md`), '');
    }
    const startedWatcher = await startWatching();

    const { events, longestBlockInMilliseconds, rescanCount } = await runBurst(startedWatcher, () => {
      for (let index = 0; index < BURST_SIZE; index++) {
        writeFileSync(join(root, `Burst ${String(index)}.md`), '');
      }
    });

    expect(rescanCount).toBeGreaterThan(0);
    expect(events).toHaveLength(BURST_SIZE);
    expect(longestBlockInMilliseconds).toBeLessThan(MAX_BLOCK_IN_MILLISECONDS);
  }, TIMEOUT_IN_MILLISECONDS);
});
