#!/usr/bin/env node
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';
import { ActivityCounts } from './activity.js';
import { visibleFields } from './config.js';
import { reply } from './mcp.js';
import { render } from './render.js';
import { object, type LocalState, type Obj } from './types.js';

const home = process.env.CODEX_HOME || join(homedir(), '.codex');
const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
const fields = visibleFields();
const debug = process.env.CODEX_HUD_DEBUG === '1';
const counts = new ActivityCounts(fields, home, stateHome, message => {
  if (debug) console.error('[codex-hud]', message);
});

let worker: Worker | undefined;
let generation = 0;
let currentId = '';
let currentDir = '';
let local: LocalState = {};

function snapshot(state: Obj) {
  const thread = object(state.thread);
  const id = typeof thread.id === 'string' ? thread.id : '';
  const name = typeof thread.name === 'string' ? thread.name : undefined;
  const dir = object(thread.workspace).cwd;
  const cwd = fields.has('branch') && typeof dir === 'string' ? dir : '';
  if (id !== currentId || cwd !== currentDir) {
    currentId = id;
    currentDir = cwd;
    local = {};
    generation++;
    if (!worker) {
      worker = new Worker(new URL('./local-state.js', import.meta.url), { workerData: { home, debug } });
      worker.on('message', result => {
        if (result.generation === generation) local = result.value;
      });
      worker.on('error', () => {
        if (debug) console.error('[codex-hud] Local state worker unavailable');
        worker = undefined;
        currentId = currentDir = '';
        local = {};
      });
    }
    worker.postMessage({ generation, id, cwd });
  }
  return render(state, local, counts.get(id, name), fields);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  for await (const line of input) {
    const response = reply(line, snapshot);
    if (response && !process.stdout.write(JSON.stringify(response) + '\n')) {
      await once(process.stdout, 'drain');
    }
  }
} finally {
  counts.close();
  await worker?.terminate();
}
