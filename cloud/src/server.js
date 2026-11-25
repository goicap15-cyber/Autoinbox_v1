const http = require('http');
const app = require('./app');
const config = require('./config');

if (require.main === module) {
  const server = http.createServer(app);
  require('./socket').init(server);
  server.listen(config.port, config.host, () => {
    console.log(`[cloud] EasyChat Cloud dang nghe http://${config.host}:${config.port} (PWA: /m/)`);
  });
  if (process.env.POLL_ENABLED !== '0') {
    require('./poll').startPolling();
  }
  process.on('unhandledRejection', (err) => {
    console.error('[cloud] unhandledRejection:', err);
  });
}

module.exports = app;
