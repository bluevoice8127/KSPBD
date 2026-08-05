/**
 * Localization Algorithm Unit Tests
 *
 * Tests the core DFS fault-localization logic against synthetic known topologies.
 * No database required — uses an in-memory mock for TopologyService and pole statuses.
 *
 * Self-check scenarios covered:
 * 1. Single span fault → exactly 1 ticket at correct edge
 * 2. Three simultaneous faults → 3 tickets, not merged
 * 3. Dead sensor (dark pole with live children) → device_offline, no fault ticket
 * 4. FW 1.2 pole goes dark by heartbeat timeout → detected correctly
 * 5. Scheduled outage → ticket created with reduced confidence, not suppressed
 * 6. DT fault → DT-level ticket, not individual span tickets
 * 7. Feeder fault → single feeder ticket
 * 8. Approximate boundary when no-device pole is on the fault edge
 */

// ─────────────────────────────────────────────────────────────────
// Test helpers — builds an in-memory tree and pole status map
// ─────────────────────────────────────────────────────────────────

import { TreeNode, DTTree } from '../src/services/TopologyService';
import { PoleStatus } from '../src/services/LocalizationService';

// We test the algorithm logic directly, not the DB-wired service.
// Import the pure algorithm helpers (DFS + boundary detection) extracted here.
import { runLocalizationAlgorithm, AlgorithmInput } from '../src/services/localization-algorithm';

function makeNode(
  poleId: string,
  lat: number,
  lon: number,
  children: TreeNode[] = [],
  deviceId: string | null = `DEV-${poleId}`,
  edgeType: 'known' | 'inferred' = 'known',
  edgeConf = 1.0
): TreeNode {
  return {
    poleId,
    lat,
    lon,
    deviceId,
    pincode: '560011',
    children,
    edgeType,
    edgeConfidence: edgeConf,
    distanceToParentM: 60,
  };
}

function makeStatus(
  poleId: string,
  energized: boolean | null,
  lastHeartbeatAt: Date | null = new Date(),
  fw = '1.4.2'
): PoleStatus {
  return {
    poleId,
    deviceId: `DEV-${poleId}`,
    energized,
    lastHeartbeatAt,
    fw,
    darkDetectedBy: energized === false ? 'event' : 'none',
    updatedAt: new Date(),
  };
}

function makeDT(dtId: string, feederId: string, root: TreeNode): DTTree {
  return {
    dtId,
    feederId,
    dtLat: 12.93,
    dtLon: 77.59,
    householdsServed: 100,
    topologySource: 'known',
    root,
  };
}

function statusMap(statuses: PoleStatus[]): Map<string, PoleStatus> {
  const m = new Map<string, PoleStatus>();
  for (const s of statuses) m.set(s.poleId, s);
  return m;
}

// ─────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────

