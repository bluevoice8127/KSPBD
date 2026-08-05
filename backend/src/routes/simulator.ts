import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { SimulatorService } from '../services/SimulatorService';
import { pool } from '../config/db';

const router = Router();

const InjectSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('span'), downstream_pole_id: z.string() }),
  z.object({ type: z.literal('dt'), dt_id: z.string() }),
  z.object({ type: z.literal('feeder'), feeder_id: z.string() }),
  z.object({ type: z.literal('device_death'), pole_id: z.string() }),
  z.object({
    type: z.literal('scheduled_outage'),
    scope: z.enum(['feeder', 'dt']),
    target_id: z.string(),
    duration_minutes: z.number().int().positive().default(60),
  }),
]);

/** POST /api/v1/simulator/inject */
router.post('/inject', async (req: Request, res: Response) => {
  const parsed = InjectSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid payload', details: parsed.error.flatten() });
  }

  const sim = SimulatorService.getInstance();
  try {
    let result: unknown;
    switch (parsed.data.type) {
      case 'span':
        result = await sim.injectSpanFault(parsed.data.downstream_pole_id);
        break;
      case 'dt':
        result = await sim.injectDtFault(parsed.data.dt_id);
        break;
      case 'feeder':
        result = await sim.injectFeederFault(parsed.data.feeder_id);
        break;
      case 'device_death':
        await sim.injectDeviceDeath(parsed.data.pole_id);
        result = { message: 'Device death injected', pole_id: parsed.data.pole_id };
        break;
      case 'scheduled_outage':
        const outageId = await sim.injectScheduledOutage(
          parsed.data.scope, parsed.data.target_id, parsed.data.duration_minutes
        );
        result = { outage_id: outageId };
        break;
    }
    return res.json({ ok: true, ...result as Record<string, unknown> });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** POST /api/v1/simulator/repair */
router.post('/repair', async (req: Request, res: Response) => {
  const { incident_id } = req.body;
  if (!incident_id) return res.status(400).json({ error: 'incident_id required' });

  try {
    const sim = SimulatorService.getInstance();
    const result = await sim.repair(incident_id);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/simulator/network — summary for the simulator UI */
router.get('/network', async (_req: Request, res: Response) => {
  try {
    const { rows: feeders } = await pool.query('SELECT * FROM feeders');
    const { rows: dts } = await pool.query(
      'SELECT dt_id, feeder_id, lat, lon, households_served FROM distribution_transformers'
    );
    const { rows: poles } = await pool.query(
      `SELECT p.pole_id, p.lat, p.lon, p.dt_id, p.feeder_id, p.device_id,
              ps.energized, ps.dark_detected_by
       FROM poles p
       LEFT JOIN pole_status ps ON ps.pole_id = p.pole_id`
    );
    return res.json({ feeders, dts, poles });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
