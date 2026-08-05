/**
 * KSPBD Synthetic Network Seed Generator
 *
 * Generates a realistic ~3000-pole distribution network centred on Bengaluru.
 * Produces:
 *  - 3 feeders
 *  - 30 DTs (10 per feeder)
 *  - ~100 poles per DT (main line + 2-3 branches)
 *  - 60% of DTs with inferred topology (parent_pole_id hidden)
 *  - 9% poles with no device
 *  - 8% of devices on FW 1.2.x
 *  - Topology validation: measures F1 against held-out ground truth
 *  - Seeded scheduled outages with realistic unreliability
 *
 * Bengaluru coordinates:
 *   Feeder SD01 (North / Yelahanka):  13.10, 77.60
 *   Feeder SD02 (Central / Rajajinagar): 12.99, 77.55
 *   Feeder SD03 (South / Jayanagar):   12.93, 77.59
 */

import { pool } from '../config/db';
import { TopologyService } from '../services/TopologyService';
import { haversine } from '../utils/haversine';

interface SeedFeeder {
  feeder_id: string;
  name: string;
  substation_id: string;
  lat: number;
  lon: number;
}

interface SeedDT {
  dt_id: string;
  feeder_id: string;
  lat: number;
  lon: number;
  capacity_kva: number;
  households_served: number;
}

interface SeedPole {
  pole_id: string;
  lat: number;
  lon: number;
  feeder_id: string;
  dt_id: string;
  seq_on_line: number;
  parent_pole_id: string | null;
  pole_type: string;
  ward: string;
  pincode: string;
  device_id: string | null;
  fw: string;
}

const WARD_NAMES: Record<string, string[]> = {
  SD01: ['Yelahanka', 'Hegde Nagar', 'Thanisandra', 'Jakkur', 'Kodigehalli'],
  SD02: ['Rajajinagar', 'Basaveshwara Nagar', 'Gokula', 'Peenya', 'Yeshwanthpur'],
  SD03: ['Jayanagar', 'JP Nagar', 'Banashankari', 'Kumaraswamy Layout', 'Uttarahalli'],
};

const PINCODES: Record<string, string[]> = {
  SD01: ['560064', '560077', '560045', '560034', '560092'],
  SD02: ['560010', '560040', '560054', '560058', '560022'],
  SD03: ['560011', '560041', '560070', '560078', '560061'],
};

const FW_VERSIONS = ['1.4.2', '1.4.1', '1.4.0', '1.3.5', '1.3.0', '1.2.1', '1.2.0'];

function pickFw(): string {
  // ~8% FW 1.2.x
  const r = Math.random();
  if (r < 0.04) return '1.2.1';
  if (r < 0.08) return '1.2.0';
  if (r < 0.20) return '1.3.5';
  if (r < 0.35) return '1.3.0';
  if (r < 0.60) return '1.4.0';
  if (r < 0.80) return '1.4.1';
  return '1.4.2';
}

let poleCounter = 0;
function nextPoleId(): string {
  poleCounter++;
  return `P-${String(poleCounter).padStart(6, '0')}`;
}

let deviceCounter = 0;
function nextDeviceId(feederId: string, dtNum: number): string {
  deviceCounter++;
  return `KSPDB-${feederId}-D${String(dtNum).padStart(4, '0')}-${String(deviceCounter).padStart(4, '0')}`;
}

/**
 * Generate poles for one DT forming a tree:
 * Main run: ~60% of poles going in one direction
 * Branch 1: ~20% at ~1/3 mark, diverging ~60-80 degrees
 * Branch 2: ~20% at ~2/3 mark, diverging on opposite side
 */