describe('Localization Algorithm', () => {
  // ── 1. Single span fault ──
  describe('Single span fault', () => {
    it('finds exactly one fault boundary at the correct live→dark edge', () => {
      // Tree: DT → P1(live) → P2(dark) → P3(dark) → P4(dark)
      const p4 = makeNode('P4', 12.930, 77.590);
      const p3 = makeNode('P3', 12.931, 77.590, [p4]);
      const p2 = makeNode('P2', 12.932, 77.590, [p3]);
      const p1 = makeNode('P1', 12.933, 77.590, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true),
        makeStatus('P2', false),
        makeStatus('P3', false),
        makeStatus('P4', false),
      ]);

      const input: AlgorithmInput = {
        trees: [dt],
        statusMap: statuses,
        activeOutages: [],
        heartbeatTimeoutMinutes: 30,
        now: new Date(),
      };

      const result = runLocalizationAlgorithm(input);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('span');
      expect(result[0].upstreamPoleId).toBe('P1');
      expect(result[0].downstreamPoleId).toBe('P2');
      expect(result[0].affectedPoleIds).toEqual(expect.arrayContaining(['P2', 'P3', 'P4']));
      expect(result[0].affectedPoleIds).toHaveLength(3);
    });

    it('assigns the correct affected pole count (only downstream subtree)', () => {
      // Tree: P1 → P2 → P3 (branch: P2 → P5), and P2 → P4
      const p3 = makeNode('P3', 12.930, 77.590);
      const p4 = makeNode('P4', 12.930, 77.591);
      const p5 = makeNode('P5', 12.929, 77.591);
      const p2 = makeNode('P2', 12.931, 77.590, [p3, p4, p5]);
      const p1 = makeNode('P1', 12.932, 77.590, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true),
        makeStatus('P2', false),
        makeStatus('P3', false),
        makeStatus('P4', false),
        makeStatus('P5', false),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      expect(result).toHaveLength(1);
      expect(result[0].affectedPoleIds).toHaveLength(4); // P2, P3, P4, P5
    });
  });

  // ── 2. Three simultaneous faults ──
  describe('Multiple simultaneous faults', () => {
    it('finds three distinct fault tickets for three concurrent span faults', () => {
      // Three independent DTs, each with one span fault
      const buildDT = (dtId: string, liveId: string, darkId: string): DTTree => {
        const dark = makeNode(darkId, 12.93, 77.59);
        const live = makeNode(liveId, 12.94, 77.59, [dark]);
        return makeDT(dtId, 'SD01', live);
      };

      const dt1 = buildDT('DT1', 'A1', 'A2');
      const dt2 = buildDT('DT2', 'B1', 'B2');
      const dt3 = buildDT('DT3', 'C1', 'C2');

      const statuses = statusMap([
        makeStatus('A1', true), makeStatus('A2', false),
        makeStatus('B1', true), makeStatus('B2', false),
        makeStatus('C1', true), makeStatus('C2', false),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt1, dt2, dt3], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const faultTickets = result.filter((r) => r.type === 'span');
      expect(faultTickets).toHaveLength(3);
      const downstreams = faultTickets.map((f) => f.downstreamPoleId).sort();
      expect(downstreams).toEqual(['A2', 'B2', 'C2'].sort());
    });

    it('does not merge two faults on the same DT tree into one ticket', () => {
      // Tree: P1(live) → P2(dark) and P1(live) → P3(dark) — two branches, both faulted
      const p2 = makeNode('P2', 12.93, 77.59);
      const p3 = makeNode('P3', 12.93, 77.60);
      const p1 = makeNode('P1', 12.94, 77.59, [p2, p3]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true),
        makeStatus('P2', false),
        makeStatus('P3', false),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const spanFaults = result.filter((r) => r.type === 'span');
      expect(spanFaults).toHaveLength(2);
    });
  });

  // ── 3. Dead sensor detection ──
  describe('Dead sensor (dark node with live children)', () => {
    it('classifies dark-node-with-live-children as device_offline, not span fault', () => {
      // P1(live) → P2(dark) → P3(live) — P2 is a dead sensor
      const p3 = makeNode('P3', 12.93, 77.59);
      const p2 = makeNode('P2', 12.931, 77.59, [p3]);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true),
        makeStatus('P2', false),
        makeStatus('P3', true),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const spanFaults = result.filter((r) => r.type === 'span');
      const deviceOfflines = result.filter((r) => r.type === 'device_offline');

      expect(spanFaults).toHaveLength(0);
      expect(deviceOfflines).toHaveLength(1);
      expect(deviceOfflines[0].downstreamPoleId).toBe('P2');
    });

    it('does not create a fault ticket for an isolated dark device with power fine', () => {
      // Entire tree live except one pole (dead sensor) — should produce zero fault tickets
      const p3 = makeNode('P3', 12.93, 77.59);
      const p2 = makeNode('P2', 12.931, 77.59, [p3]); // dark, but P3 is live
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true),
        makeStatus('P2', false),
        makeStatus('P3', true),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const powerFaults = result.filter((r) => r.type !== 'device_offline');
      expect(powerFaults).toHaveLength(0);
    });
  });

  // ── 4. FW 1.2 timeout detection ──
  describe('FW 1.2 heartbeat timeout', () => {
    it('detects FW1.2 pole as dark after heartbeat timeout even with energized=true', () => {
      const OLD_HB = new Date(Date.now() - 35 * 60 * 1000); // 35 min ago → past 30 min threshold
      const p2 = makeNode('P2', 12.93, 77.59);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true, new Date()), // P1: live, recent heartbeat
        {
          poleId: 'P2',
          deviceId: 'DEV-P2',
          energized: true, // FW1.2: never sent power_lost, still "true" in DB
          lastHeartbeatAt: OLD_HB, // but last heartbeat was 35 min ago
          fw: '1.2.1',
          darkDetectedBy: 'none',
          updatedAt: new Date(),
        },
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const spanFaults = result.filter((r) => r.type === 'span');
      expect(spanFaults).toHaveLength(1);
      expect(spanFaults[0].downstreamPoleId).toBe('P2');
      expect(spanFaults[0].darkDetectedByTimeout).toBe(true);
    });
  });

  // ── 5. Scheduled outage ──
  describe('Scheduled outage', () => {
    it('creates a ticket but with reduced confidence when outage overlaps', () => {
      const p2 = makeNode('P2', 12.93, 77.59);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true),
        makeStatus('P2', false),
      ]);

      const now = new Date();
      const outage = {
        id: 'OT-TEST-001',
        scope: 'dt' as const,
        targetId: 'DT1',
        startTime: new Date(now.getTime() - 30 * 60 * 1000),
        endTime: new Date(now.getTime() + 30 * 60 * 1000),
      };

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [outage], heartbeatTimeoutMinutes: 30, now,
      });

      // Ticket IS created (not suppressed)
      expect(result).toHaveLength(1);
      // But confidence is reduced
      expect(result[0].confidence).toBeLessThan(0.75); // -0.30 from scheduled outage
      expect(result[0].suppressedByOutage).toBe(true);
    });

    it('does NOT hard-suppress the fault ticket during a scheduled outage', () => {
      const p2 = makeNode('P2', 12.93, 77.59);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([makeStatus('P1', true), makeStatus('P2', false)]);
      const now = new Date();
      const outage = { id: 'OT-X', scope: 'dt' as const, targetId: 'DT1',
        startTime: new Date(now.getTime() - 60000), endTime: new Date(now.getTime() + 60000) };

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [outage], heartbeatTimeoutMinutes: 30, now,
      });

      // Still creates a ticket — suppression only lowers confidence
      expect(result.length).toBeGreaterThan(0);
    });
  });

  // ── 6. DT fault ──
  describe('DT fault (all poles under DT dark)', () => {
    it('creates a DT-level ticket when all poles under a DT are dark', () => {
      const p3 = makeNode('P3', 12.93, 77.59);
      const p2 = makeNode('P2', 12.931, 77.59, [p3]);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', false),
        makeStatus('P2', false),
        makeStatus('P3', false),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('dt');
      expect(result[0].dtId).toBe('DT1');
    });

    it('does not create individual span tickets when DT-level fault is detected', () => {
      const p2 = makeNode('P2', 12.93, 77.59);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([makeStatus('P1', false), makeStatus('P2', false)]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const spanFaults = result.filter((r) => r.type === 'span');
      expect(spanFaults).toHaveLength(0);
    });
  });

  // ── 7. Feeder fault ──
  describe('Feeder fault (all DTs on feeder dark)', () => {
    it('creates a single feeder-level ticket when all DTs on feeder have all dark poles', () => {
      const buildAllDarkDT = (dtId: string): DTTree => {
        const p2 = makeNode(`${dtId}-P2`, 12.93, 77.59);
        const p1 = makeNode(`${dtId}-P1`, 12.94, 77.59, [p2]);
        return makeDT(dtId, 'SD01', p1);
      };

      const dt1 = buildAllDarkDT('DT1');
      const dt2 = buildAllDarkDT('DT2');
      const dt3 = buildAllDarkDT('DT3');

      const statuses = statusMap([
        makeStatus('DT1-P1', false), makeStatus('DT1-P2', false),
        makeStatus('DT2-P1', false), makeStatus('DT2-P2', false),
        makeStatus('DT3-P1', false), makeStatus('DT3-P2', false),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt1, dt2, dt3], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const feederFaults = result.filter((r) => r.type === 'feeder');
      expect(feederFaults).toHaveLength(1);
      expect(feederFaults[0].feederId).toBe('SD01');
    });

    it('does not create DT-level tickets when feeder fault is detected', () => {
      const buildAllDarkDT = (dtId: string): DTTree => {
        const p1 = makeNode(`${dtId}-P1`, 12.94, 77.59);
        return makeDT(dtId, 'SD01', p1);
      };

      const statuses = statusMap([
        makeStatus('DT1-P1', false),
        makeStatus('DT2-P1', false),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [buildAllDarkDT('DT1'), buildAllDarkDT('DT2')],
        statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const dtFaults = result.filter((r) => r.type === 'dt');
      expect(dtFaults).toHaveLength(0);
    });
  });

  // ── 8. Approximate boundary (no-device pole on boundary) ──
  describe('Approximate boundary (no-device pole)', () => {
    it('sets boundaryApproximate=true when no-device pole sits on the fault edge', () => {
      // P1(live, has device) → P2(no device, status unknown) → P3(dark, has device)
      const p3 = makeNode('P3', 12.93, 77.59, [], 'DEV-P3');
      const p2 = makeNode('P2', 12.931, 77.59, [p3], null); // No device
      const p1 = makeNode('P1', 12.932, 77.59, [p2], 'DEV-P1');
      const dt = makeDT('DT1', 'SD01', p1);

      const statuses = statusMap([
        makeStatus('P1', true, new Date(), '1.4.2'),
        // P2 has no device → no status entry
        makeStatus('P3', false, null, '1.4.2'),
      ]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      const faults = result.filter((r) => r.type === 'span');
      expect(faults.length).toBeGreaterThan(0);
      expect(faults[0].boundaryApproximate).toBe(true);
    });
  });

  // ── 9. Inferred topology reduces confidence ──
  describe('Inferred topology confidence', () => {
    it('reduces confidence when boundary edge is inferred (not known)', () => {
      const p2 = makeNode('P2', 12.93, 77.59, [], 'DEV-P2', 'inferred', 0.65);
      const p1 = makeNode('P1', 12.932, 77.59, [p2]);
      const dt: DTTree = { ...makeDT('DT1', 'SD01', p1), topologySource: 'inferred' };

      const statuses = statusMap([makeStatus('P1', true), makeStatus('P2', false)]);

      const result = runLocalizationAlgorithm({
        trees: [dt], statusMap: statuses, activeOutages: [], heartbeatTimeoutMinutes: 30, now: new Date(),
      });

      expect(result).toHaveLength(1);
      expect(result[0].confidence).toBeLessThan(0.70); // -0.35 from inferred edge
    });
  });
});
