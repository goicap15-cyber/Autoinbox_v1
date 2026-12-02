const http = require('http');
const app = require('./app');
const config = require('./models/config');

if (require.main === module) {
  const server = http.createServer(app);
  require('./services/socket.service').init(server);
  server.listen(config.port, config.host, () => {
    console.log(`[cloud] EasyChat Cloud dang nghe http://${config.host}:${config.port} (PWA: /m/)`);
  });
  if (process.env.POLL_ENABLED !== '0') {
    require('./services/poll.service').startPolling();
  }
  process.on('unhandledRejection', (err) => {
    console.error('[cloud] unhandledRejection:', err);
  });
}

module.exports = app;
