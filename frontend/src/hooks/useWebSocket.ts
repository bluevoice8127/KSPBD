import { useEffect, useRef, useCallback } from 'react';

const WS_URL = (import.meta as unknown as { env: { VITE_WS_URL?: string } }).env?.VITE_WS_URL ?? 'ws://localhost:4000';

export type WsMessage =
  | { type: 'connected'; ts: string }
  | { type: 'pong' }
  | { type: 'incident_created'; data: unknown }
  | { type: 'incident_updated'; data: unknown };

interface UseWebSocketOptions {
  onMessage: (msg: WsMessage) => void;
}

/**
 * Auto-reconnecting WebSocket hook.
 * Sends a ping every 30s to keep the connection alive.
 * Reconnects after 3s delay on unexpected close.
 */
export function useWebSocket({ onMessage }: UseWebSocketOptions): void {
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;

    const ws = new WebSocket(`${WS_URL}/ws`);
    wsRef.current = ws;

    ws.onopen = () => {
      console.log('[ws] connected');
      // Ping every 30s
      pingTimer.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 30_000);
    };

    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        onMessageRef.current(data);
      } catch (_) {}
    };

    ws.onclose = (evt) => {
      if (pingTimer.current) clearInterval(pingTimer.current);
      if (!evt.wasClean) {
        console.log('[ws] disconnected, reconnecting in 3s...');
        reconnectTimer.current = setTimeout(connect, 3_000);
      }
    };

    ws.onerror = () => ws.close();
  }, []);

  useEffect(() => {
    connect();
    return () => {
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      if (pingTimer.current) clearInterval(pingTimer.current);
      wsRef.current?.close(1000, 'unmount');
    };
  }, [connect]);
}
