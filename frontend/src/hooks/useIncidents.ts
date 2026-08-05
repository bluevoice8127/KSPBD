import { useState, useEffect, useCallback } from 'react';
import { api, Incident } from '../api';
import { useWebSocket, WsMessage } from './useWebSocket';

interface UseIncidentsReturn {
  incidents: Incident[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
  wsConnected: boolean;
}

/**
 * Fetches open incidents and keeps them live via WebSocket push updates.
 * On ws message: incident_created/updated → re-fetches the incident list.
 */
export function useIncidents(): UseIncidentsReturn {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  const fetchIncidents = useCallback(async () => {
    try {
      const { incidents: data } = await api.incidents.list(100);
      setIncidents(data);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchIncidents();
  }, [fetchIncidents]);

  useWebSocket({
    onMessage: useCallback((msg: WsMessage) => {
      if (msg.type === 'connected') {
        setWsConnected(true);
      } else if (msg.type === 'incident_created' || msg.type === 'incident_updated') {
        // Re-fetch after a short delay to let DB catch up
        setTimeout(fetchIncidents, 300);
      }
    }, [fetchIncidents]),
  });

  return { incidents, loading, error, refresh: fetchIncidents, wsConnected };
}