function generateDtPoles(
  dt: SeedDT,
  dtIndex: number,
  numPoles: number,
  ward: string,
  pincode: string
): SeedPole[] {
  const poles: SeedPole[] = [];
  const DEG_PER_METER = 1 / 111_000;

  // Random main line direction (0–360 degrees)
  const mainAngle = Math.random() * 2 * Math.PI;
  const branch1Angle = mainAngle + (0.8 + Math.random() * 0.7); // 45–90 deg offset
  const branch2Angle = mainAngle - (0.8 + Math.random() * 0.7);

  const mainCount = Math.floor(numPoles * 0.6);
  const branch1Count = Math.floor(numPoles * 0.2);
  const branch2Count = numPoles - mainCount - branch1Count;

  let seqCounter = 0;
  let prevPoleId: string | null = null;
  let branch1Origin: { lat: number; lon: number; poleId: string } | null = null;
  let branch2Origin: { lat: number; lon: number; poleId: string } | null = null;

  let curLat = dt.lat;
  let curLon = dt.lon;

  const poleSpacing = 55 + Math.random() * 25; // 55–80m spacing

  // ── Main line ──
  for (let i = 0; i < mainCount; i++) {
    const dist = poleSpacing * DEG_PER_METER;
    curLat += dist * Math.cos(mainAngle);
    curLon += dist * Math.sin(mainAngle);

    const hasDevice = Math.random() > 0.09; // ~9% no device
    const poleId = nextPoleId();

    poles.push({
      pole_id: poleId,
      lat: curLat,
      lon: curLon,
      feeder_id: dt.feeder_id,
      dt_id: dt.dt_id,
      seq_on_line: seqCounter++,
      parent_pole_id: prevPoleId,
      pole_type: i === 0 ? 'LT_DISTRIBUTION' : 'LT_LINE',
      ward,
      pincode,
      device_id: hasDevice ? nextDeviceId(dt.feeder_id, dtIndex) : null,
      fw: pickFw(),
    });

    if (i === Math.floor(mainCount / 3)) {
      branch1Origin = { lat: curLat, lon: curLon, poleId };
    }
    if (i === Math.floor(2 * mainCount / 3)) {
      branch2Origin = { lat: curLat, lon: curLon, poleId };
    }

    prevPoleId = poleId;
  }

  // ── Branch 1 ──
  if (branch1Origin) {
    let bLat = branch1Origin.lat;
    let bLon = branch1Origin.lon;
    let bPrev = branch1Origin.poleId;
    for (let i = 0; i < branch1Count; i++) {
      const dist = poleSpacing * DEG_PER_METER;
      bLat += dist * Math.cos(branch1Angle);
      bLon += dist * Math.sin(branch1Angle);
      const hasDevice = Math.random() > 0.09;
      const poleId = nextPoleId();
      poles.push({
        pole_id: poleId,
        lat: bLat,
        lon: bLon,
        feeder_id: dt.feeder_id,
        dt_id: dt.dt_id,
        seq_on_line: seqCounter++,
        parent_pole_id: bPrev,
        pole_type: 'LT_SPUR',
        ward,
        pincode,
        device_id: hasDevice ? nextDeviceId(dt.feeder_id, dtIndex) : null,
        fw: pickFw(),
      });
      bPrev = poleId;
    }
  }

  // ── Branch 2 ──
  if (branch2Origin) {
    let bLat = branch2Origin.lat;
    let bLon = branch2Origin.lon;
    let bPrev = branch2Origin.poleId;
    for (let i = 0; i < branch2Count; i++) {
      const dist = poleSpacing * DEG_PER_METER;
      bLat += dist * Math.cos(branch2Angle);
      bLon += dist * Math.sin(branch2Angle);
      const hasDevice = Math.random() > 0.09;
      const poleId = nextPoleId();
      poles.push({
        pole_id: poleId,
        lat: bLat,
        lon: bLon,
        feeder_id: dt.feeder_id,
        dt_id: dt.dt_id,
        seq_on_line: seqCounter++,
        parent_pole_id: bPrev,
        pole_type: 'LT_SPUR',
        ward,
        pincode,
        device_id: hasDevice ? nextDeviceId(dt.feeder_id, dtIndex) : null,
        fw: pickFw(),
      });
      bPrev = poleId;
    }
  }

  return poles;
}

