import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const sha = value => createHash('sha256').update(value).digest('hex');
const BASE = 'a'.repeat(40);
const CHAT = 'chatgpt-vault-proposer';

// Hand-made export entry (for adversarial cases that vault_propose_note would already refuse).
export async function rawExport(dir, items) {
  await mkdir(dir, {recursive: true, mode: 0o700});
  let proposals = [], offset = 0;
  try { proposals = JSON.parse(await readFile(join(dir, 'export-manifest.json'), 'utf8')).proposals; offset = proposals.length; } catch { /* first export */ }
  for (const [i, it] of items.entries()) {
    const id = `00000000-0000-4000-8000-${String(offset + i + 1).padStart(12, '0')}`, raw = Buffer.from(it.content);
    const target = it.target_path ?? `01_Inbox/AI_Proposals/rpt-fictif-20261130-abcdef${String(offset + i).padStart(2, '0')}.md`, file = `${id}--${target.split('/').at(-1)}`;
    await writeFile(join(dir, file), raw, {mode: 0o600});
    proposals.push({seq: offset + i + 1, proposal_id: id, author_agent: it.agent ?? CHAT, target_path: target, base_commit_sha: BASE, bytes: raw.length, sha256: sha(raw), exported_file: file});
  }
  await writeFile(join(dir, 'export-manifest.json'), JSON.stringify({count: proposals.length, proposals}), {mode: 0o600});
  return proposals.slice(offset).map(p => p.proposal_id);
}
