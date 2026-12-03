import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseCpuStat,parseMeminfo,parseLoadavg,parseUptime,parseNetDev,parseTemperature,parseOsRelease,parseCpuinfo,parseCgroupMemory,isContainerCgroup,createCollector,createSystemSampler,createSystemMonitor,HISTORY_CAPACITY} from '../src/system-metrics.mjs';
import {makeAdminApi} from '../src/admin-api.mjs';

const STAT1='cpu  1000 0 500 8000 500 0 0 0 0 0\ncpu0 500 0 250 4000 250 0 0 0 0 0\ncpu1 500 0 250 4000 250 0 0 0 0 0\nintr 1\n';
const STAT2='cpu  1300 0 700 8500 500 0 0 0 0 0\ncpu0 650 0 350 4250 250 0 0 0 0 0\ncpu1 650 0 350 4250 250 0 0 0 0 0\n';
const MEM='MemTotal:        4000000 kB\nMemFree:          500000 kB\nMemAvailable:    1000000 kB\nBuffers: 1 kB\nSwapTotal:       1000000 kB\nSwapFree:         750000 kB\n';
const NET1='Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: 1000 10 0 0 0 0 0 0 2000 10 0 0 0 0 0 0\n';
const NET2=NET1.replace('1000 10','11000 10').replace('2000 10','7000 10');

function fixture(files){
 const root=mkdtempSync(join(tmpdir(),'nomade-proc-'));
 for(const [p,c] of Object.entries(files)){mkdirSync(join(root,p,'..'),{recursive:true});writeFileSync(join(root,p),c);}
 return root;
}
const pi={'/proc/stat':STAT1,'/proc/meminfo':MEM,'/proc/loadavg':'0.50 0.40 0.30 1/200 999\n','/proc/uptime':'3600.55 100\n','/proc/net/dev':NET1,
 '/proc/cpuinfo':'processor\t: 0\nmodel name\t: ARMv7 Processor rev 3 (v7l)\nprocessor\t: 1\nSerial\t\t: 00000000deadbeef\nModel\t\t: Raspberry Pi 4 Model B Rev 1.4\n',
 '/proc/device-tree/model':'Raspberry Pi 4 Model B Rev 1.4\0','/sys/class/thermal/thermal_zone0/temp':'51234\n','/sys/class/thermal/thermal_zone0/type':'cpu-thermal\n',
 '/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq':'1500000\n','/etc/os-release':'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nSECRET_TOKEN=abc\n'};
const fakeOs=(o={})=>({arch:()=>'arm',release:()=>'6.1.0',availableParallelism:()=>4,cpus:()=>[{model:'x'}],uptime:()=>1,...o});
const stor=()=>({bsize:4096,blocks:1000,bfree:400,bavail:300});

test('parsers read real /proc formats and reject malformed input (never 0)',()=>{
 assert.deepEqual(parseCpuStat(STAT1),{busy:1500,total:10000,cores:2});
 assert.equal(parseCpuStat('garbage'),null);assert.equal(parseCpuStat(null),null);
 assert.deepEqual(parseMeminfo(MEM),{total:4096000000,available:1024000000,swapTotal:1024000000,swapFree:768000000});
 assert.equal(parseMeminfo('MemFree: 1 kB'),null);
 assert.equal(parseMeminfo('MemTotal: 100 kB\nMemFree: 10 kB\nBuffers: 5 kB\nCached: 5 kB\n').available,20*1024);
 assert.deepEqual(parseLoadavg('0.5 1 2 1/2 3'),[0.5,1,2]);assert.equal(parseLoadavg('x'),null);
 assert.equal(parseUptime('3600.55 1'),3600);assert.equal(parseUptime(''),null);
 assert.deepEqual(parseNetDev(NET1),{eth0:{rx:1000,tx:2000}});
 assert.equal(parseTemperature('51234'),51.2);assert.equal(parseTemperature('abc'),null);assert.equal(parseTemperature('-274000'),null);assert.equal(parseTemperature('999000'),null);
 assert.equal(parseOsRelease('PRETTY_NAME="Debian 12"\n'),'Debian 12');
 assert.equal(parseCpuinfo(pi['/proc/cpuinfo']).board,'Raspberry Pi 4 Model B Rev 1.4');
 assert.deepEqual(parseCgroupMemory({max:'536870912',current:'1000'}),{limit:536870912,used:1000});
 assert.equal(parseCgroupMemory({max:'max',current:'1'}),null);assert.equal(parseCgroupMemory({max:'9223372036854771712',current:'1'}),null);
 assert.equal(isContainerCgroup('0::/docker/abc'),true);assert.equal(isContainerCgroup('0::/user.slice'),false);
});

