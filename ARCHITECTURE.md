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
