import React, { useState, useEffect, useCallback } from 'react';
import { Activity, Wifi, WifiOff, AlertTriangle, Users, Zap, RefreshCw } from 'lucide-react';
import { KspbdMap } from '../components/Map';
import { IncidentCard } from '../components/IncidentCard';
import { IncidentDetail } from './IncidentDetail';
import { useIncidents } from '../hooks/useIncidents';
import { api, PoleFull, Feeder } from '../api';

export const Dashboard: React.FC = () => {
  const { incidents, loading, wsConnected, refresh } = useIncidents();
  const [poles, setPoles] = useState<PoleFull[]>([]);
  const [feeders, setFeeders] = useState<Feeder[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'span' | 'dt' | 'feeder'>('all');

  const loadMap = useCallback(async () => {
    try {
      const [p, f] = await Promise.all([api.topology.poles(), api.topology.feeders()]);
      setPoles(p);
      setFeeders(f);
    } catch (_) {}
  }, []);

  useEffect(() => { loadMap(); }, [loadMap]);

  const openIncidents = incidents.filter((i) => i.state !== 'closed');
  const filtered = filter === 'all' ? openIncidents : openIncidents.filter((i) => i.type === filter);
  const totalHouseholds = [...new Set(openIncidents.flatMap((i) => i.affected_pole_ids))].length;
  const totalAffectedHouseholds = openIncidents.reduce((s, i) => s + i.affected_households, 0);

  const criticalCount = openIncidents.filter((i) => i.type === 'feeder').length;
  const selectedIncident = incidents.find((i) => i.id === selectedId);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* ── Top bar ── */}
      <header className="flex-shrink-0 flex items-center justify-between px-4 py-2.5 glass-panel border-b border-surface-700">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Zap className="w-5 h-5 text-brand-500" />
            <span className="font-bold text-sm">KSPBD</span>
            <span className="text-slate-500 text-sm hidden sm:inline">Fault Localization</span>
          </div>

          {criticalCount > 0 && (
            <span className="flex items-center gap-1.5 bg-danger-500/20 border border-danger-500/40 text-danger-400 text-xs font-bold px-2.5 py-1 rounded-full animate-pulse">
              <AlertTriangle className="w-3 h-3" />
              {criticalCount} FEEDER {criticalCount === 1 ? 'FAULT' : 'FAULTS'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-4">
          {/* Summary stats */}
          <div className="hidden md:flex items-center gap-4 text-xs text-slate-400">
            <span className="flex items-center gap-1">
              <Activity className="w-3.5 h-3.5 text-danger-400" />
              <span className="font-semibold text-slate-200">{openIncidents.length}</span> active faults
            </span>
            <span className="flex items-center gap-1">
              <Users className="w-3.5 h-3.5 text-warning-400" />
              <span className="font-semibold text-slate-200">{totalAffectedHouseholds.toLocaleString()}</span> households
            </span>
            {feeders.length > 0 && (
              <span className="text-slate-500">
                {feeders.reduce((s, f) => s + f.pole_count, 0).toLocaleString()} poles monitored
              </span>
            )}
          </div>

          {/* WS status */}
          <div className={`flex items-center gap-1 text-xs ${wsConnected ? 'text-success-400' : 'text-slate-500'}`}>
            {wsConnected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">{wsConnected ? 'Live' : 'Offline'}</span>
          </div>

          <button
            onClick={refresh}
            className="p-1.5 hover:bg-surface-600 rounded transition-colors text-slate-400 hover:text-slate-200"
            title="Refresh"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* ── Main content ── */}
      <div className="flex flex-1 overflow-hidden">
        {/* ── Left sidebar: incident list ── */}
        <aside className="w-80 flex-shrink-0 flex flex-col border-r border-surface-700 overflow-hidden">
          {/* Filter tabs */}
          <div className="flex border-b border-surface-700 px-2 pt-2 gap-1 flex-shrink-0">
            {(['all', 'feeder', 'dt', 'span'] as const).map((f) => (
              <button
                key={f}
                id={`filter-${f}`}
                onClick={() => setFilter(f)}
                className={`text-xs px-2.5 py-1.5 rounded-t transition-colors font-medium capitalize ${
                  filter === f
                    ? 'bg-surface-700 text-slate-200 border-b-2 border-brand-500'
                    : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {f === 'all' ? `All (${openIncidents.length})` : f.toUpperCase()}
              </button>
            ))}
          </div>

          {/* List */}
          <div className="flex-1 overflow-y-auto divide-y divide-surface-700/50">
            {loading ? (
              <div className="flex items-center justify-center py-12 text-slate-500 text-sm">
                Loading incidents…
              </div>
            ) : filtered.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center px-4">
                <Zap className="w-8 h-8 text-success-500/30 mb-2" />
                <div className="text-slate-400 text-sm font-medium">No active faults</div>
                <div className="text-slate-600 text-xs mt-1">Network operating normally</div>
              </div>
            ) : (
              filtered.map((incident) => (
                <IncidentCard
                  key={incident.id}
                  incident={incident}
                  selected={selectedId === incident.id}
                  onClick={() => setSelectedId(selectedId === incident.id ? null : incident.id)}
                />
              ))
            )}
          </div>
        </aside>

        {/* ── Map ── */}
        <main className="flex-1 relative overflow-hidden">
          <KspbdMap
            poles={poles}
            incidents={openIncidents}
            selectedIncidentId={selectedId}
            onIncidentClick={(id) => setSelectedId(selectedId === id ? null : id)}
          />
        </main>

        {/* ── Right panel: incident detail ── */}
        {selectedIncident && (
          <aside className="w-80 flex-shrink-0 flex flex-col border-l border-surface-700 overflow-hidden bg-surface-800">
            <IncidentDetail
              incidentId={selectedId!}
              onClose={() => setSelectedId(null)}
              onTransition={refresh}
            />
          </aside>
        )}
      </div>
    </div>
  );
};

export default Dashboard;
