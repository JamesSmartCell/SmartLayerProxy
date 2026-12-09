import * as net from 'net';
import { MultiValueMap } from '../types';
import { normalizeIp } from '../util/ip';
import { formatConnectionIpLog } from '../util/ipPin';
import { DEFAULT_TCP_CONNECTION_CLEANUP_MS } from '../config';

/** @deprecated Prefer config.tcpConnectionCleanupMs; kept as the default constant. */
export const CONNECTION_CLEANUP_TIME = DEFAULT_TCP_CONNECTION_CLEANUP_MS;
export const MAX_TCP_PACKET = 4096;

export function normalizeRemoteIp(ip: string | undefined | null): string {
  return normalizeIp(ip);
}

export interface TCPCallback {
  receivedMessage(index: number, data: Buffer): void;
  disconnect(index: number, reason: 'client_close' | 'socket_error' | 'terminated'): void;
}

export interface KeepaliveStats {
  keepalivesSent: number;
  keepalivesAnswered: number;
  lastRttMs?: number;
  avgRttMs?: number;
  pendingKeepaliveAt?: number;
}

export class TCPClient {
  private socket: net.Socket;
  /** Last inbound data (any opcode, including keepalive replies). */
  private lastHeard: number;
  private sessionStart: number;
  private running = false;
  private serverCallback: TCPCallback;
  private address = '';
  /** Immediate TCP peer (socket.remoteAddress), never overwritten by PROXY. */
  private peerIp: string;
  /** Resolved client IP (PROXY source when present, else peer). */
  private remoteIp: string;
  /** Session IP pin set after successful signed login (enforceable IPs only). */
  private pinnedIp: string | undefined;
  private clientIndex: number;
  private challenge: Buffer = Buffer.alloc(0);
  private isWaitingForResponse = false;
  private firmwareVersion?: string;
  private firmwareProject?: string;
  private firmwareSemver?: string;
  private cleanupMs: number;

  private keepalivesSent = 0;
  private keepalivesAnswered = 0;
  private pendingKeepaliveAt?: number;
  private lastRttMs?: number;
  private rttSumMs = 0;
  private rttSamples = 0;

  constructor(
    socket: net.Socket,
    callback: TCPCallback,
    index: number,
    cleanupMs: number = CONNECTION_CLEANUP_TIME
  ) {
    this.socket = socket;
    this.lastHeard = Date.now();
    this.sessionStart = Date.now();
    this.serverCallback = callback;
    this.clientIndex = index;
    this.peerIp = normalizeRemoteIp(socket.remoteAddress);
    this.remoteIp = this.peerIp;
    this.cleanupMs = cleanupMs > 0 ? cleanupMs : CONNECTION_CLEANUP_TIME;
  }

  /**
   * Set resolved client IP after PROXY protocol parsing (or for tests).
   * Does not change the recorded peer address.
   */
  setRemoteIp(ip: string): void {
    this.remoteIp = normalizeRemoteIp(ip);
  }

  /** Test / diagnostics helper to override the recorded peer. */
  setPeerIp(ip: string): void {
    this.peerIp = normalizeRemoteIp(ip);
  }

  getPeerIp(): string {
    return this.peerIp || normalizeRemoteIp(this.socket.remoteAddress);
  }

  setPinnedIp(ip: string | undefined): void {
    this.pinnedIp = ip ? normalizeRemoteIp(ip) : undefined;
  }

  getPinnedIp(): string | undefined {
    return this.pinnedIp;
  }

  /** Log fragment: `#0 ip=144.6.2.81` */
  formatIpLog(): string {
    return formatConnectionIpLog(this.clientIndex, this.getRemoteIp(), this.getPeerIp());
  }

