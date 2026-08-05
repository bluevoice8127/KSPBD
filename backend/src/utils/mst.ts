import { haversine } from './haversine';

export interface GeoNode {
  id: string;
  lat: number;
  lon: number;
}

export interface MSTEdge {
  parentId: string | null; // null = parent is the DT root (virtual)
  childId: string;
  distanceM: number;
}

/**
 * Build a rooted Minimum Spanning Tree over a set of poles using Prim's algorithm.
 * The tree is rooted at whichever pole is closest to the DT (rootLat, rootLon).
 *
 * Complexity: O(n²) — suitable for ≤200 poles per DT.
 *
 * The result is an adjacency structure where each node's parent is the node
 * closest to it in the growing MST frontier, giving a plausible line-and-branch
 * topology that matches the physical shape of LV distribution lines.
 */
export function primMST(
  rootLat: number,
  rootLon: number,
  nodes: GeoNode[]
): MSTEdge[] {
  if (nodes.length === 0) return [];

  // Find the node closest to the DT — this becomes the root of the pole tree
  let rootIdx = 0;
  let minDist = Infinity;
  for (let i = 0; i < nodes.length; i++) {
    const d = haversine(rootLat, rootLon, nodes[i].lat, nodes[i].lon);
    if (d < minDist) {
      minDist = d;
      rootIdx = i;
    }
  }

  const n = nodes.length;
  const inMST = new Array<boolean>(n).fill(false);
  // key[i] = minimum distance from node i to the current MST
  const key = new Array<number>(n).fill(Infinity);
  // parentIdx[i] = index of the MST node that i connects to
  const parentIdx = new Array<number>(n).fill(-1);

  key[rootIdx] = 0;

  const edges: MSTEdge[] = [];

  for (let iter = 0; iter < n; iter++) {
    // Pick the non-MST node with the smallest key
    let u = -1;
    for (let i = 0; i < n; i++) {
      if (!inMST[i] && (u === -1 || key[i] < key[u])) u = i;
    }
    if (u === -1) break;

    inMST[u] = true;

    // Record the edge (skip for the root node itself)
    if (u !== rootIdx) {
      const pIdx = parentIdx[u];
      edges.push({
        parentId: nodes[pIdx].id,
        childId: nodes[u].id,
        distanceM: haversine(nodes[pIdx].lat, nodes[pIdx].lon, nodes[u].lat, nodes[u].lon),
      });
    }

    // Update keys for neighbours
    for (let v = 0; v < n; v++) {
      if (!inMST[v]) {
        const d = haversine(nodes[u].lat, nodes[u].lon, nodes[v].lat, nodes[v].lon);
        if (d < key[v]) {
          key[v] = d;
          parentIdx[v] = u;
        }
      }
    }
  }

  // Add the root-to-DT edge (parentId = null means the DT is the parent)
  edges.unshift({
    parentId: null,
    childId: nodes[rootIdx].id,
    distanceM: minDist,
  });

  return edges;
}

/**
 * Compute F1 score comparing two sets of (parentId, childId) edges.
 * Used to measure inference accuracy against held-out ground truth.
 */
export function computeEdgeF1(
  predicted: MSTEdge[],
  groundTruth: MSTEdge[]
): { precision: number; recall: number; f1: number; tp: number; fp: number; fn: number } {
  const toKey = (e: MSTEdge) => `${e.parentId ?? 'DT'}→${e.childId}`;
  const predSet = new Set(predicted.map(toKey));
  const trueSet = new Set(groundTruth.map(toKey));

  let tp = 0;
  for (const k of predSet) if (trueSet.has(k)) tp++;
  const fp = predSet.size - tp;
  const fn = trueSet.size - tp;

  const precision = predSet.size === 0 ? 0 : tp / predSet.size;
  const recall = trueSet.size === 0 ? 0 : tp / trueSet.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return { precision, recall, f1, tp, fp, fn };
}
