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
