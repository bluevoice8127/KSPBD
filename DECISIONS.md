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
