import { createServer } from 'node:http';
import { collectDefaultMetrics, Registry } from 'prom-client';

export function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function integer(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}

export function secret(name: string, min = 24) {
  const value = required(name);
  if (value.length < min || (process.env.NODE_ENV === 'production' && /^demo[-_]/i.test(value))) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

export function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

export function serviceHealth(port: number, ready: () => Promise<boolean>) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  let shuttingDown = false;
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET') return void res.writeHead(405).end();
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': registry.contentType });
      res.end(await registry.metrics());
      return;
    }
    if (req.url !== '/health/live' && req.url !== '/health/ready') return void res.writeHead(404).end();
    const isLive = req.url === '/health/live';
    const okay = isLive || (!shuttingDown && await ready().catch(() => false));
    res.writeHead(okay ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: isLive ? 'ok' : okay ? 'ready' : 'not_ready' }));
  });
  server.listen(port, '0.0.0.0');
  return {
    registry,
    close: () => {
      shuttingDown = true;
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export function shutdown(close: () => Promise<unknown>) {
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      const deadline = setTimeout(() => process.exit(1), 10_000);
      deadline.unref();
      void close().then(() => clearTimeout(deadline)).catch(() => {
        log('shutdown.failed');
        process.exitCode = 1;
      });
    });
  }
}
