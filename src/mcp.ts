import { object, type Obj } from './types.js';

const uri = 'ui://codex-hud/footer';
const tool = {
  name: 'statusline',
  title: 'Codex HUD',
  description: 'Local model, usage and task activity for the displayed thread.',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};
const resource = { name: 'footer', uri, mimeType: 'application/json' };

// Each stdin line has at most one reply. Notifications never write to stdout.
export function reply(line: string, render: (state: Obj) => unknown): Obj | undefined {
  let id: unknown = null;
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  let request: Obj;
  try {
    request = object(JSON.parse(line));
  } catch {
    return error(-32700, 'Parse error');
  }
  if (typeof request.method !== 'string') return error(-32600, 'Invalid request');
  if (!Object.hasOwn(request, 'id')) return;
  id = request.id;
  const params = object(request.params);
  switch (request.method) {
    case 'initialize':
      return ok({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'codex-hud', version: '1.0' },
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [tool] });
    case 'tools/call':
      if (params.name !== tool.name) return error(-32602, 'Invalid parameters');
      return ok({ content: [{ type: 'text', text: `The statusline resource is ${uri}.` }] });
    case 'resources/list': return ok({ resources: [resource] });
    case 'resources/templates/list': return ok({ resourceTemplates: [] });
    case 'resources/read': {
      if (params.uri !== uri) return error(-32602, 'Invalid parameters');
      const state = object(object(params._meta)['com.openai/codex-statusline-state']);
      try {
        return ok({ contents: [{ uri, mimeType: resource.mimeType, text: JSON.stringify(render(state)) }] });
      } catch {
        return error(-32602, 'Invalid parameters');
      }
    }
    default: return error(-32601, 'Method not found');
  }
}
