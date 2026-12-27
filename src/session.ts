import { isUtf8 } from 'node:buffer';
import {
  closeSync, constants, existsSync, fstatSync, globSync, lstatSync, openSync,
  readSync, realpathSync, statSync,
} from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { label, object, type LocalState, type Obj } from './types.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_LINE = 2 * 1024 * 1024;
type Debug = (message: string) => void;
type Usage = [number, number];

function usagePair(value: unknown): Usage | undefined {
  const { input_tokens: sent, output_tokens: received } = object(value);
  if (typeof sent === 'number' && typeof received === 'number'
      && Number.isSafeInteger(sent) && Number.isSafeInteger(received)
      && sent >= 0 && received >= 0) return [sent, received];
}

function indexedLog(home: string, id: string): string | undefined {
  const file = join(home, 'state_5.sqlite');
  if (!existsSync(file) || !statSync(file).isFile()) return;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 50 });
  try {
    const path = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(id)?.rollout_path;
    if (typeof path === 'string' && isAbsolute(path)) return realpathSync(path);
  } finally {
    db.close();
  }
}

function findLog(home: string, id: string, debug: Debug): string | undefined {
  const roots = [join(home, 'sessions'), join(home, 'archived_sessions')];
  let indexed: string | undefined;
  try {
    indexed = indexedLog(home, id);
  } catch {
    debug('Session index unavailable. Searching the session directories.');
  }
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const base = realpathSync(root) + sep;
    if (indexed?.startsWith(base) && statSync(indexed).isFile()) return indexed;
  }
  const pattern = `rollout-*-${id}.jsonl`;
  for (const [index, root] of roots.entries()) {
    if (!existsSync(root)) continue;
    const base = realpathSync(root) + sep;
    for (const match of globSync(index === 0 ? `*/*/*/${pattern}` : pattern, { cwd: root })) {
      const candidate = join(root, match);
      if (!lstatSync(candidate).isFile()) continue;
      const path = realpathSync(candidate);
      if (path.startsWith(base)) return path;
    }
  }
}

// Keep only the fields needed by the footer, never a transcript or tool arguments.
class Events {
  readonly data: LocalState = { plan: [] };
  readonly calls = new Map<string, string>();
  private previous?: Usage;

  private plan(value: unknown) {
    if (Array.isArray(value)) {
      this.data.plan = value.map(step => object(step).status)
        .filter((status): status is string => typeof status === 'string');
    }
  }

  private tokens(payload: Obj) {
    const info = object(payload.info);
    if (Object.keys(info).length) {
      const last = object(info.last_token_usage);
      const total = usagePair(info.total_token_usage);
      if (total) {
        const prev = this.previous;
        this.previous = total;
        const turn = this.data.turn_usage;
        if (this.data.run === 'working' && turn) {
          // The first record in a resumed log may include many earlier turns.
          const delta = prev && total[0] >= prev[0] && total[1] >= prev[1]
            ? [total[0] - prev[0], total[1] - prev[1]] : usagePair(last);
          if (delta) this.data.turn_usage = [turn[0] + delta[0], turn[1] + delta[1]];
        }
      }
      this.data.last = typeof last.total_tokens === 'number' ? last.total_tokens : undefined;
      this.data.window = typeof info.model_context_window === 'number' ? info.model_context_window : undefined;
    }
    const limits = object(payload.rate_limits);
    if (Object.keys(limits).length && (limits.limit_id == null || limits.limit_id === 'codex')) {
      this.data.limits = limits;
    }
  }

