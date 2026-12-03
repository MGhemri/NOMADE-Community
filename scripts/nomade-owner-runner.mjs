#!/usr/bin/env node
// Owner runner CLI (Linux, meant for a systemd timer). Writes only to a fictional fixture or to the
// vault named by vault_authorization {vaultId, root, anchorCommit} in this protected configuration.
//   nomade-owner-runner.mjs --config FILE [--reload]
// config (JSON, owner-protected): {vault, export_dir, state_dir, releases_dir, runner_dir, policy,
//   authorization: {grants: {db: {host, port, user, password, database}, refresh_state}}   (OAuth grants of the real authority)
//              or  registry (fixtures only, a manual file),
//   base_dir, base_pin: {...}, export_command: ["node","scripts/export-vault-proposals.mjs", ...], writer: "fs"|"obsidian-mcp",
//   service_gid?, reference_repo?, init_git? (dedicated fixture only),
//   home: {profile_file, order_file, refresh_state, signal_unit, wait_seconds?},
//   heartbeat_file? (absolute; read by Home autoPublish.heartbeatFile to announce automatic publication)}
// Exit codes: 0 done (active / prepared / no_change), 3 order issued but the runtime has not proved the served generation (resumed next run), 1 refused.
// Nothing is contacted over the network. A failed cycle exits non-zero after journaling it; the timer simply retries.
import {execFile} from 'node:child_process';
import {lstat, readFile} from 'node:fs/promises';
import {dirname, isAbsolute} from 'node:path';
import {parseArgs} from 'node:util';
import {promisify} from 'node:util';
import {registryAuthorization} from '../src/doc-authorization-status.mjs';
import {openAgentMemoryPolicy, runnerAgentMemoryPolicy} from '../src/home-agent-memory.mjs';
import {PROPOSER_IDENTITIES, fsWriter} from '../src/doc-applier.mjs';
import {durableFromState, homeConsentNow, homeServedActivation, runOwnerCycle, writeHomeActivation, writeRunnerHeartbeat} from '../src/doc-owner-runner.mjs';
import {oauthGrantAuthority} from '../src/doc-grant-authority.mjs';
import mariadb from 'mariadb';
import {loadReferenceInvoke, obsidianMcpWriter} from '../src/doc-writer-obsidian-mcp.mjs';

const run = promisify(execFile);
const {values: v} = parseArgs({options: {config: {type: 'string'}, reload: {type: 'boolean'}}});
try {
  if (!v.config || !isAbsolute(v.config)) throw Error('Absolute --config required');
  const c = JSON.parse(await readFile(v.config, 'utf8'));
  for (const k of ['vault', 'export_dir', 'state_dir', 'releases_dir', 'runner_dir', 'policy', 'base_dir']) if (typeof c[k] !== 'string' || !isAbsolute(c[k])) throw Error(`Absolute path required: ${k}`);
  if (!Array.isArray(c.export_command) || c.export_command.some(x => typeof x !== 'string')) throw Error('export_command must be an argv array');
  const makeWriter = async root => {
    if (c.writer === 'nomade-markdown') {
      const info = await lstat(root);
      if (!c.vault_authorization || !c.authorization?.grants || !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
        throw Error('The bundled Markdown writer requires an explicit, private vault and OAuth authorization');
      }
    }
    if (c.writer !== 'obsidian-mcp') return fsWriter(root);
    const server = process.env.OBSIDIAN_LOCAL_MCP_SERVER;
    return obsidianMcpWriter({invoke: await loadReferenceInvoke(server), root, vaultAuthorization: c.vault_authorization ?? null});
  };
  const gid = Number.isSafeInteger(c.service_gid) ? c.service_gid : null;
  const reload = v.reload ? ({candidateDir, pin}) => writeHomeActivation({profileFile: c.home.profile_file, orderFile: c.home.order_file, candidateDir, pin, gid,
    servedActivation: () => homeServedActivation(c.home.refresh_state),
    signal: c.home.signal_unit ? () => run('systemctl', ['kill', '--signal=SIGUSR2', c.home.signal_unit]) : null}) : undefined;
  const confirm = v.reload ? {served: () => homeServedActivation(c.home.refresh_state), timeoutMs: (c.home.wait_seconds ?? 20) * 1000, intervalMs: 500,
    resend: args => reload(args)} : undefined;
  let pool = null;
  let authorization, durable = null;
  if (c.authorization?.grants) {
    const g = c.authorization.grants;
    pool = mariadb.createPool({host: g.db.host, port: g.db.port ?? 3306, user: g.db.user, password: g.db.password, database: g.db.database, connectionLimit: 1, acquireTimeout: 3000});
    // Durable consent (owner-approved perimeter recorded by Home): judged against the owner's own vault repository.
    durable = await durableFromState({stateFile: g.refresh_state, repoDir: c.vault});
    authorization = oauthGrantAuthority({pool, consentNow: homeConsentNow(g.refresh_state), acceptBase: durable?.acceptBase ?? null});
  } else {
    if (typeof c.registry !== 'string' || !isAbsolute(c.registry)) throw Error('Absolute path required: registry (fixtures only) or authorization.grants');
    authorization = registryAuthorization({file: c.registry, identities: PROPOSER_IDENTITIES});
  }
  const memory = c.agent_memory === true ? openAgentMemoryPolicy(dirname(c.authorization.grants.refresh_state), c.service_uid) : null;
  const out = await runOwnerCycle({
    dirs: {vaultRoot: c.vault, exportDir: c.export_dir, stateDir: c.state_dir, releasesDir: c.releases_dir, runnerDir: c.runner_dir,
      serviceGid: gid ?? undefined, referenceRepo: c.reference_repo, initGit: c.init_git === true},
    policy: JSON.parse(await readFile(c.policy, 'utf8')), base: {dir: c.base_dir, pin: c.base_pin},
    exportStep: () => run(c.export_command[0], c.export_command.slice(1)), makeWriter,
    authorization, reload, confirm, policyForProjects: memory ? async (policy, map) => runnerAgentMemoryPolicy(policy, (await memory.read()).agents, map) : null, conform: durable?.conform, vaultAuthorization: c.vault_authorization ?? null
  }).finally(() => pool?.end());
  // Heartbeat for the consent page: only a completed cycle writes it (a refused cycle never does).
  if (typeof c.heartbeat_file === 'string' && isAbsolute(c.heartbeat_file)) await writeRunnerHeartbeat({file: c.heartbeat_file, status: out.status, gid});
  console.log(JSON.stringify(out));
  if (out.status === 'ordered') process.exitCode = 3;
} catch (e) { console.error('Cycle refused:', e.code ?? '', String(e.message).slice(0, 200), e.cycleStep ? `(step ${e.cycleStep})` : ''); process.exit(1); }
