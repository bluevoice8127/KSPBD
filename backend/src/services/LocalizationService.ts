import { pool } from '../config/db';
import { TopologyService, DTTree, TreeNode } from './TopologyService';
import { midpoint } from '../utils/haversine';
import { env } from '../config/env';
import { v4 as uuidv4 } from 'uuid';
import { runLocalizationAlgorithm } from './localization-algorithm';
import type { ActiveOutage } from './localization-algorithm';

// ----------------------------------------------------------------
// Types (re-exported for tests)
// ----------------------------------------------------------------

export type PoleState = 'live' | 'dark' | 'unknown';

export interface PoleStatus {
  poleId: string;
  deviceId: string | null;
  energized: boolean | null;
  lastHeartbeatAt: Date | null;
  fw: string | null;
  darkDetectedBy: 'event' | 'timeout' | 'none' | null;
  updatedAt: Date;
}

export interface ConfidenceReason {
  factor: string;
  delta: number;
}

export interface FaultBoundary {
  type: 'span' | 'dt' | 'feeder' | 'device_offline';
  dtId: string | null;
  feederId: string | null;
  upstreamPoleId: string | null;
  downstreamPoleId: string | null;
  faultLat: number;
  faultLon: number;
  pincode: string | null;
  affectedPoleIds: string[];
  affectedHouseholds: number;
  confidence: number;
  confidenceReasons: ConfidenceReason[];
  topologySource: 'known' | 'inferred' | 'mixed';
  boundaryApproximate: boolean;
  suppressedByOutage: boolean;
  outageId: string | null;
  darkDetectedByTimeout: boolean;
}

// ----------------------------------------------------------------
// LocalizationService
// ----------------------------------------------------------------

export class LocalizationService {
  private static instance: LocalizationService;
  private topology: TopologyService;

  constructor(topology: TopologyService) {
    this.topology = topology;
  }

  static getInstance(topology?: TopologyService): LocalizationService {
    if (!LocalizationService.instance) {
      if (!topology) throw new Error('topology required on first call');
      LocalizationService.instance = new LocalizationService(topology);
    }
    return LocalizationService.instance;
  }

  /**
   * Main entry point. Runs the full localization pass and upserts incidents.
   * Called after every batch of telemetry events and on watchdog ticks.
   * If dtIds provided, only re-localizes those DTs (performance optimization).
   */
  async run(dtIds?: string[]): Promise<FaultBoundary[]> {
    // 1. Load all current pole statuses (one query)
    const statusMap = await this.loadPoleStatuses();

    // 2. Load scheduled outages active right now
    const activeOutages = await this.loadActiveOutages();

    // 3. Get trees to process — when re-localizing a subset, include full feeder
    let trees = dtIds
      ? dtIds.map((id) => this.topology.getTree(id)).filter(Boolean) as DTTree[]
      : this.topology.getAllTrees();

    if (dtIds) {
      const feederIds = new Set(trees.map((t) => t.feederId));
      trees = [];
      for (const fid of feederIds) {
        trees.push(...this.topology.getTreesByFeeder(fid));
      }
    }

    // 4. Run the pure deterministic algorithm (no DB, no side effects)
    const allBoundaries = runLocalizationAlgorithm({
      trees,
      statusMap,
      activeOutages,
      heartbeatTimeoutMinutes: env.heartbeatTimeoutMinutes,
      now: new Date(),
    });

    // 5. Persist new incidents (avoid duplicates)
    await this.persistBoundaries(allBoundaries);

    return allBoundaries;
  }

  // ----------------------------------------------------------------
  // Per-feeder localization
  // ----------------------------------------------------------------

