// Started by OpenChamber with the app's own runtime (Node, Electron as Node, or Bun).
// Listens on 127.0.0.1 only; the host proxies the panel's requests and adds the token.
import http from 'node:http';
import { join } from 'node:path';

import { createCpuMemCollector } from './collectors/cpu-mem.ts';
import { createDiskIoCollector } from './collectors/disk-io.ts';
import { readDisks } from './collectors/disks.ts';
import { createGpuCollector } from './collectors/gpu.ts';
import { createNetworkCollector } from './collectors/network.ts';
import { createProcessCollector } from './collectors/processes.ts';
import { currentPlatform, detectContainer } from './env.ts';
import { createHistory, historyFile } from './history.ts';
import { unavailable } from '../shared/stats.ts';
import { createSampler } from './sampler.ts';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const platform = currentPlatform();
const container = await detectContainer(platform);
const now = () => Date.now();

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const processes = createProcessCollector(platform, now, wait);

// Linux reads its sources from /proc. Elsewhere a reading starts helper processes
// (vm_stat, ioreg, PowerShell), too much to keep going while nobody looks.
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
const history = platform === 'linux' && dataDir ? createHistory(historyFile(join(dataDir, 'history.jsonl')), now) : null;
await history?.load();

const sampler = createSampler({
  now,
  wait,
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  platform,
  container,
  cpuMem: createCpuMemCollector(platform, container, now),
  gpu: createGpuCollector(platform),
  io: createDiskIoCollector(platform, container, now),
  network: createNetworkCollector(platform, now),
  disks: () => readDisks(platform, container),
  background: history !== null,
  onSample: history?.add,
});

const send = (res: http.ServerResponse, status: number, body: object): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    send(res, 401, { error: 'unauthorized' });
    return;
  }
  const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (pathname === '/health') {
    send(res, 200, { ok: true });
    return;
  }
  if (pathname === '/stats' && req.method === 'GET') {
    sampler.stats().then(
      (stats) => send(res, 200, stats),
      () => send(res, 503, { error: 'not-ready' }),
    );
    return;
  }
  if (pathname === '/history' && req.method === 'GET') {
    send(res, 200, history?.read() ?? unavailable('unsupported'));
    return;
  }
  if (pathname === '/processes' && req.method === 'GET') {
    processes.read().then(
      (value) => send(res, 200, value),
      () => send(res, 503, { error: 'not-ready' }),
    );
    return;
  }
  send(res, 404, { error: 'not-found' });
});

const shutdown = () => {
  sampler.stop();
  server.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(port, '127.0.0.1');
sampler.startBackground();
