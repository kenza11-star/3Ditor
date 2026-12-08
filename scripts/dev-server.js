// Local dev/test server: serves dist/ plus the same API routes Vercel runs.
// MESHEDITOR_ALLOW_MEMORY_STORE=1 PORT=3000 node scripts/dev-server.js
process.env.MESHEDITOR_ALLOW_MEMORY_STORE = process.env.MESHEDITOR_ALLOW_MEMORY_STORE || '1';
const http = require('http'); const fs = require('fs'); const path = require('path');
const { route } = require('../lib/dev-router');
const dist = path.resolve(__dirname, '../dist');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
http.createServer(async (req, res) => {
  try { if ((await route(req, res)) !== false) return; } catch (e) { res.statusCode = 500; return res.end(String(e)); }
  const u = new URL(req.url, 'http://x');
  let f = path.join(dist, u.pathname === '/' ? 'index.html' : u.pathname);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(dist, 'index.html');
  res.setHeader('Content-Type', mime[path.extname(f)] || 'application/octet-stream'); fs.createReadStream(f).pipe(res);
}).listen(Number(process.env.PORT || 3000), () => console.log('dev server on', process.env.PORT || 3000));
