const API_URL = (import.meta as unknown as { env: { VITE_API_URL?: string } }).env?.VITE_API_URL ?? 'http://localhost:4000';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    headers: { 'Content-Type': 'application/json', ...init?.headers },
    ...init,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw Object.assign(new Error(err.error ?? 'Request failed'), { status: res.status, body: err });
  }
  return res.json();
}

// ── Incidents ──

export interface Incident {
  id: string;
  type: 'span' | 'dt' | 'feeder' | 'device_offline';
  state: string;
  feeder_id: string | null;
  dt_id: string | null;
  upstream_pole_id: string | null;
  downstream_pole_id: string | null;
  fault_lat: number;
  fault_lon: number;
  pincode: string | null;
  affected_pole_ids: string[];
  affected_households: number;
  confidence: number;
  confidence_reasons: Array<{ factor: string; delta: number }>;
  topology_source: 'known' | 'inferred' | 'mixed';
  boundary_approximate: boolean;
  suppressed_by_outage: boolean;
  ai_summary: string | null;
  ai_summary_source: 'llm' | 'template' | null;
  dispatch_note: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  verified_at: string | null;
  history?: Array<{ from_state: string; to_state: string; changed_by: string; changed_at: string }>;
  affectedPoleStatuses?: PoleStatus[];
}

export interface PoleStatus {
  pole_id: string;
  device_id: string | null;
  energized: boolean | null;
  last_heartbeat_at: string | null;
  dark_detected_by: 'event' | 'timeout' | 'none' | null;
  lat: number;
  lon: number;
  ward: string | null;
}

export const api = {
  incidents: {
    list: (limit = 50, offset = 0) =>
      request<{ incidents: Incident[] }>(`/api/v1/incidents?limit=${limit}&offset=${offset}`),
    map: () => request<Incident[]>('/api/v1/incidents/map'),
    get: (id: string) => request<Incident>(`/api/v1/incidents/${id}`),
    transition: (id: string, state: string, reason?: string) =>
      request<Incident>(`/api/v1/incidents/${id}/state`, {
        method: 'PATCH',
        body: JSON.stringify({ state, reason }),
      }),
    summarize: (id: string) =>
      request<{ summary: string; dispatchNote: string; source: string }>(`/api/v1/incidents/${id}/summarize`, {
        method: 'POST',
      }),
  },

  topology: {
    poles: () => request<PoleFull[]>('/api/v1/topology/poles'),
    dts: () => request<DT[]>('/api/v1/topology/dts'),
    feeders: () => request<Feeder[]>('/api/v1/topology/feeders'),
    edges: (dtId: string) => request<TopologyEdge[]>(`/api/v1/topology/edges/${dtId}`),
    inferenceAccuracy: () => request<InferenceAccuracy>('/api/v1/topology/inference-accuracy'),
  },

  simulator: {
    injectSpan: (downstreamPoleId: string) =>
      request('/api/v1/simulator/inject', {
        method: 'POST',
        body: JSON.stringify({ type: 'span', downstream_pole_id: downstreamPoleId }),
      }),
    injectDt: (dtId: string) =>
      request('/api/v1/simulator/inject', {
        method: 'POST',
        body: JSON.stringify({ type: 'dt', dt_id: dtId }),
      }),
    injectFeeder: (feederId: string) =>
      request('/api/v1/simulator/inject', {
        method: 'POST',
        body: JSON.stringify({ type: 'feeder', feeder_id: feederId }),
      }),
    injectDeviceDeath: (poleId: string) =>
      request('/api/v1/simulator/inject', {
        method: 'POST',
        body: JSON.stringify({ type: 'device_death', pole_id: poleId }),
      }),
    injectOutage: (scope: 'feeder' | 'dt', targetId: string, durationMinutes = 60) =>
      request('/api/v1/simulator/inject', {
        method: 'POST',
        body: JSON.stringify({ type: 'scheduled_outage', scope, target_id: targetId, duration_minutes: durationMinutes }),
      }),
    repair: (incidentId: string) =>
      request('/api/v1/simulator/repair', {
        method: 'POST',
        body: JSON.stringify({ incident_id: incidentId }),
      }),
    network: () => request<SimulatorNetwork>('/api/v1/simulator/network'),
  },
};

// ── Types ──

export interface PoleFull {
  pole_id: string;
  lat: number;
  lon: number;
  dt_id: string;
  feeder_id: string;
  device_id: string | null;
  pincode: string | null;
  ward: string | null;
  energized: boolean | null;
  last_heartbeat_at: string | null;
  dark_detected_by: string | null;
}

export interface DT {
  dt_id: string;
  feeder_id: string;
  lat: number;
  lon: number;
  capacity_kva: number;
  households_served: number;
  pole_count: number;
  feeder_name: string;
}

export interface Feeder {
  feeder_id: string;
  name: string;
  substation_id: string;
  dt_count: number;
  pole_count: number;
  total_households: number;
}

export interface TopologyEdge {
  parent_id: string | null;
  child_pole_id: string;
  edge_type: 'known' | 'inferred';
  confidence: number;
  parent_lat: number | null;
  parent_lon: number | null;
  child_lat: number;
  child_lon: number;
}

export interface InferenceAccuracy {
  dtCount: number;
  overall: { precision: number; recall: number; f1: number };
  perDt: Array<{ dtId: string; f1: number }>;
}

export interface SimulatorNetwork {
  feeders: Feeder[];
  dts: DT[];
  poles: PoleFull[];
}
