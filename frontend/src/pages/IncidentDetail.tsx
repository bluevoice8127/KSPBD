import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  X, CheckCircle, Truck, Shield, AlertTriangle, Loader2,
  MapPin, Users, Clock, Zap, Bot, FileText, ChevronDown, ChevronUp
} from 'lucide-react';
import { api, Incident, PoleStatus } from '../api';
import { StatusBadge, TypeBadge } from '../components/StatusBadge';
import { ConfidenceBar } from '../components/ConfidenceBar';

const STATE_ACTIONS: Record<string, { label: string; icon: React.FC<{ className?: string }>; nextState: string; color: string }[]> = {
  detected: [
    { label: 'Acknowledge', icon: CheckCircle, nextState: 'acknowledged', color: 'bg-warning-500 hover:bg-warning-600 text-black' },
  ],
  acknowledged: [
    { label: 'Assign Crew', icon: Truck, nextState: 'crew_assigned', color: 'bg-brand-500 hover:bg-brand-600 text-white' },
  ],
  crew_assigned: [
    { label: 'Mark Resolved', icon: Shield, nextState: 'resolved', color: 'bg-success-500 hover:bg-success-600 text-black' },
  ],
  resolved: [],
  verified: [
    { label: 'Close Ticket', icon: X, nextState: 'closed', color: 'bg-slate-600 hover:bg-slate-700 text-white' },
  ],
};

function timeAgo(ts: string): string {
  const diff = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(ts).toLocaleString();
}

interface IncidentDetailProps {
  incidentId?: string;
  onClose?: () => void;
  onTransition?: () => void;
}

