/**
 * TelemetryService - Tracks device events and API metrics with SQLite persistence
 */

import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';

export type DisconnectReason = 'timeout' | 'socket_error' | 'auth_failure' | 'signature_failure' | 'client_close' | 'terminated' | 'unknown';

export type TelemetryEventType =
  | 'connect'
  | 'disconnect'
  | 'api_call'
  | 'firmware_notify'
  | 'firmware_revoke_requested'
  | 'firmware_revoke_delivered'
  | 'firmware_revoke_acknowledged'
  | 'firmware_revoke_completed'
  | 'firmware_revoke_cancelled'
  | 'get_challenge_failed'
  | 'ip_pin_violation';

export type GetChallengeFailReason =
  | 'device_offline'
  | 'timeout'
  | 'empty_response'
  | 'bad_response'
  | 'exception'
  | 'auth_error'
  | 'validation_error'
  | 'unknown';

export interface DeviceEvent {
  id: number;
  timestamp: number;
  device: string;
  eventType: TelemetryEventType;
  protocol?: 'UDP' | 'TCP';
  disconnectReason?: DisconnectReason;
  apiMethod?: string;
  apiSuccess?: boolean;
  apiResponseTime?: number;
  ipAddress?: string;
  firmwareVersion?: string;
  firmwareProject?: string;
  firmwareNotifyVersion?: string;
  failureReason?: string;
  requests60s?: number;
  requests10m?: number;
}

export interface DeviceMetrics {
  address: string;
  connectionCount: number;
  disconnectCount: number;
  lastConnected: number;
  firstConnected: number;
  apiCalls: number;
  failedCalls: number;
  methodUsage: Record<string, number>;
  avgResponseTime: number;
  protocol: 'UDP' | 'TCP' | 'BOTH';
  ipAddress?: string;
  uptimePercent: number;
  totalSessionDuration: number;
  disconnectsByReason: Record<DisconnectReason, number>;
  medianReconnectTime?: number;
  p95ReconnectTime?: number;
  medianSessionDurationMs?: number;
  firmwareVersion?: string;
  lastHeard?: number;
  keepalivesSent?: number;
  keepalivesAnswered?: number;
  lastRttMs?: number;
}

export interface DeviceDiagnostics {
  id: number;
  timestamp: number;
  device: string;
  resetReason?: string;
  bootCount?: number;
  wifiAttempts?: number;
  connectTimeMs?: number;
  networkIndex?: number;
  lastFailureStage?: string;
  wifiDisconnectReason?: string;
  ipAddress?: string;
}

export interface SilentDevice {
  address: string;
  firstSeen: number;
  lastSeen: number;
  /** Last inbound activity (connect/API/keepalive); falls back to lastSeen. */
  lastHeard: number;
  lastFirmwareVersion?: string;
  lastDisconnectReason?: DisconnectReason;
  medianReconnectGapMs?: number;
  /** Typical observed session length (connect→disconnect); informs expected silence. */
  medianSessionDurationMs?: number;
  silentDurationMs: number;
  expectedReconnectMs: number;
  lastEvents: DeviceEvent[];
  lastDiagnostics?: DeviceDiagnostics;
  retired: boolean;
  /** Aggregated keepalive totals from the last completed session (if any). */
  lastSessionKeepalivesSent?: number;
  lastSessionKeepalivesAnswered?: number;
  lastRttMs?: number;
}

export interface LiveConnectionInfo {
  address: string;
  protocol: 'TCP' | 'UDP';
  sessionStart: number;
  lastHeard: number;
  keepalivesSent: number;
  keepalivesAnswered: number;
  lastRttMs?: number;
  avgRttMs?: number;
  project?: string;
  semver?: string;
  firmwareVersion?: string;
}

export interface SessionKeepaliveSnapshot {
  lastHeard?: number;
  keepalivesSent?: number;
  keepalivesAnswered?: number;
  lastRttMs?: number;
}

export interface SystemMetrics {
  totalDevices: number;
  totalApiCalls: number;
  totalFailedCalls: number;
  activeDevices: number;
  uptime: number;
  startTime: number;
  totalEvents: number;
}

interface SessionInfo {
  connectTime: number;
  protocol: 'UDP' | 'TCP';
  ipAddress?: string;
  firmwareVersion?: string;
  lastHeard: number;
  keepalivesSent: number;
  keepalivesAnswered: number;
  lastRttMs?: number;
  rttSumMs: number;
  rttSamples: number;
  /** Last time last_heard was flushed to SQLite (throttle writes). */
  lastHeardPersistedAt: number;
}

/** Persist last_heard at most once per minute per device (keepalives are ~2 min). */
const LAST_HEARD_PERSIST_INTERVAL_MS = 60 * 1000;

