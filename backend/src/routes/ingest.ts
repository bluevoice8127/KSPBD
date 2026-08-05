import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { IngestService, RawTelemetry } from '../services/IngestService';

const router = Router();

const TelemetrySchema = z.object({
  device_id: z.string().min(1),
  pole_id: z.string().min(1),
  event: z.enum(['heartbeat', 'power_lost', 'power_restored', 'boot']),
  energized: z.boolean().nullable().optional(),
  ts: z.string(),
  seq: z.number().int().nonnegative(),
  battery_mv: z.number().int().optional().nullable(),
  rssi: z.number().int().optional().nullable(),
  fw: z.string().optional().nullable(),
});

/**
 * POST /api/v1/telemetry
 * Accept a single telemetry event. Enqueues for batch insert (50ms flush).
 * Returns 202 Accepted immediately — processing is async.
 */
router.post('/', (req: Request, res: Response) => {
  const parsed = TelemetrySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid payload', details: parsed.error.flatten() });
  }
  const ingest = IngestService.getInstance();
  ingest.enqueue(parsed.data as RawTelemetry);
  return res.status(202).json({ status: 'queued', seq: parsed.data.seq });
});

/**
 * POST /api/v1/telemetry/batch
 * Accept an array of telemetry events. Each is validated individually.
 */
router.post('/batch', (req: Request, res: Response) => {
  if (!Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Body must be an array' });
  }

  const ingest = IngestService.getInstance();
  let accepted = 0;
  const errors: Array<{ index: number; error: string }> = [];

  for (let i = 0; i < req.body.length; i++) {
    const parsed = TelemetrySchema.safeParse(req.body[i]);
    if (parsed.success) {
      ingest.enqueue(parsed.data as RawTelemetry);
      accepted++;
    } else {
      errors.push({ index: i, error: parsed.error.message });
    }
  }

  return res.status(202).json({ status: 'queued', accepted, errors });
});

export default router;
