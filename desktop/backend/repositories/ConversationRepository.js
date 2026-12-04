const { createBubbleFamilyGuardMethods } = require('./conversation/bubbleFamilyGuard');
const { createThreadQueryMethods } = require('./conversation/threadQueries');
const { createMessageIngestMethods } = require('./conversation/messageIngestTransaction');
const { createMessageSequenceAndReconcileMethods } = require('./conversation/messageSequenceAndReconcile');

class ConversationRepository {}

Object.assign(
  ConversationRepository,
  createBubbleFamilyGuardMethods(ConversationRepository),
  createThreadQueryMethods(ConversationRepository),
  createMessageIngestMethods(ConversationRepository),
  createMessageSequenceAndReconcileMethods(ConversationRepository)
);

module.exports = ConversationRepository;
