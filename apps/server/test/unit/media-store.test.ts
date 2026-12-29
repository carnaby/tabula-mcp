import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MediaStore } from '../../src/media/store.js';

let dir: string;
let store: MediaStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tabula-store-'));
  store = new MediaStore(dir, 2 * 1024 * 1024);
  expect(await store.startup()).toBeNull();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('MediaStore.receive', () => {
  // The routes look into the database before they read the body, so the client can be gone by then. The events that
  // say so have already fired: waiting for them would never end and would keep the Idempotency-Key of the upload.
  it('refuses an upload whose connection broke off before it was read', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const arrived = once(server, 'request') as Promise<[IncomingMessage]>;
      const client = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', headers: { 'content-length': '200000' } });
      client.on('error', () => {});
      client.write(Buffer.alloc(1000));
      const [body] = await arrived;
      // Not once(): it rejects on the 'error' that comes before 'close'.
      const closed = new Promise((resolve) => body.once('close', resolve));
      client.destroy();
      await closed;
      await expect(store.receive(body, 'audio/mpeg')).rejects.toThrow('the upload was interrupted');
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);
    } finally {
      server.close();
    }
  });
});