  private async localizeFeeder(
    feederId: string,
    trees: DTTree[],
    statusMap: Map<string, PoleStatus>,
    activeOutages: ActiveOutage[]
  ): Promise<FaultBoundary[]> {
    const boundaries: FaultBoundary[] = [];

    // Check feeder-level fault first: ALL DTs under this feeder, all poles dark
    const allDtsDark = trees.every((tree) => {
      if (!tree.root) return true; // Empty DT — treat as dark
      const poleIds = this.topology.flattenTree(tree.root);
      return poleIds.every((pid) => this.getState(pid, statusMap) === 'dark');
    });

    if (allDtsDark && trees.length > 0) {
      const allPoleIds = trees.flatMap((t) => this.topology.flattenTree(t.root));
      const households = trees.reduce((s, t) => s + t.householdsServed, 0);
      // Pick centre of feeder for the fault lat/lon
      const lats = trees.map((t) => t.dtLat);
      const lons = trees.map((t) => t.dtLon);
      const faultLat = lats.reduce((a, b) => a + b, 0) / lats.length;
      const faultLon = lons.reduce((a, b) => a + b, 0) / lons.length;

      const { confidence, reasons, suppressed, outageId } = this.computeConfidence({
        baseConfidence: 1.0,
        topologySource: 'known', // feeder fault doesn't depend on inferred topology
        upstreamHasDevice: true,
        downstreamHasDevice: false,
        darkByTimeout: false,
        outages: activeOutages,
        scopeType: 'feeder',
        scopeId: feederId,
      });

      boundaries.push({
        type: 'feeder',
        dtId: null,
        feederId,
        upstreamPoleId: null,
        downstreamPoleId: null,
        faultLat,
        faultLon,
        pincode: null,
        affectedPoleIds: allPoleIds,
        affectedHouseholds: households,
        confidence,
        confidenceReasons: reasons,
        topologySource: 'known',
        boundaryApproximate: false,
        suppressedByOutage: suppressed,
        outageId,
        darkDetectedByTimeout: false,
      });
      return boundaries;
    }

    // Walk each DT tree
    for (const tree of trees) {
      if (!tree.root) continue;
      const dtBoundaries = this.localizeDT(tree, statusMap, activeOutages);
      boundaries.push(...dtBoundaries);
    }

    return boundaries;
  }

  // ----------------------------------------------------------------
  // Per-DT localization — DFS over the tree
  // ----------------------------------------------------------------

  private localizeDT(
    tree: DTTree,
    statusMap: Map<string, PoleStatus>,
    activeOutages: ActiveOutage[]
  ): FaultBoundary[] {
    const boundaries: FaultBoundary[] = [];
    const allPoleIds = this.topology.flattenTree(tree.root);

    // If ALL poles under this DT are dark → DT/HT fuse fault
    const allDark = allPoleIds.every((pid) => this.getState(pid, statusMap) === 'dark');
    if (allDark && allPoleIds.length > 0) {
      // Find the pole nearest to DT for the fault location
      const rootNode = tree.root!;
      const pincode = rootNode.pincode ?? null;

      const { confidence, reasons, suppressed, outageId } = this.computeConfidence({
        baseConfidence: 1.0,
        topologySource: tree.topologySource,
        upstreamHasDevice: false,
        downstreamHasDevice: !!rootNode.deviceId,
        darkByTimeout: this.isDarkByTimeout(rootNode.poleId, statusMap),
        outages: activeOutages,
        scopeType: 'dt',
        scopeId: tree.dtId,
      });

      boundaries.push({
        type: 'dt',
        dtId: tree.dtId,
        feederId: tree.feederId,
        upstreamPoleId: null,
        downstreamPoleId: rootNode.poleId,
        faultLat: tree.dtLat,
        faultLon: tree.dtLon,
        pincode,
        affectedPoleIds: allPoleIds,
        affectedHouseholds: tree.householdsServed,
        confidence,
        confidenceReasons: reasons,
        topologySource: tree.topologySource,
        boundaryApproximate: false,
        suppressedByOutage: suppressed,
        outageId,
        darkDetectedByTimeout: false,
      });
      return boundaries;
    }

    // DFS to find live→dark boundaries
    const visited = new Set<string>();
    this.dfsLocalize(
      tree.root!,
      null,  // parent node (null = DT, assumed live)
      'live', // parent state
      tree,
      statusMap,
      activeOutages,
      boundaries,
      visited
    );

    return boundaries;
  }

