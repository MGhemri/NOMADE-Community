import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultAgentMemory, runnerAgentMemoryPolicy} from '../src/home-agent-memory.mjs';
import {validatePolicy} from '../src/doc-applier.mjs';
import {HOME_PROPOSERS} from '../src/home-agent-ids.mjs';

test('dashboard policy applies individual quotas to approved user projects and preserves published reports', () => {
  const chatgpt=HOME_PROPOSERS.chatgpt.agent, claude=HOME_PROPOSERS.claude.agent, antigravity=HOME_PROPOSERS.antigravity.agent;
  const base={schema_version:1,version:'initial',projects:{},agents:{},publication:{projects:[],retain_per_project:10},
    project_creation:{agents:[chatgpt,claude,antigravity],max_per_day:3}};
  const settings=defaultAgentMemory();
  settings.chatgpt={deposit:true,create:true,reports_per_day:2,projects_per_day:1,projects:['actual-project','pending-project']};
  settings.claude.deposit=false;
  settings.antigravity.projects=[];
  const map={projects:[{id:'nomade-guide',kind:'system'},{id:'actual-project'},{id:'historical-project',
    notes:['01_Inbox/AI_Reports/historical-project/Synthese_Rapports_IA.md']},{id:'unselected-project'}]};
  const policy=validatePolicy(runnerAgentMemoryPolicy(base,settings,map));
  assert.deepEqual(policy.agents[chatgpt],{projects:['actual-project'],max_per_day:2,max_bytes_per_day:65536});
  assert.equal(Object.hasOwn(policy.agents,claude),false);
  assert.deepEqual(policy.agents[antigravity].projects,[]);
  assert.deepEqual(policy.project_creation.limits,{[chatgpt]:1});
  assert.deepEqual(policy.publication.projects,['actual-project','historical-project']);
});