  /**
   * Begin reading application data. Optional `initialData` is processed first
   * (leftover bytes after a stripped PROXY header).
   */
  start(initialData?: Buffer): void {
    this.running = true;
    let buffer = Buffer.alloc(0);

    const handleChunk = (data: Buffer): void => {
      try {
        if (!data.length) return;
        if (buffer.length + data.length > MAX_TCP_PACKET) {
          console.log('Oversize packet #' + this.clientIndex, buffer.length + data.length, 'bytes');
          buffer = Buffer.alloc(0);
          // Never boot a signed-in device on garbage. Drop only probes.
          if (!this.address) this.terminate();
          return;
        }
        buffer = Buffer.concat([buffer, data]);
        const preview = buffer.subarray(0, 4).toString('hex');
        const ipLog = this.formatIpLog();
        console.log('Receive Command:', preview, ipLog);
        
        // For opcode 0x09 (auth with version), exclude version bytes from dump
        // to avoid non-printable characters in terminal. Dump only: opcode(1) + addr(20) + sig(65) = 86 bytes
        const opcode = buffer[0];
        const OPCODE_AUTH_WITH_VERSION = 0x09;
        let dumpBuffer = buffer;
        let suffix = '';
        
        if (opcode === OPCODE_AUTH_WITH_VERSION && buffer.length > 86) {
          dumpBuffer = buffer.subarray(0, 86);
          suffix = ` ...(+${buffer.length - 86}b version)`;
        } else if (buffer.length > 96) {
          dumpBuffer = buffer.subarray(0, 96);
          suffix = ` ...(+${buffer.length - 96}b)`;
        }
        
        const dump = dumpBuffer.toString('hex') + suffix;
        console.log('  -->', dump, ipLog);
        this.isWaitingForResponse = false;
        this.lastHeard = Date.now();
        this.serverCallback.receivedMessage(this.clientIndex, buffer);
        buffer = Buffer.alloc(0);
      } catch (err) {
        console.error('TCP data handler #' + this.clientIndex, err instanceof Error ? err.message : err);
        buffer = Buffer.alloc(0);
      }
    };

    this.socket.on('data', (data: Buffer) => handleChunk(data));

    this.socket.on('close', () => {
      this.running = false;
      this.serverCallback.disconnect(this.clientIndex, 'client_close');
    });

    this.socket.on('error', () => {
      this.running = false;
      this.serverCallback.disconnect(this.clientIndex, 'socket_error');
    });

    if (initialData && initialData.length) {
      handleChunk(initialData);
    }
  }

  /** @deprecated Use getLastHeard() — kept for existing call sites. */
  getLastConnection(): number {
    return this.lastHeard;
  }

  getLastHeard(): number {
    return this.lastHeard;
  }

  getSessionStart(): number {
    return this.sessionStart;
  }

  hasTimedOut(): boolean {
    return Date.now() - this.lastHeard > this.cleanupMs;
  }

  isAlive(): boolean {
    return this.running;
  }

  setChallenge(challenge: Buffer): void {
    this.challenge = challenge;
  }

  setAddress(addr: string): void {
    const wasEmpty = !this.address;
    this.address = addr;
    // Session identity starts at first successful login on this socket.
    if (wasEmpty && addr) {
      this.sessionStart = Date.now();
      this.keepalivesSent = 0;
      this.keepalivesAnswered = 0;
      this.pendingKeepaliveAt = undefined;
      this.lastRttMs = undefined;
      this.rttSumMs = 0;
      this.rttSamples = 0;
    }
  }

  getAddress(): string {
    return this.address;
  }

  setFirmwareInfo(version: string, project?: string, semver?: string): void {
    this.firmwareVersion = version;
    this.firmwareProject = project;
    this.firmwareSemver = semver;
  }

  getFirmwareVersion(): string | undefined {
    return this.firmwareVersion;
  }

  getFirmwareProject(): string | undefined {
    return this.firmwareProject;
  }

  getFirmwareSemver(): string | undefined {
    return this.firmwareSemver;
  }

  getRemoteIp(): string {
    return this.remoteIp || normalizeRemoteIp(this.socket.remoteAddress);
  }

  getChallenge(): Buffer {
    return this.challenge;
  }

  getKeepaliveStats(): KeepaliveStats {
    return {
      keepalivesSent: this.keepalivesSent,
      keepalivesAnswered: this.keepalivesAnswered,
      lastRttMs: this.lastRttMs,
      avgRttMs: this.rttSamples > 0 ? this.rttSumMs / this.rttSamples : undefined,
      pendingKeepaliveAt: this.pendingKeepaliveAt,
    };
  }