  apply(record: Obj, id: string) {
    const p = object(record.payload);
    const event = p.type;
    if (record.type === 'turn_context') {
      this.data.model = typeof p.model === 'string' ? p.model : undefined;
      this.data.effort = typeof p.effort === 'string' ? p.effort : undefined;
    } else if (record.type === 'response_item') {
      const call = p.call_id;
      if (typeof call !== 'string' || !call) return;
      if (event === 'function_call' || event === 'custom_tool_call') {
        const name = label(p.name);
        this.calls.set(call, name || 'tool');
        if (name.split('.').at(-1) === 'update_plan' && typeof p.arguments === 'string') {
          this.plan(object(JSON.parse(p.arguments)).plan);
        }
      } else if (event === 'function_call_output' || event === 'custom_tool_call_output') {
        this.calls.delete(call);
      }
    } else if (record.type === 'event_msg' && (p.thread_id == null || p.thread_id === id)) {
      if (event === 'task_started' || event === 'task_complete' || event === 'turn_aborted') {
        this.calls.clear();
        this.data.run = event === 'task_started' ? 'working' : event === 'task_complete' ? 'ready' : 'interrupted';
        if (event === 'task_started') {
          this.data.plan = [];
          this.data.turn_usage = [0, 0];
        }
      } else if (event === 'plan_update' || event === 'plan_updated') {
        this.plan(p.plan);
      } else if (event === 'token_count') {
        this.tokens(p);
      } else if (event === 'item_completed') {
        const item = object(p.item);
        if (item.type !== 'AgentMessage' || (item.phase != null && item.phase !== 'final_answer')) return;
        delete this.data.reply_tps;
        const { content_token_count: n, started_at_ms: start, completed_at_ms: end } = p;
        if (typeof n === 'number' && typeof start === 'number' && typeof end === 'number'
            && [n, start, end].every(Number.isInteger) && n > 0 && end > start) {
          this.data.reply_tps = n * 1000 / (end - start);
        }
      }
    }
  }
}

// The worker runs these synchronous reads in short slices. Keep offsets in bytes,
// decoding only complete lines so a writer can split a multibyte character.
class Cursor {
  offset = 0;
  private verified = false;
  private lineBytes = 0;
  private parts: Buffer[] = [];
  private events = new Events();

  private applyLine(raw: Buffer, first: boolean, id: string) {
    if (!isUtf8(raw)) return;
    try {
      const item = object(JSON.parse(raw.toString()));
      if (first) this.verified = item.type === 'session_meta' && object(item.payload).id === id;
      if (this.verified) this.events.apply(item, id);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  read(fd: number, size: number, id: string): LocalState {
    const deadline = performance.now() + 180;
    while (this.offset < size && performance.now() < deadline) {
      const buffer = Buffer.allocUnsafe(Math.min(size - this.offset, 64 * 1024));
      const bytes = readSync(fd, buffer, 0, buffer.length, this.offset);
      if (!bytes) break;
      const chunk = buffer.subarray(0, bytes);
      for (let pos = 0; pos < bytes;) {
        const lf = chunk.indexOf(10, pos);
        const end = lf < 0 ? bytes : lf + 1;
        this.lineBytes += end - pos;
        this.offset += end - pos;
        if (this.lineBytes <= MAX_LINE) {
          const part = chunk.subarray(pos, end);
          if (lf < 0) this.parts.push(part);
          else {
            const line = this.parts.length ? Buffer.concat([...this.parts, part]) : part;
            this.applyLine(line, this.offset === this.lineBytes, id);
          }
        }
        if (lf >= 0 || this.lineBytes > MAX_LINE) this.parts = [];
        if (lf >= 0) this.lineBytes = 0;
        pos = end;
      }
    }
    if (!this.verified || this.offset < size || this.lineBytes) return {};
    return { ...this.events.data, tools: [...this.events.calls.values()] };
  }
}

export class Session {
  private readonly id: string;
  private readonly home: string;
  private readonly debug: Debug;
  private path?: string;
  private identity?: string;
  private retry = 0;
  private cursor = new Cursor();

  constructor(threadId: string, home: string, debug: Debug = () => {}) {
    this.id = threadId;
    this.home = home;
    this.debug = debug;
  }

  refresh(): LocalState {
    if (!UUID.test(this.id)) return {};
    let fd: number | undefined;
    try {
      if (!this.path && performance.now() >= this.retry) {
        this.retry = performance.now() + 10_000;
        this.path = findLog(this.home, this.id, this.debug);
      }
      if (!this.path) return {};
      fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      const identity = `${stat.dev}:${stat.ino}`;
      if (!stat.isFile() || (this.identity && this.identity !== identity) || stat.size < this.cursor.offset) {
        this.reset();
        return {};
      }
      this.identity = identity;
      return this.cursor.read(fd, stat.size, this.id);
    } catch {
      this.debug('Cannot read the session log. Retrying discovery.');
      this.reset();
      return {};
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private reset() {
    this.path = this.identity = undefined;
    this.retry = 0;
    this.cursor = new Cursor();
  }
}
