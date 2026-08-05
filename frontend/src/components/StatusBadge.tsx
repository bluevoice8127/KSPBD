import React from 'react';

type IncidentState =
  | 'detected'
  | 'acknowledged'
  | 'crew_assigned'
  | 'resolved'
  | 'verified'
  | 'closed';

interface StatusBadgeProps {
  state: IncidentState | string;
  size?: 'sm' | 'md';
}

const STATE_LABELS: Record<string, string> = {
  detected: 'DETECTED',
  acknowledged: 'ACKNOWLEDGED',
  crew_assigned: 'CREW ASSIGNED',
  resolved: 'RESOLVED',
  verified: 'VERIFIED',
  closed: 'CLOSED',
};

const STATE_DOTS: Record<string, string> = {
  detected: 'bg-danger-500 animate-pulse',
  acknowledged: 'bg-warning-500',
  crew_assigned: 'bg-brand-500',
  resolved: 'bg-success-400',
  verified: 'bg-success-500',
  closed: 'bg-slate-500',
};

export const StatusBadge: React.FC<StatusBadgeProps> = ({ state, size = 'md' }) => {
  const label = STATE_LABELS[state] ?? state.toUpperCase();
  const dot = STATE_DOTS[state] ?? 'bg-slate-500';
  const badgeClass = `badge-${state}`;
  const textSize = size === 'sm' ? 'text-[10px]' : 'text-[11px]';

  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full font-semibold ${textSize} ${badgeClass}`}>
      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${dot}`} />
      {label}
    </span>
  );
};

interface TypeBadgeProps {
  type: 'span' | 'dt' | 'feeder' | 'device_offline';
}

const TYPE_CONFIG: Record<string, { label: string; color: string; icon: string }> = {
  span: { label: 'SPAN FAULT', color: 'text-danger-400', icon: '⚡' },
  dt: { label: 'DT FAULT', color: 'text-warning-400', icon: '🔌' },
  feeder: { label: 'FEEDER FAULT', color: 'text-red-400', icon: '⚠' },
  device_offline: { label: 'DEVICE OFFLINE', color: 'text-slate-400', icon: '📵' },
};

export const TypeBadge: React.FC<TypeBadgeProps> = ({ type }) => {
  const { label, color, icon } = TYPE_CONFIG[type] ?? TYPE_CONFIG.span;
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-bold tracking-wider ${color}`}>
      <span>{icon}</span>
      {label}
    </span>
  );
};
