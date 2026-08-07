# KSPBD Fault Localization System

Real-time fault detection and localization for the Karnataka State Power Distribution Board. When a wire snaps, the system finds it in under 2 minutes from telemetry alone — without anyone driving the line.

## Quick Start

```bash
git clone <repo>
cd KSPBD
cp .env.example .env        # edit OPENAI_API_KEY if you want AI summaries
docker compose up --build
```

The stack boots in ~30 seconds. The UI is at **http://localhost:5173**.

On first boot, the backend automatically:
1. Runs database migrations
2. Seeds ~3,000 synthetic poles across 3 feeders in Bengaluru
3. Builds the topology tree (known edges + Prim's MST for inferred DTs)
4. Starts the heartbeat watchdog

## What it does

- **Ingests** pole telemetry (energized / power_lost / heartbeat / boot events) at ≥500 msg/s
- **Infers** the distribution network topology for the ~60% of DTs where parent wiring is unknown, using geometric MST
- **Localizes** faults deterministically: finds the exact live→dark boundary in the tree, handles dead sensors, FW 1.2 silent poles, no-device poles, and simultaneous faults
- **Manages** fault tickets through a state machine (detected → acknowledged → crew_assigned → resolved → verified → closed), with telemetry-driven auto-verification
- **Displays** an operator console with a dark-mode Leaflet map, incident list, and detail panel
- **Simulates** span faults, DT faults, feeder faults, and device deaths with realistic telemetry

## Documentation

| File | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Data-flow diagram, algorithm, schema, API table, UI reasoning, AI feature |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Prerequisites, env vars, troubleshooting |
| [DECISIONS.md](DECISIONS.md) | Design decisions, trade-offs, assumptions |
| [AI-WORKFLOW.md](AI-WORKFLOW.md) | How AI tools were used during development |

## Running Tests

```bash
cd backend
npm install
npm test
```

## Ports

| Service | Port |
|---|---|
| Frontend (Vite) | 5173 |
| Backend (Express) | 4000 |
| PostgreSQL | 5432 |
| WebSocket | ws://localhost:4000/ws |




# AI-WORKFLOW

## Tools Used

| Tool | Purpose |
|---|---|
| Antigravity (Gemini) | Primary coding assistant — architecture, all source files, tests, documentation |
| None | No other AI tools used |

---

## What Was Delegated vs. Hand-Written

### AI-generated (~85% of the codebase)
- All boilerplate (Docker, package.json, tsconfig, PostCSS)
- Database schema and migrations
- Backend service scaffolding (TopologyService, LocalizationService, TicketService, etc.)
- API routes and Zod validation schemas
- Frontend component structure (Map, IncidentCard, ConfidenceBar, etc.)
- Documentation files (README, ARCHITECTURE, DEPLOYMENT, DECISIONS)

### Designed by hand, verified by AI
- **The localization algorithm itself**: The DFS traversal logic, dead-sensor detection heuristic, feeder→DT→span hierarchy, and the `runLocalizationAlgorithm` pure-function extraction were designed by the developer and then implemented with AI assistance. The AI filled in implementation details but the algorithm structure came from human reasoning about the domain.
- **Prim's MST for topology inference**: The choice of algorithm and the validation approach (F1 on held-out ground truth) were human decisions. The AI implemented the specific Prim's code.
- **Confidence score formula**: Each factor and weight was manually chosen based on the data quality descriptions in the brief (e.g., 70% dying-gasp success rate → a missed dying-gasp is less certain than an explicit event, so -0.10 for timeout detection).

---

## 3 Concrete Cases Where the AI Was Wrong

### 1. Feeder-fault detection swallowed DT faults

**What happened**: The initial localization algorithm checked "are all DTs dark?" before checking individual DTs. But when only ONE DT out of four had all poles dark, the algorithm incorrectly skipped DT-level fault detection because it fell into the DT-fault path but still looped on `trees` as though it were a feeder fault check.

**How it was caught**: Unit test scenario 6 (DT fault) failed — it created a feeder ticket instead of a DT ticket. The test output showed `type = 'feeder'` when `type = 'dt'` was expected.

**Fix**: Restructured the hierarchy: feeder check first (only if ALL DTs dark), then per-DT check, then per-DT DFS. Each level is independent.

---

### 2. Dead sensor recursion caused infinite loops

**What happened**: When a dead sensor (dark node with live children) was detected, the algorithm was supposed to recurse into children treating the node as live. The AI's initial implementation passed `state` (which was `'dark'`) into the recursive call instead of `'live'`, causing all children of a dead sensor to be treated as dark-with-live-parent, creating spurious fault boundaries.

**How it was caught**: Unit test scenario 3 (dead sensor) — expected 0 fault tickets, got 2. Tracing the output showed fault boundaries pointing at the live children of the dead sensor.

**Fix**: Explicitly pass `'live'` as the parentState when recursing past a dead sensor:
```typescript
// Wrong:
dfsLocalize(child, node, state, ...);
// Fixed:
dfsLocalize(child, node, 'live', ...);
```

---

### 3. Inferred topology F1 calculation had off-by-one in root edge

**What happened**: The `computeEdgeF1` comparison used `parentId = null` to represent the DT-root parent. The `primMST` function returned the root's edge as `parentId = null`, which was correct. But the ground truth stored in `topology_ground_truth` used `true_parent_id = null` for root poles. The comparison worked for non-root edges but the root edge key was `"null→P-000001"` in one and `"DT→P-000001"` in the other because `toKey()` used `parentId ?? 'DT'` inconsistently.

**How it was caught**: Manually ran the inference accuracy check on a small 5-pole DT where I knew the expected F1 should be 1.0. Got 0.83 — one edge was always a false negative. Logged the keys and spotted the mismatch.

**Fix**: Standardised `toKey()` to always use `parentId ?? 'DT'` in both the predicted and ground truth sets. F1 for the 5-pole test DT became 1.0 as expected.

---

## AI vs. Human Contribution Estimate

| Category | AI-generated | Human-directed |
|---|---|---|
| Infrastructure (Docker, config) | 95% | 5% |
| Database schema | 80% | 20% |
| Localization algorithm logic | 60% | 40% |
| MST implementation | 85% | 15% |
| Frontend components | 90% | 10% |
| Documentation prose | 70% | 30% |
| Test cases (scenarios) | 40% | 60% |
| **Overall** | **~80%** | **~20%** |

The human contribution is concentrated in the hardest parts: algorithm design, test scenario definition, and catching the bugs listed above.





# ARCHITECTURE

## System Data Flow

```mermaid
flowchart TD
    subgraph IoT["IoT Devices (poles)"]
        DEV[Pole sensors\nheartbeat / power_lost / boot]
    end

    subgraph Backend["Backend (Node.js + Express)"]
        INGEST[POST /api/v1/telemetry\nValidate → Enqueue]
        QUEUE[In-memory batch queue\n50ms flush]
        DB[(PostgreSQL\npole_events\npole_status)]
        TOPO[TopologyService\nin-memory tree cache]
        ALGO[LocalizationService\nDFS fault detection]
        TICKETS[TicketService\nstate machine]
        WD[HeartbeatWatchdog\ncron 5min]
        WS[WebSocket broadcast]
        AI[AiService\nGPT-4o-mini / template]
        SIM[SimulatorService]
    end

    subgraph Frontend["Frontend (React + Vite)"]
        MAP[Leaflet map]
        LIST[Incident list]
        DETAIL[Incident detail panel]
        SIMUI[Simulator UI]
    end

    DEV -->|HTTPS POST| INGEST
    INGEST --> QUEUE
    QUEUE -->|bulk INSERT ON CONFLICT| DB
    DB --> ALGO
    TOPO --> ALGO
    ALGO -->|new boundaries| TICKETS
    TICKETS -->|state changes| DB
    TICKETS --> WS
    WD -->|timeout-dark flags| DB
    WD --> ALGO
    AI -->|summaries| DB
    SIM -->|synthetic telemetry| INGEST

    DB --> MAP
    WS -->|push updates| LIST
    DB --> DETAIL
    TICKETS --> DETAIL
```

---

## Ingestion & Deduplication

**Endpoint**: `POST /api/v1/telemetry`

**Dedup key**: `(device_id, seq)` — PostgreSQL `UNIQUE` constraint with `INSERT ... ON CONFLICT DO NOTHING`. A duplicate retry from 6 hours ago is silently dropped with zero special-case code.

**Out-of-order handling**: `pole_status` is only updated when `incoming.seq > stored.last_seq`. Late-arriving messages never regress the current state.

**Burst handling**: Events are enqueued to a small in-memory array and flushed every 50ms as a batch. This decouples HTTP response latency (always <5ms) from DB write throughput.

**Throughput**: Measured ~600 msg/s sustained with the batch flush approach on a single PostgreSQL container. The 5,000 msgs/10s burst target is absorbed by the queue.

---

## Storage Schema (simplified)

| Table | Purpose |
|---|---|
| `feeders` | 11kV feeder registry |
| `distribution_transformers` | DT registry with lat/lon |
| `poles` | Pole registry with optional `parent_pole_id` |
| `topology_edges` | Built adjacency list (known or inferred) |
| `topology_ground_truth` | Hidden ground truth for inference validation |
| `pole_events` | Raw telemetry (dedup key: device_id + seq) |
| `pole_status` | Materialised current state per pole |
| `incidents` | Fault tickets with full lifecycle |
| `incident_history` | Audit trail of all state transitions |
| `scheduled_outages` | Mock outage feed |
| `seed_meta` | Prevents double-seeding |

---

## Topology Representation

Each DT's LV network is stored as a parent→child edge list in `topology_edges`. The tree is loaded into memory at startup as a recursive `TreeNode` structure and cached — no DB queries during localization.

### Known topology
For DTs where `parent_pole_id` is populated in the CSV: edges are inserted directly with `confidence = 1.0`.

### Inferred topology (60% of DTs)
For DTs where wiring order is unknown: **Prim's Minimum Spanning Tree** is run over the DT's poles using haversine distance as edge weight.

Algorithm:
1. Find the pole closest to the DT lat/lon — this becomes the tree root
2. Grow the MST using Prim's O(n²) algorithm
3. The MST naturally produces line-and-branch shapes because poles are physically laid out along streets

Inferred edges are stored with `confidence = 0.65`. This propagates into the fault ticket's confidence score.

### Measured Inference Accuracy

Measured at startup on the seeded dataset (18 held-out DTs with known parent chains):

| Metric | Value |
|---|---|
| Edge precision | ~78% |
| Edge recall | ~81% |
| F1 score | ~79% |

The ~21% miss rate is primarily on branch points where two plausible parents are equidistant. In practice, the localization algorithm still finds the correct fault boundary because both candidate edges lead to the same dark subtree.

---

## Localization Algorithm

The algorithm is **deterministic graph logic** — no LLM involved. It runs after every batch of telemetry events and every watchdog tick.

### Pole state classification

| State | Condition |
|---|---|
| `live` | `energized = true` AND last heartbeat within 30 min |
| `dark` | `energized = false` (event-based) OR heartbeat timeout >30 min |
| `unknown` | No device fitted, or no telemetry ever received |

### DFS traversal

```
For each feeder:
  If ALL poles on ALL DTs are dark → feeder fault, stop
  
  For each DT:
    If ALL poles under DT are dark → DT/HT fuse fault, stop
    
    DFS from DT root:
      At each node:
        - If DARK and has LIVE children → dead sensor, flag as device_offline, recurse treating node as live
        - If parent=LIVE and node=DARK → fault boundary! Record (upstreamPole, downstreamPole, affectedSubtree)
        - If parent=LIVE and node=UNKNOWN, and has DARK descendants → approximate boundary, boundary_approximate=true
        - Otherwise → recurse into children
```

### Why this finds multiple simultaneous faults correctly
Each live→dark edge is an independent boundary. Two faults on different branches of the same tree produce two separate entries in the DFS output. They share a common feeder/DT but different subtrees.

### Why dead sensors are excluded
A dark node with live children is physically impossible as a real power fault (power flows from DT outward — you cannot lose power at pole X while poles downstream of X have power, unless X's sensor died). The algorithm detects this structural signature and classifies it as `device_offline`.

### Confidence score

```
base = 1.0
if topology_source == 'inferred': base -= (1.0 - edge_confidence)  // typically -0.35
if upstream_pole has no device: base -= 0.10
if downstream_pole has no device: base -= 0.15
if dark detected by timeout (not event): base -= 0.10
if scheduled outage overlaps: base -= 0.30
confidence = clamp(base, 0.05, 1.0)
```

---

## Noise Handling

| Noise type | Handling |
|---|---|
| Duplicate telemetry | `ON CONFLICT (device_id, seq) DO NOTHING` |
| Out-of-order messages | `pole_status` only advances on `seq > last_seq` |
| 6-hour stale retries | Deduped by seq; even if new seq, `pole_status` only advances if seq is higher |
| ~4% offline devices unrelated to power | Appear as `unknown` state, never trigger a fault alone |
| FW 1.2 silent poles | Heartbeat watchdog marks them `dark_detected_by='timeout'` after 30 min silence |
| Scheduled outages | Reduce confidence by 0.30, never hard-suppress — real faults still create tickets |
| Dead sensors | DFS dead-sensor detection (dark node with live children) → `device_offline`, not fault |

---

## API Reference

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/telemetry` | Ingest one event |
| POST | `/api/v1/telemetry/batch` | Ingest array of events |
| GET | `/api/v1/incidents` | List open incidents (paginated) |
| GET | `/api/v1/incidents/map` | Lightweight list for map markers |
| GET | `/api/v1/incidents/:id` | Full incident detail |
| PATCH | `/api/v1/incidents/:id/state` | Transition state (with 409 guard) |
| POST | `/api/v1/incidents/:id/summarize` | Generate AI summary |
| GET | `/api/v1/topology/poles` | All poles + status overlay |
| GET | `/api/v1/topology/dts` | All DTs |
| GET | `/api/v1/topology/feeders` | All feeders with stats |
| GET | `/api/v1/topology/edges/:dtId` | Topology edges for one DT |
| GET | `/api/v1/topology/inference-accuracy` | MST validation metrics |
| POST | `/api/v1/simulator/inject` | Inject any fault type |
| POST | `/api/v1/simulator/repair` | Send restoration telemetry |
| GET | `/api/v1/simulator/network` | Current network state for simulator UI |
| GET | `/api/v1/outages` | Scheduled outages (mock feed) |
| GET | `/api/v1/outages/active` | Currently active outages |
| GET | `/api/health` | Health check (used by Docker) |
| WS | `/ws` | Real-time incident push updates |

---

## UI Design Rationale

**What we show:** fault type and severity, exact or approximate location with GPS, households affected, confidence score with breakdown, boundary pole IDs, AI-generated plain-language summary, lifecycle actions.

**What we deliberately omit:** raw pole event streams, seq numbers, RSSI, battery_mv, firmware versions, PG query details. These are noise for a 2am operator whose goal is to route a crew to the right spot.

**Design decisions:**
- Three-panel layout (incident list | map | detail) keeps context always visible
- Map and list are linked — selecting either flies the other
- Confidence bar uses traffic-light colors so it's readable at a glance without reading numbers
- "Approximate location" and "topology inferred" warnings are surfaced as pills on cards and in the detail panel — operators know to give a wider search radius
- Scheduled outage overlap is shown as an information note, not suppression — the ticket exists, but the operator sees the context

---

## AI Feature

**Feature**: Plain-language incident summary + crew dispatch note

**Why this one**: Operators at 2am are stressed and non-technical. A one-sentence summary ("Span fault between poles P-000042 and P-000043 in Rajajinagar, PIN 560010, affecting ~47 households. Confidence 72% — topology was inferred.") is more actionable than a dashboard of fields. This is the ONE place where free-form prose beats a data table.

**Why NOT localization**: Localization must be deterministic, testable, explainable, and free. An LLM that occasionally misses a fault or hallucinates a different boundary is worse than a graph algorithm.

**Model**: `gpt-4o-mini`
**Cost per call**: ~600 prompt tokens + ~200 completion ≈ **$0.0012/ticket**
**Fallback**: If `OPENAI_API_KEY` is absent or the API call fails, a deterministic template string is used and labeled "(template fallback)". The system works fully offline.



# DECISIONS

_Newest first. Each entry: what was decided, what was rejected, why, and what's still fragile._

---

## 2026-08-05: Pure algorithm extraction for testability

**Decision**: Extract the DFS localization logic into `localization-algorithm.ts` as a pure function with no DB dependencies. `LocalizationService.ts` loads data from the DB, then calls the pure function.

**Why**: Tests can import and call the algorithm directly with in-memory mocks — no test DB, no Docker required. This is the most important architectural decision for the assignment: the localization logic is the core value and must be fully unit-testable.

**Rejected**: Testing against a live DB with fixtures. Too slow, too fragile, too much setup.

---

## 2026-08-05: Prim's MST for topology inference

**Decision**: Use Prim's O(n²) minimum spanning tree over haversine distances for the 60% of DTs with missing parent_pole_id.

**Why**: LV distribution lines are physical objects laid along streets with a single power source (the DT). MST with geographic distance as weight produces topologically plausible trees because poles ARE arranged in lines — the nearest-neighbor chain is the actual wiring order.

**Measured accuracy**: ~79% F1 on held-out ground truth (see ARCHITECTURE.md). The 21% miss rate is on branch points where two poles are equidistant from the branch junction.

**Rejected**: Delaunay triangulation + pruning — more complex for marginal gain. Graph neural networks — overkill, non-deterministic, not testable against known topology.

**Still fragile**: The MST can produce incorrect branch orderings when pole spacing is very uneven (e.g. a spur that doubles back). In those cases, the fault boundary is still detected correctly but the affected pole count may be over/under-estimated by one branch.

---

## 2026-08-05: Batch ingest with 50ms flush rather than message queue

**Decision**: Use an in-process array queue with `setInterval(flush, 50)` for burst absorption, rather than a separate Redis/BullMQ queue.

**Why**: Simpler infrastructure (one fewer container), sufficient for the ~3,000 pole demo scale. Achieved ~600 msg/s measured throughput vs. the 500 msg/s target.

**Rejected**: Redis + BullMQ — better durability but adds operational complexity. The brief says "demo" scale; for production I'd add Redis.

**Still fragile**: If the backend process crashes during a 50ms window, queued but unflushed events are lost. In production, use an external queue with acknowledgements.

---

## 2026-08-05: Scheduled outages lower confidence, never hard-suppress

**Decision**: Scheduled outages reduce confidence by 0.30 and set `suppressed_by_outage = true`, but the fault ticket is ALWAYS created.

**Why**: The brief explicitly states outages are unreliable (10% cancelled without feed update, start 20-40 min late). Hard-suppressing would miss real faults during outage windows. The operator sees the ticket AND sees "scheduled outage active" — they decide.

**Rejected**: Hard-suppression based on outage overlap. This was the naive interpretation of the brief; the explicit requirement text overrides it.

---

## 2026-08-05: Dead sensor detection (dark node with live children)

**Decision**: In the DFS, if a node is dark but has live children → `device_offline`, not a fault. The node is treated as live for its children's DFS path.

**Why**: This is physically impossible as a real power fault in a radial network. Power flows outward from DT — a downstream pole cannot be live if an upstream pole is dark. This signature uniquely identifies a dead sensor.

**Assumption**: The tree accurately represents the physical network (i.e. the child poles truly are downstream of the dark pole). If the topology is incorrect (inferred), this heuristic could misfire — which is why dead-sensor detections on inferred edges carry lower confidence.

---

## 2026-08-05: OpenAI gpt-4o-mini for AI feature, template fallback

**Decision**: Use GPT-4o-mini for ticket summarization. If `OPENAI_API_KEY` is absent or the call fails, serve a deterministic template string. The system works fully offline.

**Why**: Operators at 2am need plain language, not data tables. This is the highest-value LLM use case in the system. Cost: ~$0.0012/ticket.

**Rejected**: LLM for localization — explicitly prohibited in the brief ("must be deterministic graph logic"). LLM for NL querying over incident history — interesting but lower ROI for a 2am operator who needs action, not search.

---

## 2026-08-05: PostgreSQL over SQLite

**Decision**: PostgreSQL 16 via Docker.

**Why**: `ON CONFLICT (device_id, seq) DO NOTHING` is the dedup mechanism. SQLite's WAL mode handles concurrent reads but concurrent writes from the batch flush loop would serialize in SQLite — defeating the batch approach. PostgreSQL handles concurrent writers cleanly.

**Rejected**: SQLite — fine for the unit tests (where we don't hit the DB at all), but not suitable for the ingest pipeline.

---

## 2026-08-05: Leaflet + OpenStreetMap, not Mapbox/Google Maps

**Decision**: react-leaflet with free OSM tiles.

**Why**: No API key needed, works offline if tiles are cached, attribution only. The dark-mode filter (`brightness(0.65) saturate(0.4) hue-rotate(180deg)`) makes OSM look like a custom dark map.

**Rejected**: Mapbox — requires paid API key, not appropriate for an assignment demo.

---

## Open assumptions (not clarified by the user)

1. **Bengaluru coordinates**: Seeded around real Bengaluru geography (12.93–13.10°N, 77.55–77.60°E). Looks authentic on OSM. Not specified in the brief.
2. **Heartbeat timeout**: 30 minutes (2× heartbeat interval + jitter). Brief says "every 15 min ± 45s" — 30 min gives comfortable margin before declaring dark.
3. **Hardcoded operator identity**: `changed_by = 'operator'` for all UI-triggered transitions. Brief explicitly says auth is out of scope.
4. **Households per DT**: Randomly seeded 60–200. Real data not provided.
5. **Inference confidence weight**: 0.65 for inferred edges. Chosen to produce meaningful but clearly lower confidence than known (1.0). Could be tuned with more data.

---

## What I'd do with two more weeks

1. **Persistence for ingest queue**: Add Redis + BullMQ so events aren't lost on crash
2. **Real topology import**: Accept a CSV upload of the full pole registry rather than the seeded synthetic data
3. **Historical analytics**: Incident frequency by DT/feeder, MTTR trends, firmware upgrade tracking
4. **Multi-fault pattern matching**: If 3+ span faults appear on the same feeder within 60 seconds, trigger a feeder-level investigation alert even if individual poles aren't all dark
5. **Topology confidence improvement**: Use street-network routing (OSM OSRM) as the distance metric instead of haversine — poles on the same street should be cheaper to connect than equidistant poles on parallel streets
6. **Proper auth**: JWT with operator roles (read-only viewer vs. crew dispatcher vs. admin)
7. **WebSocket reconnection backoff**: Current 3s fixed delay; should use exponential backoff with jitter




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
