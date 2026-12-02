import { useCallback } from 'react';

export function useIncomingCallController(socket) {
  return useCallback((action, thread_id, callback, source_tab_id = null, source_frame_id = 0, account_id = null, call_id = null) => {
    if (!socket) {
      callback?.(false, 'Extension Facebook chưa kết nối');
      return;
    }

    let settled = false;
    let timeoutId = null;

    const matchesThread = (payloadThreadId, payloadExternalThreadId) => {
      if (!thread_id) return true;
      const expected = String(thread_id);
      return String(payloadThreadId || '') === expected || String(payloadExternalThreadId || '') === expected;
    };

    const cleanup = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      socket.off?.('ANSWER_INCOMING_CALL_RESULT', resultHandler);
      socket.off?.('ANSWER_INCOMING_CALL_RESPONSE', ackHandler);
    };

    const finish = (ok, msg) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback?.(!!ok, msg);
    };

    function resultHandler(payload = {}) {
      if (payload.action !== action) return;
      if (!matchesThread(payload.thread_id, payload.external_thread_id)) return;
      finish(
        !!payload.success,
        payload.success
          ? (action === 'accept' ? 'Đã chấp nhận cuộc gọi' : 'Đã từ chối cuộc gọi')
          : (payload.error || 'Extension không bấm được nút cuộc gọi')
      );
    }

    function ackHandler(payload = {}) {
      if (payload?.success) return;
      finish(false, payload?.error || 'Không gửi được lệnh tới extension');
    }

    socket.on?.('ANSWER_INCOMING_CALL_RESULT', resultHandler);
    socket.on?.('ANSWER_INCOMING_CALL_RESPONSE', ackHandler);
    timeoutId = setTimeout(() => {
      finish(false, 'Hết thời gian chờ extension phản hồi');
    }, 10000);

    socket.emit('ANSWER_INCOMING_CALL', { action, thread_id, source_tab_id, source_frame_id, account_id, call_id });
  }, [socket]);
}
