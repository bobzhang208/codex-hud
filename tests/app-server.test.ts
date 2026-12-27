import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';

import { ActivityClient } from '../dist/app-server.js';

type Request = { method: string; id: number; params: Record<string, unknown> };

async function fixture(t: TestContext, onQuery: (ws: WebSocket, query: Request) => void) {
  const home = mkdtempSync(join(tmpdir(), 'hud test-'));
  const dir = join(home, 'app-server-control');
  mkdirSync(dir);
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const calls: Request[] = [];
  const logs: string[] = [];
  const client = new ActivityClient(home, message => logs.push(message));
  t.after(async () => {
    client.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  sockets.on('connection', ws => {
    ws.on('message', data => {
      const request: Request = JSON.parse(data.toString());
      calls.push(request);
      if (request.method === 'initialize') {
        ws.send(JSON.stringify({ id: request.id, result: {} }));
      } else if (request.method !== 'initialized') {
        onQuery(ws, request);
      }
    });
  });
  server.listen(join(dir, 'app-server-control.sock'));
  await once(server, 'listening');
  return { client, calls, logs };
}

test('one handshake, notifications ignored and shell count refreshes from 1 to 0', async t => {
  const pages = [[{ id: 'shell' }], []];
  const { client, calls, logs } = await fixture(t, (ws, { id }) => {
    ws.send(JSON.stringify({ method: 'notification' }));
    ws.send(JSON.stringify({ id: id - 1, result: { data: [] } }));
    ws.send(JSON.stringify({ id, result: { data: pages.shift() } }));
  });
  assert.equal(await client.shells('parent'), 1);
  assert.equal(await client.shells('parent'), 0);
  assert.deepEqual(calls.map(c => c.method), [
    'initialize', 'initialized', 'thread/backgroundTerminals/list', 'thread/backgroundTerminals/list',
  ]);
  assert.deepEqual(calls[0].params.capabilities, { experimentalApi: true });
  assert.deepEqual(calls[2].params, { threadId: 'parent', limit: 100 });
  assert.deepEqual(logs, []);
});

test('a rejected shell query leaves active child lookup and pagination available', async t => {
  const active = { status: { type: 'active' } };
  const { client, calls, logs } = await fixture(t, (ws, { id, method, params }) => {
    if (method !== 'thread/list') {
      ws.send(JSON.stringify({ id, error: { message: 'secret' } }));
      return;
    }
    const result = params.cursor ? {
      data: [{ ...active, agentNickname: 'worker' }, active],
    } : {
      data: [
        { ...active, source: { subAgent: { thread_spawn: { agent_path: '/root/reviewer' } } } },
        { status: { type: 'idle' } },
      ],
      nextCursor: 'next',
    };
    ws.send(JSON.stringify({ id, result }));
  });
  assert.equal(await client.shells('secret'), undefined);
  assert.deepEqual(await client.agents('parent'), ['reviewer', 'worker', 'agent']);
  assert.deepEqual(calls[3].params, {
    parentThreadId: 'parent', sourceKinds: ['subAgentThreadSpawn'],
    modelProviders: [], useStateDbOnly: true, limit: 100,
  });
  assert.deepEqual(calls[4].params, { ...calls[3].params, cursor: 'next' });
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs.join(' '), /secret/);
});

test('disconnect during a query backs off for 5s, then opens a new connection', async t => {
  let interrupted = false;
  const { client, calls } = await fixture(t, (ws, { id }) => {
    if (!interrupted) {
      interrupted = true;
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify({ id, result: { data: [] } }));
  });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  assert.equal(await client.shells('test'), undefined);
  now = 4999;
  assert.equal(await client.shells('test'), undefined);
  now = 5000;
  assert.equal(await client.shells('test'), 0);
  assert.equal(calls.filter(c => c.method === 'initialize').length, 2);
});

test('a missing response times out without blocking future refreshes', { timeout: 5000 }, async t => {
  const { client, logs } = await fixture(t, () => {});
  assert.equal(await client.shells('test'), undefined);
  assert.match(logs.join(' '), /retrying/);
});
