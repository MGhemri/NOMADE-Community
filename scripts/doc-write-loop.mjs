import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {applyDocumentProposals, recordOwnerDecision} from '../src/doc-applier.mjs';
import {buildSnapshotCandidate, gitReference} from '../src/doc-publish.mjs';

// Owner/operator CLI. Never contacts a server, never edits an existing snapshot.
//   apply   --export DIR --policy FILE --vault DIR --state DIR
//   decide  --state DIR --proposal UUID --approve|--reject
//   publish --base DIR --base-pin FILE --vault DIR --state DIR --out DIR --policy FILE --repo GITDIR --commit SHA40   (commit of the reference documentary repo)
const {positionals: [cmd], values: v} = parseArgs({allowPositionals: true, options: {export: {type: 'string'}, policy: {type: 'string'}, vault: {type: 'string'},
  state: {type: 'string'}, proposal: {type: 'string'}, approve: {type: 'boolean'}, reject: {type: 'boolean'}, base: {type: 'string'}, 'base-pin': {type: 'string'},
  out: {type: 'string'}, repo: {type: 'string'}, commit: {type: 'string'}}});
const json = async f => JSON.parse(await readFile(f, 'utf8'));
try {
  let out;
  if (cmd === 'apply') out = await applyDocumentProposals({exportDir: v.export, policy: await json(v.policy), vaultRoot: v.vault, stateDir: v.state});
  else if (cmd === 'decide') out = await recordOwnerDecision({stateDir: v.state, proposalId: v.proposal, approve: Boolean(v.approve) && !v.reject});
  else if (cmd === 'publish') out = await buildSnapshotCandidate({baseDir: v.base, basePin: await json(v['base-pin']), vaultRoot: v.vault, stateDir: v.state, outDir: v.out, policy: await json(v.policy), reference: gitReference({repoDir: v.repo, commit: v.commit})});
  else { console.error('Usage: doc-write-loop.mjs apply|decide|publish (see docs/NOMADE_DOC_WRITE_LOOP.md)'); process.exit(2); }
  console.log(JSON.stringify(out, null, 2));
} catch (e) { console.error('Refused:', e.code ?? '', e.message); process.exit(1); }
