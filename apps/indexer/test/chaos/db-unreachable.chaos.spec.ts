import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTcpProxy, type TcpProxy } from '../integration/harness/tcp-proxy.js';
import { seededRandom } from '../integration/harness/token.js';
import { waitFor } from '../integration/harness/wait-for.js';
import {
  captureLogs,
  type InProcessIndexer,
  startInProcess,
  startWorld,
  type World,
} from '../integration/harness/world.js';

let world: World;
let proxy: TcpProxy;
let indexer: InProcessIndexer | undefined;
const random = seededRandom(71);
const { lines, stream } = captureLogs();
const count = (msg: string) => lines.filter((line) => line.msg === msg).length;
const LOCK_FAILED = 'leader lock attempt failed, retrying';

beforeAll(async () => {
  world = await startWorld();
  proxy = await startTcpProxy(world.pg.url);
});

afterAll(async () => {
  proxy?.unsilence();
  await indexer?.stop().catch(() => undefined);
  await proxy?.close();
  await world?.stop();
});

/** The indexer reaches Postgres only through the proxy; the test's own queries go direct. */
function proxiedUrl(): string {
  const url = new URL(world.pg.url);
  url.host = proxy.address;
  return url.toString();
}

async function waitReady(target: InProcessIndexer): Promise<void> {
  await waitFor(async () => (await fetch(`${target.healthUrl}/readyz`)).status === 200, {
    timeoutMs: 30_000,
    description: 'the indexer is ready (leader)',
  });
}

/**
 * The database vanishes without an answer: open connections drop, and new ones connect but hear
 * nothing. A refused connection fails at once, so only this case shows a missing timeout.
 */
function makeUnreachable(): void {
  proxy.silence();
  proxy.dropAll();
}

describe('db-unreachable', () => {
  it('keeps retrying (and beating) while connections hang, then catches up', async () => {
    indexer = await startInProcess(world.config({ DATABASE_URL: proxiedUrl() }), stream);
    await waitReady(indexer);
    const before = await world.token.sendTransfers(20, { perBlockMax: 4, random });
    await world.token.mine(2);
    await world.waitForCheckpoint(before);

    makeUnreachable();
    const during = await world.token.sendTransfers(30, { perBlockMax: 4, random });
    await world.token.mine(2);

    // Two failed attempts: a hung connection fails, and the loop goes around again. Every attempt
    // beats the liveness heartbeat, so Kubernetes does not restart the Pod.
    await waitFor(() => count(LOCK_FAILED) >= 2, {
      timeoutMs: 30_000,
      description: 'two failed lock attempts',
    });
    expect((await fetch(`${indexer.healthUrl}/healthz`)).status).toBe(200);
    expect((await fetch(`${indexer.healthUrl}/readyz`)).status).toBe(503);

    proxy.unsilence();
    await world.waitForCheckpoint(during);
    expect(await world.parity()).toMatchObject({
      ok: true,
      chainCount: 1 + 20 + 30,
      missing: [],
      unexpected: [],
      duplicates: [],
    });
  });

  it('shuts down cleanly while a connection attempt hangs', async () => {
    if (indexer === undefined) throw new Error('expected the running indexer');
    const lost = count('leadership lost, waiting to acquire it again');
    makeUnreachable();
    await waitFor(() => count('leadership lost, waiting to acquire it again') > lost, {
      timeoutMs: 10_000,
      description: 'the leader sees the lost lock',
    });

    const started = Date.now();
    await indexer.stop();
    indexer = undefined;
    // Well inside SHUTDOWN_TIMEOUT_MS (20 s), after which main.ts forces an exit with code 1.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await world.parity()).toMatchObject({ ok: true, duplicates: [] });
  });
});
