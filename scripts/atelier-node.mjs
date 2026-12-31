// Start an isolated local-single-user node for the Atelier browser gates.
// Each gate gets its own free port and temporary SQLite database, and no
// ambient AERION_* configuration from the caller is passed through.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function startAtelierNode({ modelPort, flightIndex, renderPdf = false, tenancy = false } = {}) {
  const port = await freePort();
  const temp = await mkdtemp(join(tmpdir(), 'aerion-atelier-gate-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AERION_')));
  if (flightIndex) env.AERION_FLIGHT_INDEX = flightIndex;
  if (renderPdf) env.AERION_CAPTURE_PDF_RENDER = '1';
  if (modelPort) env.AERION_LOCAL_MODEL_URL = 'http://127.0.0.1:' + modelPort + '/v1';
  const child = spawn(
    'python3',
    ['server/service.py', ...(tenancy ? ['--tenancy'] : []), '--port', String(port), '--db', join(temp, 'workspace.db')],
    { stdio: 'ignore', env },
  );
  const url = `http://127.0.0.1:${port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', resolve);
    });
    await rm(temp, { recursive: true, force: true });
  };
  try {
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) throw new Error(`Atelier gate node exited with ${child.exitCode}`);
      try {
        if ((await fetch(url + '/readyz')).ok) return { url, port, close };
      } catch {}
      await delay(100);
    }
    throw new Error('Atelier gate node did not become ready');
  } catch (error) {
    await close();
    throw error;
  }
}
