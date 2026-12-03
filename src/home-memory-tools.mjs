import {problem} from './operation-journal.mjs';

// The read actor keeps its verified snapshot handle. Proposal calls use the
// independently named author, bound to the same authenticated OAuth grant.
export function composeHomeMemoryTools(reader, proposals, memoryClients) {
  const byClient = new Map(memoryClients.map(item => [item.clientId, item.proposer.agent]));
  const proposalActor = actor => {
    const id = byClient.get(actor?.clientId);
    return id && actor.scopes.includes('propose') ? {
      id, clientId: actor.clientId, grantRef: actor.grantRef, scopes: ['propose']
    } : null;
  };
  return {...reader, toolSpecs: {...reader.toolSpecs, ...proposals.toolSpecs},
    allowedTool(actor, name) {
      if (!Object.hasOwn(proposals.toolSpecs, name)) return reader.allowedTool?.(actor, name) ?? true;
      const bound = proposalActor(actor);
      return Boolean(bound && proposals.allowedTool(bound, name));
    },
    memory: {async call(actor, name, args) {
      if (!Object.hasOwn(proposals.toolSpecs, name)) return reader.memory.call(actor, name, args);
      const bound = proposalActor(actor);
      if (!bound) throw problem(403, 'Proposal permission required');
      return proposals.memory.call(bound, name, args);
    }}};
}
