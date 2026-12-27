import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { visibleFields } from '../dist/config.js';
import { countdown, percentage, tokens, turnCount } from '../dist/format.js';
import { render } from '../dist/render.js';
import type { Activity, LocalState, Obj } from '../dist/types.js';

interface Case {
  case: string;
  now: number;
  env: NodeJS.ProcessEnv;
  state: Obj;
  local: LocalState;
  activity: Activity;
  expected: Obj;
}

// Based on 472a2b8 with a fixed clock, mocked providers and updated activity labels.
const file = new URL('./fixtures/render.json', import.meta.url);
const fixtures: Case[] = JSON.parse(readFileSync(file, 'utf8'));
for (const sample of fixtures) {
  test('render: ' + sample.case, () => {
    const { state, local, activity, env, now, expected } = sample;
    assert.deepEqual(render(state, local, activity, visibleFields(env), now), expected);
  });
}

test('empty field lists retain defaults and hide overrides show', () => {
  const defaults = visibleFields({});
  assert.deepEqual(visibleFields({ CODEX_HUD_SHOW: ' , ', CODEX_HUD_HIDE: '' }), defaults);
  defaults.add('monitors');
  defaults.delete('tools');
  assert.deepEqual(visibleFields({
    CODEX_HUD_SHOW: ' monitors,Shells, tools,MONITORS',
    CODEX_HUD_HIDE: 'SHELLS, tools',
  }), defaults);
});

test('context tokens round to even while turn counters truncate', () => {
  assert.deepEqual([999, 1250, 1750, 1000000, 1000000000].map(tokens), ['999', '1.2k', '1.8k', '1M', '1B']);
  assert.deepEqual([999, 1099, 1999, 1200000, 1000000000].map(turnCount), ['999', '1k', '1.9k', '1.2m', '1b']);
  assert.deepEqual([1.015625, 12.03125, 100.0625].map(percentage), ['1.01562', '12.0312', '100.062']);
  assert.deepEqual([0, 10.23456, 0.00001, 1e6].map(percentage), ['0', '10.2346', '1e-05', '1e+06']);
});

test('reset times round up to a minute and retain two time units', () => {
  const seconds = [-1, 0, 1, 60, 61, 3600, 3661, 86400, 90001];
  assert.deepEqual(seconds.map(s => countdown(s, 0)),
    ['now', 'now', '1m', '1m', '2m', '1h', '1h 2m', '1d', '1d 1h']);
});

test('names stay inside their activity groups and dots separate fields', () => {
  const fields = new Set(['tools', 'agents', 'shells']);
  const row = render({}, { tools: ['exec'] }, { agents: ['hud_test'], shells: 1 }, fields);
  const line = row.children[0].children.map(span =>
    typeof span === 'string' ? span : span.children.join('')).join('');
  assert.equal(line, 'Tools 1 [exec]  ·  Agents 1 [hud_test]  ·  Shells 1');
});
