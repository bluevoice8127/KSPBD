import { pool } from '../config/db';
import { LocalizationService } from './LocalizationService';
import { TicketService } from './TicketService';
import { broadcast } from '../utils/websocket';

export interface RawTelemetry {
  device_id: string;
  pole_id: string;
  event: string;
  energized: boolean | null;
  ts: string;
  seq: number;
  battery_mv?: number | null;
  rssi?: number | null;
  fw?: string | null;
}

/**
 * IngestService handles telemetry receipt, deduplication, and
 * triggering downstream localization.
 *
 * Two paths:
 * - ingestOne(): single event (used by simulator internally)
 * - flushBatch(): bulk insert of queued events (used by ingest route)
 *
 * Dedup: INSERT ... ON CONFLICT (device_id, seq) DO NOTHING
 * State update: only advances pole_status when incoming seq > stored seq
 */
export class IngestService {
  private static instance: IngestService;
  private queue: RawTelemetry[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private localization!: LocalizationService;
  private tickets!: TicketService;

  static getInstance(): IngestService {
    if (!IngestService.instance) IngestService.instance = new IngestService();
    return IngestService.instance;
  }

  /** Wire in dependent services (avoids circular construction) */
  init(localization: LocalizationService, tickets: TicketService): void {
    this.localization = localization;
    this.tickets = tickets;
  }

  /** Start the batch flush timer (50ms interval → ~500 msg/s burst absorption) */
  startFlushLoop(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.queue.length > 0) this.flushBatch().catch(console.error);
    }, 50);
  }

  /** Enqueue a single event for batched insert */
  enqueue(payload: RawTelemetry): void {
    this.queue.push(payload);
  }

  /** Insert a single event immediately (used by simulator) */
  async ingestOne(payload: RawTelemetry): Promise<void> {
    await this.persistEvent(payload);
    await this.updatePoleStatus(payload);
    await this.triggerLocalization([payload.pole_id]);
  }

  // ----------------------------------------------------------------
  // Internal batch flush
  // ----------------------------------------------------------------

  private async flushBatch(): Promise<void> {
    const batch = this.queue.splice(0, this.queue.length);
    if (batch.length === 0) return;

    const accepted: RawTelemetry[] = [];

    // Bulk insert using individual ON CONFLICT — pg-format for safety
    for (const ev of batch) {
      try {
        const res = await pool.query(
          `INSERT INTO pole_events (device_id, pole_id, event, energized, ts, seq, battery_mv, rssi, fw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (device_id, seq) DO NOTHING
           RETURNING id`,
          [
            ev.device_id, ev.pole_id, ev.event,
            ev.energized, ev.ts, ev.seq,
            ev.battery_mv ?? null, ev.rssi ?? null, ev.fw ?? null,
          ]
        );
        if (res.rowCount && res.rowCount > 0) {
          accepted.push(ev);
        }
      } catch (_) {
        // Ignore individual insert errors (malformed data)
      }
    }

    if (accepted.length === 0) return;

    // Update pole_status for each accepted event (only if seq advances)
    for (const ev of accepted) {
      await this.updatePoleStatus(ev);
    }

    // Trigger localization for distinct affected DTs
    const poleIds = [...new Set(accepted.map((e) => e.pole_id))];
    await this.triggerLocalization(poleIds);

    // Auto-verify on restoration events
    const restoredPoles = accepted
      .filter((e) => e.event === 'power_restored' || e.event === 'boot')
      .map((e) => e.pole_id);
    if (restoredPoles.length > 0) {
      await this.tickets.checkAndAutoVerify(restoredPoles);
    }
  }

  private async persistEvent(ev: RawTelemetry): Promise<boolean> {
    const res = await pool.query(
      `INSERT INTO pole_events (device_id, pole_id, event, energized, ts, seq, battery_mv, rssi, fw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (device_id, seq) DO NOTHING
       RETURNING id`,
      [
        ev.device_id, ev.pole_id, ev.event,
        ev.energized, ev.ts, ev.seq,
        ev.battery_mv ?? null, ev.rssi ?? null, ev.fw ?? null,
      ]
    );
    return (res.rowCount ?? 0) > 0;
  }

  private async updatePoleStatus(ev: RawTelemetry): Promise<void> {
    // Only advance status if this event's seq is higher than stored
    const isHb = ev.event === 'heartbeat';
    const darkDetectedBy = ev.event === 'power_lost' ? 'event' : null;

    await pool.query(
      `INSERT INTO pole_status (pole_id, device_id, energized, last_seq, last_heartbeat_at, last_event, fw, dark_detected_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
       ON CONFLICT (pole_id) DO UPDATE SET
         device_id = EXCLUDED.device_id,
         energized = CASE WHEN pole_status.last_seq < EXCLUDED.last_seq THEN EXCLUDED.energized ELSE pole_status.energized END,
         last_seq = GREATEST(pole_status.last_seq, EXCLUDED.last_seq),
         last_heartbeat_at = CASE WHEN $9 AND pole_status.last_seq < EXCLUDED.last_seq THEN now() ELSE pole_status.last_heartbeat_at END,
         last_event = CASE WHEN pole_status.last_seq < EXCLUDED.last_seq THEN EXCLUDED.last_event ELSE pole_status.last_event END,
         fw = COALESCE(EXCLUDED.fw, pole_status.fw),
         dark_detected_by = CASE WHEN pole_status.last_seq < EXCLUDED.last_seq THEN EXCLUDED.dark_detected_by ELSE pole_status.dark_detected_by END,
         updated_at = now()`,
      [
        ev.pole_id, ev.device_id,
        ev.energized,
        ev.seq,
        isHb ? new Date().toISOString() : null,
        ev.event, ev.fw ?? null,
        darkDetectedBy,
        isHb,
      ]
    );
  }

  private async triggerLocalization(poleIds: string[]): Promise<void> {
    if (!this.localization) return;
    // Get distinct DT IDs for these poles
    const { rows } = await pool.query(
      'SELECT DISTINCT dt_id FROM poles WHERE pole_id = ANY($1)',
      [poleIds]
    );
    const dtIds = rows.map((r: { dt_id: string }) => r.dt_id);
    if (dtIds.length === 0) return;

    const boundaries = await this.localization.run(dtIds);
    if (boundaries.length > 0) {
      broadcast({ type: 'incident_created', data: boundaries });
    }
  }
}