test('Raspberry Pi fixture: every metric is read, sensitive fields are not exposed',async()=>{
 const root=fixture(pi);let t=1_000_000;const files=new Map();
 const c=createCollector({root,osApi:fakeOs(),statfs:stor,statDev:()=>1,storage:[{id:'root',label:'Racine',path:'/secret/internal/path'}],clock:()=>t});
 const s=createSystemSampler({collector:c,sleep:async()=>{writeFileSync(join(root,'proc/stat'),STAT2);writeFileSync(join(root,'proc/net/dev'),NET2);t+=10_000;},clock:()=>t,setTimer:()=>null});
 const y=await createSystemMonitor({collector:c,sampler:s,clock:()=>t}).read();
 assert.equal(y.cpu.usage_percent,50);          // busy +500 of +1000 total
 assert.equal(y.cpu.frequency_mhz,1500);assert.deepEqual(y.cpu.load,[0.5,0.4,0.3]);
 assert.equal(y.memory.percent,75);assert.equal(y.swap.percent,25);
 assert.equal(y.temperature.celsius,51.2);assert.equal(y.temperature.sensor,'cpu-thermal');
 assert.equal(y.network.rx_bytes_per_s,1000);assert.equal(y.network.tx_bytes_per_s,500); // 10000 B / 10 s, 5000 B / 10 s
 assert.equal(y.hardware.board.value,'Raspberry Pi 4 Model B Rev 1.4');
 assert.equal(y.storage.volumes[0].percent,Math.round(600/900*1000)/10);
 assert.equal(y.uptime.system_seconds,3600);assert.equal(y.software.os,'Debian GNU/Linux 12 (bookworm)');
 const txt=JSON.stringify(y);
 assert.doesNotMatch(txt,/deadbeef|Serial|SECRET|abc|\/secret\/internal|\/proc|\/sys|PATH=|HOME=/);
 assert.equal(y.history.points,y.history.t.length);
});

test('missing sources are "Non disponible" with a reason, never 0 or invented',async()=>{
 const root=fixture({});
 const c=createCollector({root,osApi:fakeOs({uptime:()=>undefined}),statfs:()=>{throw Error('x')},statDev:()=>1});
 const y=await createSystemMonitor({collector:c,sampler:createSystemSampler({collector:c,sleep:async()=>{}})}).read();
 for(const k of ['cpu','memory','swap','temperature','network','storage'])assert.equal(y[k].available,false,k);
 assert.equal(y.temperature.reason,'no_sensor');assert.equal(y.memory.reason,'proc_unavailable');
 assert.equal(y.history.cpu.every(v=>v===null),true);assert.equal(y.history.mem.every(v=>v===null),true);
});

test('container: temperature unavailable with its own reason, cgroup limit reported, no swap = unavailable',async()=>{
 const root=fixture({'/.dockerenv':'','/proc/stat':STAT1,'/proc/meminfo':MEM.replace('SwapTotal:       1000000','SwapTotal:       0'),'/proc/net/dev':NET1,'/sys/fs/cgroup/memory.max':'1073741824\n','/sys/fs/cgroup/memory.current':'268435456\n'});
 const c=createCollector({root,osApi:fakeOs(),statfs:stor,statDev:()=>1});
 const y=await createSystemMonitor({collector:c,sampler:createSystemSampler({collector:c,sleep:async()=>{}})}).read();
 assert.equal(y.temperature.reason,'not_exposed_in_container');assert.equal(y.hardware.environment,'container');
 assert.equal(y.swap.reason,'no_swap_configured');
 assert.equal(y.memory.container_limit.percent,25);
});

test('counter reset or interface change gives a gap, not a negative or invented rate',async()=>{
 const root=fixture({'/proc/stat':STAT1,'/proc/meminfo':MEM,'/proc/net/dev':NET2});let t=0;
 const c=createCollector({root,osApi:fakeOs(),statfs:stor,statDev:()=>1,clock:()=>t});
 const s=createSystemSampler({collector:c,sleep:async()=>{writeFileSync(join(root,'proc/net/dev'),NET1);writeFileSync(join(root,'proc/stat'),STAT1);t+=1000;},clock:()=>t,setTimer:()=>null});
 await s.refresh();const y=s.snapshot();
 assert.equal(y.network.rx_bytes_per_s,null);assert.equal(y.cpu.available,false);assert.equal(y.cpu.reason,'measuring');
});

