/* FreeGBA local static server (no dependencies).
   Serves the workspace and a directory listing for rom/ so the page can
   auto-detect GBA files.  Usage: node server.js  (optional: PORT=5173) */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const BASE_PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bin': 'application/octet-stream',
  '.gba': 'application/octet-stream',
  '.agb': 'application/octet-stream',
  '.sav': 'application/octet-stream'
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, headers || {}));
  res.end(body);
}

function listDirectory(dir, urlPath) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
    });

  const rows = entries.map((entry) => {
    const name = entry.name + (entry.isDirectory() ? '/' : '');
    const href = encodeURIComponent(entry.name) + (entry.isDirectory() ? '/' : '');
    let size = '';
    try {
      if (entry.isFile()) size = fs.statSync(path.join(dir, entry.name)).size + ' bytes';
    } catch (error) { /* ignore */ }
    return '<li><a href="' + href + '">' + escapeHtml(name) + '</a> <span>' + escapeHtml(size) + '</span></li>';
  }).join('\n');

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Index of ' + escapeHtml(urlPath) + '</title>' +
    '<style>body{font:15px/1.6 system-ui,sans-serif;margin:32px;color:#17243c;background:#f5f8fd}' +
    'h1{font-size:18px}li{margin:4px 0}span{color:#7a889e;font-size:12px;margin-left:8px}' +
    'a{color:#1664c4;text-decoration:none}a:hover{text-decoration:underline}</style></head><body>' +
    '<h1>Index of ' + escapeHtml(urlPath) + '</h1><ul>' + rows + '</ul></body></html>';
}

function createServer() {
  return http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      return;
    }

    let pathname;
    let search;
    try {
      const parsed = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(parsed.pathname);
      search = parsed.search;
    } catch (error) {
      send(res, 400, 'Bad Request');
      return;
    }

    const target = path.resolve(ROOT, '.' + pathname);
    const relative = path.relative(ROOT, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      send(res, 403, 'Forbidden');
      return;
    }

    fs.stat(target, (statError, stat) => {
      if (statError) {
        send(res, 404, 'Not Found');
        return;
      }

      if (stat.isDirectory()) {
        if (!pathname.endsWith('/')) {
          res.writeHead(302, { Location: encodeURI(pathname) + '/' + search });
          res.end();
          return;
        }
        // Only directories that exist can be listed; hidden folders are refused.
        if (pathname.split('/').some((part) => part.startsWith('.'))) {
          send(res, 403, 'Forbidden');
          return;
        }
        // Serve index.html when present (query strings such as ?rom=... still work).
        const indexFile = path.join(target, 'index.html');
        if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
          const indexStat = fs.statSync(indexFile);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': indexStat.size,
            'Cache-Control': 'no-store'
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          fs.createReadStream(indexFile).pipe(res);
          return;
        }
        let html;
        try {
          html = listDirectory(target, pathname);
        } catch (error) {
          send(res, 500, 'Cannot list directory');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }

      const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
      const isRom = /\.(gba|agb|sav)$/i.test(target);
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': stat.size,
        'Cache-Control': isRom ? 'no-store' : 'no-cache'
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(target);
      stream.on('error', () => { try { res.destroy(); } catch (error) { /* ignore */ } });
      stream.pipe(res);
    });
  });
}

function listen(port, attemptsLeft) {
  const server = createServer();
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
      listen(port + 1, attemptsLeft - 1);
      return;
    }
    console.error('Failed to start FreeGBA server:', error.message);
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    console.log('FreeGBA is running at http://' + HOST + ':' + port + '/');
    console.log('ROM folder: ' + path.join(ROOT, 'rom'));
    console.log('Press Ctrl+C to stop.');
  });
}

listen(BASE_PORT, 10);