export const IncidentDetail: React.FC<IncidentDetailProps> = ({
  incidentId: propId,
  onClose,
  onTransition,
}) => {
  const { id: routeId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const id = propId ?? routeId;

  const [incident, setIncident] = useState<Incident | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [transitioning, setTransitioning] = useState(false);
  const [transitionError, setTransitionError] = useState<string | null>(null);
  const [summarizing, setSummarizing] = useState(false);
  const [showPoles, setShowPoles] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const fetchIncident = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const data = await api.incidents.get(id);
      setIncident(data);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    fetchIncident();
  }, [fetchIncident]);

  const handleTransition = async (state: string) => {
    if (!incident) return;
    setTransitioning(true);
    setTransitionError(null);
    try {
      await api.incidents.transition(incident.id, state);
      await fetchIncident();
      onTransition?.();
    } catch (err: unknown) {
      const e = err as { body?: { error?: string }; message?: string };
      setTransitionError(e.body?.error ?? e.message ?? 'Failed');
    } finally {
      setTransitioning(false);
    }
  };

  const handleSummarize = async () => {
    if (!incident) return;
    setSummarizing(true);
    try {
      await api.incidents.summarize(incident.id);
      await fetchIncident();
    } catch (_) {
    } finally {
      setSummarizing(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="w-6 h-6 animate-spin text-brand-500" />
      </div>
    );
  }

  if (error || !incident) {
    return (
      <div className="flex items-center justify-center h-full text-danger-400">
        {error ?? 'Incident not found'}
      </div>
    );
  }

  const actions = STATE_ACTIONS[incident.state] ?? [];
  const affectedPoles: PoleStatus[] = (incident as unknown as { affectedPoleStatuses?: PoleStatus[] }).affectedPoleStatuses ?? [];
  const darkPoles = affectedPoles.filter((p) => !p.energized);
  const history = (incident as unknown as { history?: unknown[] }).history ?? [];

  return (
    <div className="slide-panel flex flex-col h-full overflow-hidden">
      {/* Header */}
      <div className="flex items-start justify-between p-4 border-b border-surface-700 flex-shrink-0">
        <div className="space-y-1">
          <TypeBadge type={incident.type} />
          <div className="mono text-xs text-slate-500">{incident.id.slice(0, 8)}…</div>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge state={incident.state} />
          {onClose && (
            <button
              onClick={onClose}
              className="p-1 hover:bg-surface-600 rounded transition-colors"
              aria-label="Close panel"
            >
              <X className="w-4 h-4 text-slate-400" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto space-y-4 p-4">

        {/* AI Summary */}
        {incident.ai_summary ? (
          <div className="bg-surface-700 rounded-lg p-3 border border-brand-500/20">
            <div className="flex items-center gap-1.5 text-xs text-brand-500 font-semibold mb-2">
              <Bot className="w-3.5 h-3.5" />
              AI SUMMARY
              {incident.ai_summary_source === 'template' && (
                <span className="text-slate-500 font-normal">(template fallback)</span>
              )}
            </div>
            <p className="text-sm text-slate-300 leading-relaxed">{incident.ai_summary}</p>
            {incident.dispatch_note && (
              <div className="mt-2 pt-2 border-t border-surface-600">
                <div className="flex items-center gap-1 text-xs text-slate-400 mb-1">
                  <FileText className="w-3 h-3" />
                  Dispatch note
                </div>
                <p className="text-xs text-slate-400 italic">{incident.dispatch_note}</p>
              </div>
            )}
          </div>
        ) : (
          <button
            onClick={handleSummarize}
            disabled={summarizing}
            className="w-full flex items-center justify-center gap-2 p-2.5 bg-surface-700 hover:bg-surface-600 border border-surface-600 hover:border-brand-500/40 rounded-lg text-sm text-slate-400 hover:text-brand-500 transition-all"
          >
            {summarizing ? (
              <><Loader2 className="w-4 h-4 animate-spin" /> Generating summary…</>
            ) : (
              <><Bot className="w-4 h-4" /> Generate AI Summary & Dispatch Note</>
            )}
          </button>
        )}

        {/* Location & stats */}
        <div className="grid grid-cols-2 gap-2">
          <StatCard icon={<MapPin className="w-3.5 h-3.5" />} label="Location">
            <div className="mono text-xs">
              {incident.fault_lat.toFixed(5)}, {incident.fault_lon.toFixed(5)}
            </div>
            {incident.pincode && (
              <div className="text-xs text-slate-400">PIN {incident.pincode}</div>
            )}
          </StatCard>

          <StatCard icon={<Users className="w-3.5 h-3.5" />} label="Affected">
            <div className="text-xl font-bold text-danger-400">
              {incident.affected_households}
            </div>
            <div className="text-xs text-slate-400">
              households · {incident.affected_pole_ids.length} poles
            </div>
          </StatCard>

          <StatCard icon={<Clock className="w-3.5 h-3.5" />} label="Duration">
            <div className="text-sm font-semibold">{timeAgo(incident.created_at)}</div>
            <div className="text-xs text-slate-400 mono">
              {new Date(incident.created_at).toLocaleTimeString()}
            </div>
          </StatCard>

          <StatCard icon={<Zap className="w-3.5 h-3.5" />} label="Network">
            <div className="text-xs space-y-0.5">
              {incident.feeder_id && <div>Feeder: <span className="mono text-slate-300">{incident.feeder_id}</span></div>}
              {incident.dt_id && <div>DT: <span className="mono text-slate-300">{incident.dt_id}</span></div>}
            </div>
          </StatCard>
        </div>

        {/* Boundary poles */}
        {(incident.upstream_pole_id || incident.downstream_pole_id) && (
          <div className="bg-surface-700 rounded-lg p-3">
            <div className="text-xs font-semibold text-slate-400 mb-2 uppercase tracking-wider">Fault Boundary</div>
            <div className="flex gap-3">
              {incident.upstream_pole_id && (
                <div className="flex-1 bg-success-500/10 border border-success-500/20 rounded p-2">
                  <div className="text-[10px] text-success-400 font-semibold">LIVE ↑</div>
                  <div className="mono text-xs mt-0.5">{incident.upstream_pole_id}</div>
                </div>
              )}
              {incident.downstream_pole_id && (
                <div className="flex-1 bg-danger-500/10 border border-danger-500/20 rounded p-2">
                  <div className="text-[10px] text-danger-400 font-semibold">DARK ↓</div>
                  <div className="mono text-xs mt-0.5">{incident.downstream_pole_id}</div>
                </div>
              )}
            </div>
            {incident.boundary_approximate && (
              <div className="flex items-center gap-1.5 mt-2 text-xs text-warning-400">
                <AlertTriangle className="w-3 h-3" />
                Boundary is approximate — no sensor at exact fault point
              </div>
            )}
          </div>
        )}

        {/* Confidence */}
        <div className="bg-surface-700 rounded-lg p-3">
          <ConfidenceBar
            confidence={incident.confidence}
            reasons={incident.confidence_reasons}
            showReasons
          />
          <div className="text-xs text-slate-500 mt-2">
            Topology: <span className={incident.topology_source === 'known' ? 'text-success-400' : 'text-warning-400'}>
              {incident.topology_source}
            </span>
          </div>
          {incident.suppressed_by_outage && (
            <div className="flex items-center gap-1.5 mt-1.5 text-xs text-brand-500">
              <AlertTriangle className="w-3 h-3" />
              Scheduled outage active — confidence reduced
            </div>
          )}
        </div>

        {/* Affected poles accordion */}
        {affectedPoles.length > 0 && (
          <div className="bg-surface-700 rounded-lg overflow-hidden">
            <button
              className="w-full flex items-center justify-between p-3 text-xs font-semibold text-slate-400 hover:text-slate-200 transition-colors"
              onClick={() => setShowPoles((v) => !v)}
            >
              <span>Affected Poles ({affectedPoles.length})</span>
              <span className="flex items-center gap-1">
                <span className="text-danger-400">{darkPoles.length} dark</span>
                {showPoles ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </span>
            </button>
            {showPoles && (
              <div className="border-t border-surface-600 max-h-40 overflow-y-auto">
                {affectedPoles.slice(0, 100).map((pole) => (
                  <div
                    key={pole.pole_id}
                    className="flex items-center justify-between px-3 py-1.5 hover:bg-surface-600/50 border-b border-surface-600/30 last:border-0"
                  >
                    <span className="mono text-xs">{pole.pole_id}</span>
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ background: pole.energized === false ? '#ff3b30' : '#34c759' }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* History accordion */}
        {history.length > 0 && (
          <div className="bg-surface-700 rounded-lg overflow-hidden">
            <button
              className="w-full flex items-center justify-between p-3 text-xs font-semibold text-slate-400 hover:text-slate-200 transition-colors"
              onClick={() => setShowHistory((v) => !v)}
            >
              <span>Activity ({history.length})</span>
              {showHistory ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {showHistory && (
              <div className="border-t border-surface-600 space-y-0">
                {(history as Array<{ from_state?: string; to_state: string; changed_by: string; changed_at: string }>).map((h, i) => (
                  <div key={i} className="px-3 py-2 border-b border-surface-600/30 last:border-0">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-300">
                        {h.from_state ? `${h.from_state} → ` : ''}<span className="font-semibold">{h.to_state}</span>
                      </span>
                      <span className="text-slate-500 text-[10px]">{timeAgo(h.changed_at)}</span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{h.changed_by}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Transition error */}
        {transitionError && (
          <div className="bg-danger-500/10 border border-danger-500/30 rounded-lg p-3 text-sm text-danger-400">
            <div className="flex items-center gap-1.5 font-semibold mb-1">
              <AlertTriangle className="w-4 h-4" />
              Action Rejected
            </div>
            {transitionError}
          </div>
        )}
      </div>

      {/* Action buttons */}
      {actions.length > 0 && (
        <div className="p-4 border-t border-surface-700 flex-shrink-0 space-y-2">
          {actions.map(({ label, icon: Icon, nextState, color }) => (
            <button
              key={nextState}
              id={`action-${nextState}`}
              onClick={() => handleTransition(nextState)}
              disabled={transitioning}
              className={`w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg font-semibold text-sm transition-all ${color} disabled:opacity-50`}
            >
              {transitioning ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Icon className="w-4 h-4" />
              )}
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

function StatCard({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-surface-700 rounded-lg p-3">
      <div className="flex items-center gap-1.5 text-xs text-slate-400 font-semibold mb-1.5">
        {icon}
        {label}
      </div>
      {children}
    </div>
  );
}

export default IncidentDetail;