test('history is a fixed-size ring and the timer stops when nobody watches',async()=>{
 const root=fixture({'/proc/stat':STAT1,'/proc/meminfo':MEM});let t=0,fn=null,cleared=0;
 const c=createCollector({root,osApi:fakeOs(),statfs:stor,statDev:()=>1,clock:()=>t});
 const s=createSystemSampler({collector:c,capacity:5,intervalMs:1000,idleMs:5000,sleep:async()=>{t+=1000},clock:()=>t,setTimer:f=>{fn=f;return {unref(){}}},clearTimer:()=>{cleared++}});
 await s.refresh();
 for(let i=0;i<20;i++){t+=1000;if(i<4)fn();}
 assert.equal(s._history().length,5);
 t+=10_000;fn();assert.equal(cleared,1);          // idle: sampling stops
 assert.ok(HISTORY_CAPACITY>=60&&HISTORY_CAPACITY<=720);
});

test('sampling cost stays bounded: repeated reads within the interval do not re-sample',async()=>{
 const root=fixture({'/proc/stat':STAT1,'/proc/meminfo':MEM});let t=0,n=0;
 const c=createCollector({root,osApi:fakeOs(),statfs:stor,statDev:()=>1,clock:()=>t});
 const orig=c.sample;const w={...c,sample(){n++;return orig();}};
 const s=createSystemSampler({collector:w,intervalMs:10000,sleep:async()=>{t+=250},clock:()=>t,setTimer:()=>null});
 await s.refresh();const base=n;
 for(let i=0;i<10;i++)await s.refresh();
 assert.equal(n,base);
});

test('admin API: system() works through makeAdminApi and a failing monitor yields unavailable',async()=>{
 const pool={async query(sql){if(sql.includes('VERSION'))return [{v:'10.11.6-MariaDB'}];return [];}};
 const api=makeAdminApi({pool,reader:null,system:{read:async()=>({available:true,ok:1})}});
 assert.equal((await api.system()).ok,1);
 const bad=makeAdminApi({pool,system:{read:async()=>{throw Error('boom /proc/secret')}}});
 const r=await bad.system();assert.equal(r.available,false);assert.doesNotMatch(JSON.stringify(r),/boom|secret/);
 const real=await makeAdminApi({pool,reader:null}).system();
 assert.equal(real.available,true);
 assert.equal(real.software.database,'10.11.6-MariaDB');
 assert.equal(real.services.find(s=>s.id==='database').status,'ok');
 assert.equal(real.services.find(s=>s.id==='vault').status,'not_configured');
 const down=await makeAdminApi({pool:{async query(){throw Error('x')}},reader:null}).system();
 assert.equal(down.services.find(s=>s.id==='database').status,'down');
 assert.doesNotMatch(JSON.stringify(real),/process\.env|token|secret|PATH=/i);
});

test('isolation: only the owner admin API imports the monitor; MCP/OAuth modules never do',()=>{
 const dirs=['src','packages','app.mjs','app-home-connector.mjs','app-home-private.mjs','passenger.cjs','scripts'];
 const walk=p=>{try{return readdirSync(p,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(join(p,e.name)):[join(p,e.name)]);}catch{return [p];}};
 const users=dirs.flatMap(walk).filter(f=>/\.(mjs|cjs|js)$/.test(f)&&f!=='src/system-metrics.mjs').filter(f=>{try{return /system-metrics/.test(readFileSync(f,'utf8'));}catch{return false;}});
 assert.deepEqual(users.map(path=>path.replaceAll('\\','/')),['src/admin-api.mjs']);
 const src=readFileSync('src/system-metrics.mjs','utf8');
 assert.doesNotMatch(src,/child_process|node:http|node:https|node:net|fetch\(|process\.env|execSync|spawn/);
});

test('UI: System view uses the same-origin system API without inline styles or direct requests',()=>{
 const js=readFileSync('ui/app.js','utf8');
 const system=js.slice(js.indexOf('V.system='),js.indexOf('\n};',js.indexOf('V.system='))+3);
 assert.doesNotMatch(js,/\sstyle=["'`]/);
 assert.match(system,/api\("system"\)/);
 assert.doesNotMatch(system,/\bfetch\(/);
});
