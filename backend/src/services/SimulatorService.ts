import { pool } from '../config/db';
import { IngestService } from './IngestService';

/**
 * SimulatorService — injects synthetic faults and generates realistic
 * telemetry to exercise the full localization pipeline.
 *
 * Fault injection flow:
 * 1. Find all downstream poles of the fault point
 * 2. For each pole:
 *    - ~70% chance: send power_lost event (dying-gasp)
 *    - ~30%: just stop heartbeating (detected by watchdog timeout)
 *    - FW 1.2 poles: never send power_lost regardless
 * 3. Randomise delivery order & add duplicate chance (5%)
 *
 * Repair flow:
 * 1. Send power_restored / boot events for all affected poles
 * 2. Trigger localization → auto-verification
 */
export class SimulatorService {
  private static instance: SimulatorService;
  private ingest: IngestService;

  constructor(ingest: IngestService) {
    this.ingest = ingest;
  }

  static getInstance(ingest?: IngestService): SimulatorService {
    if (!SimulatorService.instance) {
      if (!ingest) throw new Error('ingest required on first call');
      SimulatorService.instance = new SimulatorService(ingest);
    }
    return SimulatorService.instance;
  }

  // ----------------------------------------------------------------
  // Span fault
  // ----------------------------------------------------------------

  async injectSpanFault(downstreamPoleId: string): Promise<{
    affectedPoles: string[];
    sentEvents: number;
  }> {
    const poleId = downstreamPoleId;
    const affectedPoles = await this.getSubtreePoles(poleId);
    const sentEvents = await this.sendDarkTelemetry(affectedPoles);
    return { affectedPoles, sentEvents };
  }

  // ----------------------------------------------------------------
  // DT fault
  // ----------------------------------------------------------------

  async injectDtFault(dtId: string): Promise<{
    affectedPoles: string[];
    sentEvents: number;
  }> {
    const { rows } = await pool.query(
      'SELECT pole_id FROM poles WHERE dt_id = $1',
      [dtId]
    );
    const affectedPoles = rows.map((r: { pole_id: string }) => r.pole_id);
    const sentEvents = await this.sendDarkTelemetry(affectedPoles);
    return { affectedPoles, sentEvents };
  }

  // ----------------------------------------------------------------
  // Feeder fault
  // ----------------------------------------------------------------

  async injectFeederFault(feederId: string): Promise<{
    affectedPoles: string[];
    sentEvents: number;
  }> {
    const { rows } = await pool.query(
      'SELECT pole_id FROM poles WHERE feeder_id = $1',
      [feederId]
    );
    const affectedPoles = rows.map((r: { pole_id: string }) => r.pole_id);
    const sentEvents = await this.sendDarkTelemetry(affectedPoles);
    return { affectedPoles, sentEvents };
  }

  // ----------------------------------------------------------------
  // Device death (power fine, but device stops reporting)
  // ----------------------------------------------------------------

  async injectDeviceDeath(poleId: string): Promise<void> {
    // Just stop the heartbeat — don't update pole_status energized flag
    // The watchdog will eventually flag it as dark-by-timeout
    // But since power is fine, children remain live → dead sensor detection
    await pool.query(
      `UPDATE pole_status SET last_heartbeat_at = now() - interval '35 minutes'
       WHERE pole_id = $1`,
      [poleId]
    );
    console.log(`[simulator] device death injected: pole ${poleId} heartbeat backdated`);
  }

  // ----------------------------------------------------------------
  // Repair
  // ----------------------------------------------------------------

  async repair(incidentId: string): Promise<{ restoredPoles: string[]; sentEvents: number }> {
    const { rows } = await pool.query(
      'SELECT affected_pole_ids FROM incidents WHERE id = $1',
      [incidentId]
    );
    if (rows.length === 0) throw new Error('Incident not found');

    const affectedPoles: string[] = rows[0].affected_pole_ids;
    const sentEvents = await this.sendRestorationTelemetry(affectedPoles);
    return { restoredPoles: affectedPoles, sentEvents };
  }

  // ----------------------------------------------------------------
  // Scheduled outage injection
  // ----------------------------------------------------------------

  async injectScheduledOutage(
    scope: 'feeder' | 'dt',
    targetId: string,
    durationMinutes: number
  ): Promise<string> {
    const id = `outage-sim-${Date.now()}`;
    const start = new Date();
    const end = new Date(start.getTime() + durationMinutes * 60 * 1000);

    await pool.query(
      `INSERT INTO scheduled_outages (id, scope, target_id, start_time, end_time, reason)
       VALUES ($1,$2,$3,$4,$5,'simulator_injected')`,
      [id, scope, targetId, start.toISOString(), end.toISOString()]
    );
    return id;
  }

  // ----------------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------------