  /**
   * Record that a 0x06 keepalive was written. RTT is measured until the next
   * keepalive reply (or cleared on timeout/disconnect).
   */
  markKeepaliveSent(): void {
    this.keepalivesSent++;
    this.pendingKeepaliveAt = Date.now();
  }

  /** Record a 0x06 reply from the device; returns RTT when a send was pending. */
  markKeepaliveAnswered(): number | undefined {
    this.keepalivesAnswered++;
    let rtt: number | undefined;
    if (this.pendingKeepaliveAt !== undefined) {
      rtt = Math.max(0, Date.now() - this.pendingKeepaliveAt);
      this.lastRttMs = rtt;
      this.rttSumMs += rtt;
      this.rttSamples++;
      this.pendingKeepaliveAt = undefined;
    }
    return rtt;
  }

  sendKeepAlive(): void {
    try {
      this.socket.setNoDelay(true);
      const msg = Buffer.alloc(this.challenge.length + 1);
      msg[0] = 0x06;
      this.challenge.copy(msg, 1);
      this.socket.write(msg);
      this.markKeepaliveSent();
    } catch {
      // ignore
    }
  }

  sendChallenge(): void {
    try {
      this.socket.setNoDelay(true);
      const msg = Buffer.alloc(this.challenge.length + 1);
      msg[0] = 0x02;
      this.challenge.copy(msg, 1);
      this.socket.write(msg);
    } catch {
      // ignore
    }
  }

  terminate(): void {
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    this.running = false;
  }

  /** True while an API call has been sent and no data has come back yet. */
  isBusy(): boolean {
    return this.isWaitingForResponse;
  }

  /** Give up on the outstanding call (its caller timed out) so the next one can be sent. */
  clearWaiting(): void {
    this.isWaitingForResponse = false;
  }

  /**
   * Send an API call. Returns false (and sends nothing) if an earlier call is
   * still waiting for its reply — the device can only answer one at a time.
   */
  sendMessage(method: string, argMap: MultiValueMap): boolean {
    try {
      if (this.isWaitingForResponse) {
        console.log('TCP busy, not sending:', method, '#' + this.clientIndex);
        return false;
      }
      this.isWaitingForResponse = true;

      const chunks: Buffer[] = [];
      chunks.push(Buffer.from([0x04]));
      writeValue(chunks, method);
      for (const key of Object.keys(argMap)) {
        writeValue(chunks, key);
        const param = argMap[key]?.length ? safeDecodeURI(argMap[key][0]) : '';
        writeValue(chunks, param);
      }
      const msg = Buffer.concat(chunks);
      this.socket.setNoDelay(true);

      // Use cork/uncork so the entire message goes as one TCP segment - some IoT
      // devices (e.g. ESP32 WiFiClient) can miss fragmented packets
      this.socket.cork();
      const flushed = this.socket.write(msg, (err) => {
        if (err) console.error('TCP write error:', err);
      });
      process.nextTick(() => this.socket.uncork());

      if (!flushed) {
        console.warn('TCP write buffered (backpressure) - device may be slow to receive');
      }
      console.log('Create API call:', method, '| TCP TX', msg.length, 'bytes:', msg.toString('hex'));
      return true;
    } catch (err) {
      console.error('TCP sendMessage error:', err);
      this.isWaitingForResponse = false;
      return false;
    }
  }
}

/**
 * Writes a length-prefixed string matching C++ getArg format:
 * [1 byte length] + [N bytes data]. Device reads: argLen = packet[index++] & 0xFF, then argLen bytes.
 * For "getChallenge" (11 bytes): 0b 67 65 74 43 68 61 6c 6c 65 6e 67 65
 */
function safeDecodeURI(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function writeValue(chunks: Buffer[], value: string): void {
  const valueBuf = Buffer.from(value, 'utf-8');
  const length = Math.min(valueBuf.length, 255);
  chunks.push(Buffer.from([length]));
  chunks.push(valueBuf.subarray(0, length));
}
