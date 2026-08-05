/**
 * Pure algorithm extraction of the fault localization DFS.
 *
 * This module contains NO database dependencies — it operates entirely on
 * in-memory data structures. This makes it fully unit-testable without a
 * database connection, and serves as the authoritative algorithm that
 * LocalizationService.ts calls after loading data from the DB.
 *
 * The DB-wired LocalizationService delegates to runLocalizationAlgorithm()
 * after materialising the inputs.
 */

import { TreeNode, DTTree } from './TopologyService';
import { PoleStatus, FaultBoundary, ConfidenceReason, PoleState } from './LocalizationService';
import { midpoint } from '../utils/haversine';

export interface ActiveOutage {
  id: string;
  scope: 'feeder' | 'dt';
  targetId: string;
  startTime: Date;
  endTime: Date;
}

export interface AlgorithmInput {
  trees: DTTree[];
  statusMap: Map<string, PoleStatus>;
  activeOutages: ActiveOutage[];
  heartbeatTimeoutMinutes: number;
  now: Date;
}

/**
 * Main entry point for the localization algorithm.
 * Pure function — deterministic, no side effects.
 */
export function runLocalizationAlgorithm(input: AlgorithmInput): FaultBoundary[] {
  const { trees, statusMap, activeOutages, heartbeatTimeoutMinutes, now } = input;
  const boundaries: FaultBoundary[] = [];

  // Group by feeder
  const byFeeder = new Map<string, DTTree[]>();
  for (const tree of trees) {
    const arr = byFeeder.get(tree.feederId) ?? [];
    arr.push(tree);
    byFeeder.set(tree.feederId, arr);
  }

  for (const [feederId, feederTrees] of byFeeder) {
    const feederBoundaries = localizeFeeder(
      feederId, feederTrees, statusMap, activeOutages, heartbeatTimeoutMinutes, now
    );
    boundaries.push(...feederBoundaries);
  }

  return boundaries;
}

function localizeFeeder(
  feederId: string,
  trees: DTTree[],
  statusMap: Map<string, PoleStatus>,
  activeOutages: ActiveOutage[],
  heartbeatTimeoutMinutes: number,
  now: Date
): FaultBoundary[] {
  const getState = makeGetState(statusMap, heartbeatTimeoutMinutes, now);
  const flattenTree = makeFlattenTree();

  // Check feeder-level fault
  const allDtsDark = trees.every((tree) => {
    if (!tree.root) return true;
    return flattenTree(tree.root).every((pid) => getState(pid) === 'dark');
  });

  if (allDtsDark && trees.length > 0) {
    const allPoleIds = trees.flatMap((t) => flattenTree(t.root));
    const households = trees.reduce((s, t) => s + t.householdsServed, 0);
    const lats = trees.map((t) => t.dtLat);
    const lons = trees.map((t) => t.dtLon);
    const faultLat = lats.reduce((a, b) => a + b, 0) / lats.length;
    const faultLon = lons.reduce((a, b) => a + b, 0) / lons.length;

    const { confidence, reasons, suppressed, outageId } = computeConfidence({
      topologySource: 'known',
      upstreamHasDevice: true,
      downstreamHasDevice: false,
      darkByTimeout: false,
      outages: activeOutages,
      scopeType: 'feeder',
      scopeId: feederId,
    });

    return [{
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
    }];
  }

  const results: FaultBoundary[] = [];
  for (const tree of trees) {
    if (!tree.root) continue;
    results.push(...localizeDT(tree, statusMap, activeOutages, heartbeatTimeoutMinutes, now));
  }
  return results;
}

