import {readFileSync,readdirSync,statfsSync,statSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import os from 'node:os';

// Native, read-only supervision of the host that runs NOMADE.
//
// - Only Linux pseudo files (/proc, /sys), `os`, `fs.statfs` and `process`. No
//   child process, no shell, no dependency, no network, no root privilege.
// - Consumed ONLY by the owner administration API (admin-api.mjs). It is never
//   imported by an MCP gateway or an OAuth module, so agents cannot reach it.
// - Nothing sensitive leaves this module: no environment variable, no secret,
//   no file path, no IP/MAC address, no hostname, no process list. Free-text
//   values coming from the host (CPU model, board model, OS name) are reduced
//   to short printable strings.
// - A metric that cannot be read is `{available:false,reason}`. It is never
//   replaced by 0 or by an invented value.
// - History is a fixed-size in-memory ring (no disk, no growth). Sampling only
//   runs while the console is being watched and stops after an idle period.

export const SAMPLE_INTERVAL_MS=10_000;
export const HISTORY_CAPACITY=360; // one hour at 10 s
export const IDLE_STOP_MS=120_000;
const MAX_IFACES=16;
const MAX_ZONES=16;

const unavailable=reason=>Object.freeze({available:false,reason});
const clean=(v,n=80)=>String(v??'').replace(/[^\x20-\x7EÀ-ɏ]/g,'').replace(/\s+/g,' ').trim().slice(0,n)||null;
const blank=v=>v===null||v===undefined||(typeof v==='string'&&v.trim()==='');
const num=v=>{if(blank(v))return null;const n=Number(v);return Number.isFinite(n)?n:null;};
const uint=v=>{if(blank(v))return null;const n=Number(v);return Number.isSafeInteger(n)&&n>=0?n:null;};
const pct=(part,whole)=>whole>0?Math.min(100,Math.max(0,Math.round(part/whole*1000)/10)):null;
const round1=n=>Math.round(n*10)/10;

// ---------- Pure parsers (unit tested on /proc and /sys fixtures) ----------

// /proc/stat → cumulative CPU time. Guest time is already counted in user.
export function parseCpuStat(text){
 if(typeof text!=='string')return null;
 const lines=text.split('\n');
 const first=lines.find(l=>/^cpu\s/.test(l));
 if(!first)return null;
 const f=first.trim().split(/\s+/).slice(1,9).map(uint);
 if(f.length<4||f.slice(0,4).some(v=>v===null))return null;
 const [user,nice,system,idle,iowait=0,irq=0,softirq=0,steal=0]=f.map(v=>v??0);
 const total=user+nice+system+idle+iowait+irq+softirq+steal,idleAll=idle+iowait;
 return {busy:total-idleAll,total,cores:lines.filter(l=>/^cpu\d+\s/.test(l)).length||null};
}
// /proc/meminfo (kB) → bytes.
export function parseMeminfo(text){
 if(typeof text!=='string')return null;
 const kb={};
 for(const l of text.split('\n')){const m=/^([A-Za-z_()0-9]+):\s+(\d+)\s*kB/.exec(l);if(m)kb[m[1]]=Number(m[2])*1024;}
 if(!Number.isSafeInteger(kb.MemTotal)||kb.MemTotal<=0)return null;
 const avail=Number.isSafeInteger(kb.MemAvailable)?kb.MemAvailable
  :Number.isSafeInteger(kb.MemFree)?kb.MemFree+(kb.Buffers??0)+(kb.Cached??0)+(kb.SReclaimable??0):null;
 return {total:kb.MemTotal,available:avail===null?null:Math.min(avail,kb.MemTotal),swapTotal:kb.SwapTotal??null,swapFree:kb.SwapFree??null};
}
export function parseLoadavg(text){
 if(typeof text!=='string')return null;
 const v=text.trim().split(/\s+/).slice(0,3).map(num);
 return v.length===3&&v.every(x=>x!==null&&x>=0)?v:null;
}
export function parseUptime(text){
 if(typeof text!=='string')return null;
 const v=num(text.trim().split(/\s+/)[0]);
 return v!==null&&v>=0?Math.floor(v):null;
}
// /proc/net/dev → {iface:{rx,tx}} in bytes (loopback excluded, names validated).
export function parseNetDev(text){
 if(typeof text!=='string')return null;
 const out={};
 for(const l of text.split('\n').slice(2)){
  const m=/^\s*([A-Za-z0-9_.:@-]{1,15}):\s*(.*)$/.exec(l);
  if(!m||m[1]==='lo')continue;
  const f=m[2].trim().split(/\s+/);
  const rx=uint(f[0]),tx=uint(f[8]);
  if(rx!==null&&tx!==null&&Object.keys(out).length<MAX_IFACES)out[m[1]]={rx,tx};
 }
 return out;
}
// Kernel thermal files report millidegrees Celsius.
export function parseTemperature(text){
 if(typeof text!=='string')return null;
 const raw=Number(text.trim());
 if(!Number.isInteger(raw))return null;
 const c=raw/1000;
 return c>=-40&&c<=150?round1(c):null; // outside the plausible range = broken sensor, not a value
}
export function parseOsRelease(text){
 if(typeof text!=='string')return null;
 const m=/^PRETTY_NAME=(.*)$/m.exec(text);
 return m?clean(m[1].replace(/^["']|["']$/g,'')):null;
}
// /proc/cpuinfo: processor model and (ARM boards) the board model. No serial number is ever read out.
export function parseCpuinfo(text){
 if(typeof text!=='string')return {model:null,board:null,logical:null};
 const pick=re=>{const m=re.exec(text);return m?clean(m[1]):null;};
 return {
  model:pick(/^model name\s*:\s*(.+)$/m)??pick(/^Hardware\s*:\s*(.+)$/m)??pick(/^Processor\s*:\s*(.+)$/m),
  board:pick(/^Model\s*:\s*(.+)$/m),
  logical:(text.match(/^processor\s*:/gm)??[]).length||null
 };
}
export function isContainerCgroup(text){
 return typeof text==='string'&&/(docker|kubepods|containerd|libpod|lxc|crio)/i.test(text);
}
// cgroup limit (v2: memory.max / memory.current, v1: limit_in_bytes / usage_in_bytes). Unlimited = null.
export function parseCgroupMemory({max,current}){
 const lim=typeof max==='string'?max.trim():'';
 const limit=/^\d+$/.test(lim)?Number(lim):null;
 if(limit===null||!Number.isSafeInteger(limit)||limit<=0||limit>=2**50)return null;
 const used=typeof current==='string'&&/^\d+$/.test(current.trim())?Number(current.trim()):null;
 return {limit,used:Number.isSafeInteger(used)?used:null};
}

// ---------- Collector: raw reads, no interpretation across samples ----------

const DEFAULT_STORAGE=Object.freeze([{id:'root',label:'Système de fichiers racine',path:'/'}]);

export function createCollector({root='/',readFile=null,listDir=null,statfs=statfsSync,statDev=p=>statSync(p).dev,osApi=os,proc=process,storage=DEFAULT_STORAGE,clock=Date.now}={}){
 const abs=p=>join(root,p);
 const read=readFile??(p=>{try{return readFileSync(abs(p),'utf8');}catch{return null;}});
 const list=listDir??(p=>{try{return readdirSync(abs(p));}catch{return [];}});
 const exists=p=>{try{return existsSync(abs(p));}catch{return false;}};

 // Static facts are read once.
 let staticInfo=null;
 const info=()=>staticInfo??=(()=>{
  const cpu=parseCpuinfo(read('/proc/cpuinfo'));
  const board=clean((read('/proc/device-tree/model')??read('/sys/firmware/devicetree/base/model')??'').replace(/\0/g,''))??cpu.board;
  const cg=read('/proc/self/cgroup')??read('/proc/1/cgroup');
  const container=exists('/.dockerenv')||exists('/run/.containerenv')||isContainerCgroup(cg);
  const cores=osApi.availableParallelism?.()??osApi.cpus?.().length??cpu.logical;
  return Object.freeze({
   board,cpuModel:cpu.model??clean(osApi.cpus?.()[0]?.model),cores:uint(cores)||cpu.logical,
   arch:clean(osApi.arch?.(),20),kernel:clean(osApi.release?.(),60),
   osName:parseOsRelease(read('/etc/os-release')??read('/usr/lib/os-release')),
   container,cgroupReadable:cg!==null
  });
 })();

 function readTemperature(){
  const c=[];
  for(const z of list('/sys/class/thermal').filter(n=>/^thermal_zone\d+$/.test(n)).slice(0,MAX_ZONES)){
   const t=parseTemperature(read('/sys/class/thermal/'+z+'/temp'));
   if(t!==null)c.push({celsius:t,label:clean(read('/sys/class/thermal/'+z+'/type'),32)??z});
  }
  if(!c.length)for(const h of list('/sys/class/hwmon').filter(n=>/^hwmon\d+$/.test(n)).slice(0,MAX_ZONES)){
   const t=parseTemperature(read('/sys/class/hwmon/'+h+'/temp1_input'));
   if(t!==null)c.push({celsius:t,label:clean(read('/sys/class/hwmon/'+h+'/name'),32)??h});
  }
  if(!c.length)return null;
  // Prefer a CPU/SoC sensor, otherwise the hottest one.
  return c.find(x=>/cpu|soc|x86_pkg|k10temp|coretemp/i.test(x.label))??c.reduce((a,b)=>b.celsius>a.celsius?b:a);
 }
 function readCgroup(){
  const v2=parseCgroupMemory({max:read('/sys/fs/cgroup/memory.max'),current:read('/sys/fs/cgroup/memory.current')});
  return v2??parseCgroupMemory({max:read('/sys/fs/cgroup/memory/memory.limit_in_bytes'),current:read('/sys/fs/cgroup/memory/memory.usage_in_bytes')});
 }
 function readStorage(){
  const seen=new Set(),out=[];
  for(const s of storage){
   try{
    const dev=statDev(s.path),st=statfs(s.path);
    const bsize=Number(st.bsize),blocks=Number(st.blocks),bfree=Number(st.bfree),bavail=Number(st.bavail);
    if(![bsize,blocks,bfree,bavail].every(Number.isFinite)||blocks<=0||seen.has(dev))continue;
    seen.add(dev);
    const total=blocks*bsize,used=(blocks-bfree)*bsize,free=bavail*bsize;
    out.push({id:s.id,label:s.label,total,used,free,percent:pct(used,used+free)});
   }catch{/* this volume is simply not reported */}
  }
  return out;
 }
 function readFreq(){
  const khz=uint((read('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq')??'').trim());
  return khz?Math.round(khz/1000):null;
 }

 return Object.freeze({
  info,
  sample(){
   const mem=parseMeminfo(read('/proc/meminfo'));
   const cpu=parseCpuStat(read('/proc/stat'));
   const ifaces=parseNetDev(read('/proc/net/dev'));
   const mu=proc.memoryUsage?.(),cu=proc.cpuUsage?.();
   return {
    at:clock(),cpu,load:parseLoadavg(read('/proc/loadavg')),
    uptime:parseUptime(read('/proc/uptime'))??(osApi.uptime?Math.floor(osApi.uptime()):null),
    mem,cgroup:readCgroup(),temp:readTemperature(),freqMhz:readFreq(),ifaces,storage:readStorage(),
    proc:{rss:mu?.rss??null,heapUsed:mu?.heapUsed??null,cpuMicros:cu?cu.user+cu.system:null,uptime:Math.floor(proc.uptime?.()??0)}
   };
  }
 });
}

// ---------- Sampler: bounded history, demand-driven timer ----------

const COLUMNS=['cpu','mem','swap','temp','rx','tx'];
const sleepDefault=ms=>new Promise(r=>setTimeout(r,ms));

export function createSystemSampler({collector,intervalMs=SAMPLE_INTERVAL_MS,capacity=HISTORY_CAPACITY,idleMs=IDLE_STOP_MS,clock=Date.now,sleep=sleepDefault,setTimer=setInterval,clearTimer=clearInterval}={}){
 if(typeof collector?.sample!=='function')throw Error('Collector required');
 const history=[]; // fixed-size, oldest dropped
 let prev=null,last=null,timer=null,lastDemand=0,inflight=null,derived=null;

 function derive(raw){
  const dt=prev?(raw.at-prev.at)/1000:null,d={cpu:null,rx:null,tx:null,procCpu:null};
  if(prev&&dt>0){
   if(raw.cpu&&prev.cpu){const dTotal=raw.cpu.total-prev.cpu.total,dBusy=raw.cpu.busy-prev.cpu.busy;if(dTotal>0&&dBusy>=0)d.cpu=pct(dBusy,dTotal);}
   if(raw.ifaces&&prev.ifaces){
    let rx=0,tx=0,n=0;
    for(const [k,v] of Object.entries(raw.ifaces)){const p=prev.ifaces[k];if(p&&v.rx>=p.rx&&v.tx>=p.tx){rx+=v.rx-p.rx;tx+=v.tx-p.tx;n++;}}
    if(n>0){d.rx=Math.round(rx/dt);d.tx=Math.round(tx/dt);}
   }
   if(raw.proc.cpuMicros!==null&&prev.proc.cpuMicros!==null&&raw.proc.cpuMicros>=prev.proc.cpuMicros){
    const cores=Math.max(1,collector.info().cores??1);
    d.procCpu=Math.min(100,round1((raw.proc.cpuMicros-prev.proc.cpuMicros)/1e6/dt/cores*100));
   }
  }
  return d;
 }
 function tick(){
  const raw=collector.sample(),d=derive(raw);
  const m=raw.mem;
  history.push({t:raw.at,cpu:d.cpu,
   mem:m&&m.available!==null?pct(m.total-m.available,m.total):null,
   swap:m&&m.swapTotal>0&&m.swapFree!==null?pct(m.swapTotal-m.swapFree,m.swapTotal):null,
   temp:raw.temp?.celsius??null,rx:d.rx,tx:d.tx});
  if(history.length>capacity)history.splice(0,history.length-capacity);
  prev=raw;last=raw;derived=d;
 }
 function start(){
  if(timer)return;
  timer=setTimer(()=>{
   if(clock()-lastDemand>idleMs){stop();return;}
   try{tick();}catch{/* a failed sample is a gap, not an error */}
  },intervalMs);
  timer?.unref?.();
 }
 function stop(){if(timer){clearTimer(timer);timer=null;}}

 async function refresh(){
  lastDemand=clock();
  if(inflight)return inflight;
  inflight=(async()=>{
   try{
    if(!last){tick();await sleep(250);tick();} // two samples are needed for any rate
    else if(clock()-last.at>=intervalMs/2)tick();
    start();
   }finally{inflight=null;}
  })();
  return inflight;
 }

 function snapshot(extra={}){
  const info=collector.info(),raw=last,d=derived;
  const memory=(()=>{
   const m=raw.mem;
   if(!m||m.available===null)return unavailable('proc_unavailable');
   const used=m.total-m.available;
   return {available:true,total_bytes:m.total,used_bytes:used,available_bytes:m.available,percent:pct(used,m.total),
    container_limit:raw.cgroup?{limit_bytes:raw.cgroup.limit,used_bytes:raw.cgroup.used,percent:raw.cgroup.used===null?null:pct(raw.cgroup.used,raw.cgroup.limit)}:null};
  })();
  const swap=(()=>{
   const m=raw.mem;
   if(!m||m.swapTotal===null||m.swapFree===null)return unavailable('proc_unavailable');
   if(m.swapTotal===0)return unavailable('no_swap_configured');
   const used=m.swapTotal-m.swapFree;
   return {available:true,total_bytes:m.swapTotal,used_bytes:used,percent:pct(used,m.swapTotal)};
  })();
  const cpu=(()=>{
   if(!raw.cpu)return unavailable('proc_unavailable');
   if(d?.cpu==null)return unavailable('measuring');
   return {available:true,usage_percent:d.cpu,cores:info.cores,load:raw.load,frequency_mhz:raw.freqMhz};
  })();
  const temperature=raw.temp
   ?{available:true,celsius:raw.temp.celsius,sensor:raw.temp.label}
   :unavailable(info.container?'not_exposed_in_container':'no_sensor');
  const network=(()=>{
   if(!raw.ifaces)return unavailable('proc_unavailable');
   const names=Object.keys(raw.ifaces).sort();
   if(!names.length)return unavailable('no_interface');
   return {available:true,rx_bytes_per_s:d?.rx??null,tx_bytes_per_s:d?.tx??null,
    rx_total_bytes:names.reduce((s,k)=>s+raw.ifaces[k].rx,0),tx_total_bytes:names.reduce((s,k)=>s+raw.ifaces[k].tx,0),
    interfaces:names.map(k=>({name:k,rx_total_bytes:raw.ifaces[k].rx,tx_total_bytes:raw.ifaces[k].tx}))};
  })();
  const cols=Object.fromEntries(COLUMNS.map(c=>[c,history.map(h=>h[c])]));
  return {
   available:true,collected_at:new Date(raw.at).toISOString(),interval_seconds:Math.round(intervalMs/1000),
   cpu,memory,swap,
   storage:raw.storage.length?{available:true,volumes:raw.storage}:unavailable('statfs_unavailable'),
   temperature,network,
   uptime:raw.uptime===null?unavailable('proc_unavailable'):{available:true,system_seconds:raw.uptime,process_seconds:raw.proc.uptime},
   hardware:{
    board:info.board?{available:true,value:info.board}:unavailable('not_reported'),
    cpu_model:info.cpuModel?{available:true,value:info.cpuModel}:unavailable('not_reported'),
    cores:info.cores?{available:true,value:info.cores}:unavailable('not_reported'),
    architecture:info.arch,memory_total_bytes:raw.mem?.total??null,
    environment:info.container?'container':'host'
   },
   process:{rss_bytes:raw.proc.rss,heap_used_bytes:raw.proc.heapUsed,cpu_percent:d?.procCpu??null},
   software:{os:info.osName,kernel:info.kernel,...extra.software},
   services:extra.services??[],
   history:{interval_seconds:Math.round(intervalMs/1000),capacity,points:history.length,t:history.map(h=>h.t),...cols}
  };
 }
 return Object.freeze({refresh,snapshot,stop,_history:()=>history.slice()});
}

// ---------- Monitor: sampler + software versions + service status ----------

export function createSystemMonitor({collector=createCollector(),sampler=null,services=null,versions=null,clock=Date.now,cacheMs=SAMPLE_INTERVAL_MS}={}){
 const s=sampler??createSystemSampler({collector,clock});
 let extra=null,extraAt=0;
 async function read(){
  await s.refresh();
  if(!extra||clock()-extraAt>=cacheMs){
   const [svc,ver]=await Promise.all([
    services?Promise.resolve().then(services).catch(()=>[]):[],
    versions?Promise.resolve().then(versions).catch(()=>({})):{}
   ]);
   extra={services:Array.isArray(svc)?svc:[],software:{node:process.versions.node,v8:process.versions.v8,...ver}};
   extraAt=clock();
  }
  return s.snapshot(extra);
 }
 return Object.freeze({read,stop:s.stop});
}
