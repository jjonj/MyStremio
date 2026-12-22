const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const serverDownload = require('./server-download');

function parseArgs(argv) {
  const args = { dir: path.join(process.cwd(), 'webui'), port: 11475 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--dir' && value) {
      args.dir = value;
      i += 1;
    } else if (key === '--port' && value) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) args.port = parsed;
      i += 1;
    }
  }
  return args;
}

const { dir, port } = parseArgs(process.argv.slice(2));
const root = path.resolve(dir);

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    case '.wasm':
      return 'application/wasm';
    default:
      return 'application/octet-stream';
  }
}

function safePathFromUrl(rawUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(rawUrl, 'http://127.0.0.1').pathname || '/');
  } catch {
    return null; // A malformed address must not take the whole UI server down.
  }
  const normalized = pathname === '/' ? '/index.html' : pathname;
  const candidate = path.resolve(root, `.${normalized}`);
  if (!candidate.startsWith(root)) return null;
  return candidate;
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType(filePath));
    res.end(data);
  });
}

const cliFolder = path.join(process.env.LOCALAPPDATA || require('os').homedir(), 'MyStremio', 'DownloadCLI');

// The CLI worker exits independently of the shell. Its journal is read-only here.
async function savedQueue() {
  try {
    const jobs = JSON.parse(await fs.promises.readFile(path.join(cliFolder, 'queue.json'), 'utf8'));
    return jobs.map(job => ['queued', 'downloading'].includes(job.state)
      ? {...job, state: 'paused'} : job);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const server = http.createServer((req, res) => {
  if ((req.url || '').startsWith('/api/download-cli/')) {
    const action = req.url.split('/').pop();
    const origin = 'http://127.0.0.1:' + port;
    const reply = (code, obj) => { res.writeHead(code, {'Content-Type':'application/json'}); res.end(JSON.stringify(obj)); };
    if(req.method !== 'POST' || req.headers.host !== '127.0.0.1:'+port || req.headers.origin !== origin || !String(req.headers['content-type']).startsWith('application/json')) {
      reply(403,{error:'Local requests only'}); return;
    }
    if (action === 'configure') {
      let raw = '';
      req.on('data', chunk => {raw += chunk; if(raw.length > 65536) req.destroy();});
      req.on('end', () => {
        try {
          const urls = JSON.parse(raw).torrentio;
          if (!Array.isArray(urls)) throw Error('Expected addon list');
          const filtered = urls.filter(value => {try {const u=new URL(value);return u.protocol==='https:'&&u.hostname.includes('torrentio')&&u.pathname.endsWith('/manifest.json')}catch{return false}});
          if(filtered.length) {
            fs.mkdirSync(cliFolder,{recursive:true});
            fs.writeFileSync(path.join(cliFolder,'config.json'),JSON.stringify({torrentio:filtered},null,2));
          }
          reply(200,{count:filtered.length});
        } catch(e) {reply(400,{error:e.message})}
      });
      return;
    }
    if(action !== 'status' && action !== 'cancel') {reply(404,{error:'Unknown action'});return;}
    const upstream=http.request({host:'127.0.0.1',port:11476,path:'/'+action,method:'POST',headers:{'Content-Type':'application/json'}},r=>{
      res.writeHead(r.statusCode,{'Content-Type':'application/json'});r.pipe(res);
    });
    upstream.on('error', async error => {
      if (res.headersSent) return res.end();
      if (action !== 'status' || error.code !== 'ECONNREFUSED') {
        return reply(503, {error:'CLI queue is unavailable'});
      }
      try { reply(200, {jobs:await savedQueue(), active:0}); }
      catch { reply(500, {error:'Could not read CLI download history'}); }
    });
    req.pipe(upstream);
    return;
  }
  if ((req.url || '').startsWith('/api/server-download/')) {
    serverDownload.handle(req, res, port);
    return;
  }
  const candidate = safePathFromUrl(req.url || '/');
  if (!candidate) {
    res.statusCode = 400;
    res.end('Bad request');
    return;
  }

  fs.stat(candidate, (err, stat) => {
    if (!err && stat.isFile()) {
      sendFile(res, candidate);
      return;
    }
    sendFile(res, path.join(root, 'index.html'));
  });
});

server.listen(port, '127.0.0.1');
