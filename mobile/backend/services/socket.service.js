const auth = require('./auth.service');
const bus = require('./bus.service');
const { sendPageText } = require('./send.service');

// Socket.io: auth bằng cookie crm_session, phòng co_<company_id>.
// Client PWA nhận NEW_MESSAGE / THREAD_LIST_UPDATED / MESSAGE_SEND_ACCEPTED / MESSAGE_SEND_FAILED.
// Gửi tin qua SEND_MESSAGE -> Graph (chỉ gửi khi token ACTIVE; token giả bị Graph từ chối).

let io = null;

function init(server) {
  const { Server } = require('socket.io');
  io = new Server(server, {
    cors: { origin: true, credentials: true },
    maxHttpBufferSize: 1e6,
  });

  io.use((socket, next) => {
    const cookies = auth.parseCookies(socket.handshake.headers.cookie || '');
    auth.getUserByToken(cookies[auth.COOKIE_NAME])
      .then((user) => {
        if (!user) return next(new Error('unauthorized'));
        socket.data.user = user;
        next();
      })
      .catch(() => next(new Error('unauthorized')));
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    socket.join(`co_${user.company_id}`);

    socket.on('SEND_MESSAGE', async (payload) => {
      const threadId = Number(payload && payload.thread_id);
      const clientMessageId = payload && payload.client_message_id ? String(payload.client_message_id) : null;
      const attachmentId = payload && payload.attachment_id ? String(payload.attachment_id) : null;
      if (!Number.isFinite(threadId) || threadId <= 0) {
        socket.emit('SEND_ERROR', { client_message_id: clientMessageId, error: 'Hội thoại không hợp lệ.' });
        return;
      }
      if (attachmentId) {
        socket.emit('MESSAGE_SEND_FAILED', {
          thread_id: threadId,
          client_message_id: clientMessageId,
          error: 'Gửi đính kèm chưa hỗ trợ trên bản cloud pilot — vui lòng gửi bằng app PC.',
        });
        return;
      }
      try {
        const r = await sendPageText(user.company_id, threadId, payload && payload.content, clientMessageId);
        socket.emit('MESSAGE_SEND_ACCEPTED', { thread_id: threadId, client_message_id: clientMessageId, message: r.message });
      } catch (err) {
        socket.emit('MESSAGE_SEND_FAILED', {
          thread_id: threadId,
          client_message_id: clientMessageId,
          error: String(err.message || 'Gửi thất bại.').slice(0, 300),
        });
      }
    });
  });

  bus.on('message_new', ({ company_id, message }) => {
    io.to(`co_${company_id}`).emit('NEW_MESSAGE', message);
  });
  bus.on('thread_list', ({ company_id }) => {
    io.to(`co_${company_id}`).emit('THREAD_LIST_UPDATED', {});
  });
  bus.on('send_failed', ({ company_id, thread_id, client_message_id, error, message }) => {
    if (client_message_id) {
      io.to(`co_${company_id}`).emit('MESSAGE_SEND_FAILED', { thread_id, client_message_id, error });
    } else {
      io.to(`co_${company_id}`).emit('NEW_MESSAGE', message);
    }
  });

  return io;
}

module.exports = { init };
