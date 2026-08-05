import { Router, Request, Response } from 'express';
import { pool } from '../config/db';
import { TopologyService } from '../services/TopologyService';

const router = Router();

/** GET /api/v1/topology/poles — all poles with status overlay */
router.get('/poles', async (_req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.pole_id, p.lat, p.lon, p.dt_id, p.feeder_id, p.device_id, p.pincode, p.ward,
              ps.energized, ps.last_heartbeat_at, ps.dark_detected_by, ps.updated_at
       FROM poles p
       LEFT JOIN pole_status ps ON ps.pole_id = p.pole_id
       ORDER BY p.feeder_id, p.dt_id`
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/topology/dts — all DTs with their poles */
router.get('/dts', async (_req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT dt.*, f.name as feeder_name,
              COUNT(p.pole_id)::int as pole_count
       FROM distribution_transformers dt
       JOIN feeders f ON f.feeder_id = dt.feeder_id
       LEFT JOIN poles p ON p.dt_id = dt.dt_id
       GROUP BY dt.dt_id, f.name
       ORDER BY dt.feeder_id, dt.dt_id`
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/topology/feeders */
router.get('/feeders', async (_req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT f.*,
              COUNT(DISTINCT dt.dt_id)::int as dt_count,
              COUNT(p.pole_id)::int as pole_count,
              SUM(dt.households_served)::int as total_households
       FROM feeders f
       LEFT JOIN distribution_transformers dt ON dt.feeder_id = f.feeder_id
       LEFT JOIN poles p ON p.feeder_id = f.feeder_id
       GROUP BY f.feeder_id`
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/topology/edges/:dtId — topology edges for one DT (for map rendering) */
router.get('/edges/:dtId', async (req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT te.parent_id, te.child_pole_id, te.edge_type, te.confidence, te.distance_m,
              pc.lat as child_lat, pc.lon as child_lon,
              pp.lat as parent_lat, pp.lon as parent_lon
       FROM topology_edges te
       JOIN poles pc ON pc.pole_id = te.child_pole_id
       LEFT JOIN poles pp ON pp.pole_id = te.parent_id
       WHERE te.dt_id = $1`,
      [req.params.dtId]
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/topology/inference-accuracy */
router.get('/inference-accuracy', async (_req: Request, res: Response) => {
  try {
    const result = await TopologyService.validateInference();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
