import { spawn } from 'node:child_process';
import { open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ActivityClient } from './app-server.js';
import { object, type Activity } from './types.js';

type Target = { id: string; name?: string };

// Probe an existing descriptor. Opening by path in flock would create missing locks.
async function locked(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const child = spawn('flock', ['-s', '-n', '-E', '42', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', file.fd], timeout: 500,
      });
      child.once('error', reject);
      child.once('exit', code => {
        if (code === 42 || code === 0) resolve(code === 42);
        else reject(new Error('flock failed'));
      });
    });
  } finally {
    await file.close();
  }
}

export class MonitorCount {
  private finished = new Set<string>();
  private root: string;
  private debug: (message: string) => void;

  constructor(stateHome: string, debug: (message: string) => void) {
    this.root = join(stateHome, 'codex-monitor');
    this.debug = debug;
  }

  async count({ id, name }: Target): Promise<number> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.debug('Monitor directory unavailable');
      return 0;
    }
    const finished = new Set<string>();
    let count = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (this.finished.has(entry.name)) {
        finished.add(entry.name);
        continue;
      }
      const dir = join(this.root, entry.name);
      try {
        const state = object(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')));
        if (state.status === 'starting' || !state.status) continue;
        if (state.status !== 'watching') {
          finished.add(entry.name);
          continue;
        }
        if (state.thread !== id && (!name || state.thread !== name)) continue;
        if (await locked(join(dir, 'lock'))) count++;
      } catch {
        this.debug('Monitor state or flock check unavailable');
      }
    }
    this.finished = finished;
    return count;
  }
}

export class ActivityCounts {
  private fields: Set<string>;
  private client: ActivityClient;
  private monitors: MonitorCount;
  private target?: Target;
  private value: Activity = {};
  private pending = false;
  private running = false;
  private debug: (message: string) => void;

  constructor(fields: Set<string>, home: string, stateHome: string, debug: (message: string) => void) {
    this.fields = fields;
    this.client = new ActivityClient(home, debug);
    this.monitors = new MonitorCount(stateHome, debug);
    this.debug = debug;
  }

  get(id: string, name?: string): Activity {
    if (this.target?.id !== id || this.target.name !== name) {
      this.target = { id, name };
      this.value = {};
    }
    if (id) {
      this.pending = true;
      if (!this.running) void this.refresh();
    }
    return this.value;
  }

  // Coalesce repeated reads while a query is running. A new target invalidates
  // the old object even if the user switches from A to B and back to A.
  private async refresh() {
    this.running = true;
    while (this.pending && this.target?.id) {
      const target = this.target;
      this.pending = false;
      const next: Activity = {};
      try {
        if (this.fields.has('shells')) next.shells = await this.client.shells(target.id);
        if (this.fields.has('agents') && target === this.target) next.agents = await this.client.agents(target.id);
        if (this.fields.has('monitors') && target === this.target) next.monitors = await this.monitors.count(target);
      } catch {
        this.debug('Activity refresh failed');
      }
      if (this.target === target) this.value = next;
    }
    this.running = false;
  }

  close() {
    this.target = undefined;
    this.client.close();
  }
}
