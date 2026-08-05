import { WebSocketServer, WebSocket } from 'ws';
import { Server } from 'http';

let wss: WebSocketServer | null = null;

export function initWebSocket(server: Server): void {
  wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    console.log('[ws] client connected');

    ws.on('message', (msg) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      } catch (_) {}
    });

    ws.on('close', () => console.log('[ws] client disconnected'));
    ws.on('error', (err) => console.error('[ws] client error:', err.message));

    // Send initial connection ack
    ws.send(JSON.stringify({ type: 'connected', ts: new Date().toISOString() }));
  });

  console.log('[ws] WebSocket server ready on /ws');
}

/** Broadcast a message to all connected clients */
export function broadcast(data: unknown): void {
  if (!wss) return;
  const msg = JSON.stringify(data);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}
