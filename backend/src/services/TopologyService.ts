import { pool } from '../config/db';
import { primMST, computeEdgeF1, GeoNode, MSTEdge } from '../utils/mst';
import { haversine } from '../utils/haversine';

/** A node in the in-memory topology tree */
export interface TreeNode {
  poleId: string;
  lat: number;
  lon: number;
  deviceId: string | null;
  pincode: string | null;
  children: TreeNode[];
  edgeType: 'known' | 'inferred';
  edgeConfidence: number;
  distanceToParentM: number;
}

/** Full DT tree with metadata */
export interface DTTree {
  dtId: string;
  feederId: string;
  dtLat: number;
  dtLon: number;
  householdsServed: number;
  topologySource: 'known' | 'inferred' | 'mixed';
  root: TreeNode | null; // null if DT has no poles
}

/** In-memory cache keyed by dtId */
const treeCache = new Map<string, DTTree>();

export class TopologyService {
  private static instance: TopologyService;

  static getInstance(): TopologyService {
    if (!TopologyService.instance) TopologyService.instance = new TopologyService();
    return TopologyService.instance;
  }

  /** Load all trees into memory. Called once at startup after seeding. */
  async loadAll(): Promise<void> {
    treeCache.clear();
    const { rows: dts } = await pool.query<{
      dt_id: string; feeder_id: string; lat: number; lon: number; households_served: number;
    }>('SELECT dt_id, feeder_id, lat, lon, households_served FROM distribution_transformers');

    for (const dt of dts) {
      const tree = await this.buildTree(dt.dt_id, dt.feeder_id, dt.lat, dt.lon, dt.households_served);
      treeCache.set(dt.dt_id, tree);
    }
    console.log(`[topology] loaded ${treeCache.size} DT trees`);
  }

  /** Return all trees (for feeder-level checks) */
  getAllTrees(): DTTree[] {
    return Array.from(treeCache.values());
  }

  /** Return trees for a specific feeder */
  getTreesByFeeder(feederId: string): DTTree[] {
    return Array.from(treeCache.values()).filter((t) => t.feederId === feederId);
  }

  /** Return a single DT tree */
  getTree(dtId: string): DTTree | undefined {
    return treeCache.get(dtId);
  }

  /** Rebuild a single DT tree (called after topology changes) */
  async reloadTree(dtId: string): Promise<void> {
    const { rows } = await pool.query(
      'SELECT dt_id, feeder_id, lat, lon, households_served FROM distribution_transformers WHERE dt_id = $1',
      [dtId]
    );
    if (rows.length === 0) return;
    const dt = rows[0];
    const tree = await this.buildTree(dt.dt_id, dt.feeder_id, dt.lat, dt.lon, dt.households_served);
    treeCache.set(dtId, tree);
  }

