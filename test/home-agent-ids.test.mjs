// AUD-13: new installations serve generic agent identities; existing installations keep
// their historical ones by configuration; OAuth clients never change.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as ids from '../src/home-agent-ids.mjs';
import {documentaryReader as readerViaProfile} from '../src/home-documentary-profile.mjs';
import {HOME_PROPOSERS as proposersViaProfile} from '../src/home-propose-profile.mjs';
import {PROPOSER_IDENTITIES} from '../src/doc-applier.mjs';

test('default profile is generic, re-exported live by the profile modules', () => {
  assert.equal(ids.documentaryReader, 'nomade-chatgpt-reader');
  assert.equal(readerViaProfile, 'nomade-chatgpt-reader');
  assert.equal(ids.HOME_PROPOSERS.claude.agent, 'nomade-claude-proposer');
  assert.equal(ids.HOME_PROPOSERS.claude.client, 'nomade-home-claude-proposer');
  assert.equal(proposersViaProfile.claude.agent, 'nomade-claude-proposer', 'live binding through home-propose-profile');
});

test('both profiles map to the same OAuth clients for the proposal journal and the applicator', () => {
  for (const who of ['chatgpt', 'claude', 'antigravity']) {
    for (const name of ['generic', 'legacy']) {
      const agent = ids.HOME_IDENTITY_PROFILES[name].proposer[who];
      assert.equal(ids.HOME_PROPOSER_IDENTITIES[agent], ids.HOME_PROPOSER_CLIENTS[who], agent);
      assert.equal(PROPOSER_IDENTITIES[agent], ids.HOME_PROPOSER_CLIENTS[who], agent);
    }
  }
  assert.throws(() => ids.parseIdentityProfile('custom'), /identities/);
  assert.equal(ids.parseIdentityProfile(undefined), 'generic');
});

test('legacy profile keeps the historical names exactly, chosen once per process', () => {
  assert.equal(ids.useHomeIdentityProfile('legacy'), 'legacy');
  assert.equal(ids.documentaryReader, 'home-preview-chatgpt-reader');
  assert.equal(readerViaProfile, 'home-preview-chatgpt-reader', 'live binding through home-documentary-profile');
  assert.equal(ids.HOME_PROPOSER_AGENT, 'home-preview-chatgpt-proposer');
  assert.equal(proposersViaProfile.antigravity.agent, 'home-preview-antigravity-proposer');
  assert.equal(ids.useHomeIdentityProfile('legacy'), 'legacy', 'idempotent');
  assert.throws(() => ids.useHomeIdentityProfile('generic'), /once per process/);
});
