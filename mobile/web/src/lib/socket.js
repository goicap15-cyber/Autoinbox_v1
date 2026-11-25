import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

const EVENTS = [
  'NEW_MESSAGE',
  'THREAD_LIST_UPDATED',
  'THREAD_MESSAGES_UPDATED',
  'MESSAGE_SEND_ACCEPTED',
  'MESSAGE_SEND_FAILED',
  'SEND_ERROR',
  'AI_PAUSED',
  'CONTACT_UPDATED',
  'CAMPAIGN_UPDATED',
  'CAMPAIGN_RECIPIENT_UPDATED'
];

export function useMobileSocket(enabled) {
  const [connected, setConnected] = useState(false);
  const socketRef = useRef(null);
  const [lastEvent, setLastEvent] = useState(null);

  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      return undefined;
    }
    const socket = io(window.location.origin, {
      transports: ['websocket', 'polling'],
      withCredentials: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      randomizationFactor: 0.25
    });
    socketRef.current = socket;
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', () => setConnected(false));
    const onAnyEvent = (event, payload) => setLastEvent({ event, payload, at: Date.now() });
    for (const ev of EVENTS) socket.on(ev, (payload) => onAnyEvent(ev, payload));
    return () => {
      socket.close();
      socketRef.current = null;
    };
  }, [enabled]);

  return { connected, socketRef, lastEvent };
}

export function emitSendMessage(socket, { threadId, content, clientMessageId, attachmentId }) {
  if (!socket) return false;
  const payload = {
    thread_id: threadId,
    content,
    client_message_id: clientMessageId
  };
  if (attachmentId) payload.attachment_id = attachmentId;
  socket.emit('SEND_MESSAGE', payload);
  return true;
}