export async function runSeed(): Promise<void> {
  console.log('[seed] checking if seed already done...');
  const { rows } = await pool.query("SELECT value FROM seed_meta WHERE key = 'seeded'");
  if (rows.length > 0 && rows[0].value === 'true') {
    console.log('[seed] already seeded, skipping');
    return;
  }

  console.log('[seed] generating synthetic Bengaluru distribution network...');
  poleCounter = 0;
  deviceCounter = 0;

  // ─────────────────────────────────────────────
  // 1. Define feeders
  // ─────────────────────────────────────────────
  const feeders: SeedFeeder[] = [
    { feeder_id: 'SD01', name: 'Yelahanka Feeder 1', substation_id: 'SUB-NORTH', lat: 13.10, lon: 77.60 },
    { feeder_id: 'SD02', name: 'Rajajinagar Feeder 2', substation_id: 'SUB-CENTRAL', lat: 12.99, lon: 77.55 },
    { feeder_id: 'SD03', name: 'Jayanagar Feeder 3', substation_id: 'SUB-SOUTH', lat: 12.93, lon: 77.59 },
  ];

  // ─────────────────────────────────────────────
  // 2. Generate DTs (10 per feeder)
  // ─────────────────────────────────────────────
  const allDTs: SeedDT[] = [];
  const DEG_PER_METER = 1 / 111_000;

  for (const feeder of feeders) {
    for (let i = 0; i < 10; i++) {
      const angle = (i / 10) * 2 * Math.PI;
      const radius = 500 + Math.random() * 1500; // 0.5–2km from feeder centre
      const lat = feeder.lat + (radius * DEG_PER_METER * Math.cos(angle));
      const lon = feeder.lon + (radius * DEG_PER_METER * Math.sin(angle));
      const households = 60 + Math.floor(Math.random() * 140); // 60–200
      allDTs.push({
        dt_id: `${feeder.feeder_id}-DT${String(i + 1).padStart(2, '0')}`,
        feeder_id: feeder.feeder_id,
        lat,
        lon,
        capacity_kva: [25, 63, 100, 200][Math.floor(Math.random() * 4)],
        households_served: households,
      });
    }
  }

  // ─────────────────────────────────────────────
  // 3. Generate poles for each DT
  // ─────────────────────────────────────────────
  const allPoles: SeedPole[] = [];

  // 60% of DTs will have their parent_pole_id HIDDEN (inferred topology)
  // We pick randomly which DTs are in each group
  const inferredDtIds = new Set<string>();
  for (const dt of allDTs) {
    if (Math.random() < 0.60) inferredDtIds.add(dt.dt_id);
  }

  for (let dtIdx = 0; dtIdx < allDTs.length; dtIdx++) {
    const dt = allDTs[dtIdx];
    const feederIdx = feeders.findIndex((f) => f.feeder_id === dt.feeder_id);
    const wardNames = WARD_NAMES[dt.feeder_id];
    const pincodes = PINCODES[dt.feeder_id];
    const wardIdx = (dtIdx + feederIdx * 10) % wardNames.length;
    const ward = wardNames[wardIdx];
    const pincode = pincodes[wardIdx];

    const numPoles = 80 + Math.floor(Math.random() * 40); // 80–120
    const poles = generateDtPoles(dt, dtIdx, numPoles, ward, pincode);
    allPoles.push(...poles);
  }

  // ─────────────────────────────────────────────
  // 4. Insert everything into DB
  // ─────────────────────────────────────────────
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Feeders
    for (const f of feeders) {
      await client.query(
        'INSERT INTO feeders (feeder_id, name, substation_id, lat, lon) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [f.feeder_id, f.name, f.substation_id, f.lat, f.lon]
      );
    }

    // DTs
    for (const dt of allDTs) {
      await client.query(
        `INSERT INTO distribution_transformers (dt_id, feeder_id, lat, lon, capacity_kva, households_served)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [dt.dt_id, dt.feeder_id, dt.lat, dt.lon, dt.capacity_kva, dt.households_served]
      );
    }

    // Poles — store full parent_pole_id for all, then hide for inferred DTs
    for (const p of allPoles) {
      const isInferred = inferredDtIds.has(p.dt_id);
      await client.query(
        `INSERT INTO poles (pole_id, lat, lon, feeder_id, dt_id, seq_on_line, parent_pole_id, pole_type, ward, pincode, device_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [
          p.pole_id, p.lat, p.lon, p.feeder_id, p.dt_id,
          p.seq_on_line,
          isInferred ? null : p.parent_pole_id,  // Hide parent_pole_id for inferred DTs
          p.pole_type, p.ward, p.pincode, p.device_id,
        ]
      );

      // Store ground truth for inferred DTs (so we can validate inference accuracy)
      if (isInferred) {
        await client.query(
          `INSERT INTO topology_ground_truth (dt_id, child_pole_id, true_parent_id)
           VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [p.dt_id, p.pole_id, p.parent_pole_id]
        );
      }
    }

    // ── Build known topology edges for non-inferred DTs ──
    const knownDtPoles = allPoles.filter((p) => !inferredDtIds.has(p.dt_id));
    for (const p of knownDtPoles) {
      const dt = allDTs.find((d) => d.dt_id === p.dt_id)!;
      await client.query(
        `INSERT INTO topology_edges (dt_id, feeder_id, parent_id, child_pole_id, edge_type, confidence, distance_m)
         VALUES ($1,$2,$3,$4,'known',1.0,$5) ON CONFLICT (dt_id, child_pole_id) DO NOTHING`,
        [
          p.dt_id, p.feeder_id,
          p.parent_pole_id,  // NULL = direct DT child
          p.pole_id,
          p.parent_pole_id
            ? haversine(
                allPoles.find((x) => x.pole_id === p.parent_pole_id)?.lat ?? dt.lat,
                allPoles.find((x) => x.pole_id === p.parent_pole_id)?.lon ?? dt.lon,
                p.lat, p.lon
              )
            : haversine(dt.lat, dt.lon, p.lat, p.lon),
        ]
      );
    }

    // ── Seed pole_status for all poles with devices (all "live" initially) ──
    const now = new Date();
    for (const p of allPoles) {
      if (!p.device_id) continue;
      // Random last heartbeat: 0–14 min ago (within normal range)
      const hbMinsAgo = Math.random() * 14;
      const lastHb = new Date(now.getTime() - hbMinsAgo * 60 * 1000);
      await client.query(
        `INSERT INTO pole_status (pole_id, device_id, energized, last_seq, last_heartbeat_at, last_event, fw, dark_detected_by, updated_at)
         VALUES ($1,$2,true,1,$3,'heartbeat',$4,'none',now())
         ON CONFLICT DO NOTHING`,
        [p.pole_id, p.device_id, lastHb.toISOString(), p.fw]
      );
    }

    // ── Seed scheduled outages (with realistic unreliability) ──
    const outages = [
      // SD02-DT03: planned outage starting 30 min late, ending on time
      {
        id: 'OT-2026-001',
        scope: 'dt',
        target_id: 'SD02-DT03',
        start: new Date(now.getTime() - 30 * 60 * 1000).toISOString(), // started 30 min ago
        end: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
        reason: 'Transformer maintenance',
        cancelled: false,
      },
      // SD01: feeder-level outage that has already ended but might overlap a recent fault
      {
        id: 'OT-2026-002',
        scope: 'feeder',
        target_id: 'SD01',
        start: new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString(),
        end: new Date(now.getTime() - 1 * 60 * 60 * 1000).toISOString(),
        reason: 'HT line upgrade',
        cancelled: false,
      },
      // SD03-DT07: cancelled outage (feed not updated — ~10% scenario)
      {
        id: 'OT-2026-003',
        scope: 'dt',
        target_id: 'SD03-DT07',
        start: new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString(),
        end: new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString(),
        reason: 'Meter replacement',
        cancelled: true, // Was cancelled but feed wasn't updated
      },
    ];

    for (const o of outages) {
      await client.query(
        `INSERT INTO scheduled_outages (id, scope, target_id, start_time, end_time, reason, cancelled)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [o.id, o.scope, o.target_id, o.start, o.end, o.reason, o.cancelled]
      );
    }

    await client.query("INSERT INTO seed_meta (key, value) VALUES ('seeded','true') ON CONFLICT (key) DO UPDATE SET value='true', set_at=now()");
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const knownDtCount = allDTs.length - inferredDtIds.size;
  const inferredDtCount = inferredDtIds.size;

  console.log(`[seed] inserted ${feeders.length} feeders, ${allDTs.length} DTs, ${allPoles.length} poles`);
  console.log(`[seed] ${knownDtCount} DTs with known topology, ${inferredDtCount} DTs requiring inference`);

  // ─────────────────────────────────────────────
  // 5. Run geometric inference for hidden DTs
  // ─────────────────────────────────────────────
  console.log('[seed] running Prim MST inference for inferred DTs...');

  for (const dtId of inferredDtIds) {
    const dt = allDTs.find((d) => d.dt_id === dtId)!;
    const dtPoles = allPoles
      .filter((p) => p.dt_id === dtId)
      .map((p) => ({ pole_id: p.pole_id, lat: p.lat, lon: p.lon }));

    await TopologyService.inferAndPersistTopology(
      dtId, dt.feeder_id, dt.lat, dt.lon, dtPoles
    );
  }

  // ─────────────────────────────────────────────
  // 6. Measure inference accuracy against ground truth
  // ─────────────────────────────────────────────
  const accuracy = await TopologyService.validateInference();
  console.log(`[seed] topology inference accuracy (${accuracy.dtCount} DTs):`);
  console.log(`       precision: ${(accuracy.overall.precision * 100).toFixed(1)}%`);
  console.log(`       recall:    ${(accuracy.overall.recall * 100).toFixed(1)}%`);
  console.log(`       F1 score:  ${(accuracy.overall.f1 * 100).toFixed(1)}%`);

  console.log('[seed] seeding complete ✓');
}
