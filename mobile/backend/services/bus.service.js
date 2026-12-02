const { EventEmitter } = require('events');

// Bus nội bộ: poll worker / send helper phát sự kiện, socket.js chuyển cho client.
// Tách để tránh import vòng (poll -> socket -> app).
const bus = new EventEmitter();
bus.setMaxListeners(50);

module.exports = bus;
