// Size of a tool result exactly as the repository's makeServer (src/server.mjs)
// returns it through the MCP SDK: JSON-RPC envelope, content[0].text holding
// the JSON string AND structuredContent holding the same object (wrapped as
// {note: value} when value has a `content` key). Clients may show the model
// one or both representations; budgets count both (conservative).
import {estimateTokens} from './text.mjs';

export const FRAMINGS = Object.freeze(['makeServer', 'text-only']);

export function mcpFrame(value, framing = 'makeServer', id = 1) {
  const result = {content: [{type: 'text', text: JSON.stringify(value)}]};
  if (framing === 'makeServer') result.structuredContent = value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'content') ? {note: value} : value;
  return JSON.stringify({jsonrpc: '2.0', id, result});
}
export const mcpSize = (value, framing = 'makeServer') => estimateTokens(mcpFrame(value, framing, 999999)).tokens;
