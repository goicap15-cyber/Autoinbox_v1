const fs = require('node:fs');
const path = require('node:path');

const BACKEND_DIR = path.resolve(__dirname, '../../backend');

const ORDERED_MODULE_PATHS = [
  'runtime/runtimeContext.js',
  'runtime/accountProfileHelpers.js',
  'runtime/messageDeliveryHelpers.js',
  'bootstrap/staticAssets.js',
  'controllers/licenseCloud.controller.js',
  'routes/licenseCloud.routes.js',
  'controllers/pageApi.controller.js',
  'routes/pageApi.routes.js',
  'controllers/accounts.controller.js',
  'routes/accounts.routes.js',
  'controllers/threads.controller.js',
  'routes/threads.routes.js',
  'ws/handlers/outboundQueue.ws.js',
  'ws/handlers/accountSession.ws.js',
  'ws/handlers/callEvents.ws.js',
  'ws/handlers/pageDomSync.ws.js',
  'ws/handlers/personal/newMessageReceived.ws.js',
  'ws/handlers/personal/syncThreadsResult.ws.js',
  'ws/handlers/personal/threadMessagesSynced.ws.js',
  'ws/handlers/personal/threadActions.ws.js',
  'ws/handlers/personalInboxSync.ws.js',
  'ws/extension.gateway.js',
  'realtime/crmSocket.gateway.js',
  'bootstrap/startupDataHealer.js',
  'bootstrap/workerAndSyncWiring.js',
  'server.js',
];

function readBackendServerSource() {
  const chunks = [];
  for (const rel of ORDERED_MODULE_PATHS) {
    const full = path.join(BACKEND_DIR, rel);
    if (fs.existsSync(full)) {
      chunks.push(fs.readFileSync(full, 'utf8'));
    }
  }
  return chunks.join('\n');
}

function readConversationRepositorySource() {
  const rels = [
    'repositories/conversation/bubbleFamilyGuard.js',
    'repositories/conversation/threadQueries.js',
    'repositories/conversation/messageIngestTransaction.js',
    'repositories/conversation/messageSequenceAndReconcile.js',
    'repositories/ConversationRepository.js',
  ];
  return rels
    .map((rel) => path.join(BACKEND_DIR, rel))
    .filter((full) => fs.existsSync(full))
    .map((full) => fs.readFileSync(full, 'utf8'))
    .join('\n');
}

function readBackendDbSource() {
  const rels = [
    'database/migrations/01_coreMessaging.js',
    'database/migrations/02_campaignsAndRichMedia.js',
    'database/migrations/03_enterpriseAndPageApi.js',
    'database/migrations/index.js',
    'database/db.js',
  ];
  return rels
    .map((rel) => path.join(BACKEND_DIR, rel))
    .filter((full) => fs.existsSync(full))
    .map((full) => fs.readFileSync(full, 'utf8'))
    .join('\n');
}

module.exports = {
  readBackendServerSource,
  readConversationRepositorySource,
  readBackendDbSource,
};
