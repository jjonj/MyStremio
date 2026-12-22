const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { promisify } = require('util');
const pipe = promisify(pipeline);
const jobs = new Map();
const cancels = new Map(); // Job id -> function that stops the running transfer.
const videoExt = /\.(mkv|mp4|avi|mov|webm|m4v|ts|mpg|mpeg|wmv|flv|m2ts|ogv)$/i;
function json(res, status, data) {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}
async function body(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 65536) throw new Error('Request too large');
  }
  return JSON.parse(text || '{}');
}
function getResponse(raw, redirects = 0) {
  return new Promise((resolve, reject) => {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return reject(new Error('Only HTTP(S) file URLs are supported'));
    const request = (url.protocol === 'https:' ? https : http).get(url, {headers:{'Accept-Encoding':'identity'}}, response => {
      if ([301,302,303,307,308].includes(response.statusCode) && response.headers.location && redirects < 5) {
        response.resume();
        return resolve(getResponse(new URL(response.headers.location, url).href, redirects + 1));
      }
      if (response.statusCode !== 200) { response.destroy(); return reject(new Error('Source returned HTTP ' + response.statusCode)); }
      const type = String(response.headers['content-type'] || '').split(';')[0].toLowerCase();
      if (type.startsWith('text/') || /json|xml|mpegurl|dash\+/.test(type)) { response.destroy(); return reject(new Error('Source is not a direct video file')); }
      resolve(response);
    });
    request.setTimeout(120000, () => request.destroy(new Error('Source timed out')));
    request.on('error', reject);
  });
}
async function startDownload(job, url, target) {
  const temp = target + '.' + job.id + '.part';
  let response, cancelled = false;
  cancels.set(job.id, () => {
    cancelled = true;
    if (response) response.destroy(new Error('Cancelled'));
  });
  try {
    response = await getResponse(url);
    if (cancelled) throw new Error('Cancelled');
    job.total = Number(response.headers['content-length']) || null;
    const output = fs.createWriteStream(temp, {flags:'wx'});
    response.on('data', b => { job.received += b.length; });
    await pipe(response, output);
    if (!job.received || (job.total !== null && job.received !== job.total)) throw new Error('Incomplete download');
    // Atomic publication without replacing any existing file.
    try { await fsp.link(temp, target); } catch (error) {
      if (!['EPERM','ENOTSUP','EOPNOTSUPP','EXDEV','EINVAL','ENOSYS'].includes(error.code)) throw error;
      await fsp.copyFile(temp, target, fs.constants.COPYFILE_EXCL);
    }
    await fsp.unlink(temp).catch(() => {});
    job.state = 'complete';
  } catch (error) {
    if (response) response.destroy();
    await fsp.unlink(temp).catch(() => {});
    job.state = cancelled ? 'cancelled' : 'failed';
    if (!cancelled) job.error = error.message;
  } finally {
    cancels.delete(job.id);
  }
}
async function handle(req, res, port) {
  const expected = '127.0.0.1:' + port;
  if (req.headers.host !== expected || req.headers.origin !== 'http://' + expected ||
      req.method !== 'POST' || !String(req.headers['content-type']).startsWith('application/json')) {
    return json(res, 403, {error:'Local MyStremio requests only'});
  }
  try {
    const data = await body(req);
    const action = req.url.split('?')[0].split('/').pop();
    if (action === 'browse') {
      if (data.directory === '') {
        const roots = process.platform === 'win32' ? await Promise.all(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async c => {
          const p = c + ':\\';
          try { if ((await fsp.stat(p)).isDirectory()) return p; } catch {}
          return null;
        })) : ['/'];
        return json(res, 200, {directory:'', parent:null, folders:roots.filter(Boolean).map(p => ({name:p,path:p}))});
      }
      const directory = path.resolve(data.directory || path.join(os.homedir(), 'Downloads'));
      const entries = await fsp.readdir(directory, {withFileTypes:true});
      const parent = path.dirname(directory);
      return json(res, 200, {directory, parent:parent === directory ? '' : parent, folders:entries.filter(e => e.isDirectory()).map(e => ({name:e.name,path:path.join(directory,e.name)})).sort((a,b) => a.name.localeCompare(b.name))});
    }
    if (action === 'start') {
      if (typeof data.directory !== 'string' || !path.isAbsolute(data.directory) || typeof data.filename !== 'string' || /[<>:"/\\|?*\x00-\x1f]/.test(data.filename) || !videoExt.test(data.filename) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(data.filename)) throw new Error('Select a directory and valid video filename');
      const url = new URL(data.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only direct HTTP(S) video URLs are supported');
      const directory = await fsp.realpath(data.directory);
      if (!(await fsp.stat(directory)).isDirectory()) throw new Error('Not a directory');
      const target = path.join(directory, data.filename);
      if (fs.existsSync(target)) throw new Error('File already exists');
      if ([...jobs.values()].some(j => j.target.toLowerCase() === target.toLowerCase() && j.state === 'downloading')) throw new Error('File is already downloading');
      if ([...jobs.values()].filter(j => j.state === 'downloading').length >= 3) throw new Error('Three downloads already running');
      for (const [id,j] of jobs) if (j.state !== 'downloading' && jobs.size >= 100) jobs.delete(id);
      const job = {id:crypto.randomBytes(16).toString('hex'), target, state:'downloading', received:0, total:null};
      jobs.set(job.id,job);
      startDownload(job,url.href,target);
      return json(res,202,job);
    }
    if (action === 'cancel') {
      const cancel = cancels.get(data.id);
      if (!cancel) return json(res,404,{error:'Download is not running'});
      cancel();
      return json(res,200,{ok:true});
    }
    if (action === 'list') return json(res, 200, {jobs: [...jobs.values()]});
    if (action === 'status') {
      const job = jobs.get(data.id);
      return json(res,job ? 200 : 404,job || {error:'Download not found'});
    }
    return json(res,404,{error:'Unknown action'});
  } catch (error) { return json(res,400,{error:error.message}); }
}
module.exports = {handle};
