import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { reply } from '../dist/mcp.js';

const uri = 'ui://codex-hud/footer';
function request(method: string, params = {}) {
  return JSON.stringify({ jsonrpc: '2.0', id: 0, method, params });
}

test('MCP tool discovery, resource metadata and protocol errors', () => {
  const call = (method: string, params = {}) => reply(request(method, params), state => state)?.result;
  assert.deepEqual(call('initialize'), {
    protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} },
    serverInfo: { name: 'codex-hud', version: '1.0' },
  });
  assert.deepEqual(call('ping'), {});
  assert.deepEqual(call('resources/list'), { resources: [{ name: 'footer', uri, mimeType: 'application/json' }] });
  assert.deepEqual(call('resources/templates/list'), { resourceTemplates: [] });
  const { tools } = call('tools/list') as { tools: Record<string, unknown>[] };
  assert.equal(tools[0].name, 'statusline');
  assert.deepEqual(tools[0]._meta, { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } });
  assert.deepEqual(call('tools/call', { name: 'statusline' }), {
    content: [{ type: 'text', text: `The statusline resource is ${uri}.` }],
  });
  for (const [line, code] of [
    ['bad', -32700], ['[]', -32600], [request('other'), -32601],
    [request('tools/call'), -32602], [request('resources/read', { uri: 'bad' }), -32602],
  ] as const) {
    assert.equal((reply(line, () => {})?.error as { code: number }).code, code);
  }
});

test('stdio returns cached data, isolates threads and closes the background worker on EOF',
  { timeout: 12000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'hud-mcp-'));
    const id = '11111111-2222-3333-4444-555555555555';
    const archive = join(home, 'archived_sessions');
    mkdirSync(archive);
    writeFileSync(join(archive, `rollout-demo-${id}.jsonl`), [
      { type: 'session_meta', payload: { id } },
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: '1' } },
    ].map(row => JSON.stringify(row) + '\n').join(''));
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: { ...process.env, CODEX_HOME: home, CODEX_HUD_DEBUG: '1', CODEX_HUD_SHOW: 'shells', CODEX_HUD_HIDE: '' },
    });
    t.after(() => {
      if (child.exitCode === null) child.kill();
      rmSync(home, { recursive: true, force: true });
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write('{"method":"notifications/initialized"}\n');
    async function read(threadId: string) {
      const thread = { id: threadId, model: { display_name: 'test' } };
      child.stdin.write(request('resources/read', { uri, _meta: { 'com.openai/codex-statusline-state': { thread } } }) + '\n');
      const line = JSON.parse((await lines.next()).value);
      assert.equal(line.id, 0);
      const content = line.result.contents[0];
      assert.equal(content.uri, uri);
      const row = JSON.parse(content.text);
      assert.equal(row.type, 'row');
      assert.match(content.text, /\[test\]/);
      return content.text as string;
    }
    assert.doesNotMatch(await read(id), /Tools/);
    let text = '';
    for (let i = 0; i < 100 && !text.includes('Tools'); i++) {
      await wait(50);
      text = await read(id);
    }
    assert.match(text, /Tools 1 \[exec\]/);
    assert.doesNotMatch(await read('other'), /Tools|Working/);
    const exit = once(child, 'exit');
    child.stdin.end();
    assert.equal((await exit)[0], 0);
    assert.match(stderr, /App Server/);
    assert.ok(!stderr.includes(home) && !stderr.includes(id));
  });