export class TelemetryService {
  private static instance: TelemetryService;
  private db: Database.Database;
  private systemStartTime: number = Date.now();
  private activeSessions = new Map<string, SessionInfo>();
  private retentionDays: number;

  private constructor(dbPath: string, retentionDays: number = 30) {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(dbPath);
    this.retentionDays = retentionDays;
    this.initDatabase();
    this.startCleanupSchedule();
  }

  static getInstance(dbPath?: string, retentionDays?: number): TelemetryService {
    if (!TelemetryService.instance) {
      if (!dbPath) {
        throw new Error('Database path required for first initialization');
      }
      TelemetryService.instance = new TelemetryService(dbPath, retentionDays);
    }
    return TelemetryService.instance;
  }

  static resetInstance(): void {
    if (TelemetryService.instance) {
      TelemetryService.instance.close();
      TelemetryService.instance = null as any;
    }
  }

  private initDatabase(): void {
    // Create table with initial schema
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        device TEXT NOT NULL,
        event_type TEXT NOT NULL,
        protocol TEXT,
        disconnect_reason TEXT,
        api_method TEXT,
        api_success INTEGER,
        api_response_time INTEGER,
        ip_address TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_device_timestamp ON device_events(device, timestamp);
      CREATE INDEX IF NOT EXISTS idx_timestamp ON device_events(timestamp);
      CREATE INDEX IF NOT EXISTS idx_event_type ON device_events(event_type);
      CREATE INDEX IF NOT EXISTS idx_id ON device_events(id);

      CREATE TABLE IF NOT EXISTS device_diagnostics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        device TEXT NOT NULL,
        reset_reason TEXT,
        boot_count INTEGER,
        wifi_attempts INTEGER,
        connect_time_ms INTEGER,
        network_index INTEGER,
        last_failure_stage TEXT,
        wifi_disconnect_reason TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_diagnostics_device ON device_diagnostics(device, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_diagnostics_timestamp ON device_diagnostics(timestamp);

      CREATE TABLE IF NOT EXISTS device_registry (
        device TEXT PRIMARY KEY,
        retired INTEGER DEFAULT 0,
        first_seen INTEGER,
        last_seen INTEGER,
        notes TEXT
      );
    `);

    // Migrate schema: add missing columns (idempotent)
    this.migrateSchema();
  }

  private migrateSchema(): void {
    // Check existing columns in device_events table
    const columns = this.db.prepare('PRAGMA table_info(device_events)').all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map(col => col.name));

    // Define expected schema with columns that may have been added over time
    const requiredColumns = [
      { name: 'protocol', type: 'TEXT', added: 'initial' },
      { name: 'disconnect_reason', type: 'TEXT', added: 'initial' },
      { name: 'api_method', type: 'TEXT', added: 'initial' },
      { name: 'api_success', type: 'INTEGER', added: 'initial' },
      { name: 'api_response_time', type: 'INTEGER', added: 'initial' },
      { name: 'ip_address', type: 'TEXT', added: 'initial' },
      { name: 'firmware_version', type: 'TEXT', added: 'PR #2' },
      { name: 'firmware_project', type: 'TEXT', added: 'firmware-notify' },
      { name: 'firmware_notify_version', type: 'TEXT', added: 'firmware-notify' },
      { name: 'failure_reason', type: 'TEXT', added: 'get-challenge-failed' },
      { name: 'requests_60s', type: 'INTEGER', added: 'get-challenge-failed' },
      { name: 'requests_10m', type: 'INTEGER', added: 'get-challenge-failed' },
    ];

    // Add any missing columns
    for (const col of requiredColumns) {
      if (!columnNames.has(col.name)) {
        console.log(`[Telemetry] Migrating schema: adding ${col.name} column (${col.added})`);
        this.db.exec(`ALTER TABLE device_events ADD COLUMN ${col.name} ${col.type}`);
      }
    }

    // device_diagnostics.ip_address
    const diagColumns = this.db.prepare('PRAGMA table_info(device_diagnostics)').all() as Array<{ name: string }>;
    const diagNames = new Set(diagColumns.map((c) => c.name));
    if (!diagNames.has('ip_address')) {
      console.log('[Telemetry] Migrating schema: adding device_diagnostics.ip_address');
      this.db.exec('ALTER TABLE device_diagnostics ADD COLUMN ip_address TEXT');
    }

    // device_registry: lastHeard + per-session keepalive aggregates (not per-keepalive events)
    const regColumns = this.db.prepare('PRAGMA table_info(device_registry)').all() as Array<{ name: string }>;
    const regNames = new Set(regColumns.map((c) => c.name));
    const registryExtras: Array<{ name: string; type: string }> = [
      { name: 'last_heard', type: 'INTEGER' },
      { name: 'last_session_keepalives_sent', type: 'INTEGER' },
      { name: 'last_session_keepalives_answered', type: 'INTEGER' },
      { name: 'last_rtt_ms', type: 'INTEGER' },
    ];
    for (const col of registryExtras) {
      if (!regNames.has(col.name)) {
        console.log(`[Telemetry] Migrating schema: adding device_registry.${col.name}`);
        this.db.exec(`ALTER TABLE device_registry ADD COLUMN ${col.name} ${col.type}`);
      }
    }

    // Backfill last_heard from last_seen when missing (pre-migration rows).
    this.db.exec(`
      UPDATE device_registry
      SET last_heard = last_seen
      WHERE last_heard IS NULL AND last_seen IS NOT NULL
    `);
  }

  private startCleanupSchedule(): void {
    setInterval(() => this.cleanupOldEvents(), 24 * 60 * 60 * 1000);
  }

  private cleanupOldEvents(): void {
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    const stmt = this.db.prepare('DELETE FROM device_events WHERE timestamp < ?');
    const result = stmt.run(cutoff);
    if (result.changes > 0) {
      console.log(`[Telemetry] Cleaned up ${result.changes} events older than ${this.retentionDays} days`);
    }
  }

  recordDeviceConnection(address: string, protocol: 'UDP' | 'TCP', ipAddress?: string, firmwareVersion?: string): void {
    const normalized = address.toLowerCase();
    const now = Date.now();

    this.activeSessions.set(normalized, {
      connectTime: now,
      protocol,
      ipAddress,
      firmwareVersion,
      lastHeard: now,
      keepalivesSent: 0,
      keepalivesAnswered: 0,
      rttSumMs: 0,
      rttSamples: 0,
      lastHeardPersistedAt: now,
    });

    const stmt = this.db.prepare(`
      INSERT INTO device_events (timestamp, device, event_type, protocol, ip_address, firmware_version)
      VALUES (?, ?, 'connect', ?, ?, ?)
    `);
    stmt.run(now, normalized, protocol, ipAddress || null, firmwareVersion || null);

    this.updateDeviceRegistry(normalized, now, now);
  }

  private updateDeviceRegistry(device: string, lastSeen: number, lastHeard?: number): void {
    const existing = this.db.prepare('SELECT * FROM device_registry WHERE device = ?').get(device) as any;
    const heard = lastHeard ?? lastSeen;
    
    if (existing) {
      this.db.prepare(
        'UPDATE device_registry SET last_seen = ?, last_heard = ? WHERE device = ?'
      ).run(lastSeen, heard, device);
    } else {
      this.db.prepare(
        'INSERT INTO device_registry (device, first_seen, last_seen, last_heard, retired) VALUES (?, ?, ?, ?, 0)'
      ).run(device, lastSeen, lastSeen, heard);
    }
  }

  private persistLastHeard(device: string, lastHeard: number): void {
    const existing = this.db.prepare('SELECT device FROM device_registry WHERE device = ?').get(device);
    if (existing) {
      this.db.prepare('UPDATE device_registry SET last_heard = ? WHERE device = ?').run(lastHeard, device);
    } else {
      this.db.prepare(
        'INSERT INTO device_registry (device, first_seen, last_seen, last_heard, retired) VALUES (?, ?, ?, ?, 0)'
      ).run(device, lastHeard, lastHeard, lastHeard);
    }
  }

  /**
   * Record that inbound data was received from a device (any opcode).
   * Updates in-memory lastHeard always; persists to SQLite on a throttle so
   * keepalives do not spam the store.
   */
  recordDeviceHeard(address: string, heardAt: number = Date.now(), forcePersist = false): void {
    const normalized = address.toLowerCase();
    const session = this.activeSessions.get(normalized);
    if (session) {
      if (heardAt >= session.lastHeard) {
        session.lastHeard = heardAt;
      }
      const due =
        forcePersist ||
        heardAt - session.lastHeardPersistedAt >= LAST_HEARD_PERSIST_INTERVAL_MS;
      if (due) {
        this.persistLastHeard(normalized, session.lastHeard);
        session.lastHeardPersistedAt = heardAt;
      }
      return;
    }

    // No active session map entry (e.g. after process nuance) — still bump registry.
    this.persistLastHeard(normalized, heardAt);
  }

  recordKeepaliveSent(address: string): void {
    const normalized = address.toLowerCase();
    const session = this.activeSessions.get(normalized);
    if (session) {
      session.keepalivesSent++;
    }
  }

  recordKeepaliveAnswered(address: string, heardAt: number = Date.now(), rttMs?: number): void {
    const normalized = address.toLowerCase();
    const session = this.activeSessions.get(normalized);
    if (session) {
      session.keepalivesAnswered++;
      if (rttMs !== undefined && Number.isFinite(rttMs) && rttMs >= 0) {
        session.lastRttMs = rttMs;
        session.rttSumMs += rttMs;
        session.rttSamples++;
      }
    }
    this.recordDeviceHeard(normalized, heardAt);
  }

  getSessionKeepaliveStats(address: string): SessionKeepaliveSnapshot | undefined {
    const session = this.activeSessions.get(address.toLowerCase());
    if (!session) return undefined;
    return {
      lastHeard: session.lastHeard,
      keepalivesSent: session.keepalivesSent,
      keepalivesAnswered: session.keepalivesAnswered,
      lastRttMs: session.lastRttMs,
    };
  }

  recordDeviceDisconnect(
    address: string,
    reason: DisconnectReason,
    ipAddress?: string,
    keepaliveSnapshot?: SessionKeepaliveSnapshot
  ): void {
    const normalized = address.toLowerCase();
    const now = Date.now();

    const session = this.activeSessions.get(normalized);
    const ip = ipAddress || session?.ipAddress;
    const lastHeard = keepaliveSnapshot?.lastHeard ?? session?.lastHeard ?? now;
    const kaSent = keepaliveSnapshot?.keepalivesSent ?? session?.keepalivesSent ?? 0;
    const kaAnswered = keepaliveSnapshot?.keepalivesAnswered ?? session?.keepalivesAnswered ?? 0;
    const lastRtt = keepaliveSnapshot?.lastRttMs ?? session?.lastRttMs;

    this.activeSessions.delete(normalized);

    const stmt = this.db.prepare(`
      INSERT INTO device_events (timestamp, device, event_type, disconnect_reason, ip_address)
      VALUES (?, ?, 'disconnect', ?, ?)
    `);
    stmt.run(now, normalized, reason, ip || null);

    // Flush session keepalive aggregates + final lastHeard (one write per session).
    const existing = this.db.prepare('SELECT device FROM device_registry WHERE device = ?').get(normalized);
    if (existing) {
      this.db.prepare(`
        UPDATE device_registry
        SET last_heard = ?,
            last_session_keepalives_sent = ?,
            last_session_keepalives_answered = ?,
            last_rtt_ms = ?
        WHERE device = ?
      `).run(lastHeard, kaSent, kaAnswered, lastRtt ?? null, normalized);
    }
  }

  recordApiCall(
    address: string,
    method: string,
    success: boolean,
    responseTimeMs: number,
    ipAddress?: string
  ): void {
    const normalized = address.toLowerCase();
    const now = Date.now();
    const sessionIp = this.activeSessions.get(normalized)?.ipAddress;
    const ip = ipAddress || sessionIp;

    const stmt = this.db.prepare(`
      INSERT INTO device_events (timestamp, device, event_type, api_method, api_success, api_response_time, ip_address)
      VALUES (?, ?, 'api_call', ?, ?, ?, ?)
    `);
    stmt.run(now, normalized, method, success ? 1 : 0, responseTimeMs, ip || null);

    // API traffic is inbound activity for the device session.
    this.recordDeviceHeard(normalized, now);
  }

  recordFirmwareNotify(
    address: string,
    project: string,
    version: string,
    ipAddress?: string
  ): void {
    const normalized = address.toLowerCase();
    const now = Date.now();
    const sessionIp = this.activeSessions.get(normalized)?.ipAddress;
    const ip = ipAddress || sessionIp;

    const stmt = this.db.prepare(`
      INSERT INTO device_events (timestamp, device, event_type, firmware_project, firmware_notify_version, ip_address)
      VALUES (?, ?, 'firmware_notify', ?, ?, ?)
    `);
    stmt.run(now, normalized, project, version, ip || null);
  }

  /**
   * Record an unsuccessful HTTP getChallenge (or equivalent) for DDoS / flood tracing.
   */
  recordGetChallengeFailed(options: {
    address: string;
    ipAddress?: string;
    reason: GetChallengeFailReason | string;
    durationMs: number;
    project?: string;
    requests60s?: number;
    requests10m?: number;
  }): void {
    const normalized = (options.address || 'unknown').toLowerCase();
    const now = Date.now();

    const stmt = this.db.prepare(`
      INSERT INTO device_events (
        timestamp, device, event_type, api_method, api_success, api_response_time,
        ip_address, failure_reason, firmware_project, requests_60s, requests_10m
      ) VALUES (?, ?, 'get_challenge_failed', 'getChallenge', 0, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      now,
      normalized,
      options.durationMs,
      options.ipAddress || null,
      options.reason,
      options.project || null,
      options.requests60s ?? null,
      options.requests10m ?? null
    );
  }

  /**
   * Session IP pin mismatch: command or re-auth from a different resolved IP
   * than the one recorded at login.
   *
   * Stored fields:
   * - ip_address: offending (current) IP
   * - failure_reason: pinned=<ip>;conn=#N;mode=log|enforce
   * - api_method: opcode/method that triggered the check
   * - firmware_project: device project when known
   */
  recordIpPinViolation(options: {
    address: string;
    project?: string;
    pinnedIp: string;
    offendingIp: string;
    opcodeOrMethod: string;
    connectionId: number | string;
    mode: 'log' | 'enforce';
  }): void {
    const normalized = (options.address || 'unknown').toLowerCase();
    const now = Date.now();
    const conn =
      typeof options.connectionId === 'number'
        ? `#${options.connectionId}`
        : String(options.connectionId);
    const reason = `pinned=${options.pinnedIp};conn=${conn};mode=${options.mode}`;

    const stmt = this.db.prepare(`
      INSERT INTO device_events (
        timestamp, device, event_type, api_method, api_success,
        ip_address, failure_reason, firmware_project
      ) VALUES (?, ?, 'ip_pin_violation', ?, 0, ?, ?, ?)
    `);
    stmt.run(
      now,
      normalized,
      options.opcodeOrMethod,
      options.offendingIp || null,
      reason,
      options.project || null
    );
  }

  recordFirmwareRevoke(
    address: string,
    project: string,
    phase: 'requested' | 'delivered' | 'acknowledged' | 'completed' | 'cancelled',
    setupVersion?: string,
    firmwareVersion?: string,
    ipAddress?: string
  ): void {
    const normalized = address.toLowerCase();
    const now = Date.now();
    const eventType = `firmware_revoke_${phase}` as TelemetryEventType;
    const sessionIp = this.activeSessions.get(normalized)?.ipAddress;
    const ip = ipAddress || sessionIp;

    const stmt = this.db.prepare(`
      INSERT INTO device_events (
        timestamp, device, event_type, firmware_project, firmware_notify_version, firmware_version, ip_address
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      now,
      normalized,
      eventType,
      project,
      setupVersion || null,
      firmwareVersion || null,
      ip || null
    );
  }

  getDeviceMetrics(address: string, since?: number): DeviceMetrics | undefined {
    const normalized = address.toLowerCase();
    const sinceTime = since || 0;

    const events = this.db.prepare(`
      SELECT * FROM device_events
      WHERE device = ? AND timestamp >= ?
      ORDER BY timestamp ASC
    `).all(normalized, sinceTime) as any[];

    if (events.length === 0) return undefined;

    const connects = events.filter(e => e.event_type === 'connect');
    const disconnects = events.filter(e => e.event_type === 'disconnect');
    const apiCalls = events.filter(e => e.event_type === 'api_call');

    const connectionCount = connects.length;
    const disconnectCount = disconnects.length;
    const firstConnected = connects[0]?.timestamp || 0;
    const lastConnected = connects[connects.length - 1]?.timestamp || 0;

    const methodUsage: Record<string, number> = {};
    let totalResponseTime = 0;
    let failedCalls = 0;

    for (const call of apiCalls) {
      methodUsage[call.api_method] = (methodUsage[call.api_method] || 0) + 1;
      totalResponseTime += call.api_response_time || 0;
      if (!call.api_success) failedCalls++;
    }

    const disconnectsByReason: Record<DisconnectReason, number> = {
      timeout: 0,
      socket_error: 0,
      auth_failure: 0,
      signature_failure: 0,
      client_close: 0,
      terminated: 0,
      unknown: 0,
    };

    for (const dc of disconnects) {
      const reason = dc.disconnect_reason as DisconnectReason || 'unknown';
      disconnectsByReason[reason]++;
    }

    let totalSessionDuration = 0;
    const reconnectTimes: number[] = [];
    const sessionDurations: number[] = [];

    for (let i = 0; i < connects.length; i++) {
      const connectTime = connects[i].timestamp;
      const nextDisconnect = disconnects.find(d => d.timestamp > connectTime);
      
      if (nextDisconnect) {
        const duration = nextDisconnect.timestamp - connectTime;
        totalSessionDuration += duration;
        if (duration > 0) sessionDurations.push(duration);
      } else if (this.activeSessions.has(normalized)) {
        totalSessionDuration += Date.now() - connectTime;
      }

      if (i > 0) {
        const prevDisconnect = disconnects.find(d => 
          d.timestamp < connectTime && d.timestamp > connects[i - 1].timestamp
        );
        if (prevDisconnect) {
          reconnectTimes.push(connectTime - prevDisconnect.timestamp);
        }
      }
    }

    const timeWindow = since ? Date.now() - since : Date.now() - firstConnected;
    const uptimePercent = timeWindow > 0 ? (totalSessionDuration / timeWindow) * 100 : 0;

    reconnectTimes.sort((a, b) => a - b);
    const medianReconnectTime = reconnectTimes.length > 0
      ? reconnectTimes[Math.floor(reconnectTimes.length / 2)]
      : undefined;
    const p95ReconnectTime = reconnectTimes.length > 0
      ? reconnectTimes[Math.floor(reconnectTimes.length * 0.95)]
      : undefined;

    sessionDurations.sort((a, b) => a - b);
    const medianSessionDurationMs = sessionDurations.length > 0
      ? sessionDurations[Math.floor(sessionDurations.length / 2)]
      : undefined;

    const protocol = connects.length > 0
      ? (connects.some(c => c.protocol === 'UDP') && connects.some(c => c.protocol === 'TCP')
        ? 'BOTH'
        : connects[connects.length - 1].protocol as 'UDP' | 'TCP')
      : 'UDP';

    const latestConnect = connects[connects.length - 1];
    const session = this.activeSessions.get(normalized);
    const registry = this.db.prepare(
      'SELECT last_heard, last_session_keepalives_sent, last_session_keepalives_answered, last_rtt_ms FROM device_registry WHERE device = ?'
    ).get(normalized) as any;

    return {
      address: normalized,
      connectionCount,
      disconnectCount,
      lastConnected,
      firstConnected,
      apiCalls: apiCalls.length,
      failedCalls,
      methodUsage,
      avgResponseTime: apiCalls.length > 0 ? totalResponseTime / apiCalls.length : 0,
      protocol,
      ipAddress: latestConnect?.ip_address,
      uptimePercent: Math.min(100, uptimePercent),
      totalSessionDuration,
      disconnectsByReason,
      medianReconnectTime,
      p95ReconnectTime,
      medianSessionDurationMs,
      firmwareVersion: latestConnect?.firmware_version,
      lastHeard: session?.lastHeard ?? registry?.last_heard ?? undefined,
      keepalivesSent: session?.keepalivesSent ?? registry?.last_session_keepalives_sent ?? undefined,
      keepalivesAnswered: session?.keepalivesAnswered ?? registry?.last_session_keepalives_answered ?? undefined,
      lastRttMs: session?.lastRttMs ?? registry?.last_rtt_ms ?? undefined,
    };
  }

  getAllDeviceMetrics(since?: number): DeviceMetrics[] {
    const sinceTime = since || 0;
    
    const devices = this.db.prepare(`
      SELECT DISTINCT device FROM device_events WHERE timestamp >= ?
    `).all(sinceTime) as { device: string }[];

    return devices
      .map(d => this.getDeviceMetrics(d.device, since))
      .filter((m): m is DeviceMetrics => m !== undefined);
  }

  getSystemMetrics(since?: number): SystemMetrics {
    const sinceTime = since || 0;
    const now = Date.now();

    const stats = this.db.prepare(`
      SELECT
        COUNT(DISTINCT device) as totalDevices,
        COUNT(CASE WHEN event_type = 'api_call' THEN 1 END) as totalApiCalls,
        COUNT(CASE WHEN event_type = 'api_call' AND api_success = 0 THEN 1 END) as totalFailedCalls,
        COUNT(*) as totalEvents
      FROM device_events
      WHERE timestamp >= ?
    `).get(sinceTime) as any;

    const fiveMinutesAgo = now - 5 * 60 * 1000;
    const activeDevices = this.db.prepare(`
      SELECT COUNT(DISTINCT device) as count
      FROM device_events
      WHERE timestamp >= ? AND event_type = 'connect'
    `).get(fiveMinutesAgo) as any;

    return {
      totalDevices: stats.totalDevices || 0,
      totalApiCalls: stats.totalApiCalls || 0,
      totalFailedCalls: stats.totalFailedCalls || 0,
      activeDevices: activeDevices.count || 0,
      uptime: now - this.systemStartTime,
      startTime: this.systemStartTime,
      totalEvents: stats.totalEvents || 0,
    };
  }

  getTopMethods(limit: number = 10, since?: number): Array<{ method: string; count: number }> {
    const sinceTime = since || 0;

    const methods = this.db.prepare(`
      SELECT api_method as method, COUNT(*) as count
      FROM device_events
      WHERE event_type = 'api_call' AND timestamp >= ?
      GROUP BY api_method
      ORDER BY count DESC
      LIMIT ?
    `).all(sinceTime, limit) as any[];

    return methods;
  }

  getEvents(options: {
    since?: number;
    device?: string;
    limit?: number;
    offset?: number;
  }): { events: DeviceEvent[]; total: number } {
    const { since = 0, device, limit = 100, offset = 0 } = options;

    let whereClause = 'WHERE timestamp >= ?';
    const params: any[] = [since];

    if (device) {
      whereClause += ' AND device = ?';
      params.push(device.toLowerCase());
    }

    const countStmt = this.db.prepare(`
      SELECT COUNT(*) as count FROM device_events ${whereClause}
    `);
    const { count } = countStmt.get(...params) as any;

    const eventsStmt = this.db.prepare(`
      SELECT
        id,
        timestamp,
        device,
        event_type as eventType,
        protocol,
        disconnect_reason as disconnectReason,
        api_method as apiMethod,
        api_success as apiSuccess,
        api_response_time as apiResponseTime,
        ip_address as ipAddress,
        firmware_version as firmwareVersion,
        firmware_project as firmwareProject,
        firmware_notify_version as firmwareNotifyVersion,
        failure_reason as failureReason,
        requests_60s as requests60s,
        requests_10m as requests10m
      FROM device_events
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `);

    const rawEvents = eventsStmt.all(...params, limit, offset) as any[];

    return {
      events: rawEvents.map(e => ({
        ...e,
        apiSuccess: e.apiSuccess !== null && e.apiSuccess !== undefined ? e.apiSuccess === 1 : undefined,
      })) as DeviceEvent[],
      total: count,
    };
  }

  recordDeviceDiagnostics(
    address: string,
    diagnostics: {
      resetReason?: string;
      bootCount?: number;
      wifiAttempts?: number;
      connectTimeMs?: number;
      networkIndex?: number;
      lastFailureStage?: string;
      wifiDisconnectReason?: string;
    },
    ipAddress?: string
  ): void {
    const normalized = address.toLowerCase();
    const now = Date.now();
    const sessionIp = this.activeSessions.get(normalized)?.ipAddress;
    const ip = ipAddress || sessionIp;

    const stmt = this.db.prepare(`
      INSERT INTO device_diagnostics (
        timestamp, device, reset_reason, boot_count, wifi_attempts,
        connect_time_ms, network_index, last_failure_stage, wifi_disconnect_reason, ip_address
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    
    stmt.run(
      now,
      normalized,
      diagnostics.resetReason ?? null,
      diagnostics.bootCount ?? null,
      diagnostics.wifiAttempts ?? null,
      diagnostics.connectTimeMs ?? null,
      diagnostics.networkIndex ?? null,
      diagnostics.lastFailureStage ?? null,
      diagnostics.wifiDisconnectReason ?? null,
      ip || null
    );
  }

  getLatestDiagnostics(address: string): DeviceDiagnostics | undefined {
    const normalized = address.toLowerCase();
    const row = this.db.prepare(`
      SELECT
        id, timestamp, device,
        reset_reason as resetReason,
        boot_count as bootCount,
        wifi_attempts as wifiAttempts,
        connect_time_ms as connectTimeMs,
        network_index as networkIndex,
        last_failure_stage as lastFailureStage,
        wifi_disconnect_reason as wifiDisconnectReason,
        ip_address as ipAddress
      FROM device_diagnostics
      WHERE device = ?
      ORDER BY timestamp DESC
      LIMIT 1
    `).get(normalized) as any;

    return row || undefined;
  }

  /**
   * Devices expected to reconnect that have neither a live socket nor recent
   * inbound activity (lastHeard).
   *
   * A device is silent only when:
   * 1. It is NOT in liveAddresses (currently connected TCP/UDP), AND
   * 2. lastHeard is older than expectedReconnect.
   *
   * expectedReconnect blends historical reconnect gaps with observed session
   * length so long-lived keepalive sessions are not judged only by connect time.
   */
  getSilentDevices(options: {
    cadenceMultiplier?: number;
    minSilenceMs?: number;
    includeRetired?: boolean;
    /** Lowercase device addresses with a live TCP/UDP session right now. */
    liveAddresses?: Set<string> | string[];
  } = {}): SilentDevice[] {
    const {
      cadenceMultiplier = 3,
      minSilenceMs = 15 * 60 * 1000,
      includeRetired = false,
      liveAddresses,
    } = options;

    const liveSet = new Set(
      (liveAddresses ? [...liveAddresses] : []).map((a) => a.toLowerCase())
    );

    const now = Date.now();
    const devices: SilentDevice[] = [];

    const registryFilter = includeRetired ? '' : 'WHERE retired = 0';
    const registryDevices = this.db.prepare(`
      SELECT device, first_seen, last_seen, last_heard, retired,
             last_session_keepalives_sent, last_session_keepalives_answered, last_rtt_ms
      FROM device_registry ${registryFilter}
    `).all() as any[];

    for (const reg of registryDevices) {
      const device = reg.device;

      // Live sockets are never silent — even if last connect event is old.
      if (liveSet.has(device)) continue;

      const session = this.activeSessions.get(device);
      const lastSeen = reg.last_seen;
      const lastHeard: number =
        session?.lastHeard ??
        reg.last_heard ??
        lastSeen ??
        0;
      const silentDurationMs = now - lastHeard;

      const metrics = this.getDeviceMetrics(device);
      if (!metrics) continue;

      const expectedReconnect = this.computeExpectedReconnectMs(metrics, cadenceMultiplier, minSilenceMs);

      if (silentDurationMs > expectedReconnect) {
        const lastDisconnect = this.db.prepare(`
          SELECT disconnect_reason FROM device_events
          WHERE device = ? AND event_type = 'disconnect'
          ORDER BY timestamp DESC LIMIT 1
        `).get(device) as any;

        const lastEvents = this.db.prepare(`
          SELECT
            id, timestamp, device, event_type as eventType, protocol,
            disconnect_reason as disconnectReason, api_method as apiMethod,
            api_success as apiSuccess, api_response_time as apiResponseTime,
            ip_address as ipAddress, firmware_version as firmwareVersion
          FROM device_events
          WHERE device = ?
          ORDER BY timestamp DESC LIMIT 10
        `).all(device) as any[];

        const lastDiagnostics = this.getLatestDiagnostics(device);

        devices.push({
          address: device,
          firstSeen: reg.first_seen,
          lastSeen: lastSeen,
          lastHeard,
          lastFirmwareVersion: metrics.firmwareVersion || undefined,
          lastDisconnectReason: lastDisconnect?.disconnect_reason,
          medianReconnectGapMs: metrics.medianReconnectTime || undefined,
          medianSessionDurationMs: metrics.medianSessionDurationMs,
          silentDurationMs,
          expectedReconnectMs: expectedReconnect,
          lastEvents: lastEvents.map(e => ({
            ...e,
            apiSuccess: e.apiSuccess !== null && e.apiSuccess !== undefined ? e.apiSuccess === 1 : undefined,
          })),
          lastDiagnostics,
          retired: reg.retired === 1,
          lastSessionKeepalivesSent: reg.last_session_keepalives_sent ?? undefined,
          lastSessionKeepalivesAnswered: reg.last_session_keepalives_answered ?? undefined,
          lastRttMs: session?.lastRttMs ?? reg.last_rtt_ms ?? undefined,
        });
      }
    }

    return devices.sort((a, b) => b.silentDurationMs - a.silentDurationMs);
  }

  /**
   * Expected silence threshold before a device is flagged.
   *
   * Silence is measured from lastHeard (any inbound, including keepalive
   * replies), not from the last connect event. Threshold is
   * max(medianReconnectGap × cadenceMultiplier, minSilenceMs).
   *
   * Long keepalive sessions no longer inflate silentDuration via stale
   * connect timestamps; live sockets are excluded by the caller.
   */
  computeExpectedReconnectMs(
    metrics: Pick<DeviceMetrics, 'medianReconnectTime'>,
    cadenceMultiplier: number = 3,
    minSilenceMs: number = 15 * 60 * 1000
  ): number {
    const medianGap = metrics.medianReconnectTime || 0;
    const fromReconnectGap = medianGap > 0 ? medianGap * cadenceMultiplier : 0;
    return Math.max(fromReconnectGap, minSilenceMs);
  }

  markDeviceRetired(address: string, retired: boolean, notes?: string): void {
    const normalized = address.toLowerCase();
    
    const existing = this.db.prepare('SELECT * FROM device_registry WHERE device = ?').get(normalized);
    
    if (existing) {
      const stmt = this.db.prepare('UPDATE device_registry SET retired = ?, notes = ? WHERE device = ?');
      stmt.run(retired ? 1 : 0, notes || null, normalized);
    } else {
      const now = Date.now();
      const stmt = this.db.prepare(
        'INSERT INTO device_registry (device, retired, notes, first_seen, last_seen, last_heard) VALUES (?, ?, ?, ?, ?, ?)'
      );
      stmt.run(normalized, retired ? 1 : 0, notes || null, now, now, now);
    }
  }

  close(): void {
    this.db.close();
  }

  reset(): void {
    this.db.exec('DELETE FROM device_events');
    this.db.exec('DELETE FROM device_diagnostics');
    this.db.exec('DELETE FROM device_registry');
    this.activeSessions.clear();
    this.systemStartTime = Date.now();
  }
}
