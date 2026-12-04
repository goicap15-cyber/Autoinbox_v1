const { createNewMessageReceivedWsHandler } = require('./personal/newMessageReceived.ws');
const { createSyncThreadsResultWsHandler } = require('./personal/syncThreadsResult.ws');
const { createThreadMessagesSyncedWsHandler } = require('./personal/threadMessagesSynced.ws');
const { createThreadActionsWsHandler } = require('./personal/threadActions.ws');

function createPersonalInboxSyncWsHandler(ctx) {
  const handlers = [
    createNewMessageReceivedWsHandler(ctx),
    createSyncThreadsResultWsHandler(ctx),
    createThreadMessagesSyncedWsHandler(ctx),
    createThreadActionsWsHandler(ctx),
  ];

  return async function handle(msg, ws) {
    for (const fn of handlers) {
      if (await fn(msg, ws)) {
        return true;
      }
    }
    return false;
  };
}

module.exports = { createPersonalInboxSyncWsHandler };
