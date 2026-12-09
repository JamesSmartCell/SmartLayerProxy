import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as net from 'net';
import { TCPClient } from '../service/TCPClient';
import { ASyncTCPService } from '../service/ASyncTCPService';
import { TelemetryService } from '../service/TelemetryService';
import { existsSync, unlinkSync } from 'fs';

const TEST_DB_PATH = './test-tcp-api-queue.db';

/** Minimal socket stub that records writes. */
function stubSocket() {
  const writes: Buffer[] = [];
  const socket = {
    remoteAddress: '127.0.0.1',
    setNoDelay: vi.fn(),
    write: vi.fn((buf: Buffer, cb?: (err?: Error) => void) => {
      writes.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
      cb?.();
      return true;
    }),
    on: vi.fn(),
    end: vi.fn(),
    cork: vi.fn(),
    uncork: vi.fn(),
  } as unknown as net.Socket;
  return { socket, writes };
}

describe('TCPClient.sendMessage busy flag', () => {
  it('drops a second send while waiting, and reports it', () => {
    const { socket, writes } = stubSocket();
    const client = new TCPClient(socket, { receivedMessage() {}, disconnect() {} }, 0);
    client.setAddress('0xabc');
    expect(client.sendMessage('getChallenge', {})).toBe(true);
    expect(client.isBusy()).toBe(true);
    expect(client.sendMessage('checkGarageSigP256', { sig: ['00'] })).toBe(false);
    expect(writes.length).toBe(1); // only the first call was written
  });

  it('clears the waiting flag on clearWaiting so the next call is sent', () => {
    const { socket, writes } = stubSocket();
    const client = new TCPClient(socket, { receivedMessage() {}, disconnect() {} }, 1);
    expect(client.sendMessage('getChallenge', {})).toBe(true);
    client.clearWaiting();
    expect(client.isBusy()).toBe(false);
    expect(client.sendMessage('checkGarageSigP256', {})).toBe(true);
    expect(writes.length).toBe(2);
  });
});

describe('ASyncTCPService per-device API queue', () => {
  class TestableService extends ASyncTCPService {
    /** Skip the real TCP listen. */
    constructor() {
      super();
      (this as any).server?.close();
    }
    setTimeoutMs(ms: number) {
      this.apiTimeoutMs = ms;
    }
    /** Wire a fake authenticated client for address. */
    install(address: string, client: TCPClient) {
      const idx = 42;
      (this as any).clientIndexList.set(idx, client);
      (this as any).clientMap.set(address.toLowerCase(), idx);
      client.setAddress(address);
    }
  }

  let service: TestableService;
  let client: TCPClient;
  let writes: Buffer[];

  beforeEach(() => {
    if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
    TelemetryService.resetInstance();
    TelemetryService.getInstance(TEST_DB_PATH, 30);
    vi.useFakeTimers();
    const stub = stubSocket();
    writes = stub.writes;
    client = new TCPClient(stub.socket, { receivedMessage() {}, disconnect() {} }, 0);
    service = new TestableService();
    service.setTimeoutMs(5_000);
    service.install('0xb1a6929c36c0ad999806a96dfe718777e650f395', client);
  });

  afterEach(() => {
    vi.useRealTimers();
    TelemetryService.resetInstance();
    if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
  });

  function deliver(text: string) {
    // Mimic the inbound path: clear waiting, push into clientResponse via parseClientMessage
    (client as any).isWaitingForResponse = false;
    const bytes = Buffer.concat([Buffer.from([0x08]), Buffer.from(text)]);
    service.receivedMessage(42, bytes);
  }

  it('queues a checkGarageSigP256 behind a getChallenge so the open is actually sent', async () => {
    const addr = '0xb1a6929c36c0ad999806a96dfe718777e650f395';
    const challengeP = service.getResponse(addr, 'getChallenge', {}, 't');
    const openP = service.getResponse(addr, 'checkGarageSigP256', { sig: ['00'] }, 't');

    // First call only: the open is waiting behind it.
    await vi.advanceTimersByTimeAsync(150);
    expect(writes).toHaveLength(1);
    expect(writes[0].subarray(2, 2 + 12).toString()).toBe('getChallenge');

    deliver('Oranges-7204ea0b');
    await vi.advanceTimersByTimeAsync(150);
    expect(await challengeP).toBe('Oranges-7204ea0b');

    // Now the open is sent.
    await vi.advanceTimersByTimeAsync(150);
    expect(writes).toHaveLength(2);
    expect(writes[1].toString('utf8')).toContain('checkGarageSigP256');

    deliver('fail');
    await vi.advanceTimersByTimeAsync(150);
    expect(await openP).toBe('fail');
  });

  it('a send dropped by the busy flag returns "Device busy", never the other call reply', async () => {
    // Bypass the queue (as two overlapping calls did before this fix): the
    // second send is dropped by TCPClient's busy flag. It used to wait and
    // return the first call's reply (the challenge) — the live 9 Dec bug.
    const addr = '0xb1a6929c36c0ad999806a96dfe718777e650f395';
    const challengeP = (service as any).getResponseNow(addr, 'getChallenge', {}, 't');
    await vi.advanceTimersByTimeAsync(150);
    const openP = (service as any).getResponseNow(addr, 'checkGarageSigP256', { sig: ['00'] }, 't');
    await vi.advanceTimersByTimeAsync(150);
    // Second send was dropped; deliver the challenge reply once.
    deliver('Oranges-7204ea0b');
    await vi.advanceTimersByTimeAsync(150);
    expect(await challengeP).toBe('Oranges-7204ea0b');
    expect(await openP).toBe('Device busy');
    expect(writes).toHaveLength(1);
  });
});
