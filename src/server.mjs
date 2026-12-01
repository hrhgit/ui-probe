import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export async function startStaticServer(rootDir) {
  const root = path.resolve(rootDir);

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname;
      try {
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      if (pathname.endsWith('/')) pathname += 'index.html';
      const rel = pathname.replace(/^\/+/, '');
      let filePath = path.resolve(root, rel);

      if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      let st = await fs.promises.stat(filePath).catch(() => null);
      if (st && st.isDirectory()) {
        filePath = path.join(filePath, 'index.html');
        st = await fs.promises.stat(filePath).catch(() => null);
      }

      if (!st || !st.isFile()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      if (st.size <= 1048576) {
        const data = await fs.promises.readFile(filePath);
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
        });
        res.end(data);
        return;
      }

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
      });
      const stream = fs.createReadStream(filePath);
      stream.on('error', (err) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(err.message);
      });
      stream.pipe(res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(err.message);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function waitForHttpReady(url, timeoutMs, proc) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Start command exited early with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(Math.min(3000, Math.max(500, deadline - Date.now()))),
      });
      if (res.status < 500) return;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

export async function startCommandServer(startCfg, cwd) {
  const command = typeof startCfg === 'string' ? startCfg : startCfg.command;
  const readyUrl = typeof startCfg === 'string' ? null : startCfg.url;
  const timeoutMs = (typeof startCfg === 'object' && startCfg.timeoutMs) || 30000;

  if (!command) throw new Error('start config missing command');

  const child = spawn(command, {
    cwd,
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf = (stdoutBuf + chunk.toString()).slice(-2000);
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf = (stderrBuf + chunk.toString()).slice(-4000);
  });

  const childExited = () => child.exitCode !== null || child.signalCode !== null;

  // Always signal the whole process group: the shell wrapper may have exited while
  // background/grandchild processes it spawned are still alive in the group.
  const killGroup = (signal) => {
    try {
      if (process.platform !== 'win32') {
        process.kill(-child.pid, signal);
      } else if (!childExited()) {
        child.kill(signal);
      }
    } catch {
      // ESRCH: group already gone
    }
  };

  const groupAlive = () => {
    if (process.platform === 'win32') return !childExited();
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // Let already-written output drain into stdoutBuf/stderrBuf (pipes close on their own once every
  // process in the group is gone), then force-close any pipe a straggler still holds.
  const releasePipes = async () => {
    const streams = [child.stdout, child.stderr].filter((st) => st && !st.destroyed && !st.readableEnded);
    if (streams.length) {
      await Promise.race([
        Promise.all(streams.map((st) => new Promise((r) => st.once('close', r)))),
        new Promise((r) => setTimeout(r, 300)),
      ]);
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  let closed = false;
  const handleSignal = (sig) => {
    killGroup('SIGTERM');
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    process.kill(process.pid, sig);
  };
  const onSigint = () => handleSignal('SIGINT');
  const onSigterm = () => handleSignal('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  const close = async () => {
    if (closed) return;
    closed = true;
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    killGroup('SIGTERM');
    const deadline = Date.now() + 1500;
    while (groupAlive() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (groupAlive()) killGroup('SIGKILL');
    await releasePipes();
  };

  try {
    if (readyUrl) {
      await waitForHttpReady(readyUrl, timeoutMs, child);
    } else {
      await new Promise((r) => setTimeout(r, 1200));
      if (child.exitCode !== null) {
        const output = [stderrBuf, stdoutBuf].filter(Boolean).join('\n');
        throw new Error(`Start command exited with code ${child.exitCode}${output ? `: ${output}` : ''}`);
      }
    }
    return { baseUrl: readyUrl, close };
  } catch (err) {
    await close();
    const output = [stderrBuf, stdoutBuf].filter(Boolean).join('\n');
    throw new Error(`${err.message}${output ? `\n${output}` : ''}`);
  }
}
