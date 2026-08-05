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
