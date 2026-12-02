import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
const installer=join(import.meta.dirname,'..','install.sh');
const updater=join(import.meta.dirname,'..','update.sh');
test('update entry points parse and reject unsupported options',()=>{
 for(const script of [updater,join(import.meta.dirname,'..','get.sh')]){
  const syntax=spawnSync('bash',['-n',script],{encoding:'utf8'});
  assert.equal(syntax.status,0,syntax.stderr||String(syntax.error));
 }
 const invalid=spawnSync('bash',[updater,'--check','--private'],{encoding:'utf8'});
 assert.equal(invalid.status,1);
 assert.match(invalid.stderr,/Usage: sudo bash update\.sh/);
});
test('native installer has valid Bash syntax',()=>{
 const result=spawnSync('bash',['-n',installer],{encoding:'utf8'});
 assert.equal(result.status,0,result.error?.message||result.stderr);
});
test('native installer rejects unexpected arguments before doing any work',()=>{
 const result=spawnSync('bash',[installer,'--unexpected'],{encoding:'utf8'});
 assert.equal(result.status,1,result.stderr);
 assert.match(result.stderr,/Usage: sudo bash install.sh/);
});

test('SSH target is derived from local interfaces and the installing user',async()=>{
 const {clientSshTarget}=await import('../scripts/nomade-setup-link.mjs');
 const interfaces={tailscale0:[{family:'IPv4',internal:false,address:'100.64.1.2'}],eth0:[{family:'IPv4',internal:false,address:'192.0.2.10'}],wlan0:[{family:'IPv4',internal:false,address:'198.51.100.20'}]};
 assert.equal(clientSshTarget({SUDO_USER:'alice',SSH_CONNECTION:'203.0.113.1 12345 198.51.100.20 22'},interfaces),'alice@198.51.100.20');
 assert.equal(clientSshTarget({SUDO_USER:'bob'},interfaces),'bob@192.0.2.10');
 assert.equal(clientSshTarget({SUDO_USER:'root'},interfaces),null);
 assert.equal(clientSshTarget({SUDO_USER:'bad;command'},interfaces),null);
});

test('network readiness tolerates delayed DNS and HTTPS approval without repeating authorization',()=>{
 const helpers=readFileSync(installer,'utf8').split('# BEGIN NETWORK READINESS HELPERS\n')[1].split('# END NETWORK READINESS HELPERS')[0].replace('/usr/bin/node','"$NOMADE_TEST_NODE"');
 const mock=`
 set -euo pipefail
 state="$1"
 timeout() { cat "$state"; }
 sleep() { printf '%s' '{"BackendState":"Running","Self":{"DNSName":"nomade.example.ts.net."},"CurrentTailnet":{"MagicDNSEnabled":true},"CertDomains":["nomade.example.ts.net"]}' > "$state"; }
 `+helpers+`
 printf '%s' '{"BackendState":"Running","Self":{"DNSName":"nomade.example.ts.net."},"CurrentTailnet":{"MagicDNSEnabled":false},"CertDomains":[]}' > "$state"
 tailnet_state running
 if tailnet_state host; then exit 20; fi
 if tailnet_state certificate; then exit 21; fi
 test "$(wait_tailnet certificate 3)" = nomade.example.ts.net
 printf '%s' '{"BackendState":"NeedsLogin","Self":{"DNSName":"nomade.example.ts.net."},"CertDomains":["nomade.example.ts.net"]}' > "$state"
 if tailnet_state running; then exit 22; fi
 if tailnet_state certificate; then exit 23; fi
 printf '%s' '{"BackendState":"Running","Self":{"DNSName":"nomade.example.ts.net."},"CurrentTailnet":{"MagicDNSEnabled":true},"CertDomains":["another.example.ts.net"]}' > "$state"
 if tailnet_state certificate; then exit 24; fi
 `;
 const result=spawnSync('bash',['-c','d=$(mktemp -d); trap \'rm -rf -- "$d"\' EXIT; bash -c "$1" _ "$d/status.json"','_',mock],{encoding:'utf8',env:{...process.env,NOMADE_TEST_NODE:process.execPath}});
 assert.equal(result.status,0,result.error?.message||result.stderr);
});

test('Connect mode refuses APT transactions that change its remote shell transport',()=>{
 const helpers=readFileSync(installer,'utf8').split('# BEGIN PACKAGE SAFETY HELPERS\n')[1].split('# END PACKAGE SAFETY HELPERS')[0];
 const mock=`
 set -euo pipefail
 die(){ echo "$*" >&2; exit 8; }
 apt-get(){
   if [[ "$1" == -s ]]; then printf '%s\\n' "$PLAN"; else printf 'INSTALL\\n'; fi
 }
 `+helpers+`
 rpi_connect=1
 PLAN='Inst rpi-connect-lite [1.0] (2.0)'
 (apt_install git) && exit 20 || test "$?" = 8
 PLAN='Remv rpi-connect [1.0]'
 (apt_install git) && exit 21 || test "$?" = 8
 PLAN='Inst git (2.47)'
 test "$(apt_install git)" = INSTALL
 rpi_connect=0
 PLAN='Inst rpi-connect-lite (2.0)'
 test "$(apt_install git)" = INSTALL
 `;
 const result=spawnSync('bash',['-c',mock],{encoding:'utf8'});
 assert.equal(result.status,0,result.error?.message||result.stderr);
});

