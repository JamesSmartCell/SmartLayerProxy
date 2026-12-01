import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as net from 'net';
import { TCPClient } from '../service/TCPClient';
import { TelemetryService } from '../service/TelemetryService';
import { createRouter } from '../api/routes';
import { unlinkSync, existsSync } from 'fs';
import { loadConfig, DEFAULT_TCP_KEEPALIVE_INTERVAL_MS, DEFAULT_TCP_CONNECTION_CLEANUP_MS } from '../config';

const TEST_DB_PATH = './test-keepalive-stats.db';
const TEST_API_KEY = 'test-keepalive-api-key';

describe('Keepalive stats and config', () => {
  describe('TCPClient keepalive RTT', () => {
    it('tracks sent/answered counts and RTT', () => {
      const socket = {
        remoteAddress: '127.0.0.1',
        setNoDelay: vi.fn(),
        write: vi.fn(),
        on: vi.fn(),
        end: vi.fn(),
        cork: vi.fn(),
        uncork: vi.fn(),
      } as unknown as net.Socket;

      const client = new TCPClient(socket, { receivedMessage() {}, disconnect() {} }, 0);
      client.setAddress('0xabc123');
      client.setChallenge(Buffer.alloc(16, 1));

      client.sendKeepAlive();
      expect(client.getKeepaliveStats().keepalivesSent).toBe(1);
      expect(client.getKeepaliveStats().pendingKeepaliveAt).toBeDefined();

      const rtt = client.markKeepaliveAnswered();
      expect(rtt).toBeGreaterThanOrEqual(0);
      expect(client.getKeepaliveStats().keepalivesAnswered).toBe(1);
      expect(client.getKeepaliveStats().lastRttMs).toBe(rtt);
      expect(client.getKeepaliveStats().pendingKeepaliveAt).toBeUndefined();
    });

    it('exposes lastHeard via getLastHeard/getLastConnection', () => {
      const socket = {
        remoteAddress: '10.0.0.2',
        setNoDelay: vi.fn(),
        write: vi.fn(),
        on: vi.fn(),
        end: vi.fn(),
        cork: vi.fn(),
        uncork: vi.fn(),
      } as unknown as net.Socket;

      const client = new TCPClient(socket, { receivedMessage() {}, disconnect() {} }, 1);
      expect(client.getLastHeard()).toBe(client.getLastConnection());
    });
  });

  describe('config defaults', () => {
    it('keeps current keepalive/cleanup defaults', () => {
      delete process.env.TCP_KEEPALIVE_INTERVAL_MS;
      delete process.env.TCP_CONNECTION_CLEANUP_MS;
      const config = loadConfig();
      expect(config.tcpKeepaliveIntervalMs).toBe(DEFAULT_TCP_KEEPALIVE_INTERVAL_MS);
      expect(config.tcpConnectionCleanupMs).toBe(DEFAULT_TCP_CONNECTION_CLEANUP_MS);
      expect(DEFAULT_TCP_KEEPALIVE_INTERVAL_MS).toBe(2 * 60 * 1000);
      expect(DEFAULT_TCP_CONNECTION_CLEANUP_MS).toBe(8 * 60 * 1000);
    });

    it('reads override from env', () => {
      process.env.TCP_KEEPALIVE_INTERVAL_MS = '90000';
      process.env.TCP_CONNECTION_CLEANUP_MS = '600000';
      const config = loadConfig();
      expect(config.tcpKeepaliveIntervalMs).toBe(90000);
      expect(config.tcpConnectionCleanupMs).toBe(600000);
      delete process.env.TCP_KEEPALIVE_INTERVAL_MS;
      delete process.env.TCP_CONNECTION_CLEANUP_MS;
    });
  });

  describe('GET /api/telemetry/devices/connected with live TCP device', () => {
    let app: express.Application;
    let mockTcpService: any;

    beforeEach(() => {
      if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
      TelemetryService.resetInstance();
      TelemetryService.getInstance(TEST_DB_PATH, 30);
      process.env.TELEMETRY_API_KEY = TEST_API_KEY;

      const now = Date.now();
      mockTcpService = {
        getResponse: vi.fn(),
        getDeviceAddress: vi.fn(),
        handleDeviceConnection: vi.fn(),
        getLoginChallenge: vi.fn(),
        getConnectedDevices: vi.fn().mockReturnValue([
          {
            address: '0xb1a6929c36c0ad999806a96dfe718777e650f395',
            protocol: 'TCP',
            firmwareVersion: 'garagedoor@1.2.10',
            project: 'garagedoor',
            semver: '1.2.10',
            sessionStart: now - 10 * 60 * 60 * 1000,
            lastHeard: now - 30_000,
            keepalivesSent: 300,
            keepalivesAnswered: 299,
            lastRttMs: 18,
            avgRttMs: 22,
          },
        ]),
      };

      const mockService = {
        checkServices: vi.fn(),
        getResponse: vi.fn(),
        getDeviceAddress: vi.fn(),
        getConnectedDevices: vi.fn().mockReturnValue([]),
      } as any;

      app = express();
      app.use(express.json());
      app.use('/api', createRouter(mockService, mockTcpService));
    });

    afterEach(() => {
      TelemetryService.getInstance().close();
      if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
      delete process.env.TELEMETRY_API_KEY;
    });

    it('exposes session start, lastHeard, and keepalive stats', async () => {
      const response = await request(app)
        .get('/api/telemetry/devices/connected')
        .set('Authorization', `Bearer ${TEST_API_KEY}`)
        .expect(200);

      expect(response.body.count).toBe(1);
      const device = response.body.devices[0];
      expect(device.address).toBe('0xb1a6929c36c0ad999806a96dfe718777e650f395');
      expect(device.sessionStart).toBeDefined();
      expect(device.lastHeard).toBeDefined();
      expect(device.keepalivesSent).toBe(300);
      expect(device.keepalivesAnswered).toBe(299);
      expect(device.lastRttMs).toBe(18);
      expect(device.firmwareVersion).toBe('garagedoor@1.2.10');
    });

    it('excludes live device from silent list', async () => {
      const telemetry = TelemetryService.getInstance();
      const device = '0xb1a6929c36c0ad999806a96dfe718777e650f395';
      const tenHoursAgo = Date.now() - 10 * 60 * 60 * 1000;
      telemetry['db'].prepare(
        'INSERT INTO device_registry (device, first_seen, last_seen, last_heard, retired) VALUES (?, ?, ?, ?, 0)'
      ).run(device, tenHoursAgo, tenHoursAgo, tenHoursAgo);
      telemetry['db'].prepare(
        'INSERT INTO device_events (timestamp, device, event_type, protocol) VALUES (?, ?, ?, ?)'
      ).run(tenHoursAgo, device, 'connect', 'TCP');

      const response = await request(app)
        .get('/api/telemetry/devices/silent')
        .set('Authorization', `Bearer ${TEST_API_KEY}`)
        .expect(200);

      expect(response.body.liveConnectedCount).toBe(1);
      expect(response.body.devices.find((d: any) => d.address === device)).toBeUndefined();
    });
  });
});
