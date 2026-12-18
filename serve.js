// Minimal static file server for local play/testing: `node serve.js [port]`
const http = require('http'), fs = require('fs'), path = require('path');
const port = +process.argv[2] || 8080;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const root = __dirname + path.sep;
http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end('Bad request'); }
  if (p === '/') p = '/index.html';
  const f = path.join(__dirname, path.normalize(p));
  // Stay inside this folder and don't serve dotfiles (.git etc).
  if (!f.startsWith(root) || f.slice(root.length).split(path.sep).some(seg => seg.startsWith('.'))) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}).listen(port, () => console.log('OUTBID on http://localhost:' + port));
