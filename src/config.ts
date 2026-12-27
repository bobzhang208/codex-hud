const defaults = ['model', 'fast', 'state', 'context', '5h', 'weekly', 'tools', 'agents', 'tasks'];

function keys(setting = ''): string[] {
  return setting.split(',').map(key => key.trim().toLowerCase()).filter(Boolean);
}

export function visibleFields(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const fields = new Set([...defaults, ...keys(env.CODEX_HUD_SHOW)]);
  for (const key of keys(env.CODEX_HUD_HIDE)) fields.delete(key);
  return fields;
}
