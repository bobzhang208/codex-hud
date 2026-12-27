import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ActivityCounts, MonitorCount } from '../dist/activity.js';
import { ActivityClient } from '../dist/app-server.js';

test('only current, watching monitors with an exclusive lock count', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hud-monitors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const monitors = new MonitorCount(root, () => {});
  const target = { id: 'id', name: 'thread name' };
  assert.equal(await monitors.count(target), 0);
  function monitor(name: string, thread: string, status: string) {
    const dir = join(root, 'codex-monitor', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ thread, status }));
    const fd = openSync(join(dir, 'lock'), 'w');
    t.after(() => closeSync(fd));
    // The parent retains the same open file description after flock exits.
    execFileSync('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    return fd;
  }
  const running = monitor('current', target.id, 'watching');
  monitor('by-name', target.name, 'watching');
  monitor('other', 'elsewhere', 'watching');
  monitor('starting', target.id, 'starting');
  monitor('done', target.id, 'finished');
  assert.equal(await monitors.count(target), 2);
  execFileSync('flock', ['-u', '3'], { stdio: ['ignore', 'ignore', 'ignore', running] });
  assert.equal(await monitors.count(target), 1);
  assert.equal(await monitors.count({ id: 'id' }), 0);
});

test('a late shell query cannot leak into the new thread', async t => {
  let release!: (value: number) => void;
  const first = new Promise<number>(resolve => { release = resolve; });
  let second!: (value: number) => void;
  const next = new Promise<number>(resolve => { second = resolve; });
  const calls = t.mock.method(ActivityClient.prototype, 'shells', (id: string) => id === 'A' ? first : next);
  const counts = new ActivityCounts(new Set(['shells']), '', '', () => {});
  t.after(() => counts.close());
  assert.deepEqual(counts.get('A'), {});
  for (let i = 0; i < 20; i++) assert.deepEqual(counts.get('B'), {});
  release(12);
  await setImmediate();
  assert.equal(calls.mock.callCount(), 2);
  assert.deepEqual(counts.get('B'), {});
  second(2);
  await setImmediate();
  assert.deepEqual(counts.get('B'), { shells: 2 });
  assert.deepEqual(counts.get(''), {});
});
