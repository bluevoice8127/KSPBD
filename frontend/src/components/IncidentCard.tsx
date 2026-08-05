import React from 'react';
import { Users, MapPin, Clock } from 'lucide-react';
import { Incident } from '../api';
import { StatusBadge, TypeBadge } from './StatusBadge';
import { ConfidenceBar } from './ConfidenceBar';

interface IncidentCardProps {
  incident: Incident;
  selected?: boolean;
  onClick?: () => void;
}

function timeAgo(ts: string): string {
  const diff = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export const IncidentCard: React.FC<IncidentCardProps> = ({ incident, selected, onClick }) => {
  const isCritical = incident.type === 'feeder';
  const isOffline = incident.type === 'device_offline';

  return (
    <div
      id={`incident-card-${incident.id}`}
      className={`incident-card cursor-pointer px-4 py-3 ${selected ? 'selected' : ''} ${
        isCritical ? 'border-l-danger-500' : ''
      }`}
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && onClick?.()}
      aria-label={`Incident ${incident.id} - ${incident.type}`}
    >
      {/* Header row */}
      <div className="flex items-start justify-between gap-2 mb-1.5">
        <TypeBadge type={incident.type} />
        <StatusBadge state={incident.state} size="sm" />
      </div>

      {/* Location row */}
      <div className="flex items-center gap-1 text-xs text-slate-400 mb-2">
        <MapPin className="w-3 h-3 flex-shrink-0" />
        <span className="truncate">
          {incident.pincode ? `PIN ${incident.pincode} — ` : ''}
          {incident.fault_lat.toFixed(4)}, {incident.fault_lon.toFixed(4)}
        </span>
      </div>

      {/* Boundary poles */}
      {!isOffline && (incident.upstream_pole_id || incident.downstream_pole_id) && (
        <div className="flex gap-2 text-[11px] mb-2">
          {incident.upstream_pole_id && (
            <span className="bg-success-500/10 text-success-400 px-1.5 py-0.5 rounded mono">
              ↑ {incident.upstream_pole_id}
            </span>
          )}
          {incident.downstream_pole_id && (
            <span className="bg-danger-500/10 text-danger-400 px-1.5 py-0.5 rounded mono">
              ↓ {incident.downstream_pole_id}
            </span>
          )}
        </div>
      )}

      {/* Metrics row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-3 text-xs text-slate-400">
          {!isOffline && (
            <span className="flex items-center gap-1">
              <Users className="w-3 h-3" />
              {incident.affected_households.toLocaleString()}
            </span>
          )}
          <span className="flex items-center gap-1">
            <Clock className="w-3 h-3" />
            {timeAgo(incident.created_at)}
          </span>
        </div>

        <div className="w-20">
          <ConfidenceBar confidence={incident.confidence} />
        </div>
      </div>

      {/* Approximate / outage warnings */}
      <div className="flex flex-wrap gap-1 mt-1.5">
        {incident.boundary_approximate && (
          <span className="text-[10px] bg-warning-500/10 text-warning-400 px-1.5 py-0.5 rounded">
            ~ approx location
          </span>
        )}
        {incident.suppressed_by_outage && (
          <span className="text-[10px] bg-brand-500/10 text-brand-500 px-1.5 py-0.5 rounded">
            sched. outage
          </span>
        )}
        {incident.topology_source === 'inferred' && (
          <span className="text-[10px] bg-surface-600 text-slate-400 px-1.5 py-0.5 rounded">
            inferred topo
          </span>
        )}
      </div>
    </div>
  );
};