  /**
   * DFS traversal. At each node:
   * - If parent is LIVE and this node is DARK → span fault boundary
   * - If parent is LIVE and this node is UNKNOWN → approximate boundary (if dark descendants)
   * - If this node is DARK and has LIVE children → dead sensor (device_offline)
   * - Otherwise recurse
   */
  private dfsLocalize(
    node: TreeNode,
    parentNode: TreeNode | null,
    parentState: PoleState,
    tree: DTTree,
    statusMap: Map<string, PoleStatus>,
    activeOutages: ActiveOutage[],
    boundaries: FaultBoundary[],
    visited: Set<string>
  ): void {
    if (visited.has(node.poleId)) return;
    visited.add(node.poleId);

    const state = this.getState(node.poleId, statusMap);
    const darkByTimeout = this.isDarkByTimeout(node.poleId, statusMap);

    // ── Dead sensor detection ──
    // A dark node with live children is physically impossible as a real fault.
    if (state === 'dark' && node.children.length > 0) {
      const liveChildren = node.children.filter(
        (c) => this.getState(c.poleId, statusMap) === 'live'
      );
      if (liveChildren.length > 0) {
        // Flag as device_offline, not a power fault
        boundaries.push({
          type: 'device_offline',
          dtId: tree.dtId,
          feederId: tree.feederId,
          upstreamPoleId: null,
          downstreamPoleId: node.poleId,
          faultLat: node.lat,
          faultLon: node.lon,
          pincode: node.pincode,
          affectedPoleIds: [node.poleId],
          affectedHouseholds: 0,
          confidence: 0.95,
          confidenceReasons: [{ factor: 'dark_node_live_children', delta: 0 }],
          topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
          boundaryApproximate: false,
          suppressedByOutage: false,
          outageId: null,
          darkDetectedByTimeout: darkByTimeout,
        });
        // Treat this node as live for the purpose of its children's analysis
        for (const child of node.children) {
          this.dfsLocalize(child, node, 'live', tree, statusMap, activeOutages, boundaries, visited);
        }
        return;
      }
    }

    // ── Fault boundary: live parent → dark child ──
    if (parentState === 'live' && state === 'dark') {
      const affectedIds = this.topology.flattenTree(node);
      const faultLat = parentNode
        ? midpoint(parentNode.lat, parentNode.lon, node.lat, node.lon).lat
        : node.lat;
      const faultLon = parentNode
        ? midpoint(parentNode.lat, parentNode.lon, node.lat, node.lon).lon
        : node.lon;

      const upHasDevice = parentNode ? !!parentNode.deviceId : false;
      const { confidence, reasons, suppressed, outageId } = this.computeConfidence({
        baseConfidence: 1.0,
        topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
        upstreamHasDevice: upHasDevice,
        downstreamHasDevice: !!node.deviceId,
        darkByTimeout,
        inferredEdgeConfidence: node.edgeConfidence,
        outages: activeOutages,
        scopeType: 'dt',
        scopeId: tree.dtId,
      });

      boundaries.push({
        type: 'span',
        dtId: tree.dtId,
        feederId: tree.feederId,
        upstreamPoleId: parentNode?.poleId ?? null,
        downstreamPoleId: node.poleId,
        faultLat,
        faultLon,
        pincode: node.pincode ?? parentNode?.pincode ?? null,
        affectedPoleIds: affectedIds,
        affectedHouseholds: Math.round(
          (affectedIds.length / this.topology.flattenTree(tree.root).length) * tree.householdsServed
        ),
        confidence,
        confidenceReasons: reasons,
        topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
        boundaryApproximate: false,
        suppressedByOutage: suppressed,
        outageId,
        darkDetectedByTimeout: darkByTimeout,
      });
      // Don't recurse into dark subtree — it's already captured
      return;
    }

    // ── Approximate boundary: live parent → unknown child ──
    if (parentState === 'live' && state === 'unknown') {
      // Look for dark grandchildren — if any exist, this is an approximate boundary
      const darkDescendants = this.findDarkDescendants(node, statusMap);
      if (darkDescendants.length > 0) {
        const affectedIds = this.topology.flattenTree(node);
        const { confidence, reasons, suppressed, outageId } = this.computeConfidence({
          baseConfidence: 1.0,
          topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
          upstreamHasDevice: parentNode ? !!parentNode.deviceId : false,
          downstreamHasDevice: false, // no device on boundary node
          darkByTimeout: false,
          inferredEdgeConfidence: node.edgeConfidence,
          outages: activeOutages,
          scopeType: 'dt',
          scopeId: tree.dtId,
        });

        boundaries.push({
          type: 'span',
          dtId: tree.dtId,
          feederId: tree.feederId,
          upstreamPoleId: parentNode?.poleId ?? null,
          downstreamPoleId: node.poleId,
          faultLat: node.lat,
          faultLon: node.lon,
          pincode: node.pincode ?? parentNode?.pincode ?? null,
          affectedPoleIds: affectedIds,
          affectedHouseholds: Math.round(
            (affectedIds.length / this.topology.flattenTree(tree.root).length) * tree.householdsServed
          ),
          confidence,
          confidenceReasons: reasons,
          topologySource: 'mixed',
          boundaryApproximate: true, // explicitly flagged
          suppressedByOutage: suppressed,
          outageId,
          darkDetectedByTimeout: false,
        });
        return;
      }
      // If no dark descendants — treat as live and continue
    }

    // ── Normal case: recurse into children ──
    for (const child of node.children) {
      this.dfsLocalize(child, node, state === 'unknown' ? 'live' : state, tree, statusMap, activeOutages, boundaries, visited);
    }
  }