test('private browser confirmation does not issue a token on failed access or cancellation',()=>{
 const check=readFileSync(installer,'utf8').split('# BEGIN BROWSER ACCESS CHECK\n')[1].split('# END BROWSER ACCESS CHECK')[0];
 const mock=`set -euo pipefail
 host=nomade.example.ts.net
 rpi_connect=1
 node(){ printf 'TOKEN_ISSUED %s\\n' "$*"; }
 `+check;
 const blocked=spawnSync('bash',['-c',mock],{encoding:'utf8',input:'n\nq\n'});
 assert.equal(blocked.status,0,blocked.stderr);
 assert.match(blocked.stdout,/admin\/acls/);
 assert.doesNotMatch(blocked.stdout,/TOKEN_ISSUED/);
 const allowed=spawnSync('bash',['-c',mock],{encoding:'utf8',input:'n\ny\n'});
 assert.equal(allowed.status,0,allowed.stderr);
 assert.equal(allowed.stdout.match(/TOKEN_ISSUED/g)?.length,1);
 assert.match(allowed.stdout,/TOKEN_ISSUED scripts\/nomade-setup-link.mjs --rpi-connect/);
});

test('installer accepts combined options and keeps the private mode explicit',()=>{
 for(const args of [['--rpi-connect','--private'],['--private'],['--client-handoff','--rpi-connect']]){
  const result=spawnSync('bash',[installer,...args],{encoding:'utf8'});
  assert.equal(result.status,1,args.join(' '));
  assert.doesNotMatch(result.stderr,/Usage:/,args.join(' ')); // arguments accepted
  assert.match(result.stderr,/Run with sudo bash install.sh|An interactive terminal is required/,args.join(' ')); // stopped at the first environment check
 }
 const bad=spawnSync('bash',[installer,'--private','--nope'],{encoding:'utf8'});
 assert.match(bad.stderr,/Usage: sudo bash install.sh \[--client-handoff\] \[--rpi-connect\] \[--private\]/);
 const callback=spawnSync('bash',[installer,'--chatgpt-callback=https://chatgpt.com/connector_platform_oauth_redirect'],{encoding:'utf8'});
 assert.match(callback.stderr,/Run with sudo bash install.sh|An interactive terminal is required/);
 const rejected=spawnSync('bash',[installer,'--chatgpt-callback=https://example.invalid/callback'],{encoding:'utf8'});
 assert.match(rejected.stderr,/exact supported callback/);
});

test('public access is optional, never fatal, and never claims "private" when an exposure may remain',()=>{
 const text=readFileSync(installer,'utf8');
 assert.match(text,/nomade-init\.mjs --config-dir \/etc\/nomade --origin "https:\/\/\$host" --claude --antigravity/);
 const stage=text.split("step 'Public access through Tailscale Funnel (optional)'")[1].split("step 'Owner onboarding")[0];
 assert.match(stage,/node scripts\/nomade-public\.mjs on --config \/etc\/nomade\/config\.json \|\| public_rc=\$\?/);
 // Only the exit codes that mean "nothing public, verified" may say NOMADE stays private.
 const arms=Object.fromEntries([...stage.matchAll(/^\s+(0|4|2|1|\*)\)([\s\S]*?);;/gm)].map(m=>[m[1],m[2]]));
 assert.deepEqual(Object.keys(arms).sort(),['*','0','1','2','4']);
 for(const code of ['2','1']) assert.doesNotMatch(arms[code],/stays private/,code);
 for(const code of ['0','4','*']) assert.doesNotMatch(arms[code],/stays private/,code);
 assert.match(arms['*'],/may still be reachable from the Internet/);
 assert.match(arms['4'],/not yet verified/);
});

test('public browser troubleshooting does not tell the owner to install Tailscale',()=>{
 const check=readFileSync(installer,'utf8').split('# BEGIN BROWSER ACCESS CHECK\n')[1].split('# END BROWSER ACCESS CHECK')[0];
 const mock=`set -euo pipefail
 host=nomade.example.ts.net
 rpi_connect=0
 public_ok=1
 node(){ printf 'TOKEN_ISSUED %s\\n' "$*"; }
 `+check;
 const result=spawnSync('bash',['-c',mock],{encoding:'utf8',input:'n\nq\n'});
 assert.equal(result.status,0,result.stderr);
 assert.match(result.stdout,/nomade-public\.mjs status/);
 assert.doesNotMatch(result.stdout,/admin\/acls|TOKEN_ISSUED/);
 const ready=spawnSync('bash',['-c',mock],{encoding:'utf8',input:'y\n'});
 assert.equal(ready.status,0,ready.stderr);
 assert.match(ready.stdout,/TOKEN_ISSUED scripts\/nomade-setup-link.mjs --funnel/);
});
