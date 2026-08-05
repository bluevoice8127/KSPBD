import { Router, Request, Response } from 'express';
import { TicketService } from '../services/TicketService';
import { AiService } from '../services/AiService';
import { pool } from '../config/db';

const router = Router();

/** GET /api/v1/incidents — list open incidents (paginated) */
router.get('/', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string ?? '50', 10), 200);
    const offset = parseInt(req.query.offset as string ?? '0', 10);
    const tickets = TicketService.getInstance();
    const incidents = await tickets.listOpen(limit, offset);
    return res.json({ incidents, limit, offset });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/incidents/map — lightweight list for map markers */
router.get('/map', async (_req: Request, res: Response) => {
  try {
    const tickets = TicketService.getInstance();
    const incidents = await tickets.getAllForMap();
    return res.json(incidents);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /api/v1/incidents/:id */
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const tickets = TicketService.getInstance();
    const incident = await tickets.getById(req.params.id);
    if (!incident) return res.status(404).json({ error: 'Not found' });
    return res.json(incident);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** PATCH /api/v1/incidents/:id/state — transition state */
router.patch('/:id/state', async (req: Request, res: Response) => {
  const { state, reason } = req.body;
  if (!state) return res.status(400).json({ error: 'state required' });

  try {
    const tickets = TicketService.getInstance();
    const result = await tickets.transition(req.params.id, state, 'operator', reason);
    if (!result.ok) return res.status(409).json({ error: result.error });
    return res.json(result.incident);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** POST /api/v1/incidents/:id/summarize — generate AI summary */
router.post('/:id/summarize', async (req: Request, res: Response) => {
  try {
    const tickets = TicketService.getInstance();
    const incident = await tickets.getById(req.params.id);
    if (!incident) return res.status(404).json({ error: 'Not found' });

    const ai = AiService.getInstance();
    const result = await ai.summarize({
      type: incident['type'] as string,
      state: incident['state'] as string,
      feederId: incident['feeder_id'] as string | null,
      dtId: incident['dt_id'] as string | null,
      faultLat: incident['fault_lat'] as number,
      faultLon: incident['fault_lon'] as number,
      pincode: incident['pincode'] as string | null,
      affectedHouseholds: incident['affected_households'] as number,
      affectedPoleCount: (incident['affected_pole_ids'] as string[]).length,
      confidence: incident['confidence'] as number,
      confidenceReasons: incident['confidence_reasons'] as Array<{ factor: string; delta: number }>,
      topologySource: incident['topology_source'] as string,
      boundaryApproximate: incident['boundary_approximate'] as boolean,
      createdAt: incident['created_at'] as string,
      upstreamPoleId: incident['upstream_pole_id'] as string | null,
      downstreamPoleId: incident['downstream_pole_id'] as string | null,
      ward: null,
    });

    // Persist summary to the incident
    await pool.query(
      `UPDATE incidents SET ai_summary=$1, ai_summary_source=$2, dispatch_note=$3, updated_at=now() WHERE id=$4`,
      [result.summary, result.source, result.dispatchNote, req.params.id]
    );

    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