  // ----------------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------------

  private getState(poleId: string, statusMap: Map<string, PoleStatus>): PoleState {
    const status = statusMap.get(poleId);
    if (!status) return 'unknown';
    if (status.energized === null) return 'unknown';

    // If pole is dark, verify it's not just missed heartbeat within normal jitter
    if (!status.energized) return 'dark';

    // Check heartbeat timeout (handles FW1.2 poles that go silent)
    if (status.energized) {
      const now = Date.now();
      const lastHb = status.lastHeartbeatAt?.getTime() ?? 0;
      const timeoutMs = env.heartbeatTimeoutMinutes * 60 * 1000;
      if (now - lastHb > timeoutMs) return 'dark'; // Missed heartbeats → treat as dark
    }

    return 'live';
  }

  private isDarkByTimeout(poleId: string, statusMap: Map<string, PoleStatus>): boolean {
    const status = statusMap.get(poleId);
    if (!status || !status.energized) return false;
    const now = Date.now();
    const lastHb = status.lastHeartbeatAt?.getTime() ?? 0;
    const timeoutMs = env.heartbeatTimeoutMinutes * 60 * 1000;
    return now - lastHb > timeoutMs;
  }

  private findDarkDescendants(node: TreeNode, statusMap: Map<string, PoleStatus>): string[] {
    const dark: string[] = [];
    const stack = [...node.children];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (this.getState(n.poleId, statusMap) === 'dark') dark.push(n.poleId);
      stack.push(...n.children);
    }
    return dark;
  }

  private computeConfidence(opts: {
    baseConfidence: number;
    topologySource: string;
    upstreamHasDevice: boolean;
    downstreamHasDevice: boolean;
    darkByTimeout: boolean;
    inferredEdgeConfidence?: number;
    outages: ActiveOutage[];
    scopeType: 'feeder' | 'dt';
    scopeId: string;
  }): { confidence: number; reasons: ConfidenceReason[]; suppressed: boolean; outageId: string | null } {
    let conf = opts.baseConfidence;
    const reasons: ConfidenceReason[] = [];

    if (opts.topologySource === 'inferred') {
      const delta = -(1.0 - (opts.inferredEdgeConfidence ?? 0.65));
      conf += delta;
      reasons.push({ factor: 'topology_inferred', delta });
    }
    if (opts.topologySource === 'mixed') {
      const delta = -0.10;
      conf += delta;
      reasons.push({ factor: 'topology_mixed', delta });
    }
    if (!opts.upstreamHasDevice) {
      conf -= 0.10;
      reasons.push({ factor: 'upstream_no_device', delta: -0.10 });
    }
    if (!opts.downstreamHasDevice) {
      conf -= 0.15;
      reasons.push({ factor: 'downstream_no_device', delta: -0.15 });
    }
    if (opts.darkByTimeout) {
      conf -= 0.10;
      reasons.push({ factor: 'dark_by_heartbeat_timeout', delta: -0.10 });
    }

    // Check scheduled outages
    const matchingOutage = opts.outages.find(
      (o) => o.scope === opts.scopeType && o.targetId === opts.scopeId
    );
    let suppressed = false;
    let outageId: string | null = null;
    if (matchingOutage) {
      conf -= 0.30;
      reasons.push({ factor: 'scheduled_outage_overlap', delta: -0.30 });
      suppressed = true;
      outageId = matchingOutage.id;
    }

    return {
      confidence: Math.max(0.05, Math.min(1.0, conf)),
      reasons,
      suppressed,
      outageId,
    };
  }

  private async loadPoleStatuses(): Promise<Map<string, PoleStatus>> {
    const { rows } = await pool.query<{
      pole_id: string;
      device_id: string | null;
      energized: boolean | null;
      last_seq: string;
      last_heartbeat_at: Date | null;
      last_event: string | null;
      fw: string | null;
      dark_detected_by: 'event' | 'timeout' | 'none' | null;
      updated_at: Date;
    }>(`SELECT pole_id, device_id, energized, last_seq, last_heartbeat_at,
               last_event, fw, dark_detected_by, updated_at
        FROM pole_status`);

    const map = new Map<string, PoleStatus>();
    for (const row of rows) {
      map.set(row.pole_id, {
        poleId: row.pole_id,
        deviceId: row.device_id,
        energized: row.energized,
        lastHeartbeatAt: row.last_heartbeat_at,
        fw: row.fw,
        darkDetectedBy: row.dark_detected_by,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  private async loadActiveOutages(): Promise<ActiveOutage[]> {
    const now = new Date().toISOString();
    const { rows } = await pool.query<ActiveOutage>(
      `SELECT id, scope, target_id as "targetId", start_time as "startTime", end_time as "endTime"
       FROM scheduled_outages
       WHERE cancelled = false AND start_time <= $1 AND end_time >= $1`,
      [now]
    );
    return rows;
  }

  /**
   * Persist new boundaries as incidents. Avoids creating duplicate tickets
   * for the same boundary (matched by dtId + downstreamPoleId).
   */
  private async persistBoundaries(boundaries: FaultBoundary[]): Promise<void> {
    for (const b of boundaries) {
      // Skip device_offline — those are informational, not fault tickets
      // (handled separately by the UI)
      if (b.type === 'device_offline') {
        await this.upsertDeviceOffline(b);
        continue;
      }

      // Check if an open incident already covers this boundary
      const existing = await this.findOpenIncident(b);
      if (existing) continue; // Already tracking this fault

      const id = uuidv4();
      await pool.query(
        `INSERT INTO incidents (
          id, type, feeder_id, dt_id, upstream_pole_id, downstream_pole_id,
          fault_lat, fault_lon, pincode,
          affected_pole_ids, affected_households,
          confidence, confidence_reasons, topology_source,
          boundary_approximate, suppressed_by_outage, outage_id, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now(), now())`,
        [
          id, b.type, b.feederId, b.dtId, b.upstreamPoleId, b.downstreamPoleId,
          b.faultLat, b.faultLon, b.pincode,
          b.affectedPoleIds, b.affectedHouseholds,
          b.confidence, JSON.stringify(b.confidenceReasons), b.topologySource,
          b.boundaryApproximate, b.suppressedByOutage, b.outageId,
        ]
      );

      // Audit trail
      await pool.query(
        `INSERT INTO incident_history (incident_id, from_state, to_state, changed_by, reason)
         VALUES ($1, NULL, 'detected', 'system', 'telemetry_triggered')`,
        [id]
      );
    }
  }

  private async findOpenIncident(b: FaultBoundary): Promise<boolean> {
    const { rows } = await pool.query(
      `SELECT id FROM incidents
       WHERE state NOT IN ('verified','closed')
         AND type = $1
         AND (downstream_pole_id = $2 OR (dt_id = $3 AND type = 'dt') OR (feeder_id = $4 AND type = 'feeder'))
       LIMIT 1`,
      [b.type, b.downstreamPoleId, b.dtId, b.feederId]
    );
    return rows.length > 0;
  }

  private async upsertDeviceOffline(b: FaultBoundary): Promise<void> {
    const { rows } = await pool.query(
      `SELECT id FROM incidents
       WHERE type = 'device_offline' AND downstream_pole_id = $1
         AND state NOT IN ('verified','closed')
       LIMIT 1`,
      [b.downstreamPoleId]
    );
    if (rows.length > 0) return;

    const id = uuidv4();
    await pool.query(
      `INSERT INTO incidents (
        id, type, feeder_id, dt_id, downstream_pole_id,
        fault_lat, fault_lon, pincode, affected_pole_ids,
        confidence, confidence_reasons, topology_source, created_at, updated_at
      ) VALUES ($1,'device_offline',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now(), now())`,
      [
        id, b.feederId, b.dtId, b.downstreamPoleId,
        b.faultLat, b.faultLon, b.pincode, b.affectedPoleIds,
        b.confidence, JSON.stringify(b.confidenceReasons), b.topologySource,
      ]
    );
  }

  /**
   * Check if a specific incident's affected poles have been restored.
   * Returns true if all poles are now live.
   */
  async checkRestoration(incidentId: string): Promise<boolean> {
    const { rows: incRows } = await pool.query(
      'SELECT affected_pole_ids FROM incidents WHERE id = $1',
      [incidentId]
    );
    if (incRows.length === 0) return false;
    const poleIds: string[] = incRows[0].affected_pole_ids;

    const { rows: darkRows } = await pool.query(
      `SELECT COUNT(*) as cnt FROM pole_status
       WHERE pole_id = ANY($1) AND (energized = false OR energized IS NULL)`,
      [poleIds]
    );
    return parseInt(darkRows[0].cnt, 10) === 0;
  }
}

