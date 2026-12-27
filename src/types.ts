export type Obj = Record<string, unknown>;

export function object(value: unknown): Obj {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
}

export function label(value: unknown, limit = 32): string {
  if (typeof value !== 'string') return '';
  // Keep ordinary spaces while excluding control, formatting and separator characters.
  const clean = value.replace(/(?! )[\p{C}\p{Z}]/gu, '').trim();
  return [...clean].slice(0, limit).join('');
}

export interface LocalState {
  model?: string;
  effort?: string;
  run?: string;
  last?: number;
  window?: number;
  limits?: Obj;
  turn_usage?: [number, number];
  reply_tps?: number;
  tools?: string[];
  plan?: string[];
  branch?: string;
}

export interface Activity {
  shells?: number;
  monitors?: number;
  agents?: string[];
}