function localizeDT(
  tree: DTTree,
  statusMap: Map<string, PoleStatus>,
  activeOutages: ActiveOutage[],
  heartbeatTimeoutMinutes: number,
  now: Date
): FaultBoundary[] {
  const getState = makeGetState(statusMap, heartbeatTimeoutMinutes, now);
  const isDarkByTimeout = makeIsDarkByTimeout(statusMap, heartbeatTimeoutMinutes, now);
  const flattenTree = makeFlattenTree();

  const allPoleIds = flattenTree(tree.root);

  // DT-level fault: all poles dark
  const allDark = allPoleIds.every((pid) => getState(pid) === 'dark');
  if (allDark && allPoleIds.length > 0) {
    const rootNode = tree.root!;
    const dbTimeout = isDarkByTimeout(rootNode.poleId);

    const { confidence, reasons, suppressed, outageId } = computeConfidence({
      topologySource: tree.topologySource,
      upstreamHasDevice: false,
      downstreamHasDevice: !!rootNode.deviceId,
      darkByTimeout: dbTimeout,
      outages: activeOutages,
      scopeType: 'dt',
      scopeId: tree.dtId,
    });

    return [{
      type: 'dt',
      dtId: tree.dtId,
      feederId: tree.feederId,
      upstreamPoleId: null,
      downstreamPoleId: rootNode.poleId,
      faultLat: tree.dtLat,
      faultLon: tree.dtLon,
      pincode: rootNode.pincode,
      affectedPoleIds: allPoleIds,
      affectedHouseholds: tree.householdsServed,
      confidence,
      confidenceReasons: reasons,
      topologySource: tree.topologySource,
      boundaryApproximate: false,
      suppressedByOutage: suppressed,
      outageId,
      darkDetectedByTimeout: dbTimeout,
    }];
  }

  const boundaries: FaultBoundary[] = [];
  const visited = new Set<string>();

  dfsLocalize(
    tree.root!,
    null,
    'live',
    tree,
    getState,
    isDarkByTimeout,
    flattenTree,
    activeOutages,
    boundaries,
    visited
  );

  return boundaries;
}

function dfsLocalize(
  node: TreeNode,
  parentNode: TreeNode | null,
  parentState: PoleState,
  tree: DTTree,
  getState: (id: string) => PoleState,
  isDarkByTimeout: (id: string) => boolean,
  flattenTree: (root: TreeNode | null) => string[],
  activeOutages: ActiveOutage[],
  boundaries: FaultBoundary[],
  visited: Set<string>
): void {
  if (visited.has(node.poleId)) return;
  visited.add(node.poleId);

  const state = getState(node.poleId);
  const darkByTimeout = isDarkByTimeout(node.poleId);

  // Dead sensor: dark node with live children
  if (state === 'dark' && node.children.length > 0) {
    const liveChildren = node.children.filter((c) => getState(c.poleId) === 'live');
    if (liveChildren.length > 0) {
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
      // Treat node as live for downstream analysis
      for (const child of node.children) {
        dfsLocalize(child, node, 'live', tree, getState, isDarkByTimeout, flattenTree, activeOutages, boundaries, visited);
      }
      return;
    }
  }

  // Fault boundary: live parent → dark node
  if (parentState === 'live' && state === 'dark') {
    const affectedIds = flattenTree(node);
    const faultLat = parentNode
      ? midpoint(parentNode.lat, parentNode.lon, node.lat, node.lon).lat
      : node.lat;
    const faultLon = parentNode
      ? midpoint(parentNode.lat, parentNode.lon, node.lat, node.lon).lon
      : node.lon;

    const { confidence, reasons, suppressed, outageId } = computeConfidence({
      topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
      upstreamHasDevice: parentNode ? !!parentNode.deviceId : false,
      downstreamHasDevice: !!node.deviceId,
      darkByTimeout,
      inferredEdgeConfidence: node.edgeConfidence,
      outages: activeOutages,
      scopeType: 'dt',
      scopeId: tree.dtId,
    });

    const totalPoles = flattenTree(tree.root).length;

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
      affectedHouseholds: totalPoles > 0
        ? Math.round((affectedIds.length / totalPoles) * tree.householdsServed)
        : 0,
      confidence,
      confidenceReasons: reasons,
      topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
      boundaryApproximate: false,
      suppressedByOutage: suppressed,
      outageId,
      darkDetectedByTimeout: darkByTimeout,
    });
    return; // Don't recurse into dark subtree
  }

  // Approximate boundary: live parent → unknown node with dark descendants
  if (parentState === 'live' && state === 'unknown') {
    const darkDescendants = findDarkDescendants(node, getState);
    if (darkDescendants.length > 0) {
      const affectedIds = flattenTree(node);
      const { confidence, reasons, suppressed, outageId } = computeConfidence({
        topologySource: node.edgeType === 'known' ? 'known' : 'inferred',
        upstreamHasDevice: parentNode ? !!parentNode.deviceId : false,
        downstreamHasDevice: false,
        darkByTimeout: false,
        inferredEdgeConfidence: node.edgeConfidence,
        outages: activeOutages,
        scopeType: 'dt',
        scopeId: tree.dtId,
      });

      const totalPoles = flattenTree(tree.root).length;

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
        affectedHouseholds: totalPoles > 0
          ? Math.round((affectedIds.length / totalPoles) * tree.householdsServed)
          : 0,
        confidence,
        confidenceReasons: reasons,
        topologySource: 'mixed',
        boundaryApproximate: true,
        suppressedByOutage: suppressed,
        outageId,
        darkDetectedByTimeout: false,
      });
      return;
    }
    // No dark descendants — treat as live for children
  }

  for (const child of node.children) {
    dfsLocalize(
      child, node,
      state === 'unknown' ? 'live' : state,
      tree, getState, isDarkByTimeout, flattenTree, activeOutages, boundaries, visited
    );
  }
}

