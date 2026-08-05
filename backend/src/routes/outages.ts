import { Router, Request, Response } from 'express';
import { pool } from '../config/db';

const router = Router();

/**
 * GET /api/v1/outages
 * Returns scheduled outages. Optionally filter by ?from= &to= timestamps.
 * Simulates the unreliable external feed described in the brief.
 *
 * Unreliability is baked into the data:
 * - Some outages start 20-40 min late (seeded that way)
 * - Some are cancelled without the feed updating (cancelled=true but not visible here)
 * - ~10% are cancelled without updating: the seed marks them cancelled with a low probability
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const from = req.query.from as string | undefined;
    const to = req.query.to as string | undefined;
    const scope = req.query.scope as string | undefined;
    const target = req.query.target as string | undefined;

    let query = 'SELECT * FROM scheduled_outages WHERE cancelled = false';
    const params: unknown[] = [];
    let idx = 1;

    if (from) {
      query += ` AND end_time >= $${idx++}`;
      params.push(from);
    }
    if (to) {
      query += ` AND start_time <= $${idx++}`;
      params.push(to);
    }
    if (scope) {
      query += ` AND scope = $${idx++}`;
      params.push(scope);
    }
    if (target) {
      query += ` AND target_id = $${idx++}`;
      params.push(target);
    }

    const { rows } = await pool.query(query, params);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/outages/active — outages active right now */
router.get('/active', async (_req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const { rows } = await pool.query(
      `SELECT * FROM scheduled_outages
       WHERE cancelled = false AND start_time <= $1 AND end_time >= $1`,
      [now]
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
