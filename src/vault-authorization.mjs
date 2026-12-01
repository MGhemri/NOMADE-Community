// Nominative authorization of the vault an installation may write to (AUD-03).
// A real vault is accepted ONLY when the owner's protected runner configuration names
// it: {vaultId, root, anchorCommit}. The root must be that exact real path and the
// vault history must descend from the anchor commit (same repository lineage).
// Nothing is ever written into the vault to mark it. Without an authorization, the
// historical guard applies: fictional fixtures only (`.nomade-fixture`), never both.
import {execFile} from 'node:child_process';
import {realpath, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);
export const FIXTURE_MARKER_NAME = '.nomade-fixture';
const sha40 = /^[a-f0-9]{40}$/, idRe = /^[a-z0-9][a-z0-9-]{7,63}$/;

export function parseVaultAuthorization(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'anchorCommit,root,vaultId'
    || !idRe.test(value.vaultId) || typeof value.root !== 'string' || !value.root.startsWith('/') || !sha40.test(value.anchorCommit)) {
    throw Object.assign(Error('Invalid vault authorization: {vaultId, root (absolute), anchorCommit (40 hex)}'), {code: 'VAULT_AUTHORIZATION_INVALID'});
  }
  return Object.freeze({...value});
}

const refuse = (code, message) => { throw Object.assign(Error(message), {code}); };

export async function assertVaultAllowed({vaultRoot, authorization = null, git = (args, cwd) => run('git', ['-c', 'safe.directory=*', '-C', cwd, ...args])}) {
  const marked = await stat(join(vaultRoot, FIXTURE_MARKER_NAME)).then(s => s.isFile(), () => false);
  const auth = parseVaultAuthorization(authorization);
  if (!auth) {
    if (!marked) refuse('NOT_FIXTURE', 'Refused: the vault is neither a fictional fixture nor nominatively authorized');
    return {kind: 'fixture'};
  }
  if (marked) refuse('VAULT_AMBIGUOUS', 'Refused: an authorized vault must not carry the fixture marker');
  const real = await realpath(vaultRoot).catch(() => null);
  if (real === null || real !== await realpath(auth.root).catch(() => '')) refuse('VAULT_NOT_AUTHORIZED', 'Refused: this vault is not the authorized one');
  try { await git(['merge-base', '--is-ancestor', auth.anchorCommit, 'HEAD'], real); }
  catch { refuse('VAULT_LINEAGE', 'Refused: the vault history does not descend from the authorized anchor'); }
  return {kind: 'authorized', vaultId: auth.vaultId};
}
