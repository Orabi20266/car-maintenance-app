const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { initDatabase } = require('./src/db');
const { handleApiRequest } = require('./src/router');
const { runDueRemindersBatch } = require('./src/reminderService');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function createAppServer({
  dbPath = path.join(__dirname, 'data', 'maintenance.db'),
  seed = true,
  publicDir = path.join(__dirname, 'public'),
  todayStr,
  fetchImpl,
} = {}) {
  const db = initDatabase(dbPath, { seed });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      return handleApiRequest(req, res, db, { todayStr, fetchImpl });
    }

    let reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(publicDir, safePath);

    if (!fullPath.startsWith(publicDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(fullPath, (err, content) => {
      if (err) {
        if (err.code === 'ENOENT') {
          fs.readFile(path.join(publicDir, 'index.html'), (idxErr, idxContent) => {
            if (idxErr) {
              res.writeHead(404);
              res.end('Not Found');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(idxContent);
          });
          return;
        }
        res.writeHead(500);
        res.end('Server Error');
        return;
      }

      const ext = path.extname(fullPath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      });
      res.end(content);
    });
  });

  return { server, db };
}

if (require.main === module) {
  const PORT = Number.parseInt(process.env.PORT || '3100', 10);
  const HOST = process.env.HOST || '0.0.0.0';
  const { server, db } = createAppServer();

  server.listen(PORT, HOST, () => {
    console.log(`Car Maintenance App running locally at http://127.0.0.1:${PORT}`);
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
      for (const addr of iface || []) {
        if (addr.family === 'IPv4' && !addr.internal) {
          console.log(`Mobile / LAN URL: http://${addr.address}:${PORT}`);
        }
      }
    }

    // Run automatic 7-day reminder check shortly after boot and every 1 hour
    setTimeout(() => {
      runDueRemindersBatch(db, { triggerType: 'auto' }).catch((err) => {
        console.error('Auto reminder check failed:', err);
      });
    }, 1500);

    const intervalMs = 60 * 60 * 1000;
    const timer = setInterval(() => {
      runDueRemindersBatch(db, { triggerType: 'auto' }).catch((err) => {
        console.error('Scheduled auto reminder check failed:', err);
      });
    }, intervalMs);
    timer.unref();
  });
}

module.exports = { createAppServer };
