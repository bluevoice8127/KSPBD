import { pool, withTransaction } from '../config/db';
import { LocalizationService } from './LocalizationService';
import { broadcast } from '../utils/websocket';

export type IncidentState =
  | 'detected'
  | 'acknowledged'
  | 'crew_assigned'
  | 'resolved'
  | 'verified'
  | 'closed';

// Valid state transitions
const TRANSITIONS: Record<IncidentState, IncidentState[]> = {
  detected: ['acknowledged', 'verified', 'closed'],
  acknowledged: ['crew_assigned', 'verified', 'closed'],
  crew_assigned: ['resolved', 'verified', 'closed'],
  resolved: ['verified', 'detected'], // 'detected' = rollback if poles still dark
  verified: ['closed'],
  closed: [],
};

export class TicketService {
  private static instance: TicketService;
  private localization: LocalizationService;

  constructor(localization: LocalizationService) {
    this.localization = localization;
  }

  static getInstance(localization?: LocalizationService): TicketService {
    if (!TicketService.instance) {
      if (!localization) throw new Error('localization required on first call');
      TicketService.instance = new TicketService(localization);
    }
    return TicketService.instance;
  }

  // ----------------------------------------------------------------
  // State transitions
  // ----------------------------------------------------------------

  async transition(
    incidentId: string,
    toState: IncidentState,
    changedBy = 'operator',
    reason?: string
  ): Promise<{ ok: boolean; error?: string; incident?: Record<string, unknown> | null }> {
    const { rows } = await pool.query(
      'SELECT id, state, affected_pole_ids FROM incidents WHERE id = $1',
      [incidentId]
    );
    if (rows.length === 0) return { ok: false, error: 'Incident not found' };

    const current = rows[0];
    const fromState = current.state as IncidentState;

    if (!TRANSITIONS[fromState].includes(toState)) {
      return {
        ok: false,
        error: `Cannot transition from ${fromState} to ${toState}`,
      };
    }

    // Guard: reject manual 'resolved' if telemetry still shows dark poles
    if (toState === 'resolved') {
      const stillDark = await this.checkStillDark(current.affected_pole_ids);
      if (stillDark.length > 0) {
        return {
          ok: false,
          error: `Cannot mark resolved — ${stillDark.length} pole(s) still dark: ${stillDark.slice(0, 5).join(', ')}`,
        };
      }
    }

    await withTransaction(async (client) => {
      const resolvedAt = toState === 'resolved' ? 'now()' : 'resolved_at';
      const verifiedAt = toState === 'verified' ? 'now()' : 'verified_at';

      await client.query(
        `UPDATE incidents SET state=$1, updated_at=now(),
           resolved_at=${resolvedAt}, verified_at=${verifiedAt}
         WHERE id=$2`,
        [toState, incidentId]
      );
      await client.query(
        `INSERT INTO incident_history (incident_id, from_state, to_state, changed_by, reason)
         VALUES ($1,$2,$3,$4,$5)`,
        [incidentId, fromState, toState, changedBy, reason ?? null]
      );
    });

    const updated = await this.getById(incidentId);
    broadcast({ type: 'incident_updated', data: updated });

    return { ok: true, incident: updated };
  }

  // ----------------------------------------------------------------
  // Telemetry-driven auto-verification
  // ----------------------------------------------------------------

  /**
   * Called after restoration telemetry arrives.
   * Checks all open/resolved incidents for affected pole overlap
   * and auto-verifies those where all poles are now live.
   */
  async checkAndAutoVerify(poleIds: string[]): Promise<void> {
    // Find open incidents touching these poles
    const { rows } = await pool.query(
      `SELECT id, affected_pole_ids FROM incidents
       WHERE state IN ('detected','acknowledged','crew_assigned','resolved')
         AND affected_pole_ids && $1::text[]`,
      [poleIds]
    );

    for (const row of rows) {
      const restored = await this.localization.checkRestoration(row.id);
      if (restored) {
        await this.transition(row.id, 'verified', 'system', 'all_poles_restored_by_telemetry');
        console.log(`[tickets] auto-verified incident ${row.id}`);
      }
    }
  }

  // ----------------------------------------------------------------
  // Listing and fetching
  // ----------------------------------------------------------------

  async listOpen(limit = 50, offset = 0): Promise<Record<string, unknown>[]> {
    const { rows } = await pool.query(
      `SELECT i.*,
              COALESCE(p_up.lat, i.fault_lat) as upstream_lat,
              COALESCE(p_up.lon, i.fault_lon) as upstream_lon,
              COALESCE(p_down.lat, i.fault_lat) as downstream_lat,
              COALESCE(p_down.lon, i.fault_lon) as downstream_lon
       FROM incidents i
       LEFT JOIN poles p_up   ON p_up.pole_id   = i.upstream_pole_id
       LEFT JOIN poles p_down ON p_down.pole_id = i.downstream_pole_id
       WHERE i.state NOT IN ('closed')
       ORDER BY
         CASE i.type WHEN 'feeder' THEN 0 WHEN 'dt' THEN 1 ELSE 2 END,
         i.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return rows;
  }

  async getById(id: string): Promise<Record<string, unknown> | null> {
    const { rows } = await pool.query(
      `SELECT i.*,
              p_up.lat as upstream_lat, p_up.lon as upstream_lon,
              p_down.lat as downstream_lat, p_down.lon as downstream_lon,
              dt.capacity_kva, dt.households_served as dt_households
       FROM incidents i
       LEFT JOIN poles p_up   ON p_up.pole_id   = i.upstream_pole_id
       LEFT JOIN poles p_down ON p_down.pole_id = i.downstream_pole_id
       LEFT JOIN distribution_transformers dt ON dt.dt_id = i.dt_id
       WHERE i.id = $1`,
      [id]
    );
    if (rows.length === 0) return null;

    // Attach history
    const { rows: history } = await pool.query(
      'SELECT * FROM incident_history WHERE incident_id = $1 ORDER BY changed_at ASC',
      [id]
    );

    // Attach current pole statuses
    const incident = rows[0];
    const { rows: statuses } = await pool.query(
      `SELECT ps.*, p.lat, p.lon, p.ward
       FROM pole_status ps
       JOIN poles p ON p.pole_id = ps.pole_id
       WHERE ps.pole_id = ANY($1)`,
      [incident.affected_pole_ids]
    );

    return { ...incident, history, affectedPoleStatuses: statuses };
  }

  async getAllForMap(): Promise<Record<string, unknown>[]> {
    const { rows } = await pool.query(
      `SELECT id, type, state, fault_lat, fault_lon, affected_households,
              confidence, topology_source, boundary_approximate,
              suppressed_by_outage, created_at, upstream_pole_id, downstream_pole_id
       FROM incidents
       WHERE state NOT IN ('closed')
       ORDER BY created_at DESC`
    );
    return rows;
  }

  // ----------------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------------

  private async checkStillDark(poleIds: string[]): Promise<string[]> {
    const { rows } = await pool.query(
      `SELECT pole_id FROM pole_status
       WHERE pole_id = ANY($1) AND (energized = false OR energized IS NULL)`,
      [poleIds]
    );
    return rows.map((r: { pole_id: string }) => r.pole_id);
  }
}
