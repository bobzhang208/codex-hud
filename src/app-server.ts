import { once } from 'node:events';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import WebSocket, { type RawData } from 'ws';

import { label, object, type Obj } from './types.js';

// Subset of the Codex app-server v2 list parameters used by the HUD.
type Queries = {
  'thread/backgroundTerminals/list': { threadId: string };
  'thread/list': {
    parentThreadId: string;
    sourceKinds: ['subAgentThreadSpawn'];
    modelProviders: string[];
    useStateDbOnly: boolean;
  };
};

export class ActivityClient {
  private readonly path: string;
  private readonly debug: (message: string) => void;
  private ws?: WebSocket;
  private sequence = 0;
  private retryAt = 0;
  private closed = false;

  constructor(home: string, debug: (message: string) => void) {
    this.path = resolve(home, 'app-server-control', 'app-server-control.sock');
    this.debug = debug;
  }

  close(): void {
    this.closed = true;
    this.disconnect();
  }

  private disconnect(): void {
    this.ws?.terminate();
    this.ws = undefined;
  }

  private async connect(): Promise<WebSocket> {
    if (this.ws?.readyState === WebSocket.OPEN) return this.ws;
    // Match the app server's HTTP Host header. Always dial a Unix socket,
    // keeping spaces and other special characters out of URL parsing.
    const ws = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection({ path: this.path }),
      handshakeTimeout: 500,
      perMessageDeflate: false,
    });
    this.ws = ws;
    // Socket errors can arrive between polls. Never log paths or server data.
    ws.on('error', () => {
      if (!this.closed) this.debug('App Server socket error');
    });
    await once(ws, 'open');
    const hello = await this.request(ws, 'initialize', {
      clientInfo: { name: 'codex-hud', version: '1' },
      capabilities: { experimentalApi: true },
    }, performance.now() + 500);
    if (!hello) throw new Error('Initialization failed');
    ws.send(JSON.stringify({ method: 'initialized' }));
    return ws;
  }

  private async request(ws: WebSocket, method: string, params: Obj, deadline: number): Promise<Obj | undefined> {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || ws.readyState !== WebSocket.OPEN) throw new Error('Request unavailable');
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(fail, remaining);
      function cleanup() {
        clearTimeout(timer);
        ws.off('message', receive);
        ws.off('close', fail);
      }
      function fail() {
        cleanup();
        reject(new Error('Request failed'));
      }
      function receive(data: RawData) {
        let reply: Obj;
        try {
          reply = object(JSON.parse(data.toString()));
        } catch {
          return fail();
        }
        if (reply.id !== id) return; // Notifications share the same socket.
        cleanup();
        resolve(reply.result == null ? undefined : object(reply.result));
      }
      ws.on('message', receive);
      ws.once('close', fail);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private async records<M extends keyof Queries>(method: M, params: Queries[M]): Promise<Obj[] | undefined> {
    if (this.closed || performance.now() < this.retryAt) return;
    try {
      const ws = await this.connect();
      const rows: Obj[] = [];
      const query: Obj = { ...params, limit: 100 };
      const deadline = performance.now() + 800;
      do {
        const page = await this.request(ws, method, query, deadline);
        if (!Array.isArray(page?.data)) {
          // A CLI may only support one of the two methods. Keep its connection.
          this.debug(`App Server rejected or returned invalid data for ${method}`);
          return;
        }
        for (const row of page.data) rows.push(object(row));
        query.cursor = page.nextCursor;
      } while (typeof query.cursor === 'string' && query.cursor);
      return rows;
    } catch {
      if (this.closed) return;
      this.retryAt = performance.now() + 5000;
      this.disconnect();
      this.debug(`App Server unavailable for ${method}, retrying in 5s`);
      return;
    }
  }

  async shells(threadId: string): Promise<number | undefined> {
    return (await this.records('thread/backgroundTerminals/list', { threadId }))?.length;
  }

  async agents(threadId: string): Promise<string[] | undefined> {
    const children = await this.records('thread/list', {
      parentThreadId: threadId,
      sourceKinds: ['subAgentThreadSpawn'],
      modelProviders: [],
      useStateDbOnly: true,
    });
    if (!children) return;
    const names: string[] = [];
    for (const child of children) {
      if (object(child.status).type !== 'active') continue;
      const agent = object(object(child.source).subAgent);
      const path = object(agent.thread_spawn).agent_path;
      const name = typeof path === 'string' && path.split('/').at(-1);
      names.push(label(name || child.agentNickname) || 'agent');
    }
    return names;
  }
}
