import cron from 'node-cron';
import { pool } from '../config/db';
import { env } from '../config/env';
import { LocalizationService } from '../services/LocalizationService';

/**
 * HeartbeatWatchdog — runs every 5 minutes.
 *
 * Finds poles whose last_heartbeat_at has exceeded the timeout threshold
 * (default 30 min). These are likely dark — either FW 1.2 devices that never
 * send power_lost, or ~30% of FW ≥ 1.3 devices that missed their dying-gasp.
 *
 * On detection: updates pole_status.dark_detected_by = 'timeout' and
 * re-runs localization for affected DTs.
 */
export function startHeartbeatWatchdog(localization: LocalizationService): void {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runWatchdogTick(localization);
    } catch (err) {
      console.error('[watchdog] error:', (err as Error).message);
    }
  });
  console.log('[watchdog] heartbeat watchdog started (every 5 min)');
}

async function runWatchdogTick(localization: LocalizationService): Promise<void> {
  const timeoutMs = env.heartbeatTimeoutMinutes * 60 * 1000;
  const cutoffTime = new Date(Date.now() - timeoutMs).toISOString();

  // Find poles that are currently marked live but haven't heartbeated in time
  const { rows } = await pool.query<{ pole_id: string; dt_id: string }>(
    `SELECT ps.pole_id, p.dt_id
     FROM pole_status ps
     JOIN poles p ON p.pole_id = ps.pole_id
     WHERE ps.energized = true
       AND ps.last_heartbeat_at IS NOT NULL
       AND ps.last_heartbeat_at < $1
       AND ps.dark_detected_by IS DISTINCT FROM 'timeout'`,
    [cutoffTime]
  );

  if (rows.length === 0) return;

  console.log(`[watchdog] ${rows.length} pole(s) missed heartbeat — flagging as timeout-dark`);

  // Mark them as timeout-dark
  const poleIds = rows.map((r) => r.pole_id);
  await pool.query(
    `UPDATE pole_status
     SET dark_detected_by = 'timeout', updated_at = now()
     WHERE pole_id = ANY($1)`,
    [poleIds]
  );

  // Re-run localization for affected DTs
  const dtIds = [...new Set(rows.map((r) => r.dt_id))];
  await localization.run(dtIds);
}
