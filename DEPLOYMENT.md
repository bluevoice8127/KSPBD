# DEPLOYMENT

## Prerequisites

- **Docker Desktop** 4.x or later (includes Compose v2)
- **8 GB RAM** available for Docker
- Ports **4000**, **5173**, **5432** free

## One-Command Start

```bash
git clone <repo-url> KSPBD
cd KSPBD
cp .env.example .env
docker compose up --build
```

Wait ~60 seconds for the seed to complete. You will see:

```
kspbd_backend | [seed] seeding complete ✓
kspbd_backend | [seed] topology inference accuracy (18 DTs): F1 79.2%
kspbd_backend | [server] KSPBD backend listening on port 4000
```

Then open **http://localhost:5173**.

## Environment Variables

All variables have safe defaults — the system works out of the box without editing `.env`.

| Variable | Default | Required | Description |
|---|---|---|---|
| `POSTGRES_USER` | `kspbd` | No | DB username |
| `POSTGRES_PASSWORD` | `kspbd` | No | DB password |
| `POSTGRES_DB` | `kspbd` | No | DB name |
| `POSTGRES_PORT` | `5432` | No | Host port for PostgreSQL |
| `PORT` | `4000` | No | Backend API port |
| `NODE_ENV` | `development` | No | Runtime environment |
| `OPENAI_API_KEY` | _(empty)_ | No | Enables AI summaries; system works without it |
| `HEARTBEAT_TIMEOUT_MINUTES` | `30` | No | Threshold to detect FW1.2 silent poles |
| `SEED_ON_START` | `true` | No | Set to `false` after first boot to skip re-seeding |
| `FRONTEND_URL` | `http://localhost:5173` | No | CORS allowed origin |
| `VITE_API_URL` | `http://localhost:4000` | No | API base URL seen by the browser |
| `VITE_WS_URL` | `ws://localhost:4000` | No | WebSocket URL seen by the browser |
| `FRONTEND_PORT` | `5173` | No | Host port for the Vite dev server |

## Verifying the Deployment

```bash
# Check all containers are healthy
docker compose ps

# Test the health endpoint
curl http://localhost:4000/api/health
# → {"status":"ok","ts":"..."}

# Check incident count (should be 0 on fresh seed)
curl http://localhost:4000/api/v1/incidents | jq '.incidents | length'

# Inject a test fault
curl -X POST http://localhost:4000/api/v1/simulator/inject \
  -H "Content-Type: application/json" \
  -d '{"type":"dt","dt_id":"SD01-DT01"}'

# Within 15s, incidents should appear:
curl http://localhost:4000/api/v1/incidents | jq '.incidents[0].type'
# → "dt"

# Repair the fault
INCIDENT_ID=$(curl -s http://localhost:4000/api/v1/incidents | jq -r '.incidents[0].id')
curl -X POST http://localhost:4000/api/v1/simulator/repair \
  -H "Content-Type: application/json" \
  -d "{\"incident_id\":\"$INCIDENT_ID\"}"

# Within 120s, the ticket should auto-verify:
curl http://localhost:4000/api/v1/incidents/$INCIDENT_ID | jq '.state'
# → "verified"
```

## Troubleshooting

### Port conflict
```
Error: address already in use 0.0.0.0:5432
```
Another PostgreSQL is running. Either stop it, or change `POSTGRES_PORT` in `.env`:
```env
POSTGRES_PORT=5433
```

### Backend won't start — "DATABASE_URL not set"
The backend started before the DB was healthy. Run:
```bash
docker compose down && docker compose up
```
The `depends_on: condition: service_healthy` in `docker-compose.yml` prevents this, but a stale container state can cause it.

### Seed ran but map is empty
The frontend loaded before the backend finished seeding. Reload the page, or wait for the `[seed] seeding complete ✓` log line.

### WebSocket shows "Offline" in the UI header
The WS connection failed. Check:
1. Backend is healthy: `curl http://localhost:4000/api/health`
2. If behind a reverse proxy (nginx, Caddy), ensure WebSocket upgrade headers are forwarded:
   ```nginx
   proxy_http_version 1.1;
   proxy_set_header Upgrade $http_upgrade;
   proxy_set_header Connection "upgrade";
   ```

### CORS errors in browser console
`FRONTEND_URL` in `.env` doesn't match the origin the browser is using. Set it to the exact URL including protocol and port:
```env
FRONTEND_URL=http://localhost:5173
```

### Cold start: "Cannot find module 'ts-node'"
```bash
docker compose down
docker compose build --no-cache
docker compose up
```

### "Topology inference accuracy" shows 0 DTs
The seed hasn't run yet, or `SEED_ON_START=false`. Trigger manually:
```bash
docker compose exec backend npm run start
```
Or set `SEED_ON_START=true` and restart.

### Migration failed
If you see `relation "X" already exists`, the migration is idempotent (uses `IF NOT EXISTS`) and this should be harmless. If a migration panics and leaves a partial schema:
```bash
docker compose down -v   # deletes the volume — DESTRUCTIVE
docker compose up --build
```

## Stopping

```bash
docker compose down          # stops containers, preserves data
docker compose down -v       # stops containers AND deletes data volume
```
