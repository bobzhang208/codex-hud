import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Session } from '../dist/session.js';

const id = '01234567-0123-4567-89ab-0123456789ab';
const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const event = (type: string, props = {}) => row('event_msg', { type, ...props });
const call = (type: string, call_id: string, props = {}) => row('response_item', { type, call_id, ...props });
const header = row('session_meta', { id });

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'codex-hud-session-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions', '2026', '01', '02');
  mkdirSync(dir, { recursive: true });
  const name = `rollout-test-${id}.jsonl`;
  const path = join(dir, name);
  writeFileSync(path, header);
  return { home, dir, path, name, db: join(home, 'state_5.sqlite'), session: new Session(id, home) };
}

test('tools, plans and task state follow incremental log events for the selected thread', t => {
  const { path, session, db } = fixture(t);
  const append = (...rows: string[]) => {
    appendFileSync(path, rows.join(''));
    return session.refresh();
  };
  const initial = append(row('turn_context', { model: 'test', effort: 'high' }), event('task_started'),
    call('custom_tool_call', '1', { name: 'exec' }),
    call('function_call', '2', {
      name: 'functions.update_plan', arguments: JSON.stringify({ plan: [{ status: 'pending' }] }),
    }),
    event('task_complete', { thread_id: 'other' }));
  assert.deepEqual(initial, {
    model: 'test', effort: 'high', run: 'working', turn_usage: [0, 0],
    tools: ['exec', 'functions.update_plan'], plan: ['pending'],
  });
  assert.equal(existsSync(db), false);
  assert.deepEqual(append(call('function_call_output', '2')).tools, ['exec']);
  assert.deepEqual(append(call('custom_tool_call_output', '1')).tools, []);
  assert.deepEqual(append(event('plan_updated', { plan: [{ status: 'completed' }] })).plan, ['completed']);
  const aborted = append(call('custom_tool_call', '3'), event('turn_aborted'));
  assert.deepEqual(aborted.tools, []);
  assert.equal(aborted.run, 'interrupted');
  assert.deepEqual(append(event('task_started')).plan, []);
  assert.equal(append(event('task_complete')).run, 'ready');
});

test('resumed and reset token totals, turn deltas, limits and final answer speed', t => {
  const { path, session } = fixture(t);
  const usage = (input_tokens: number, output_tokens: number) => ({ input_tokens, output_tokens });
  const count = (sent: number, received: number, limit_id = 'codex') => event('token_count', {
    info: {
      total_token_usage: usage(sent, received),
      last_token_usage: { ...usage(21, 3), total_tokens: 24 },
      model_context_window: 3000,
    },
    rate_limits: { limit_id },
  });
  appendFileSync(path, event('task_started') + count(3021, 203));
  assert.deepEqual(session.refresh().turn_usage, [21, 3]);
  appendFileSync(path, count(3033, 209, 'other') + event('item_completed', {
    item: { type: 'AgentMessage', phase: 'final_answer' },
    started_at_ms: 1000, completed_at_ms: 3000, content_token_count: 47,
  }));
  const data = session.refresh();
  assert.deepEqual(data.turn_usage, [33, 9]);
  assert.deepEqual(data.limits, { limit_id: 'codex' });
  assert.equal(data.window, 3000);
  assert.equal(data.last, 24);
  assert.equal(data.reply_tps, 23.5);
  assert.deepEqual(session.refresh(), data);
  appendFileSync(path, event('task_complete') + count(3040, 210) + event('task_started') + count(3041, 211));
  assert.deepEqual(session.refresh().turn_usage, [1, 1]);
  appendFileSync(path, count(21, 3));
  assert.deepEqual(session.refresh().turn_usage, [22, 4]);
});

test('waits for complete UTF-8 lines and skips malformed and oversized records', t => {
  const { path, session } = fixture(t);
  const text = Buffer.from(call('custom_tool_call', '1', { name: '测试' }));
  const split = text.indexOf('测') + 1;
  appendFileSync(path, text.subarray(0, split));
  assert.deepEqual(session.refresh(), {});
  appendFileSync(path, text.subarray(split));
  assert.deepEqual(session.refresh().tools, ['测试']);
  appendFileSync(path, '{broken\n' + ' '.repeat(2 * 1024 * 1024));
  assert.deepEqual(session.refresh(), {});
  appendFileSync(path, event('task_complete') + call('function_call', '2', { name: 'after' }));
  assert.deepEqual(session.refresh().tools, ['测试', 'after']);
});

test('resets stale state on truncation, replacement and archival', t => {
  const { path, session, home, name } = fixture(t);
  appendFileSync(path, event('task_started'));
  assert.equal(session.refresh().run, 'working');
  writeFileSync(path, header);
  assert.deepEqual(session.refresh(), {});
  assert.deepEqual(session.refresh(), { tools: [], plan: [] });
  writeFileSync(path + '.new', header + event('task_complete'));
  renameSync(path + '.new', path);
  assert.deepEqual(session.refresh(), {});
  assert.equal(session.refresh().run, 'ready');
  const archive = join(home, 'archived_sessions');
  mkdirSync(archive);
  renameSync(path, join(archive, name));
  assert.deepEqual(session.refresh(), {});
  assert.equal(session.refresh().run, 'ready');
});

test('read-only index lookup resolves nonstandard names and rejects paths outside session roots', t => {
  const { path, home, db, dir } = fixture(t);
  const index = new DatabaseSync(db);
  t.after(() => index.close());
  index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)');
  const setPath = index.prepare('INSERT OR REPLACE INTO threads VALUES(?, ?)');
  const unlisted = join(dir, 'custom.jsonl');
  writeFileSync(unlisted, header + event('task_complete'));
  setPath.run(id, unlisted);
  assert.equal(new Session(id, home).refresh().run, 'ready');
  const outside = join(home, 'sessions-escape');
  writeFileSync(outside, header + event('task_started'));
  setPath.run(id, outside);
  assert.deepEqual(new Session(id, home).refresh(), { tools: [], plan: [] });
  rmSync(path);
  symlinkSync(outside, path);
  assert.deepEqual(new Session(id, home).refresh(), {});
});

test('ignores invalid IDs and mismatched logs and can recover from a broken index', t => {
  const { path, home, db } = fixture(t);
  writeFileSync(db, 'invalid database');
  appendFileSync(path, event('task_started'));
  assert.equal(new Session(id, home).refresh().run, 'working');
  assert.deepEqual(new Session('*', home).refresh(), {});
  writeFileSync(path, row('session_meta', { id: 'wrong' }) + header + event('task_complete'));
  assert.deepEqual(new Session(id, home).refresh(), {});
});
