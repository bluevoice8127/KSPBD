import React from 'react';

interface ConfidenceBarProps {
  confidence: number; // 0.0–1.0
  reasons?: Array<{ factor: string; delta: number }>;
  showReasons?: boolean;
}

const FACTOR_LABELS: Record<string, string> = {
  topology_inferred: 'Topology inferred',
  topology_mixed: 'Topology partially inferred',
  upstream_no_device: 'No device on upstream pole',
  downstream_no_device: 'No device on downstream pole',
  dark_by_heartbeat_timeout: 'Dark detected by timeout (not event)',
  scheduled_outage_overlap: 'Scheduled outage active',
  dark_node_live_children: 'Dead sensor — live children detected',
};

export const ConfidenceBar: React.FC<ConfidenceBarProps> = ({
  confidence,
  reasons = [],
  showReasons = false,
}) => {
  const pct = Math.round(confidence * 100);

  let color = 'bg-success-500';
  if (pct < 50) color = 'bg-danger-500';
  else if (pct < 75) color = 'bg-warning-500';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-slate-400 font-medium">Confidence</span>
        <span
          className={`font-bold mono ${pct >= 75 ? 'text-success-400' : pct >= 50 ? 'text-warning-400' : 'text-danger-400'}`}
        >
          {pct}%
        </span>
      </div>

      <div className="h-1.5 bg-surface-600 rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-500 ${color}`}
          style={{ width: `${pct}%` }}
        />
      </div>

      {showReasons && reasons.length > 0 && (
        <ul className="space-y-0.5 mt-1.5">
          {reasons.map((r, i) => (
            <li key={i} className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <span className="text-danger-400 font-mono">{r.delta.toFixed(2)}</span>
              <span>{FACTOR_LABELS[r.factor] ?? r.factor.replace(/_/g, ' ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
