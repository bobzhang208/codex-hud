import { countdown, oneDecimal, percentage, tokens, turnCount, validNumber } from './format.js';
import { label, object, type Activity, type LocalState, type Obj } from './types.js';

const states = new Set(['starting', 'ready', 'working', 'waiting', 'thinking', 'interrupted']);
const efforts = new Map(Object.entries({
  low: '○', medium: '◔', high: '◑', xhigh: '◕', max: '●', persistent: '∞',
}));

interface Text {
  type: 'text';
  props?: { color: string };
  children: (Text | string)[];
}

function text(value: string, color: string): Text {
  return { type: 'text', props: { color }, children: [value] };
}

function meter(title: string, percent: number, color: string, suffix = ''): Text {
  const width = 10;
  const filled = Math.round(Math.min(percent, 100) * width / 100);
  const children = [text(title + ' ', 'status-metadata')];
  if (filled) children.push(text('█'.repeat(filled), color));
  if (filled < width) children.push(text('░'.repeat(width - filled), 'status-metadata'));
  children.push(text(` ${percentage(percent)}%`, color));
  if (suffix) children.push(text(` (${suffix})`, 'status-metadata'));
  return { type: 'text', children };
}

function context(usage: Obj, local: LocalState): Text | undefined {
  const ctx = object(usage.context);
  const used = [ctx.used_tokens, local.last].find(validNumber);
  const size = [ctx.context_window_size, local.window].find(validNumber);
  const percent = validNumber(ctx.used_percentage) ? ctx.used_percentage :
    used !== undefined && size ? 100 * used / size : undefined;
  if (percent === undefined || !Number.isFinite(percent)) return;
  const color = percent >= 85 ? 'red' : percent >= 70 ? 'yellow' : 'green';
  const detail = used !== undefined && size ? `${tokens(used)}/${tokens(size)}` : '';
  return meter('Context', Math.round(percent), color, detail);
}

function windows(account: Obj, local: LocalState, now: number): Map<number, Obj> {
  const limits = new Map<number, Obj>();
  for (const key of ['primary', 'secondary']) {
    const window = object(local.limits?.[key]);
    const { window_minutes: minutes, resets_at: reset } = window;
    if ((minutes === 300 || minutes === 10080) && validNumber(reset) && reset > now) {
      limits.set(minutes, window);
    }
  }

  // Prefer the shared Codex pool. Preserve unexpired log data for missing snapshot fields.
  const rates = Array.isArray(account.rate_limits) ? account.rate_limits.map(object) : [];
  const codex = rates.filter(rate => rate.limit_id === 'codex');
  const fallback = rates.filter(rate => rate.limit_id == null || rate.limit_id === '');
  for (const rate of codex.length ? codex : fallback) {
    for (const key of ['primary_limit', 'secondary_limit']) {
      const window = object(rate[key]);
      const minutes = window.window_minutes;
      if (minutes !== 300 && minutes !== 10080) continue;
      const old = limits.get(minutes);
      limits.set(minutes, {
        used_percent: window.used_percent ?? old?.used_percent,
        resets_at: window.resets_at ?? old?.resets_at,
      });
    }
  }
  return limits;
}

function quota(title: string, window: Obj | undefined, now: number): Text | undefined {
  const used = window?.used_percent;
  if (!validNumber(used)) return;
  const color = used >= 90 ? 'red' : used >= 75 ? 'magenta' : 'blue';
  const reset = window?.resets_at;
  const suffix = !validNumber(reset) ? '' : reset <= now ? 'reset due' : 'resets in ' + countdown(reset, now);
  return meter(title, used, color, suffix);
}

function summary(title: string, names: string[] | undefined, color: string): Text | undefined {
  if (!names?.length) return;
  const preview = names.slice(0, 2).join(', ') + (names.length > 2 ? '…' : '');
  return text(`${title} ${names.length} [${preview}]`, color);
}

export function render(state: Obj, local: LocalState, activity: Activity, fields: Set<string>, now = Date.now() / 1000) {
  const thread = object(state.thread);
  const model = object(thread.model);
  const name = label(model.display_name || model.id || local.model) || 'Codex';
  const effort = label(model.reasoning_level || local.effort);
  const badge = [name, efforts.get(effort), effort].filter(Boolean).join(' ');
  const tier = label(model.service_tier).toLowerCase();
  const fast = tier === 'priority' || tier === 'fast' ||
    (!tier && label(model.service_tier_display_name).toLowerCase() === 'fast');
  const run = object(thread.agent).state || local.run;
  const limits = windows(object(state.account), local, now);
  const [sent, received] = local.turn_usage ?? [0, 0];
  const steps = local.plan;
  const lines = [
    {
      model: text(`[${badge}]`, 'cyan'),
      fast: fast && text('⚡ Fast', 'yellow'),
      branch: local.branch && text(`git:(${local.branch})`, 'cyan'),
      state: typeof run === 'string' && states.has(run) && text(run[0].toUpperCase() + run.slice(1), 'status-state'),
      turn_tokens: local.turn_usage && text(`↑ ${turnCount(sent)}  ↓ ${turnCount(received)}`, 'white'),
      speed: validNumber(local.reply_tps) && text(`out: ${oneDecimal(local.reply_tps)} tok/s`, 'status-usage'),
    },
    {
      context: context(object(thread.usage), local),
      '5h': quota('5h', limits.get(300), now),
      weekly: quota('Weekly', limits.get(10080), now),
    },
    {
      tools: run !== 'ready' && summary('Tools', local.tools, 'cyan'),
      agents: summary('Agents', activity.agents, 'magenta'),
      shells: activity.shells && text(`Shells ${activity.shells}`, 'cyan'),
      monitors: activity.monitors && text(`Monitors ${activity.monitors}`, 'status-progress'),
      tasks: steps?.length && text(`Tasks ${steps.filter(step => step === 'completed').length}/${steps.length}`, 'status-progress'),
    },
  ];

  // The TUI lays out row siblings horizontally. Embed hard breaks in one text node.
  const spans: Text['children'] = [];
  for (const line of lines) {
    let first = true;
    for (const [key, field] of Object.entries(line)) {
      if (!field || !fields.has(key)) continue;
      if (spans.length) spans.push(first ? '\n' : '  ·  ');
      spans.push(field);
      first = false;
    }
  }
  return { type: 'row', props: { gap: 0, wrap: 'wrap' }, children: [{ type: 'text', children: spans }] };
}