  /** Flatten a tree to get all pole IDs under a DT */
  flattenTree(root: TreeNode | null): string[] {
    if (!root) return [];
    const result: string[] = [];
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      result.push(node.poleId);
      stack.push(...node.children);
    }
    return result;
  }

  // ----------------------------------------------------------------
  // Private: build the tree for one DT from topology_edges
  // ----------------------------------------------------------------

  private async buildTree(
    dtId: string,
    feederId: string,
    dtLat: number,
    dtLon: number,
    householdsServed: number
  ): Promise<DTTree> {
    // Fetch edges + pole data in one join
    const { rows } = await pool.query<{
      child_pole_id: string;
      parent_id: string | null;
      edge_type: 'known' | 'inferred';
      confidence: number;
      distance_m: number;
      lat: number;
      lon: number;
      device_id: string | null;
      pincode: string | null;
    }>(
      `SELECT te.child_pole_id, te.parent_id, te.edge_type, te.confidence, te.distance_m,
              p.lat, p.lon, p.device_id, p.pincode
       FROM topology_edges te
       JOIN poles p ON p.pole_id = te.child_pole_id
       WHERE te.dt_id = $1`,
      [dtId]
    );

    if (rows.length === 0) {
      return { dtId, feederId, dtLat, dtLon, householdsServed, topologySource: 'known', root: null };
    }

    // Build a map of poleId → TreeNode
    const nodeMap = new Map<string, TreeNode>();
    for (const row of rows) {
      nodeMap.set(row.child_pole_id, {
        poleId: row.child_pole_id,
        lat: Number(row.lat),
        lon: Number(row.lon),
        deviceId: row.device_id,
        pincode: row.pincode,
        children: [],
        edgeType: row.edge_type,
        edgeConfidence: Number(row.confidence),
        distanceToParentM: Number(row.distance_m),
      });
    }

    // Wire up children; root = nodes with parent_id = null (direct DT children)
    let root: TreeNode | null = null;
    const roots: TreeNode[] = [];

    for (const row of rows) {
      const node = nodeMap.get(row.child_pole_id)!;
      if (row.parent_id === null) {
        roots.push(node);
      } else {
        const parent = nodeMap.get(row.parent_id);
        if (parent) parent.children.push(node);
      }
    }

    // If multiple DT-direct children exist, create a virtual chain anchored on the nearest one
    if (roots.length === 1) {
      root = roots[0];
    } else if (roots.length > 1) {
      // Find nearest to DT and make it root; attach others as children of root
      roots.sort((a, b) =>
        haversine(dtLat, dtLon, a.lat, a.lon) - haversine(dtLat, dtLon, b.lat, b.lon)
      );
      root = roots[0];
      for (let i = 1; i < roots.length; i++) root.children.push(roots[i]);
    }

    // Determine topology source
    const hasKnown = rows.some((r) => r.edge_type === 'known');
    const hasInferred = rows.some((r) => r.edge_type === 'inferred');
    const topologySource = hasKnown && hasInferred ? 'mixed' : hasKnown ? 'known' : 'inferred';

    return { dtId, feederId, dtLat, dtLon, householdsServed, topologySource, root };
  }

  // ----------------------------------------------------------------
  // Static: run topology inference for one DT's poles, persist edges
  // ----------------------------------------------------------------

  static async inferAndPersistTopology(
    dtId: string,
    feederId: string,
    dtLat: number,
    dtLon: number,
    poles: Array<{ pole_id: string; lat: number; lon: number }>
  ): Promise<void> {
    const nodes: GeoNode[] = poles.map((p) => ({
      id: p.pole_id,
      lat: Number(p.lat),
      lon: Number(p.lon),
    }));

    const edges = primMST(dtLat, dtLon, nodes);
    const INFERRED_CONFIDENCE = 0.65;

    // Delete old inferred edges for this DT then bulk insert
    await pool.query(
      "DELETE FROM topology_edges WHERE dt_id = $1 AND edge_type = 'inferred'",
      [dtId]
    );

    for (const edge of edges) {
      await pool.query(
        `INSERT INTO topology_edges (dt_id, feeder_id, parent_id, child_pole_id, edge_type, confidence, distance_m)
         VALUES ($1, $2, $3, $4, 'inferred', $5, $6)
         ON CONFLICT (dt_id, child_pole_id) DO NOTHING`,
        [dtId, feederId, edge.parentId, edge.childId, INFERRED_CONFIDENCE, edge.distanceM]
      );
    }
  }

  // ----------------------------------------------------------------
  // Validation: compare inference against held-out ground truth
  // ----------------------------------------------------------------

  static async validateInference(): Promise<{
    dtCount: number;
    overall: { precision: number; recall: number; f1: number };
    perDt: Array<{ dtId: string; precision: number; recall: number; f1: number }>;
  }> {
    // Get all DTs that have ground truth stored
    const { rows: dtRows } = await pool.query<{ dt_id: string }>(
      'SELECT DISTINCT dt_id FROM topology_ground_truth'
    );

    const perDt: Array<{ dtId: string; precision: number; recall: number; f1: number }> = [];
    let totalTp = 0, totalFp = 0, totalFn = 0;

    for (const { dt_id } of dtRows) {
      // Ground truth edges
      const { rows: gtRows } = await pool.query<{ child_pole_id: string; true_parent_id: string | null }>(
        'SELECT child_pole_id, true_parent_id FROM topology_ground_truth WHERE dt_id = $1',
        [dt_id]
      );
      const gtEdges: MSTEdge[] = gtRows.map((r) => ({
        parentId: r.true_parent_id,
        childId: r.child_pole_id,
        distanceM: 0,
      }));

      // Inferred edges for this DT
      const { rows: infRows } = await pool.query<{ parent_id: string | null; child_pole_id: string }>(
        "SELECT parent_id, child_pole_id FROM topology_edges WHERE dt_id = $1 AND edge_type = 'inferred'",
        [dt_id]
      );
      const infEdges: MSTEdge[] = infRows.map((r) => ({
        parentId: r.parent_id,
        childId: r.child_pole_id,
        distanceM: 0,
      }));

      const metrics = computeEdgeF1(infEdges, gtEdges);
      perDt.push({ dtId: dt_id, ...metrics });
      totalTp += metrics.tp;
      totalFp += metrics.fp;
      totalFn += metrics.fn;
    }

    const overallPrecision = totalTp + totalFp === 0 ? 0 : totalTp / (totalTp + totalFp);
    const overallRecall = totalTp + totalFn === 0 ? 0 : totalTp / (totalTp + totalFn);
    const overallF1 =
      overallPrecision + overallRecall === 0
        ? 0
        : (2 * overallPrecision * overallRecall) / (overallPrecision + overallRecall);

    return {
      dtCount: dtRows.length,
      overall: { precision: overallPrecision, recall: overallRecall, f1: overallF1 },
      perDt,
    };
  }
}
