// Single registry of agent identities known to NOMADE (AUD-13).
// `profile`: 'home' = served by NOMADE V1.0 (Home); 'legacy' = historical Hub,
// sandbox and approved-vault profiles kept in the private repository only (D13).
// Identity strings are part of existing OAuth grants and consents: they are listed
// here, never renamed in place (renaming needs a consent migration).
const entry = (label, role, profile) => Object.freeze({label, role, profile});

export const AGENT_IDENTITIES = Object.freeze({
  'nomade-chatgpt-reader': entry('ChatGPT', 'Lecture de la mémoire NOMADE', 'home'),
  'nomade-claude-reader': entry('Claude', 'Lecture de la mémoire NOMADE', 'home'),
  'nomade-antigravity-reader': entry('Antigravity', 'Lecture de la mémoire NOMADE', 'home'),
  'nomade-chatgpt-proposer': entry('ChatGPT', 'Dépôt de rapports dans NOMADE', 'home'),
  'nomade-claude-proposer': entry('Claude', 'Dépôt de rapports dans NOMADE', 'home'),
  'nomade-antigravity-proposer': entry('Antigravity', 'Dépôt de rapports dans NOMADE', 'home'),
  // Historical names of existing installations (config.identities = "legacy").
  'home-preview-chatgpt-reader': entry('ChatGPT', 'Lecture de NOMADE Home', 'home'),
  'home-preview-claude-reader': entry('Claude', 'Lecture de NOMADE Home', 'home'),
  'home-preview-antigravity-reader': entry('Antigravity', 'Lecture de NOMADE Home', 'home'),
  'home-preview-chatgpt-proposer': entry('ChatGPT', 'Dépôt de rapports dans NOMADE Home', 'home'),
  'home-preview-claude-proposer': entry('Claude', 'Dépôt de rapports dans NOMADE Home', 'home'),
  'home-preview-antigravity-proposer': entry('Antigravity', 'Dépôt de rapports dans NOMADE Home', 'home'),
  'chatgpt-vault-reader': entry('ChatGPT', 'Lecture des notes approuvées', 'legacy'),
  'antigravity-vault-reader': entry('Antigravity', 'Lecture des notes approuvées', 'legacy'),
  'claude-vault-reader': entry('Claude', 'Lecture des notes approuvées', 'legacy'),
  'chatgpt-vault-proposer': entry('ChatGPT', 'Dépôt de brouillons privés', 'legacy'),
  'antigravity-vault-proposer': entry('Antigravity', 'Dépôt de brouillons privés', 'legacy'),
  'chatgpt-hub-agent': entry('ChatGPT', 'Lecture et relais de missions', 'legacy'),
  'antigravity-hub-agent': entry('Antigravity (poste local)', 'Lecture et relais de missions', 'legacy'),
  'antigravity-app-agent': entry('Antigravity (application)', 'Lecture et relais de missions', 'legacy'),
  'antigravity-remote-agent': entry('Antigravity (agents distants)', 'Lecture et relais de missions', 'legacy'),
  'claude-hub-agent': entry('Claude', 'Lecture et relais de missions', 'legacy'),
  'claude-code-agent': entry('Claude Code', 'Lecture et relais de missions', 'legacy')
});

export const SCOPE_LABELS = Object.freeze({
  'openid': 'Identifier le compte',
  'offline_access': 'Renouveler la session',
  'mcp:read': 'Lire les notes approuvées',
  'mcp:propose': 'Déposer des brouillons privés',
  'mcp:handoff': 'Relayer des missions',
  'mcp:write': 'Écrire (bac à sable uniquement)'
});

export const identityLabel = agentId => Object.hasOwn(AGENT_IDENTITIES, agentId) ? AGENT_IDENTITIES[agentId] : null;
