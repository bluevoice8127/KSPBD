import React, { useEffect, useRef } from 'react';
import { MapContainer, TileLayer, CircleMarker, Popup, Polyline, useMap } from 'react-leaflet';
import { Incident, PoleFull } from '../api';

interface KspbdMapProps {
  poles: PoleFull[];
  incidents: Incident[];
  selectedIncidentId?: string | null;
  onIncidentClick?: (id: string) => void;
  center?: [number, number];
}

const BENGALURU_CENTER: [number, number] = [12.97, 77.59];

// ── Fly-to helper ──
function FlyTo({ lat, lon }: { lat: number; lon: number }) {
  const map = useMap();
  useEffect(() => {
    map.flyTo([lat, lon], 16, { animate: true, duration: 1.2 });
  }, [lat, lon, map]);
  return null;
}

function getPoleColor(pole: PoleFull): string {
  if (pole.energized === null) return '#475569'; // unknown / no device
  if (!pole.energized) return '#ff3b30'; // dark
  return '#34c759'; // live
}

function getPoleRadius(pole: PoleFull): number {
  return pole.energized === null ? 3 : 4;
}

export const KspbdMap: React.FC<KspbdMapProps> = ({
  poles,
  incidents,
  selectedIncidentId,
  onIncidentClick,
  center,
}) => {
  const selectedIncident = incidents.find((i) => i.id === selectedIncidentId);

  // Deduplicate poles at the same location for rendering performance
  const visiblePoles = poles.length > 3000
    ? poles.filter((_, idx) => idx % 2 === 0) // subsample for >3k
    : poles;

  return (
    <MapContainer
      center={center ?? BENGALURU_CENTER}
      zoom={13}
      className="w-full h-full"
      zoomControl={false}
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
      />

      {/* Fly to selected incident */}
      {selectedIncident && (
        <FlyTo lat={selectedIncident.fault_lat} lon={selectedIncident.fault_lon} />
      )}

      {/* Pole markers */}
      {visiblePoles.map((pole) => (
        <CircleMarker
          key={pole.pole_id}
          center={[Number(pole.lat), Number(pole.lon)]}
          radius={getPoleRadius(pole)}
          pathOptions={{
            fillColor: getPoleColor(pole),
            fillOpacity: 0.85,
            color: pole.pole_id === selectedIncident?.upstream_pole_id
              ? '#34c759'
              : pole.pole_id === selectedIncident?.downstream_pole_id
              ? '#ff3b30'
              : 'transparent',
            weight: pole.pole_id === selectedIncident?.upstream_pole_id ||
              pole.pole_id === selectedIncident?.downstream_pole_id ? 2 : 0,
          }}
        >
          <Popup>
            <div className="text-xs space-y-1 min-w-[140px]">
              <div className="font-bold mono">{pole.pole_id}</div>
              <div className="flex items-center gap-1.5">
                <span
                  className="w-2 h-2 rounded-full inline-block"
                  style={{ background: getPoleColor(pole) }}
                />
                <span>{pole.energized === null ? 'No device' : pole.energized ? 'Live' : 'DARK'}</span>
              </div>
              {pole.ward && <div className="text-slate-400">{pole.ward}</div>}
              {pole.device_id && <div className="text-slate-400 mono text-[10px]">{pole.device_id}</div>}
            </div>
          </Popup>
        </CircleMarker>
      ))}

      {/* Fault incident markers */}
      {incidents.filter((i) => i.type !== 'device_offline' && i.state !== 'closed').map((incident) => (
        <React.Fragment key={incident.id}>
          {/* Pulsing red fault marker */}
          <CircleMarker
            center={[Number(incident.fault_lat), Number(incident.fault_lon)]}
            radius={incident.type === 'feeder' ? 18 : incident.type === 'dt' ? 14 : 10}
            pathOptions={{
              fillColor: '#ff3b30',
              fillOpacity: incident.id === selectedIncidentId ? 0.9 : 0.6,
              color: incident.id === selectedIncidentId ? '#ff6b6b' : '#ff3b30',
              weight: incident.id === selectedIncidentId ? 3 : 1.5,
            }}
            eventHandlers={{
              click: () => onIncidentClick?.(incident.id),
            }}
          >
            <Popup>
              <div className="text-xs space-y-1 min-w-[180px]">
                <div className="font-bold text-danger-400">
                  {incident.type === 'feeder' ? '⚠ FEEDER FAULT' :
                   incident.type === 'dt' ? '🔌 DT FAULT' : '⚡ SPAN FAULT'}
                </div>
                <div>{incident.affected_households} households affected</div>
                <div>Confidence: {Math.round(incident.confidence * 100)}%</div>
                {incident.boundary_approximate && (
                  <div className="text-warning-400">⚠ Location approximate</div>
                )}
                <button
                  className="text-brand-500 underline text-[11px]"
                  onClick={() => onIncidentClick?.(incident.id)}
                >
                  View details →
                </button>
              </div>
            </Popup>
          </CircleMarker>

          {/* Fault span line between upstream and downstream poles if we have coords */}
          {incident.type === 'span' && incident.upstream_pole_id && (
            <FaultSpanLine incident={incident} poles={poles} />
          )}
        </React.Fragment>
      ))}

      {/* Legend */}
      <MapLegend />
    </MapContainer>
  );
};

// Draw the fault boundary edge as a pulsing red line
function FaultSpanLine({ incident, poles }: { incident: Incident; poles: PoleFull[] }) {
  const upPole = poles.find((p) => p.pole_id === incident.upstream_pole_id);
  const downPole = poles.find((p) => p.pole_id === incident.downstream_pole_id);
  if (!upPole || !downPole) return null;

  return (
    <Polyline
      positions={[
        [Number(upPole.lat), Number(upPole.lon)],
        [Number(downPole.lat), Number(downPole.lon)],
      ]}
      pathOptions={{ color: '#ff3b30', weight: 4, opacity: 0.9, dashArray: '8, 4' }}
    />
  );
}

// Fixed legend overlay inside the map
function MapLegend() {
  return (
    <div
      style={{
        position: 'absolute',
        bottom: 24,
        right: 12,
        zIndex: 1000,
        background: 'rgba(10,22,40,0.90)',
        border: '1px solid rgba(59,158,255,0.15)',
        borderRadius: 8,
        padding: '10px 14px',
        backdropFilter: 'blur(8px)',
        pointerEvents: 'none',
      }}
    >
      <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', marginBottom: 6, letterSpacing: 1 }}>
        LEGEND
      </div>
      {[
        { color: '#34c759', label: 'Live pole' },
        { color: '#ff3b30', label: 'Dark / faulted' },
        { color: '#475569', label: 'No device' },
        { color: '#ffbe0b', label: 'Fault marker' },
      ].map(({ color, label }) => (
        <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 4 }}>
          <span style={{ width: 10, height: 10, borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0 }} />
          <span style={{ fontSize: 11, color: '#94a3b8' }}>{label}</span>
        </div>
      ))}
    </div>
  );
}
