import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Zap, Wifi, WifiOff, Play, RefreshCw, AlertCircle,
  Radio, Loader2, ChevronDown, Wrench
} from 'lucide-react';
import { KspbdMap } from '../components/Map';
import { IncidentCard } from '../components/IncidentCard';
import { useIncidents } from '../hooks/useIncidents';
import { useWebSocket } from '../hooks/useWebSocket';
import { api, PoleFull, DT, Feeder, Incident } from '../api';

type FaultType = 'span' | 'dt' | 'feeder' | 'device_death' | 'scheduled_outage';

interface LogEntry {
  id: number;
  ts: string;
  level: 'info' | 'success' | 'error' | 'event';
  msg: string;
}

let logId = 0;
function mkLog(level: LogEntry['level'], msg: string): LogEntry {
  return { id: logId++, ts: new Date().toLocaleTimeString(), level, msg };
}

const LEVEL_COLORS: Record<string, string> = {
  info: 'text-slate-400',
  success: 'text-success-400',
  error: 'text-danger-400',
  event: 'text-brand-500',
};

export const Simulator: React.FC = () => {
  const { incidents, wsConnected, refresh } = useIncidents();
  const [poles, setPoles] = useState<PoleFull[]>([]);
  const [dts, setDts] = useState<DT[]>([]);
  const [feeders, setFeeders] = useState<Feeder[]>([]);
  const [faultType, setFaultType] = useState<FaultType>('span');
  const [selectedPoleId, setSelectedPoleId] = useState('');
  const [selectedDtId, setSelectedDtId] = useState('');
  const [selectedFeederId, setSelectedFeederId] = useState('');
  const [selectedScope, setSelectedScope] = useState<'feeder' | 'dt'>('dt');
  const [repairIncidentId, setRepairIncidentId] = useState('');
  const [injecting, setInjecting] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [selectedMapIncident, setSelectedMapIncident] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const addLog = useCallback((level: LogEntry['level'], msg: string) => {
    setLogs((prev) => [mkLog(level, msg), ...prev.slice(0, 199)]);
  }, []);

  const loadNetwork = useCallback(async () => {
    try {
      const net = await api.simulator.network();
      setPoles(net.poles);
      setDts(net.dts);
      setFeeders(net.feeders);
      if (net.dts.length > 0) setSelectedDtId(net.dts[0].dt_id);
      if (net.feeders.length > 0) setSelectedFeederId(net.feeders[0].feeder_id);
    } catch (_) {}
  }, []);

  useEffect(() => { loadNetwork(); }, [loadNetwork]);

  useWebSocket({
    onMessage: useCallback((msg) => {
      if (msg.type === 'incident_created') {
        addLog('event', `📡 WS: New incident detected`);
        refresh();
        loadNetwork();
      } else if (msg.type === 'incident_updated') {
        addLog('event', `📡 WS: Incident updated`);
        refresh();
      }
    }, [addLog, refresh, loadNetwork]),
  });

  const handleInject = async () => {
    setInjecting(true);
    addLog('info', `Injecting ${faultType} fault…`);
    try {
      let result: unknown;
      switch (faultType) {
        case 'span':
          if (!selectedPoleId) { addLog('error', 'Select a pole first'); return; }
          result = await api.simulator.injectSpan(selectedPoleId);
          addLog('success', `✓ Span fault injected — downstream pole: ${selectedPoleId}`);
          break;
        case 'dt':
          result = await api.simulator.injectDt(selectedDtId);
          addLog('success', `✓ DT fault injected: ${selectedDtId}`);
          break;
        case 'feeder':
          result = await api.simulator.injectFeeder(selectedFeederId);
          addLog('success', `✓ Feeder fault injected: ${selectedFeederId}`);
          break;
        case 'device_death':
          if (!selectedPoleId) { addLog('error', 'Select a pole first'); return; }
          result = await api.simulator.injectDeviceDeath(selectedPoleId);
          addLog('success', `✓ Device death injected on: ${selectedPoleId}`);
          break;
        case 'scheduled_outage':
          result = await api.simulator.injectOutage(selectedScope, selectedScope === 'dt' ? selectedDtId : selectedFeederId, 60);
          addLog('success', `✓ Scheduled outage injected`);
          break;
      }
      const r = result as { affectedPoles?: string[]; sentEvents?: number };
      if (r?.affectedPoles) {
        addLog('info', `  → ${r.affectedPoles.length} poles affected, ${r.sentEvents ?? 0} events sent`);
      }
      setTimeout(loadNetwork, 2000);
    } catch (err) {
      addLog('error', `✗ ${(err as Error).message}`);
    } finally {
      setInjecting(false);
    }
  };

  const handleRepair = async () => {
    if (!repairIncidentId) {
      addLog('error', 'Select an incident to repair');
      return;
    }
    setRepairing(true);
    addLog('info', `Repairing incident ${repairIncidentId.slice(0, 8)}…`);
    try {
      const result = await api.simulator.repair(repairIncidentId) as { restoredPoles?: string[] };
      addLog('success', `✓ Repair sent — ${result.restoredPoles?.length ?? 0} restoration events`);
      addLog('info', '  Auto-verification will trigger within 120s from telemetry');
      setTimeout(loadNetwork, 2000);
      setTimeout(refresh, 5000);
    } catch (err) {
      addLog('error', `✗ ${(err as Error).message}`);
    } finally {
      setRepairing(false);
    }
  };

  const openIncidents = incidents.filter((i) =>
    i.state !== 'closed' && i.type !== 'device_offline'
  );

  // Get a unique list of poles for selection (limit for dropdown usability)
  const samplePoles = poles.filter((p) => p.device_id).slice(0, 200);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Header */}
      <header className="flex-shrink-0 flex items-center justify-between px-4 py-2.5 glass-panel border-b border-surface-700">
        <div className="flex items-center gap-2">
          <Radio className="w-5 h-5 text-warning-400" />
          <span className="font-bold text-sm">Fault Simulator</span>
          <span className="text-xs text-slate-500">— inject and repair test faults</span>
        </div>
        <div className={`flex items-center gap-1 text-xs ${wsConnected ? 'text-success-400' : 'text-slate-500'}`}>
          {wsConnected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
          {wsConnected ? 'Live' : 'Offline'}
        </div>
      </header>

      <div className="flex flex-1 overflow-hidden">
        {/* ── Left: controls ── */}
        <aside className="w-80 flex-shrink-0 flex flex-col border-r border-surface-700 overflow-y-auto">
          <div className="p-4 space-y-4">

            {/* Fault type selector */}
            <div>
              <label className="block text-xs font-semibold text-slate-400 mb-2 uppercase tracking-wider">
                Fault Type
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {([
                  { type: 'span', label: '⚡ Span Fault' },
                  { type: 'dt', label: '🔌 DT Fault' },
                  { type: 'feeder', label: '⚠ Feeder Fault' },
                  { type: 'device_death', label: '📵 Device Death' },
                  { type: 'scheduled_outage', label: '📅 Sched. Outage' },
                ] as Array<{ type: FaultType; label: string }>).map(({ type, label }) => (
                  <button
                    key={type}
                    id={`fault-type-${type}`}
                    onClick={() => setFaultType(type)}
                    className={`text-xs py-2 px-2.5 rounded-lg text-left transition-all ${
                      faultType === type
                        ? 'bg-brand-500/20 border border-brand-500/50 text-brand-500'
                        : 'bg-surface-700 border border-surface-600 text-slate-400 hover:border-surface-500'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Target selector */}
            <div>
              <label className="block text-xs font-semibold text-slate-400 mb-2 uppercase tracking-wider">
                Target
              </label>

              {(faultType === 'span' || faultType === 'device_death') && (
                <div className="relative">
                  <select
                    id="select-pole"
                    value={selectedPoleId}
                    onChange={(e) => setSelectedPoleId(e.target.value)}
                    className="w-full bg-surface-700 border border-surface-600 text-slate-200 text-xs rounded-lg px-3 py-2 pr-8 appearance-none"
                  >
                    <option value="">— select pole —</option>
                    {samplePoles.map((p) => (
                      <option key={p.pole_id} value={p.pole_id}>
                        {p.pole_id} ({p.energized ? '●' : '○'})
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="absolute right-2 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                </div>
              )}

              {(faultType === 'dt' || (faultType === 'scheduled_outage' && selectedScope === 'dt')) && (
                <div className="relative">
                  <select
                    id="select-dt"
                    value={selectedDtId}
                    onChange={(e) => setSelectedDtId(e.target.value)}
                    className="w-full bg-surface-700 border border-surface-600 text-slate-200 text-xs rounded-lg px-3 py-2 pr-8 appearance-none"
                  >
                    {dts.map((dt) => (
                      <option key={dt.dt_id} value={dt.dt_id}>
                        {dt.dt_id} ({dt.households_served} HH)
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="absolute right-2 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                </div>
              )}

              {(faultType === 'feeder' || (faultType === 'scheduled_outage' && selectedScope === 'feeder')) && (
                <div className="relative">
                  <select
                    id="select-feeder"
                    value={selectedFeederId}
                    onChange={(e) => setSelectedFeederId(e.target.value)}
                    className="w-full bg-surface-700 border border-surface-600 text-slate-200 text-xs rounded-lg px-3 py-2 pr-8 appearance-none"
                  >
                    {feeders.map((f) => (
                      <option key={f.feeder_id} value={f.feeder_id}>
                        {f.feeder_id} — {f.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="absolute right-2 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                </div>
              )}

              {faultType === 'scheduled_outage' && (
                <div className="flex gap-2 mt-2">
                  <button
                    onClick={() => setSelectedScope('dt')}
                    className={`flex-1 text-xs py-1.5 rounded ${selectedScope === 'dt' ? 'bg-brand-500/20 text-brand-500' : 'bg-surface-700 text-slate-400'}`}
                  >
                    DT scope
                  </button>
                  <button
                    onClick={() => setSelectedScope('feeder')}
                    className={`flex-1 text-xs py-1.5 rounded ${selectedScope === 'feeder' ? 'bg-brand-500/20 text-brand-500' : 'bg-surface-700 text-slate-400'}`}
                  >
                    Feeder scope
                  </button>
                </div>
              )}
            </div>

            {/* Inject button */}
            <button
              id="btn-inject-fault"
              onClick={handleInject}
              disabled={injecting}
              className="w-full flex items-center justify-center gap-2 py-3 bg-danger-500 hover:bg-danger-600 disabled:opacity-50 text-white font-semibold rounded-lg transition-all text-sm"
            >
              {injecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              Inject Fault
            </button>

            <hr className="border-surface-600" />

            {/* Repair section */}
            <div>
              <label className="block text-xs font-semibold text-slate-400 mb-2 uppercase tracking-wider">
                Repair Fault
              </label>
              <div className="relative mb-2">
                <select
                  id="select-incident-repair"
                  value={repairIncidentId}
                  onChange={(e) => setRepairIncidentId(e.target.value)}
                  className="w-full bg-surface-700 border border-surface-600 text-slate-200 text-xs rounded-lg px-3 py-2 pr-8 appearance-none"
                >
                  <option value="">— select incident —</option>
                  {openIncidents.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.type.toUpperCase()} · {i.id.slice(0, 8)} · {i.affected_households}HH
                    </option>
                  ))}
                </select>
                <ChevronDown className="absolute right-2 top-2.5 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
              </div>
              <button
                id="btn-repair-fault"
                onClick={handleRepair}
                disabled={repairing || !repairIncidentId}
                className="w-full flex items-center justify-center gap-2 py-2.5 bg-success-500 hover:bg-success-600 disabled:opacity-50 text-black font-semibold rounded-lg transition-all text-sm"
              >
                {repairing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wrench className="w-4 h-4" />}
                Send Restoration Telemetry
              </button>
            </div>

            <hr className="border-surface-600" />

            {/* Active incidents mini-list */}
            <div>
              <div className="text-xs font-semibold text-slate-400 mb-2 uppercase tracking-wider">
                Active Incidents ({openIncidents.length})
              </div>
              <div className="space-y-1 max-h-64 overflow-y-auto">
                {openIncidents.length === 0 ? (
                  <div className="text-xs text-slate-500 py-2 text-center">No active faults</div>
                ) : (
                  openIncidents.map((i) => (
                    <IncidentCard
                      key={i.id}
                      incident={i}
                      selected={selectedMapIncident === i.id}
                      onClick={() => setSelectedMapIncident(selectedMapIncident === i.id ? null : i.id)}
                    />
                  ))
                )}
              </div>
            </div>
          </div>
        </aside>

        {/* ── Map ── */}
        <main className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 relative">
            <KspbdMap
              poles={poles}
              incidents={openIncidents}
              selectedIncidentId={selectedMapIncident}
              onIncidentClick={(id) => setSelectedMapIncident(selectedMapIncident === id ? null : id)}
            />
          </div>

          {/* Event log */}
          <div className="h-36 border-t border-surface-700 bg-surface-900 overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-surface-700 flex-shrink-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-400">
                <AlertCircle className="w-3 h-3" />
                Event Log
              </div>
              <button
                onClick={() => setLogs([])}
                className="text-[10px] text-slate-600 hover:text-slate-400"
              >
                clear
              </button>
            </div>
            <div ref={logRef} className="flex-1 overflow-y-auto font-mono text-[11px] px-3 py-1 space-y-0.5">
              {logs.length === 0 ? (
                <div className="text-slate-600 py-1">Ready — inject a fault to begin</div>
              ) : (
                logs.map((entry) => (
                  <div key={entry.id} className={`log-entry flex gap-2 ${LEVEL_COLORS[entry.level]}`}>
                    <span className="text-slate-600 flex-shrink-0">{entry.ts}</span>
                    <span>{entry.msg}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
};

export default Simulator;