// ─── Helpers ────────────────────────────────────────────────────

function makeGetState(
  statusMap: Map<string, PoleStatus>,
  heartbeatTimeoutMinutes: number,
  now: Date
): (id: string) => PoleState {
  const timeoutMs = heartbeatTimeoutMinutes * 60 * 1000;
  return (poleId) => {
    const s = statusMap.get(poleId);
    if (!s) return 'unknown';
    if (s.energized === null || s.energized === undefined) return 'unknown';
    if (s.energized === false) return 'dark';
    // Check heartbeat timeout (handles FW1.2)
    if (s.lastHeartbeatAt && now.getTime() - s.lastHeartbeatAt.getTime() > timeoutMs) {
      return 'dark';
    }
    return 'live';
  };
}

function makeIsDarkByTimeout(
  statusMap: Map<string, PoleStatus>,
  heartbeatTimeoutMinutes: number,
  now: Date
): (id: string) => boolean {
  const timeoutMs = heartbeatTimeoutMinutes * 60 * 1000;
  return (poleId) => {
    const s = statusMap.get(poleId);
    if (!s || !s.energized || !s.lastHeartbeatAt) return false;
    return now.getTime() - s.lastHeartbeatAt.getTime() > timeoutMs;
  };
}

function makeFlattenTree(): (root: TreeNode | null) => string[] {
  return (root) => {
    if (!root) return [];
    const result: string[] = [];
    const stack = [root];
    while (stack.length > 0) {
      const n = stack.pop()!;
      result.push(n.poleId);
      stack.push(...n.children);
    }
    return result;
  };
}

function findDarkDescendants(node: TreeNode, getState: (id: string) => PoleState): string[] {
  const dark: string[] = [];
  const stack = [...node.children];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (getState(n.poleId) === 'dark') dark.push(n.poleId);
    stack.push(...n.children);
  }
  return dark;
}

function computeConfidence(opts: {
  topologySource: string;
  upstreamHasDevice: boolean;
  downstreamHasDevice: boolean;
  darkByTimeout: boolean;
  inferredEdgeConfidence?: number;
  outages: ActiveOutage[];
  scopeType: 'feeder' | 'dt';
  scopeId: string;
}): { confidence: number; reasons: ConfidenceReason[]; suppressed: boolean; outageId: string | null } {
  let conf = 1.0;
  const reasons: ConfidenceReason[] = [];

  if (opts.topologySource === 'inferred') {
    const delta = -(1.0 - (opts.inferredEdgeConfidence ?? 0.65));
    conf += delta;
    reasons.push({ factor: 'topology_inferred', delta });
  }
  if (opts.topologySource === 'mixed') {
    conf -= 0.10;
    reasons.push({ factor: 'topology_mixed', delta: -0.10 });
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

  return { confidence: Math.max(0.05, Math.min(1.0, conf)), reasons, suppressed, outageId };
}
