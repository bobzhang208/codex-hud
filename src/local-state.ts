// All synchronous disk, SQLite and Git work lives on this worker.
import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Session } from './session.js';
import { label, type LocalState } from './types.js';

const port = parentPort!;
const home: string = workerData.home;
const debug = (message: string) => {
  if (workerData.debug) console.error('[codex-hud]', message);
};

function branchAt(cwd: string): string {
  if (!isAbsolute(cwd) || cwd.includes('\0')) return '';
  for (const args of [['symbolic-ref', '--quiet', '--short', 'HEAD'], ['rev-parse', '--short', '--verify', 'HEAD']]) {
    const result = spawnSync('git', ['-C', cwd, ...args], {
      timeout: 350, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    });
    if (result.status === 0) return label(result.stdout);
    if (result.error) break;
  }
  return '';
}

let timer: NodeJS.Timeout | undefined;
port.on('message', ({ generation, id, cwd }: { generation: number; id: string; cwd: string }) => {
  clearTimeout(timer);
  if (!id && !cwd) return;
  const session = id ? new Session(id, home, debug) : undefined;
  let branch = '';
  let nextGit = 0;
  function refresh() {
    if (cwd && performance.now() >= nextGit) {
      branch = branchAt(cwd);
      nextGit = performance.now() + 3000;
    }
    let value: LocalState = {};
    try {
      value = session?.refresh() ?? {};
    } catch {
      debug('Session log read failed');
    }
    port.postMessage({ generation, value: { ...value, branch } });
    timer = setTimeout(refresh, 750);
  }
  refresh();
});
