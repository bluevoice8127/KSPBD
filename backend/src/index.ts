import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import { env } from './config/env';
import { pool, runMigrations } from './config/db';
import { initWebSocket } from './utils/websocket';
import { runSeed } from './scripts/seed';
import { TopologyService } from './services/TopologyService';
import { LocalizationService } from './services/LocalizationService';
import { TicketService } from './services/TicketService';
import { IngestService } from './services/IngestService';
import { SimulatorService } from './services/SimulatorService';
import { startHeartbeatWatchdog } from './jobs/HeartbeatWatchdog';

import ingestRouter from './routes/ingest';
import incidentsRouter from './routes/incidents';
import topologyRouter from './routes/topology';
import simulatorRouter from './routes/simulator';
import outagesRouter from './routes/outages';

async function bootstrap(): Promise<void> {
  // ── 1. Migrate database ──
  await runMigrations();

  // ── 2. Seed synthetic data if enabled ──
  if (env.seedOnStart) {
    await runSeed();
  }

  // ── 3. Boot services ──
  const topology = TopologyService.getInstance();
  await topology.loadAll();

  const localization = LocalizationService.getInstance(topology);
  const tickets = TicketService.getInstance(localization);
  const ingest = IngestService.getInstance();
  ingest.init(localization, tickets);
  ingest.startFlushLoop();

  // Wire SimulatorService (needs ingest)
  SimulatorService.getInstance(ingest);

  // ── 4. Build Express app ──
  const app = express();

  app.use(cors({ origin: env.frontendUrl, credentials: true }));
  app.use(express.json({ limit: '5mb' }));

  // Health check (used by docker-compose)
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', ts: new Date().toISOString() });
  });

  // Routes
  app.use('/api/v1/telemetry', ingestRouter);
  app.use('/api/v1/incidents', incidentsRouter);
  app.use('/api/v1/topology', topologyRouter);
  app.use('/api/v1/simulator', simulatorRouter);
  app.use('/api/v1/outages', outagesRouter);

  // 404 fallback
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

  // ── 5. HTTP server + WebSocket ──
  const server = http.createServer(app);
  initWebSocket(server);

  server.listen(env.port, '0.0.0.0', () => {
    console.log(`[server] KSPBD backend listening on port ${env.port}`);
    console.log(`[server] WebSocket on ws://0.0.0.0:${env.port}/ws`);
    console.log(`[server] Node env: ${env.nodeEnv}`);
    console.log(`[server] AI feature: ${env.openaiApiKey ? 'enabled (gpt-4o-mini)' : 'disabled (template fallback)'}`);
  });

  // ── 6. Start watchdog ──
  startHeartbeatWatchdog(localization);

  // Graceful shutdown
  process.on('SIGTERM', async () => {
    console.log('[server] SIGTERM received, shutting down gracefully...');
    server.close(() => pool.end().then(() => process.exit(0)));
  });
}

bootstrap().catch((err) => {
  console.error('[server] FATAL during bootstrap:', err);
  process.exit(1);
});