  private async getSubtreePoles(rootPoleId: string): Promise<string[]> {
    // BFS using topology_edges
    const visited = new Set<string>([rootPoleId]);
    const queue = [rootPoleId];
    while (queue.length > 0) {
      const pid = queue.shift()!;
      const { rows } = await pool.query(
        'SELECT child_pole_id FROM topology_edges WHERE parent_id = $1',
        [pid]
      );
      for (const row of rows) {
        if (!visited.has(row.child_pole_id)) {
          visited.add(row.child_pole_id);
          queue.push(row.child_pole_id);
        }
      }
    }
    return Array.from(visited);
  }

  private async sendDarkTelemetry(poleIds: string[]): Promise<number> {
    // Fetch device info for each pole
    const { rows: poles } = await pool.query(
      `SELECT p.pole_id, p.device_id, ps.last_seq, ps.fw
       FROM poles p
       LEFT JOIN pole_status ps ON ps.pole_id = p.pole_id
       WHERE p.pole_id = ANY($1)`,
      [poleIds]
    );

    const events: TelemetryPayload[] = [];
    const now = new Date();

    for (const pole of poles) {
      if (!pole.device_id) continue; // No device — will be detected by absence

      const isFw12 = (pole.fw ?? '1.4.0').startsWith('1.2');
      const dieingGasp = !isFw12 && Math.random() < 0.7; // 70% chance for FW >= 1.3

      if (dieingGasp) {
        const seq = (parseInt(pole.last_seq ?? '0', 10) || 0) + 1;
        // Add jitter to delivery (0–500ms), 5% duplicate chance
        const delay = Math.random() * 500;
        const isDuplicate = Math.random() < 0.05;

        events.push({
          device_id: pole.device_id,
          pole_id: pole.pole_id,
          event: 'power_lost',
          energized: false,
          ts: now.toISOString(),
          seq,
          battery_mv: 3100 + Math.floor(Math.random() * 400),
          rssi: -85 - Math.floor(Math.random() * 20),
          fw: pole.fw ?? '1.4.2',
          _deliveryDelay: delay,
          _isDuplicate: isDuplicate,
          _duplicateSeq: isDuplicate ? seq : undefined,
        });
      }
      // FW1.2 poles or those that didn't send dying-gasp just go silent
      // Update pole_status directly to simulate stopped heartbeats
      if (isFw12 || !dieingGasp) {
        await pool.query(
          `UPDATE pole_status SET last_heartbeat_at = now() - interval '${
            Math.floor(Math.random() * 5 + 31)
          } minutes' WHERE pole_id = $1`,
          [pole.pole_id]
        );
      }
    }

    // Sort by delivery delay for realistic out-of-order
    events.sort((a, b) => (a._deliveryDelay ?? 0) - (b._deliveryDelay ?? 0));

    // Inject duplicates
    const withDuplicates = [...events];
    for (const e of events.filter((ev) => ev._isDuplicate)) {
      withDuplicates.push({ ...e, ts: new Date(now.getTime() + 10_000).toISOString() });
    }

    // Feed into ingest service
    let sent = 0;
    for (const event of withDuplicates) {
      await this.ingest.ingestOne({
        device_id: event.device_id,
        pole_id: event.pole_id,
        event: event.event,
        energized: event.energized,
        ts: event.ts,
        seq: event.seq,
        battery_mv: event.battery_mv,
        rssi: event.rssi,
        fw: event.fw,
      });
      sent++;
    }

    return sent;
  }

  private async sendRestorationTelemetry(poleIds: string[]): Promise<number> {
    const { rows: poles } = await pool.query(
      `SELECT p.pole_id, p.device_id, ps.last_seq, ps.fw
       FROM poles p
       LEFT JOIN pole_status ps ON ps.pole_id = p.pole_id
       WHERE p.pole_id = ANY($1)`,
      [poleIds]
    );

    let sent = 0;
    for (const pole of poles) {
      if (!pole.device_id) continue;
      const seq = (parseInt(pole.last_seq ?? '0', 10) || 0) + 1;
      const event = Math.random() < 0.5 ? 'power_restored' : 'boot';
      await this.ingest.ingestOne({
        device_id: pole.device_id,
        pole_id: pole.pole_id,
        event,
        energized: true,
        ts: new Date().toISOString(),
        seq,
        battery_mv: 3500 + Math.floor(Math.random() * 400),
        rssi: -75 - Math.floor(Math.random() * 15),
        fw: pole.fw ?? '1.4.2',
      });
      sent++;
    }
    return sent;
  }
}

interface TelemetryPayload {
  device_id: string;
  pole_id: string;
  event: string;
  energized: boolean | null;
  ts: string;
  seq: number;
  battery_mv?: number;
  rssi?: number;
  fw?: string;
  _deliveryDelay?: number;
  _isDuplicate?: boolean;
  _duplicateSeq?: number;
}
