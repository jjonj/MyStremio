// MyStremio command-line downloads. The detached queue worker owns the transfers.
'use strict';
const fs=require('fs'), fsp=fs.promises, path=require('path'), os=require('os'), http=require('http');
const {spawn}=require('child_process'), {pipeline}=require('stream/promises'), {Readable}=require('stream');
const {randomUUID}=require('crypto'), readline=require('readline/promises');
const home=path.join(process.env.LOCALAPPDATA||os.homedir(),'MyStremio','DownloadCLI');
const journal=path.join(home,'queue.json'), port=11476, base='http://127.0.0.1:'+port;
const configPath=path.join(home,'config.json');
const runtime=process.env.MYSTREMIO_RUNTIME || (fs.existsSync(path.join(__dirname,'stremio-runtime.exe'))?__dirname:'D:\\SSDProjects\\Tools\\MyStremioRuntime');
const videoExt=/\.(mkv|mp4|avi|mov|webm|m4v|ts|mpg|mpeg|wmv|m2ts|ogv)$/i;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const readJson=(p,fallback)=>{try{return JSON.parse(fs.readFileSync(p,'utf8'))}catch{return fallback}};
const cleanName=s=>String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/,'').slice(0,150);
const getJSON=async(url,options={})=>{const r=await fetch(url,{...options,signal:options.signal||AbortSignal.timeout(30000)});if(!r.ok)throw Error('HTTP '+r.status);return r.json()};
const config=()=>readJson(configPath,{});
function endpoint(manifest,resource,type,id,extra=''){
 return manifest.replace(/\/manifest\.json(?:\?.*)?$/,'')+'/'+resource+'/'+encodeURIComponent(type)+'/'+encodeURIComponent(id)+extra+'.json';
}
const metadata='https://v3-cinemeta.strem.io/manifest.json';
const norm=s=>String(s||'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
async function search(query){
 const results=await Promise.allSettled([
  ...['movie','series'].map(async type=>{
   const data=await getJSON(endpoint(metadata,'catalog',type,'top','/search='+encodeURIComponent(query)));
   return (data.metas||[]).map(m=>({...m,type}));
  }),
  (async()=>{
   const data=await getJSON('https://v3.sg.media-imdb.com/suggestion/x/'+encodeURIComponent(query)+'.json');
   return (data.d||[]).filter(m=>/^tt\d+$/.test(m.id)&&['movie','short','tvMovie','tvSpecial','tvSeries','tvMiniSeries'].includes(m.qid))
    .map(m=>({id:m.id,name:m.l,type:['tvSeries','tvMiniSeries'].includes(m.qid)?'series':'movie',releaseInfo:m.y?String(m.y):undefined}));
  })()
 ]);
 const entries=[...new Map(results.flatMap(r=>r.status==='fulfilled'?r.value:[]).map(m=>[m.id,m])).values()];
 if(!entries.length&&results.every(r=>r.status==='rejected'))throw Error('Metadata search failed');
 return entries.sort((a,b)=>Number(norm(b.name)===norm(query))-Number(norm(a.name)===norm(query)));
}
async function choose(items,render,question,yes){
 if(!items.length)throw Error('No matches');
 if(items.length===1||yes)return items[0];
 if(!process.stdin.isTTY)throw Error('Ambiguous title. Use --id or --yes.');
 const rl=readline.createInterface({input:process.stdin,output:process.stdout});
 try{
  items.slice(0,20).forEach((v,i)=>console.log((i+1)+'. '+render(v)));
  const answer=await rl.question(question+' [1-'+Math.min(items.length,20)+']: ');
  const index=Number(answer)-1;
  if(!Number.isInteger(index)||index<0||index>=Math.min(items.length,20))throw Error('No selection');
  return items[index];
 }finally{rl.close()}
}
function resolution(stream){
 const text=[stream.name,stream.title,stream.description,stream.behaviorHints?.filename].join(' ');
 const m=text.match(/\b(2160|1080|720|480|360)p\b/i);
 return m?Number(m[1]):/\b4k\b/i.test(text)?2160:null;
}
function selectSource(streams,wanted){
 const rank=s=>{const r=resolution(s);return r===wanted?0:r==null?99999:Math.abs(r-wanted)*2+(r>wanted?1:0)};
 return streams.filter(s=>!s.externalUrl&&!s.ytId&&resolution(s)!==null&&(typeof s.url==='string'&&/^https?:\/\//i.test(s.url)||/^[a-f0-9]{40}$/i.test(s.infoHash||'')&&Number.isInteger(s.fileIdx))).sort((a,b)=>rank(a)-rank(b))[0];
}
async function resolveSource(type,id,wanted){
 const manifests=config().torrentio||[];
 if(!manifests.length)throw Error('No Torrentio configuration. Open MyStremio once or run mystremio configure <manifest URL>.');
 const results=await Promise.allSettled(manifests.map(async m=>(await getJSON(endpoint(m,'stream',type,id))).streams||[]));
 const source=selectSource(results.flatMap(r=>r.status==='fulfilled'?r.value:[]),wanted);
 if(!source)throw Error('No downloadable Torrentio source available');
 const name=source.behaviorHints?.filename||source.title||'';
 const ext=name.match(videoExt)?.[0]||(source.url?new URL(source.url).pathname.match(videoExt)?.[0]:null)||'.mkv';
 return {source,ext,resolution:resolution(source)};
}
async function call(action,data={}){
 const r=await fetch(base+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(5000)});
 const out=await r.json();if(!r.ok)throw Error(out.error||'Queue request failed');return out;
}
async function ensureDaemon(){
 try{await call('status');return}catch{}
 await fsp.mkdir(home,{recursive:true});
 const log=fs.openSync(path.join(home,'worker.log'),'a');
 const child=spawn(process.execPath,[__filename,'_daemon'],{detached:true,windowsHide:true,stdio:['ignore',log,log]});
 child.unref();fs.closeSync(log);
 for(let i=0;i<40;i++){await sleep(250);try{await call('status');return}catch{}}
 throw Error('Queue worker did not start; see '+path.join(home,'worker.log'));
}
function daemon(){
 fs.mkdirSync(home,{recursive:true});
 let jobs=[],active=new Map(),engine=null;
 let ready=false,idleSince=Date.now();
 const persist=()=>{const temp=journal+'.tmp';fs.writeFileSync(temp,JSON.stringify(jobs,null,2));fs.renameSync(temp,journal)};
 const existing=async target=>{try{return (await fsp.stat(target)).size}catch(e){if(e.code==='ENOENT')return 0;throw e}};
 const publish=async(temp,target)=>{
  if(await existing(target)>10*1024*1024){await fsp.unlink(temp);return 'skipped'}
  await fsp.rename(temp,target);
  return 'complete';
 };
 let enginePromise;
 const ensureEngine=async()=>{
  if(enginePromise)return enginePromise;
  enginePromise=(async()=>{
   const enginePort=11477, engineURL='http://127.0.0.1:'+enginePort;
   try{await getJSON(engineURL+'/settings');return engineURL}catch{}
   const engineHome=path.join(home,'Engine');
   await fsp.mkdir(engineHome,{recursive:true});
   engine=spawn(path.join(runtime,'stremio-runtime.exe'),[path.join(runtime,'server.js')],{cwd:runtime,windowsHide:true,stdio:'ignore',env:{...process.env,APP_PATH:engineHome,SETTINGS_PATH:engineHome,MY_STREMIO_DOWNLOAD_PORT:String(enginePort),NO_HTTPS_SERVER:'1',CASTING_DISABLED:'1'}});
   engine.on('error',()=>{});engine.on('exit',()=>{enginePromise=null});
   for(let i=0;i<60;i++){await sleep(500);try{await getJSON(engineURL+'/settings');return engineURL}catch{}}
   throw Error('Standalone streaming engine did not start');
  })();
  try{return await enginePromise}catch(e){enginePromise=null;throw e}
 };
 async function run(job){
  const controller=new AbortController();
  active.set(job.id,controller);
  job.state='downloading';job.received=0;job.total=null;delete job.error;persist();
  let part;
  try{
   await fsp.mkdir(job.directory,{recursive:true});
   // Check all video containers with the standardized basename first.
   const files=await fsp.readdir(job.directory);
   for(const file of files){if(videoExt.test(file)&&path.parse(file).name.toLowerCase()===cleanName(job.name).toLowerCase()&&await existing(path.join(job.directory,file))>10*1024*1024){job.target=path.join(job.directory,file);job.state='skipped';return}}
   const resolved=await resolveSource(job.type,job.videoId,job.resolution);
   if(controller.signal.aborted)throw Error('Cancelled');
   const filename=cleanName(job.name)+resolved.ext;
   job.target=path.join(job.directory,filename);job.actualResolution=resolved.resolution;
   part=job.target+'.'+job.id+'.part';
   await fsp.rm(part,{force:true});
   let url=resolved.source.url;
   if(!url){
    const host=await ensureEngine();
    url=host+'/'+resolved.source.infoHash.toLowerCase()+'/'+resolved.source.fileIdx;
   }
   const response=await fetch(url,{signal:controller.signal,headers:{'Accept-Encoding':'identity'}});
   if(response.status!==200)throw Error('Source HTTP '+response.status);
   const contentType=response.headers.get('content-type')||'';
   if(/text\/|json|xml|mpegurl|dash\+/.test(contentType))throw Error('Not a direct video file');
   job.total=Number(response.headers.get('content-length'))||null;
   const input=Readable.fromWeb(response.body);
   input.on('data',chunk=>job.received+=chunk.length);
   await pipeline(input,fs.createWriteStream(part,{flags:'wx'}),{signal:controller.signal});
   if(!job.received||job.total!==null&&job.received!==job.total)throw Error('Incomplete transfer');
   job.state=await publish(part,job.target);
  }catch(error){
   job.state=controller.signal.aborted?'cancelled':'failed';job.error=error.message;
   if(part)await fsp.rm(part,{force:true}).catch(()=>{});
  }finally{active.delete(job.id);persist();pump()}
 }
 function pump(){while(active.size<2){const next=jobs.find(j=>j.state==='queued');if(!next)break;run(next)}}
 const server=http.createServer(async(req,res)=>{
  const reply=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data))};
  try{
   if(req.method!=='POST'||req.headers.host!=='127.0.0.1:'+port||req.headers.origin) return reply(403,{error:'Local CLI only'});
   let raw='';for await(const b of req){raw+=b;if(raw.length>1048576)throw Error('Request too large')};
   const data=JSON.parse(raw||'{}');
   if(req.url==='/status')return reply(200,{jobs,active:active.size});
   if(req.url==='/queue'){
    const added=[];
    for(const item of data.jobs||[]){
     if(!item.videoId||!['movie','series'].includes(item.type)||!path.isAbsolute(item.directory)||!item.name)throw Error('Invalid queue item');
     const duplicate=jobs.find(j=>['queued','downloading'].includes(j.state)&&j.directory.toLowerCase()===item.directory.toLowerCase()&&j.videoId===item.videoId);
     if(duplicate){added.push(duplicate);continue}
     const job={...item,id:randomUUID(),state:'queued',received:0,total:null,created:new Date().toISOString()};
     jobs.push(job);added.push(job);
    }
    persist();pump();return reply(202,{jobs:added});
   }
   if(req.url==='/cancel'){
    const job=jobs.find(j=>j.id===data.id||j.id.startsWith(data.id||'!'));
    if(!job)throw Error('Job not found');
    if(job.state==='queued'){job.state='cancelled';persist()}
    else if(job.state==='downloading')active.get(job.id)?.abort();
    return reply(200,job);
   }
   return reply(404,{error:'Unknown command'});
  }catch(e){return reply(400,{error:e.message})}
 });
 server.on('error',e=>{if(e.code==='EADDRINUSE')process.exit(0);throw e});
 server.listen(port,'127.0.0.1',()=>{
  jobs=readJson(journal,[]).map(j=>j.state==='downloading'?{...j,state:'queued',received:0}:j);
  ready=true;persist();pump();
 });
 setInterval(()=>{
  if(!ready)return;
  if(active.size){persist();idleSince=Date.now()}
  // The journal keeps the history, so an idle worker and its engine need not linger.
  else if(Date.now()-idleSince>600000){engine?.kill();process.exit(0)}
 },2000);
}
function parseArgs(args){
 const opts={},pos=[];
 for(let i=0;i<args.length;i++){
  const a=args[i];if(!a.startsWith('--')){pos.push(a);continue}
  const key=a.slice(2);if(['yes','progress','json','dry-run'].includes(key)){opts[key]=true;continue}
  if(!['resolution','season','episodes','destination','id','type','year'].includes(key)||!args[i+1]||args[i+1].startsWith('--'))throw Error('Invalid option '+a);
  opts[key]=args[++i];
 }
 return {opts,pos};
}
function printJobs(result,json){
 if(json){console.log(JSON.stringify(result,null,2));return}
 if(!result.jobs.length){console.log('No downloads');return}
 for(const j of result.jobs){
  const pct=j.total?' '+Math.floor(j.received/j.total*100)+'%':j.received?' '+(j.received/1048576).toFixed(1)+' MB':'';
  console.log(j.id.slice(0,8)+' '+j.state.padEnd(12)+pct+' '+j.name+(j.error?' - '+j.error:''));
 }
}
async function main(){
 const args=process.argv.slice(2);
 const {opts,pos}=parseArgs(args[0]==='--help'?['help']:args);
 let command=pos.shift();
 if(command&&!['help','_daemon','configure','search','status','queue','cancel','download'].includes(command)){pos.unshift(command);command='download'}
 if(!command||command==='help'||command==='--help'){
  console.log('mystremio download "Title" [--resolution 720] [--season 1] [--episodes 1,2,3] [--destination B:/Downloads] [--year 2024] [--yes] [--progress] [--dry-run]\nmystremio search "Title" | status [--progress] | queue | cancel <job-id> | configure <Torrentio manifest URL>');
  return;
 }
 if(command==='_daemon'){daemon();return}
 if(command==='configure'){
  const url=new URL(pos[0]);if(url.protocol!=='https:'||!url.hostname.includes('torrentio')||!url.pathname.endsWith('/manifest.json'))throw Error('Supply a Torrentio HTTPS manifest URL');
  await fsp.mkdir(home,{recursive:true});await fsp.writeFile(configPath,JSON.stringify({torrentio:[url.href]},null,2));console.log('Torrentio configuration saved');return;
 }
 if(command==='search'){if(!pos.length)throw Error('Specify title');const results=await search(pos.join(' '));console.log(JSON.stringify(results.map(({id,name,type,releaseInfo})=>({id,name,type,releaseInfo})),null,2));return}
 if(['status','queue','cancel'].includes(command)){
  await ensureDaemon();
  if(command==='cancel'){if(!pos[0])throw Error('Specify job ID');console.log(await call('cancel',{id:pos[0]}));return}
  do{const r=await call('status');printJobs(r,opts.json);if(!opts.progress||!r.jobs.some(j=>['queued','downloading'].includes(j.state)))break;await sleep(2000)}while(true);
  return;
 }
 if(command!=='download')throw Error('Unknown command '+command);
 const wanted=Number(opts.resolution||720);
 if(![360,480,720,1080,2160].includes(wanted))throw Error('Unsupported resolution');
 const title=pos.join(' ');if(!title&&!opts.id)throw Error('Specify title or --id');
 const episodic=opts.season!==undefined||opts.episodes!==undefined;
 if(episodic&&opts.type&&opts.type!=='series')throw Error('--season and --episodes require a TV series');
 const type=episodic?'series':opts.type||null;
 if(type&&!['movie','series'].includes(type))throw Error('Invalid content type');
 let found;
 if(opts.id)found={id:opts.id,type:type||'movie',name:title};
 else {
  const results=(await search(title)).filter(m=>(!type||m.type===type)&&(!opts.year||String(m.releaseInfo||m.year||'').startsWith(opts.year)));
  const exact=results.filter(m=>norm(m.name)===norm(title));
  const candidates=exact.length?exact.sort((a,b)=>(Number(String(b.releaseInfo||b.year||'').match(/^[0-9]{4}/)?.[0])||0)-(Number(String(a.releaseInfo||a.year||'').match(/^[0-9]{4}/)?.[0])||0)):results;
  found=await choose(candidates,m=>m.name+' ('+(m.releaseInfo||m.year||m.type)+') '+m.type,'Select title',opts.yes);
 }
 const meta=(await getJSON(endpoint(metadata,'meta',found.type,found.id))).meta;
 if(!meta)throw Error('No metadata found');
 if(episodic&&(found.type!=='series'||meta.type!=='series'))throw Error('Selected content is not a TV series');
 const directory=path.resolve(opts.destination||'B:/Downloads');
 const prefix=cleanName(meta.name||found.name||found.id);
 const seriesYear=String(found.releaseInfo||meta.releaseInfo||'').match(/^[0-9]{4}/)?.[0];
 const seriesPrefix=prefix+(seriesYear?' ('+seriesYear+')':'');
 let jobs=[];
 if(found.type==='series'){
  let videos=(meta.videos||[]).filter(v=>Number(v.season)>0&&Number(v.episode)>0&&(!v.released||Date.parse(v.released)<=Date.now()));
  let season=opts.season?Number(opts.season):null;
  if(opts.season&&(!Number.isInteger(season)||season<1))throw Error('Invalid season');
  if(!season&&opts.episodes)season=1;
  if(!season&&!opts.yes){
   const seasons=[...new Set(videos.map(v=>v.season))].sort((a,b)=>a-b);
   season=(await choose([{n:null,label:'All seasons'},...seasons.map(n=>({n,label:'Season '+n}))],s=>s.label,'Choose season',false)).n;
  }
  if(season)videos=videos.filter(v=>v.season===season);
  if(opts.episodes){
   const wantedEpisodes=opts.episodes.split(',').map(Number);
   if(wantedEpisodes.some(n=>!Number.isInteger(n)||n<1))throw Error('Invalid episode list');
   videos=videos.filter(v=>wantedEpisodes.includes(v.episode));
   if(wantedEpisodes.some(n=>!videos.some(v=>v.episode===n)))throw Error('One or more episodes were not found');
  }
  jobs=videos.map(v=>({type:'series',videoId:v.id,name:seriesPrefix+' - S'+String(v.season).padStart(2,'0')+'E'+String(v.episode).padStart(2,'0'),directory,resolution:wanted}));
 }else jobs=[{type:'movie',videoId:found.id,name:prefix+((found.releaseInfo||meta.releaseInfo)?' ('+(found.releaseInfo||meta.releaseInfo)+')':''),directory,resolution:wanted}];
 if(!jobs.length)throw Error('No matching episodes');
 if(opts['dry-run']){console.log(JSON.stringify({title:meta.name,year:found.releaseInfo||meta.releaseInfo,type:found.type,id:found.id,jobs},null,2));return}
 if(!(config().torrentio||[]).length)throw Error('No Torrentio configuration. Open MyStremio once or run mystremio configure <manifest URL>.');
 await ensureDaemon();const result=await call('queue',{jobs});printJobs(result,opts.json);
 if(opts.progress){const ids=new Set(result.jobs.map(j=>j.id));do{await sleep(2000);const all=await call('status');const selected={jobs:all.jobs.filter(j=>ids.has(j.id))};printJobs(selected,opts.json);if(!selected.jobs.some(j=>['queued','downloading'].includes(j.state)))break}while(true)}
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
