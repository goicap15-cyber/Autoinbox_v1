const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');

const context = { console };
vm.createContext(context);
vm.runInContext(fs.readFileSync('desktop/extension/textFilter.js', 'utf8'), context);
const clean = context.FbCrmTextFilter.cleanMessageText;

test('strips an unread divider concatenated with the first real message', () => {
  assert.equal(clean('Tin nh\u1eafn ch\u01b0a \u0111\u1ecdc:Oo'), 'Oo');
  assert.equal(clean('Unread messages: hello'), 'hello');
});

test('rejects relative-time metadata mounted beside Messenger bubbles', () => {
  assert.equal(clean('2 ph\u00fat'), '');
  assert.equal(clean('27 ph\u00fat tr\u01b0\u1edbc'), '');
  assert.equal(clean('4 minutes'), '');
  assert.equal(clean('1 hour ago'), '');
});

test('strips a Messenger delivery badge glued directly to message text', () => {
  assert.equal(clean('vfffffĐã gửi'), 'vfffff');
  assert.equal(clean('helloSent'), 'hello');
  assert.equal(clean('Tôi đã gửi hàng rồi'), 'Tôi đã gửi hàng rồi');
});

test('strips Vietnamese accessibility label without losing message content', () => {
  assert.equal(clean('Tin nhắn do Bảo Khánh gửi lúc Thứ Sáu 10:09 sáng: 👍'), '👍');
});

test('strips English accessibility label without losing message content', () => {
  assert.equal(clean('Message sent by Alice at Friday 10:09: hello'), 'hello');
});

test('identifies and rejects system labels as contact names', () => {
  const isInvalid = context.FbCrmTextFilter.isInvalidContactName;
  const cleanContact = context.FbCrmTextFilter.cleanContactName;

  assert.equal(isInvalid('Tất cả tin nhắn'), true);
  assert.equal(isInvalid('Tất cả'), true);
  assert.equal(isInvalid('All messages'), true);
  assert.equal(isInvalid('Hộp thư đến'), true);
  assert.equal(isInvalid('Chưa đọc'), true);
  assert.equal(isInvalid('Đang hoạt động'), true);
  assert.equal(isInvalid('Hoạt động 5 phút trước'), true);
  assert.equal(isInvalid('Facebook'), true);
  assert.equal(isInvalid('Messenger'), true);
  assert.equal(isInvalid('Meta'), true);

  assert.equal(isInvalid('Thu Oanh Nguyen'), false);
  assert.equal(isInvalid('Nguyễn Trường'), false);
  assert.equal(isInvalid('John Doe'), false);

  assert.equal(cleanContact('Tất cả tin nhắn'), 'Khách hàng');
  assert.equal(cleanContact('Thu Oanh Nguyen'), 'Thu Oanh Nguyen');
});

test('rejects the E2EE "restore chat history" interstitial as message content, not just Vietnamese wording (2026-08-20 live capture)', () => {
  assert.equal(clean('Restore messages'), '');
  assert.equal(clean('Restore now'), '');
  assert.equal(clean('Personal chats are secured with end-to-end encryption, so you need to restore chat history when you switch devices.'), '');
  assert.equal(clean('Khôi phục tin nhắn'), '');
  assert.equal(clean('Thiếu tin nhắn.'), '');
  assert.equal(clean('Thiếu tin nhắn'), '');
  assert.equal(clean('Không khôi phục được tin nhắn.'), '');
  assert.equal(clean('Không khôi phục được tin nhắn'), '');
});

test('rejects short day-of-week/relative-day separators leaking in as fake messages (spec 047)', () => {
  assert.equal(clean('Thứ Ba'), '');
  assert.equal(clean('Thứ Hai'), '');
  assert.equal(clean('Chủ Nhật'), '');
  assert.equal(clean('Hôm nay'), '');
  assert.equal(clean('Hôm qua'), '');
});

test('rejects the Business Suite "add a personalized message" CTA leaking in as a fake Page message (2026-08-20 live report)', () => {
  assert.equal(clean('Thêm tin nhắn được cá nhân hóa.'), '');
  assert.equal(clean('Thêm tin nhắn được cá nhân hóa'), '');
  assert.equal(clean('Thêm tin nhắn được cá nhân hoá.'), '');
});

test('rejects standalone and trailing time/date noise fragments', () => {
  assert.equal(clean('20ch'), '');
  assert.equal(clean('19ch'), '');
  assert.equal(clean('8sa'), '');
  assert.equal(clean('20:00ch'), '');
  assert.equal(clean('53 9 Tháng 9'), '');
  assert.equal(clean('53 9 Tháng 9, 2026'), '');
  assert.equal(clean('Thứ Năm, 9 Tháng 9'), '');
  assert.equal(clean('9 Tháng 9'), '');
  assert.equal(clean('9 thg 9'), '');
  assert.equal(clean('Hello world  20ch'), 'Hello world');
  assert.equal(clean('Hello world\n20ch'), 'Hello world');
});

test('rejects standalone middle dots, bullets, and separator noise leaking in from Messenger sidebar', () => {
  assert.equal(clean('·'), '');
  assert.equal(clean('•'), '');
  assert.equal(clean('.'), '');
  assert.equal(clean(' · '), '');
  assert.equal(clean(' - '), '');
  assert.equal(clean(' | '), '');
  assert.equal(clean('\u00b7'), '');
  assert.equal(clean('\u2022'), '');
  assert.equal(clean('...'), '');
  // Legitimate short messages must not be touched
  assert.equal(clean('Ok'), 'Ok');
  assert.equal(clean('Hi'), 'Hi');
  assert.equal(clean('A.'), 'A.');
});



// ── 2026-09-28: junk UI của AI-agent (Business Suite lead bot) ─────────────
test('AI-agent junk: chip đánh giá + notice tiếp quản + zero-width bị lọc', () => {
  require('../../extension/textFilter.js'); // IIFE gán vào globalThis
  const f = globalThis.FbCrmTextFilter;
  const junk = ['Phản hồi tốt', 'Cải thiện phản hồi', 'Bạn đã tiếp quản đoạn chat này từ tác nhân AI.', 'Tác nhân AI sẽ phản hồi', '\u200B', ' \u200B '];
  for (const j of junk) {
    assert.equal(f.cleanMessageText(j), '', `junk phải về rỗng: ${JSON.stringify(j)}`);
    // Zero-width thuần: trim() không bỏ được \u200B - pipeline thật đi qua
    // cleanMessageText trước (về rỗng -> bị bỏ qua như rác) nên chỉ assert
    // isSystem cho junk có nội dung nhìn thấy được.
    const visible = j.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (visible) {
      assert.equal(f.isSystemOrMetadataText(j), true, `junk phải là system: ${JSON.stringify(j)}`);
    }
  }
  // Tin thật phải giữ nguyên
  assert.equal(f.cleanMessageText('Bao tiền 1 bo'), 'Bao tiền 1 bo');
  assert.equal(f.cleanMessageText('0398672871 sdt zalo'), '0398672871 sdt zalo');
});

test('2026-12-05: filters English UI noise (Follow up?, Thu 10:33\\u202fAM, 9 secs, rich attachment) and heals glued Active now contact names', () => {
  const serverFilter = require('../../backend/utils/textFilter');
  const extFilter = globalThis.FbCrmTextFilter;

  for (const f of [serverFilter, extFilter]) {
    assert.equal(f.cleanMessageText('Follow up?'), '');
    assert.equal(f.cleanMessageText('Follow up'), '');
    assert.equal(f.cleanMessageText('Thu 10:33\u202fAM'), '');
    assert.equal(f.cleanMessageText('Thu 10:33 AM'), '');
    assert.equal(f.cleanMessageText('Thursday 10:33 AM'), '');
    assert.equal(f.cleanMessageText('9 secs'), '');
    assert.equal(f.cleanMessageText('1 min 9 secs'), '');
    assert.equal(f.cleanMessageText('One rich content attachment attached'), '');
    assert.equal(f.cleanMessageText('2 attachments attached'), '');

    assert.equal(f.isInvalidContactName('Active nowNguyễn Bảo Longtest 2'), true);
    assert.equal(f.cleanContactName('Active nowNguyễn Bảo Longtest 2', 'Khách hàng', 'test 2'), 'Nguyễn Bảo Long');
    assert.equal(f.cleanContactName('Đang hoạt độngLê Văn KhangAlo shop', 'Khách hàng', 'Alo shop'), 'Lê Văn Khang');
    assert.equal(f.cleanContactName('Active now', 'Khách hàng'), 'Khách hàng');

    assert.equal(f.isCallSenderHeaderName('Audio call'), true);
    assert.equal(f.isCallSenderHeaderName('Missed audio call'), true);
    assert.equal(f.isCallSenderHeaderName('Nguyễn Bảo Long'), false);

    // E2EE missing / unrestored notices & truncated sender-time fragments ("55 PM by", "02 PM by")
    for (const e2eeJunk of [
      'Message not restored',
      'Messages not restored',
      'Enter, Messages are missing.',
      'Messages are missing.',
      'Missing messages',
      'Missing chat history',
      '55 PM by',
      '02 PM by',
      '2:55 PM by',
      '55\u202fPM by',
      '14:55 by',
      '55 PM by Công',
      '36 AM by a participant',
      '57 AM by a participant',
      '22pm by a participant',
      '02pm by a participant',
      '14:55 by a participant',
      'Message sent November 14, 2026, 11:36 AM by a participant',
      'One image attached',
      'One video attached',
      'Reply?',
      'Trả lời?',
      'UnreadLê Văn Khang sent you a message: "Xmmxmmxmx"',
      'UnreadLê Văn Khang sent you a message',
      'Lê Văn Khang sent you a message',
      'Lê Văn Khang sent you a message.2w',
    ]) {
      assert.equal(f.isSystemOrMetadataText(e2eeJunk), true, `phải nhận diện rác: ${e2eeJunk}`);
      assert.equal(f.cleanMessageText(e2eeJunk), '', `phải lọc rỗng: ${e2eeJunk}`);
    }

    assert.equal(f.isInvalidContactName('UnreadLê Văn Khang sent you a message.2w'), true);
    assert.equal(f.cleanContactName('UnreadLê Văn Khang sent you a message.2w'), 'Lê Văn Khang');
    assert.equal(f.cleanContactName('UnreadNguyễn Bảo Long sent you a message.8w'), 'Nguyễn Bảo Long');
    assert.equal(f.cleanContactName('Chưa đọcLê Văn Khang đã gửi một tin nhắn cho bạn'), 'Lê Văn Khang');

    // Tin nhắn thật ngắn hoặc có chữ "by" đời thường không được bị nuốt
    assert.equal(f.cleanMessageText('Chưa'), 'Chưa');
    assert.equal(f.cleanMessageText('K'), 'K');
    assert.equal(f.cleanMessageText('Ok'), 'Ok');
    assert.equal(f.cleanMessageText('0973148256'), '0973148256');
    assert.equal(f.cleanMessageText('Please reply soon'), 'Please reply soon');
    assert.equal(f.cleanMessageText('4-5h'), '4-5h');
    assert.equal(f.cleanMessageText('Cỗ bàn sếp ạ'), 'Cỗ bàn sếp ạ');
    assert.equal(f.cleanMessageText('👍'), '👍');
    assert.equal(f.cleanMessageText('2 by 4'), '2 by 4');
    assert.equal(f.cleanMessageText('3 PM by zoom'), '3 PM by zoom');
  }
});

test('2026-12-05: messageIngestTransaction blocks fake __bubble_N Like alongside real text while preserving real consecutive Likes', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc1', 'Lê Văn Khang', '/unused');
    ConversationRepository.upsertThread({ id: 't_cong', account_id: 'acc1', contact_name: 'Công' }, db);

    // Case 1: Mixed family ('36 AM by a participant' + fake '__bubble_1' 👍 + real '__bubble_2' '4-5h') -> ONLY '4-5h' survives!
    ConversationRepository.saveMessagesTransaction('t_cong', [
      { fb_message_id: '100005464758715@msgr.7527227992948824596', content: '36 AM by a participant', media_type: 'text', is_outgoing: 0, timestamp_ms: 1794631002652, timestamp_source: 'facebook_payload' },
      { fb_message_id: '100005464758715@msgr.7527227992948824596__bubble_1', content: '👍', media_type: 'text', is_outgoing: 0, timestamp_ms: 1794631002652, timestamp_source: 'facebook_payload' },
      { fb_message_id: '100005464758715@msgr.7527227992948824596__bubble_2', content: '4-5h', media_type: 'text', is_outgoing: 0, timestamp_ms: 1794631002652, timestamp_source: 'facebook_payload' },
    ], db);

    // Case 2: Genuine consecutive Likes in one article (base='👍', __bubble_1='👍') -> BOTH real Likes survive!
    ConversationRepository.saveMessagesTransaction('t_cong', [
      { fb_message_id: '100005464758715@msgr.7527999999999999999', content: '👍', media_type: 'text', is_outgoing: 0, timestamp_ms: 1794632000000, timestamp_source: 'facebook_payload' },
      { fb_message_id: '100005464758715@msgr.7527999999999999999__bubble_1', content: '👍', media_type: 'text', is_outgoing: 0, timestamp_ms: 1794632000001, timestamp_source: 'facebook_payload' },
    ], db);

    const saved = db.prepare('SELECT fb_message_id, content FROM messages WHERE thread_id = ? ORDER BY timestamp_ms ASC, id ASC').all('t_cong');
    assert.deepEqual(saved, [
      { fb_message_id: '100005464758715@msgr.7527227992948824596__bubble_2', content: '4-5h' },
      { fb_message_id: '100005464758715@msgr.7527999999999999999', content: '👍' },
      { fb_message_id: '100005464758715@msgr.7527999999999999999__bubble_1', content: '👍' },
    ]);
  } finally {
    db.close();
  }
});

test('2026-12-05: upsertThread rejects empty request shells, keeps Meta Business Support in INBOX, and sanitizes request URLs on INBOX threads', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc1', 'Lê Văn Khang', '/unused');

    // 1. Empty shell on /messages/requests -> skipped (null)
    const emptyShell = ConversationRepository.upsertThread({
      id: '100069675247539',
      account_id: 'acc1',
      contact_name: 'Ampona PuangnaJamu',
      thread_url: 'https://www.facebook.com/messages/requests/t/100069675247539/',
      last_message: null,
      inbox_folder: 'MESSAGE_REQUEST_POSSIBLE'
    }, db);
    assert.equal(emptyShell, null);

    // 2. Meta Business Support -> forced to INBOX + URL sanitized to /messages/t/...
    const metaSupport = ConversationRepository.upsertThread({
      id: '1690084501262716',
      account_id: 'acc1',
      contact_name: 'Meta Business Support',
      thread_url: 'https://www.facebook.com/messages/requests/t/1690084501262716/',
      last_message: 'This is the official chat with Meta Business Support.',
      inbox_folder: 'MESSAGE_REQUEST_POSSIBLE'
    }, db);
    assert.equal(metaSupport.inbox_folder, 'INBOX');
    assert.equal(metaSupport.thread_url, 'https://www.facebook.com/messages/t/1690084501262716/');

    // 3. Real stranger request with content -> kept in MESSAGE_REQUEST_POSSIBLE
    const realReq = ConversationRepository.upsertThread({
      id: '100070908503246',
      account_id: 'acc1',
      contact_name: 'Kim Cúc',
      thread_url: 'https://www.facebook.com/messages/requests/t/100070908503246/',
      last_message: 'Helo bạn j đó ơiiiii',
      inbox_folder: 'MESSAGE_REQUEST_POSSIBLE'
    }, db);
    assert.equal(realReq.inbox_folder, 'MESSAGE_REQUEST_POSSIBLE');

    // 4. Existing INBOX thread never gets moved to MESSAGE_REQUEST_POSSIBLE
    ConversationRepository.upsertThread({
      id: '100086427459551',
      account_id: 'acc1',
      contact_name: 'Hoài Tú',
      thread_url: 'https://www.facebook.com/messages/t/100086427459551/',
      last_message: 'r đó',
      inbox_folder: 'INBOX'
    }, db);
    const afterReqScan = ConversationRepository.upsertThread({
      id: '100086427459551',
      account_id: 'acc1',
      contact_name: 'Hoài Tú',
      thread_url: 'https://www.facebook.com/messages/requests/t/100086427459551/',
      last_message: 'r đó',
      inbox_folder: 'MESSAGE_REQUEST_POSSIBLE'
    }, db);
    assert.equal(afterReqScan.inbox_folder, 'INBOX');
    assert.equal(afterReqScan.thread_url, 'https://www.facebook.com/messages/t/100086427459551/');
  } finally {
    db.close();
  }
});

test('2026-12-05: strips multi-locale date prefixes, filters Vietnamese attachment notices, maps Like sticker title to 👍, and deduplicates __bubble_1 clones', () => {
  const { cleanMessageText, isSystemOrMetadataText } = require('../../backend/utils/textFilter');
  const vm = require('vm');
  const fs = require('fs');
  const path = require('path');
  const extCtx = { console };
  vm.createContext(extCtx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'textFilter.js'), 'utf8'), extCtx);
  const extFilter = extCtx.FbCrmTextFilter;

  for (const filterImpl of [{ cleanMessageText, isSystemOrMetadataText }, extFilter]) {
    assert.equal(
      filterImpl.cleanMessageText('30 Tháng 10, 2026: Tools a thêm cột proxy em có gì thêm cột proxy vào api , làm sao cho tools a đẩy cả cột proxy về sedding thì bên sedding sẽ tự gắn proxy đó luôn để nuôi nhé'),
      'Tools a thêm cột proxy em có gì thêm cột proxy vào api , làm sao cho tools a đẩy cả cột proxy về sedding thì bên sedding sẽ tự gắn proxy đó luôn để nuôi nhé'
    );
    assert.equal(filterImpl.cleanMessageText('30 Tháng 10, 2026: Oke a'), 'Oke a');
    assert.equal(filterImpl.cleanMessageText('3 Tháng 11, 2026: Nhắn đê'), 'Nhắn đê');
    assert.equal(filterImpl.cleanMessageText('Tin nhắn do Bảo Long gửi lúc 16:10 30 Tháng 10, 2026: Oke a'), 'Oke a');
    assert.equal(filterImpl.cleanMessageText('Lúc 16:09, 30 Tháng 10, 2026, Bảo Long: Oke a'), 'Oke a');
    assert.equal(filterImpl.cleanMessageText('Lúc 14:38 29 Tháng 3, 2025, Người dùng Facebook: Chào shop'), 'Chào shop');
    assert.equal(filterImpl.cleanMessageText('Oct 30, 2026: Hello there'), 'Hello there');
    assert.equal(filterImpl.cleanMessageText('30 October 2026: Hello there'), 'Hello there');
    assert.equal(filterImpl.cleanMessageText('Enter, Message sent 13:58 by Alice: See https://example.invalid/a:b'), 'See https://example.invalid/a:b');
    assert.equal(filterImpl.cleanMessageText('https://t.me/gbmtoolshare'), 'https://t.me/gbmtoolshare');

    assert.equal(filterImpl.cleanMessageText('1 Tháng 10, 2026: Có một hình ảnh đính kèm'), '');
    assert.equal(filterImpl.cleanMessageText('2 Tháng 10, 2026: Có một video đính kèm'), '');
    assert.equal(filterImpl.isSystemOrMetadataText('Có một hình ảnh đính kèm'), true);
    assert.equal(filterImpl.cleanMessageText('2 Tháng 10, 2026: Có một nhãn dán đính kèm, tiêu đề là Like, thumbs up'), '👍');
    assert.equal(filterImpl.cleanMessageText('One sticker attached, titled Like, thumbs up'), '👍');
  }

  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc_9465', 'Lê Văn Khang', '/unused');
    ConversationRepository.upsertThread({ id: 't_long', account_id: 'acc_9465', contact_name: 'Nguyễn Bảo Long' }, db);

    ConversationRepository.saveMessagesTransaction('t_long', [
      { fb_message_id: 'mid.$cAABi91rGyeqnUCwvTWhHubm8AE_1', content: 'Oke a', media_type: 'text', is_outgoing: 0, timestamp_ms: 1793351400000, timestamp_source: 'facebook_payload' },
      { fb_message_id: 'mid.$cAABi91rGyeqnUCwvTWhHubm8AE_1__bubble_1', content: '30 Tháng 10, 2026: Oke a', media_type: 'text', is_outgoing: 0, timestamp_ms: 1793351400001, timestamp_source: 'facebook_payload' },
      { fb_message_id: 'mid.$cAABi91rGyeqnUCwvTWhHubm8AE_2', content: '1 Tháng 10, 2026: Có một hình ảnh đính kèm', media_type: 'text', is_outgoing: 0, timestamp_ms: 1793351400002, timestamp_source: 'facebook_payload' },
      { fb_message_id: 'mid.$cAABi91rGyeqnUCwvTWhHubm8AE_3', content: '2 Tháng 10, 2026: Có một nhãn dán đính kèm, tiêu đề là Like, thumbs up', media_type: 'text', is_outgoing: 0, timestamp_ms: 1793351400003, timestamp_source: 'facebook_payload' },
    ], db);

    const saved = db.prepare('SELECT fb_message_id, content FROM messages WHERE thread_id = ? ORDER BY timestamp_ms ASC, id ASC').all('t_long');
    assert.deepEqual(saved, [
      { fb_message_id: 'mid.$cAABi91rGyeqnUCwvTWhHubm8AE_1', content: 'Oke a' },
      { fb_message_id: 'mid.$cAABi91rGyeqnUCwvTWhHubm8AE_3', content: '👍' },
    ]);
  } finally {
    db.close();
  }
});

test('2026-12-05: SYNC_THREADS_RESULT commits real INBOX conversations without FOREIGN KEY failure when batch contains skipped empty request shells', async () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const { createSyncThreadsResultWsHandler } = require('../../backend/ws/handlers/personal/syncThreadsResult.ws');
  const {
    cleanContactName,
    isInvalidContactName,
    cleanMessageText,
    isSystemConversationNotice,
    isSystemOrMetadataText,
    isSidebarActivityNotification,
    isSidebarActivitySummary,
  } = require('../../backend/utils/textFilter');
  const { isChangedIncomingSidebarPreview } = require('../../backend/utils/sidebarIncomingDetection');
  const { shouldBumpUnreadFromSidebar, shouldFlipUnreadFromPreview } = require('../../backend/utils/unreadGuard');
  const { resolveInternalThreadId } = require('../../backend/utils/threadIdResolver');
  const isFreshRowTimeText = () => false;
  const isStaleRowTimeText = () => false;

  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('100004449999465', 'Lê Văn Khang', '/unused');
    const emitted = [];
    const handler = createSyncThreadsResultWsHandler({
      db,
      io: { emit: (event, payload) => emitted.push({ event, payload }) },
      ConversationRepository,
      CampaignPhoneCaptureService: { captureIncomingMessage: () => [] },
      CampaignResponseStatsService: { recordIncomingResponse: () => null },
      GlobalPhoneAutomationService: { applyCaptures: () => ({ applied: false }), getContactStatusPatch: () => ({}) },
      InboxSourceService: { ensurePageSource: () => null },
      InboxSyncScheduler: { markSidebarResult: () => {}, enqueueThreadSync: () => {}, markPageReady: () => {} },
      InitialMessageSweepService: { start: () => {} },
      PhoneCaptureService: { getContactPhoneView: () => ({}) },
      saveAvatarFromBase64OrUrl: async () => null,
      resolveInternalThreadId,
      cleanContactName,
      isInvalidContactName,
      cleanMessageText,
      isSystemConversationNotice,
      isSystemOrMetadataText,
      isSidebarActivityNotification,
      isSidebarActivitySummary,
      isFreshRowTimeText,
      isStaleRowTimeText,
      isChangedIncomingSidebarPreview,
      shouldBumpUnreadFromSidebar,
      shouldFlipUnreadFromPreview,
      state: {
        domReplaySuppressUntil: new Map(),
        hintUnreadTracker: { wasUnread: () => false, flip: () => false },
        lastRealtimeHintSig: new Map(),
        mediaHintLastSeen: new Map(),
        rowTimePrevSeen: new Map(),
      },
      accountProfileHelpers: { completeNewAccountBootstrapSync: () => {} },
      messageDeliveryHelpers: {},
    });

    await handler({
      type: 'SYNC_THREADS_RESULT',
      data: {
        account_id: '100004449999465',
        partial: false,
        sync_status: 'completed',
        threads: [
          { id: '1000111', thread_id: '1000111', contact_name: 'Ngọc Ngân', last_message: 'Hvv', inbox_folder: 'INBOX', thread_url: 'https://www.facebook.com/messages/t/1000111/' },
          { id: '1000222', thread_id: '1000222', contact_name: 'Ampona PuangnaJamu', last_message: '', inbox_folder: 'MESSAGE_REQUEST_POSSIBLE', thread_url: 'https://www.facebook.com/messages/requests/t/1000222/' },
          { id: '1000333', thread_id: '1000333', contact_name: 'Nguyễn Hữu Tiến', last_message: 'dạ vâng a', inbox_folder: 'INBOX', thread_url: 'https://www.facebook.com/messages/t/1000333/' },
        ]
      }
    }, { accountId: '100004449999465' });

    const storedThreads = db.prepare('SELECT id, contact_name, inbox_folder FROM threads ORDER BY id ASC').all();
    assert.deepEqual(storedThreads, [
      { id: '1000111', contact_name: 'Ngọc Ngân', inbox_folder: 'INBOX' },
      { id: '1000333', contact_name: 'Nguyễn Hữu Tiến', inbox_folder: 'INBOX' },
    ]);
    assert.equal(emitted.some((e) => e.event === 'THREADS_SYNCED' && e.payload.threads.length === 2), true);
  } finally {
    db.close();
  }
});

test('2026-12-05: filters Group Member drawer chrome, rejects group leave notices as contact_name, and self-heals drawer-bleed __bubble_N clusters', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const OutboundDomCorrelationService = require('../../backend/services/OutboundDomCorrelationService');
  const { runStartupDataCleanup } = require('../../backend/bootstrap/startupDataHealer');
  const serverFilter = require('../../backend/utils/textFilter');
  const extFilter = globalThis.FbCrmTextFilter;

  for (const f of [serverFilter, extFilter]) {
    for (const drawerJunk of [
      'Thành viên trong đoạn chat',
      'Chat members',
      'Người tạo nhóm',
      'Group creator',
      'Thêm người',
      'Add people',
      'Jessica Luu đã thêm',
      'Trường Giang đã thêm',
      'Added by Jessica Luu',
      'Facebook user',
    ]) {
      assert.equal(f.isSystemOrMetadataText(drawerJunk), true, `phải nhận diện nhãn ngăn thành viên: ${drawerJunk}`);
      assert.equal(f.cleanMessageText(drawerJunk), '', `phải lọc rỗng nhãn ngăn thành viên: ${drawerJunk}`);
    }
    assert.equal(f.isInvalidContactName('Lệ Quyên đã rời khỏi nhóm.'), true);
    assert.equal(f.isInvalidContactName('Alice left the group.'), true);
    assert.equal(f.isInvalidContactName('Trường Giang đã thêm Đỗ Tuyến vào nhóm.'), true);
    assert.equal(f.cleanContactName('Lệ Quyên đã rời khỏi nhóm.', 'Nhóm chat'), 'Nhóm chat');
    // Real group names remain untouched
    assert.equal(f.isInvalidContactName('22. Ads TexaCoat'), false);
    assert.equal(f.cleanContactName('22. Ads TexaCoat'), '22. Ads TexaCoat');
  }

  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('100091876592610', 'Quán Hoàng Mỹ', '/unused');
    ConversationRepository.upsertThread({
      id: '7294308770680833',
      account_id: '100091876592610',
      contact_name: '22. Ads TexaCoat',
      last_message: 'Thêm người',
      inbox_folder: 'INBOX',
    }, db);
    db.prepare(`
      INSERT INTO threads (id, account_id, contact_name, last_message, inbox_folder)
      VALUES (?, ?, ?, ?, ?)
    `).run('5276146292422135', '100091876592610', 'Lệ Quyên đã rời khỏi nhóm.', null, 'INBOX');
    db.prepare(`
      INSERT INTO contacts (thread_id, name) VALUES (?, ?)
    `).run('5276146292422135', 'Lệ Quyên đã rời khỏi nhóm.');

    const insertRawMsg = db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, sender_id, sender_name, content, media_type, is_outgoing, timestamp_ms)
      VALUES (?, ?, 'CONTACT', ?, ?, 'text', 0, ?)
    `);
    const baseMid = 'mid.$gABnqIpsokAGoYyLaP2iMd2QuyfJr';
    insertRawMsg.run('7294308770680833', baseMid, 'Mạnh Thiện', 'ok e', 1796215680000);
    const leakedDrawerItems = [
      [1, 'Thành viên trong đoạn chat'],
      [2, 'Đỗ Tuyến'],
      [3, 'Jessica Luu đã thêm'],
      [4, 'Đợi Tôi'],
      [5, 'Trường Giang đã thêm'],
      [6, 'Facebook user'],
      [7, 'Giang Nguyen'],
      [9, 'Jessica Luu'],
      [10, 'Người tạo nhóm'],
      [25, 'Thêm người'],
    ];
    for (const [bIdx, txt] of leakedDrawerItems) {
      insertRawMsg.run('7294308770680833', `${baseMid}__bubble_${bIdx}`, 'Mạnh Thiện', txt, 1796215680000 + bIdx);
    }

    runStartupDataCleanup({
      db,
      io: { emit: () => {} },
      ConversationRepository,
      OutboundDomCorrelationService,
      cleanContactName: serverFilter.cleanContactName,
      cleanMessageText: serverFilter.cleanMessageText,
      isKnownPageSystemNotice: serverFilter.isKnownPageSystemNotice,
      isSidebarActivitySummary: serverFilter.isSidebarActivitySummary,
      isSystemOrMetadataText: serverFilter.isSystemOrMetadataText,
      messageDeliveryHelpers: { storeReplyTargetForRow: () => {} },
    });

    const survivingMsgs = db.prepare('SELECT fb_message_id, content FROM messages WHERE thread_id = ? ORDER BY id ASC').all('7294308770680833');
    assert.deepEqual(survivingMsgs, [
      { fb_message_id: baseMid, content: 'ok e' },
    ]);
    const texaThread = db.prepare('SELECT contact_name, last_message FROM threads WHERE id = ?').get('7294308770680833');
    assert.equal(texaThread.contact_name, '22. Ads TexaCoat');
    assert.equal(texaThread.last_message, 'ok e');

    const healedGroupThread = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get('5276146292422135');
    assert.equal(healedGroupThread.contact_name, 'Nhóm chat');
  } finally {
    db.close();
  }
});

test('2026-12-06: multi-key Page token decryption, Graph image_data/sticker ingest, and one-time personal account sync lifecycle', () => {
  const crypto = require('crypto');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const { decryptToken, encryptToken } = require('../../backend/utils/tokenEncryption');
  const { insertGraphMessage } = require('../../backend/services/pageApi/pageLeadAndMessageIngest');
  const AccountService = require('../../backend/services/AccountService');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');

  // 1. Multi-key Page token decryption recovers tokens encrypted under both legacy secrets
  function encryptWithSecret(plain, secret) {
    const key = crypto.createHash('sha256').update(secret).digest();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let enc = cipher.update(plain, 'utf8', 'hex');
    enc += cipher.final('hex');
    return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc}`;
  }
  const sampleToken = 'EAABsbCS1iHgBO1234567890abcdefghijklmnop';
  assert.equal(decryptToken(encryptWithSecret(sampleToken, 'default-insecure-key-change-me')), sampleToken);
  assert.equal(decryptToken(encryptWithSecret(sampleToken, 'hunghel1oss')), sampleToken);
  assert.equal(decryptToken(encryptToken(sampleToken)), sampleToken);

  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc_p1', 'Operator One', '/unused');
    db.prepare(`
      INSERT INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, status)
      VALUES ('src_page_999', 'page_messenger', 'acc_p1', '999', 'Test Fanpage', 'ACTIVE')
    `).run();
    ConversationRepository.upsertThread({
      id: 'psid_customer_1',
      account_id: 'acc_p1',
      source_id: 'src_page_999',
      external_thread_id: 'psid_customer_1',
      contact_name: 'Minh Trang Bình',
      inbox_folder: 'INBOX',
    }, db);

    const srcObj = { id: 'src_page_999', external_id: '999', display_name: 'Test Fanpage', owner_account_id: 'acc_p1' };

    // 2a. Graph v21 image_data (no image_url, no text) is saved instead of dropped!
    const imgId = insertGraphMessage('psid_customer_1', srcObj, {
      id: 'm_graph_img_1',
      message: '',
      from: { id: 'psid_customer_1' },
      created_time: '2026-12-06T01:00:00.000Z',
      attachments: {
        data: [{ id: 'att_1', mime_type: 'image/jpeg', image_data: { url: 'https://scontent.xx.fbcdn.net/v/test.jpg' } }]
      }
    }, db, { markUnread: true });
    assert.ok(imgId, 'Graph image_data message must be inserted');

    // 2b. Customer Like sticker on Page maps to 👍
    const likeId = insertGraphMessage('psid_customer_1', srcObj, {
      id: 'm_graph_like_1',
      message: '',
      sticker_id: '369239263222822',
      from: { id: 'psid_customer_1' },
      created_time: '2026-12-06T01:01:00.000Z',
    }, db, { markUnread: true });
    assert.ok(likeId, 'Page Like sticker must be inserted');

    // 2c. Short customer time-reply text ("9:30") on Graph API is NOT dropped by DOM metadata filter
    const timeReplyId = insertGraphMessage('psid_customer_1', srcObj, {
      id: 'm_graph_time_1',
      message: '9:30',
      from: { id: 'psid_customer_1' },
      created_time: '2026-12-06T01:02:00.000Z',
    }, db, { markUnread: true });
    assert.ok(timeReplyId, 'Customer short time reply on Page must be inserted');

    const pageMsgs = db.prepare('SELECT fb_message_id, content, media_type, media_url FROM messages WHERE thread_id = ? ORDER BY sequence_order ASC').all('psid_customer_1');
    assert.equal(pageMsgs.length, 3);
    assert.equal(pageMsgs[0].media_type, 'image');
    assert.equal(pageMsgs[0].media_url, 'https://scontent.xx.fbcdn.net/v/test.jpg');
    assert.equal(pageMsgs[1].content, '👍');
    assert.equal(pageMsgs[2].content, '9:30');

    // 3. One-time personal sync lifecycle: false initially -> true once marked -> reset to false when account removed!
    assert.equal(AccountService.hasCompletedInitialPersonalSync('acc_p1', db), false);
    AccountService.markInitialPersonalSyncCompleted('acc_p1', db);
    assert.equal(AccountService.hasCompletedInitialPersonalSync('acc_p1', db), true);

    AccountService.removeAccount('acc_p1', db);
    assert.equal(AccountService.hasCompletedInitialPersonalSync('acc_p1', db), false);
  } finally {
    db.close();
  }
});

test('2026-12-06 v1.0.55: RobustMediaDownloader.saveDataUrlMedia persists E2EE data:image and data:video payloads to /data/media files idempotently', () => {
  const fs = require('fs');
  const path = require('path');
  const mediaDownloader = require('../../backend/services/RobustMediaDownloader');
  const { APP_DATA_ROOT } = require('../../backend/utils/appDataRoot');

  const testThreadId = 'unit_e2ee_media_test_55';
  const threadDir = path.join(APP_DATA_ROOT, 'media', testThreadId);
  try {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02]).toString('base64');
    const mp4Base64 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6D, 0x70, 0x34, 0x32]).toString('base64');

    const savedImg1 = mediaDownloader.saveDataUrlMedia(testThreadId, `data:image/png;base64,${pngBase64}`, 'image');
    const savedImg2 = mediaDownloader.saveDataUrlMedia(testThreadId, `data:image/png;base64,${pngBase64}`, 'image');
    assert.ok(savedImg1 && savedImg1.startsWith(`/data/media/${testThreadId}/e2ee_`) && savedImg1.endsWith('.png'));
    assert.equal(savedImg1, savedImg2, 'Duplicate E2EE data URLs must deduplicate to the same local file');

    const savedVid = mediaDownloader.saveDataUrlMedia(testThreadId, `data:video/mp4;base64,${mp4Base64}`, 'video');
    assert.ok(savedVid && savedVid.startsWith(`/data/media/${testThreadId}/e2ee_`) && savedVid.endsWith('.mp4'));

    const diskImgPath = path.join(APP_DATA_ROOT, savedImg1.replace(/^\/data\//, ''));
    const diskVidPath = path.join(APP_DATA_ROOT, savedVid.replace(/^\/data\//, ''));
    assert.equal(fs.existsSync(diskImgPath), true);
    assert.equal(fs.existsSync(diskVidPath), true);
  } finally {
    try { fs.rmSync(threadDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('2026-12-08 v1.0.59: personal Messenger customer Like (SVG, sticker ID, offscreen SR, sidebar icon) and reaction/call sidebar activity summaries', () => {
  const fs = require('fs');
  const backendFilter = require('../../backend/utils/textFilter');

  // 1. Reaction / missed-call sidebar snippets never become fake sidebar_preview_ text bubbles
  assert.equal(backendFilter.isSidebarActivitySummary('to your message'), true);
  assert.equal(backendFilter.isSidebarActivitySummary('Reacted 👍 to your message'), true);
  assert.equal(backendFilter.isSidebarActivitySummary('Bảo Long reacted ❤️ to your message'), true);
  assert.equal(backendFilter.isSidebarActivitySummary('You missed a call from Khang'), true);
  assert.equal(backendFilter.isSidebarActivitySummary('You missed an audio call from Bảo Long'), true);
  assert.equal(backendFilter.isSidebarActivityNotification('to your message'), true);
  assert.equal(backendFilter.isSidebarActivityNotification('You missed a call from Khang'), true);
  assert.equal(backendFilter.isSidebarActivitySummary('Cho mình hỏi giá'), false);

  // 2. Fiber sticker IDs, realtime content.js, history background.js, and sidebarActivityObserver.js all support customer Like
  const injectedSrc = fs.readFileSync('desktop/extension/injected.js', 'utf8');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const sidebarObsSrc = fs.readFileSync('desktop/extension/sidebarActivityObserver.js', 'utf8');

  assert.match(injectedSrc, /369239263222822/);
  assert.match(injectedSrc, /369239343222814/);
  assert.match(injectedSrc, /369239383222810/);
  assert.match(contentSrc, /finalBubbles\.length === 0 \|\| hasOnlyClockFragments/);
  assert.match(contentSrc, /standaloneLikeSvgs/);
  assert.match(contentSrc, /svg image/);
  assert.match(bgSrc, /leafBubbles\.length === 0 \|\| hasOnlyClockFragments/);
  assert.match(bgSrc, /data-crm-svg-rel-center/);
  assert.match(bgSrc, /standaloneLikeSvgs\.length > 0 \? standaloneLikeSvgs : \[row\]/);
  assert.match(sidebarObsSrc, /is_like:\s*isSidebarLike/);
});

test('2026-12-08 v1.0.61: background incoming image & video sync for non-active threads without manual opening', () => {
  const fs = require('fs');
  const backendFilter = require('../../backend/utils/textFilter');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');

  // 1. Attachment summaries vs stale missed-call/reaction notifications
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('Bảo Long sent a video'), true);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('Nguyễn Bảo Long sent a photo.'), true);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('Khách đã gửi một ảnh'), true);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('Khách đã gửi 2 video'), true);
  assert.equal(backendFilter.sidebarMediaSummaryLabel('Bảo Long sent a video'), '[Video]');
  assert.equal(backendFilter.sidebarMediaSummaryLabel('Nguyễn Bảo Long sent a photo'), '[Ảnh]');
  assert.equal(backendFilter.sidebarMediaSummaryLabel('Khách đã gửi một tin nhắn thoại'), '[Âm thanh]');

  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('You missed an audio call from Toản'), false);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('You missed a call from Khang'), false);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('to your message'), false);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('Reacted 😂 to your message'), false);
  assert.equal(backendFilter.isSidebarMediaAttachmentSummary('Lê Văn Khang sent you a message'), false);

  // 2. alignThreadActivity never blanks last_message with "" and updates [Ảnh] -> [Video] on same second
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc1', 'Lê Văn Khang', '/unused');
    ConversationRepository.upsertThread({
      id: '1411372724455599',
      account_id: 'acc1',
      contact_name: 'Nguyễn Bảo Long',
      last_message: 'Dmsmmx'
    }, db);
    const ts = Date.now();
    ConversationRepository.alignThreadActivity('1411372724455599', '', ts, db);
    assert.equal(db.prepare('SELECT last_message FROM threads WHERE id = ?').get('1411372724455599').last_message, 'Dmsmmx');

    ConversationRepository.alignThreadActivity('1411372724455599', '[Ảnh]', ts, db);
    assert.equal(db.prepare('SELECT last_message FROM threads WHERE id = ?').get('1411372724455599').last_message, '[Ảnh]');

    // Same-second upgrade from [Ảnh] to [Video]
    ConversationRepository.alignThreadActivity('1411372724455599', '[Video]', ts, db);
    assert.equal(db.prepare('SELECT last_message FROM threads WHERE id = ?').get('1411372724455599').last_message, '[Video]');
  } finally {
    db.close();
  }

  // 3. Extension & WS background media sync pipeline guards
  const sidebarObsSrc = fs.readFileSync('desktop/extension/sidebarActivityObserver.js', 'utf8');
  const injectedSrc = fs.readFileSync('desktop/extension/injected.js', 'utf8');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const syncThreadsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  const syncedHandlerSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');

  assert.match(sidebarObsSrc, /MEDIA_SUMMARY_LINE_RE/);
  assert.match(sidebarObsSrc, /row_media_thumb:\s*rowMediaThumb/);
  assert.match(injectedSrc, /blob:https\?:\\\/\\\//);
  assert.match(contentSrc, /data-crm-video-url/);
  assert.match(bgSrc, /baseReason !== 'sidebar_incoming'/);
  assert.match(bgSrc, /\['ondemand_initial', 'ondemand_viewport', 'ondemand_older', 'incremental', 'initial'\]\.includes\(mode\)/);
  assert.match(syncThreadsSrc, /isSidebarMediaAttachmentSummary\(rawUntrimmedLastMsg\)/);
  assert.match(syncThreadsSrc, /unreadClearedByBackgroundSync/);
  assert.match(syncedHandlerSrc, /reason:\s*'history_retry'/);
  assert.match(syncedHandlerSrc, /THREAD_LIST_UPDATED/);
});

test('2026-12-08 v1.0.62: prevents unread badge revival after clicking thread and persists/validates LIVE vs DIE Facebook cookies silently', async () => {
  const fs = require('fs');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const AccountCookieSessionService = require('../../backend/services/AccountCookieSessionService');

  // 1. Unread revival guards in sidebarActivityObserver.js, syncThreadsResult.ws.js, and threads.controller.js
  const sidebarObsSrc = fs.readFileSync('desktop/extension/sidebarActivityObserver.js', 'utf8');
  const syncThreadsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  const threadsCtrlSrc = fs.readFileSync('desktop/backend/controllers/threads.controller.js', 'utf8');
  const processMgrSrc = fs.readFileSync('desktop/backend/services/ProcessManager.js', 'utf8');

  assert.match(sidebarObsSrc, /if \(isCurrentOpenThread\) return false;/);
  assert.match(syncThreadsSrc, /currentManualState === -1/);
  assert.match(syncThreadsSrc, /unread_flipped:\s*genuineIncomingFlipAfterRead/);
  assert.doesNotMatch(syncThreadsSrc, /const rawMediaSig = `\$\{rawUntrimmedLastMsg\}\\u0001\$\{String\(t\.row_time_text/);
  assert.match(threadsCtrlSrc, /state\.mediaHintLastSeen\.delete/);
  assert.match(processMgrSrc, /windowsHide:\s*Boolean\(startHidden\)/);
  assert.match(processMgrSrc, /AccountCookieSessionService\.injectCookiesIntoBrowser/);

  // 2. AccountCookieSessionService save/load + LIVE vs DIE detection
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status) VALUES (?, ?, ?, ?)').run(
      '100066325187762',
      'Lê Văn Khang',
      '/unused',
      'ACTIVE'
    );

    const futureExp = Math.floor(Date.now() / 1000) + 86400 * 30;
    const savedOk = AccountCookieSessionService.saveAccountCookies(db, '100066325187762', [
      { name: 'c_user', value: '100066325187762', domain: '.facebook.com', expires: futureExp },
      { name: 'xs', value: '44%3AliveSecretToken%3A2%3A1700000000', domain: '.facebook.com', expires: futureExp },
      { name: 'datr', value: 'datrTokenValue', domain: '.facebook.com', expires: futureExp },
    ]);
    assert.equal(savedOk, true);

    const loaded = AccountCookieSessionService.loadSavedAccountCookies(db, '100066325187762');
    assert.equal(Array.isArray(loaded), true);
    assert.equal(loaded.length, 3);
    assert.equal(AccountCookieSessionService.getCookieMeta(db, '100066325187762').status, 'LIVE');

    // Mismatched UID or expired xs cookie -> rejected / DIE
    assert.equal(
      AccountCookieSessionService.saveAccountCookies(db, '100066325187762', [
        { name: 'c_user', value: '999999999', domain: '.facebook.com', expires: futureExp },
        { name: 'xs', value: '44%3AwrongUid', domain: '.facebook.com', expires: futureExp },
      ]),
      false
    );

    const expiredProbe = await AccountCookieSessionService.probeCookiesLiveHttp('100066325187762', [
      { name: 'c_user', value: '100066325187762', domain: '.facebook.com', expires: Math.floor(Date.now() / 1000) - 3600 },
      { name: 'xs', value: '44%3Aexpired', domain: '.facebook.com', expires: Math.floor(Date.now() / 1000) - 3600 },
    ]);
    assert.equal(expiredProbe.live, false);
    assert.equal(expiredProbe.status, 'DIE');

    AccountCookieSessionService.markAccountCookieDie(db, '100066325187762', 'SESSION_EXPIRED', false);
    assert.equal(AccountCookieSessionService.getCookieMeta(db, '100066325187762').status, 'DIE');
    assert.equal(db.prepare('SELECT status FROM accounts WHERE id = ?').get('100066325187762').status, 'DISCONNECTED');
  } finally {
    db.close();
  }
});

test('2026-12-09 v1.0.63: eliminates startup Event Loop PowerShell freezes and enables instant 0ms account/thread list rendering on weak PCs', () => {
  const fs = require('fs');

  const helpersSrc = fs.readFileSync('desktop/backend/runtime/accountProfileHelpers.js', 'utf8');
  const licenseSrc = fs.readFileSync('desktop/backend/services/LicenseChecker.js', 'utf8');
  const processMgrSrc = fs.readFileSync('desktop/backend/services/ProcessManager.js', 'utf8');
  const accountModalSrc = fs.readFileSync('desktop/frontend/components/AccountManagerModal.jsx', 'utf8');
  const appModalsSrc = fs.readFileSync('desktop/frontend/views/AppModalsView.jsx', 'utf8');

  assert.doesNotMatch(helpersSrc, /spawnSync\('powershell\.exe'/);
  assert.match(helpersSrc, /async function readCookiesFromProfileDiskAsync/);
  assert.match(licenseSrc, /_warmFromDiskCache\(\)/);
  assert.match(licenseSrc, /this\.inFlightVerify/);
  assert.match(processMgrSrc, /\.crm-ext-version/);
  assert.match(accountModalSrc, /crm_cached_accounts_v1/);
  assert.match(accountModalSrc, /accountsFetchInFlightRef/);
  assert.match(appModalsSrc, /initialAccounts=\{accounts\}/);
});

test('2026-12-09 v1.0.64: sorts conversations strictly chronologically like Messenger so new messages always jump to #1 top', async () => {
  const path = require('path');
  const { pathToFileURL } = require('url');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const AssignmentManager = require('../../backend/services/AssignmentManager');
  const { estimateSidebarRowTimestampMs } = require('../../backend/utils/sidebarIncomingDetection');

  const threadActivityMod = await import(
    pathToFileURL(path.resolve('desktop/frontend/utils/threadActivity.js')).href
  );
  const { sortThreadsByActivity } = threadActivityMod;

  const now = Date.now();
  const yesterday = now - 24 * 3600 * 1000;
  const twoDaysAgo = now - 2 * 24 * 3600 * 1000;

  // 1. Frontend sortThreadsByActivity:
  //    - Pinned stays #0
  //    - Brand-new read/outgoing message (today) jumps ABOVE yesterday's unread_manual=1 thread!
  //    - Brand-new unopened sidebar thread (last_msg_ts=0, fresh last_activity) ALSO jumps ABOVE old DB-backed threads!
  //    - Empty shell stays at bottom
  const sortedUi = sortThreadsByActivity([
    { id: 'old_unread', contact_name: 'Old Unread Group', pinned: 0, is_unread: 1, unread_manual: 1, last_message: 'Báo cáo cũ', last_msg_ts: yesterday, last_activity: new Date(yesterday).toISOString() },
    { id: 'empty_shell', contact_name: 'Empty Shell', pinned: 0, is_unread: 0, unread_manual: 0, last_message: 'Chưa có tin nhắn', last_msg_ts: 0, last_activity: new Date(now).toISOString() },
    { id: 'new_read_today', contact_name: 'New Read Chat', pinned: 0, is_unread: 0, unread_manual: -1, last_message: 'Khách vừa nhắn', last_msg_ts: now - 5000, last_activity: new Date(now - 5000).toISOString() },
    { id: 'new_sidebar_unopened', contact_name: 'New Unopened Sidebar Chat', pinned: 0, is_unread: 1, unread_manual: 0, last_message: 'Alo shop ơi', last_msg_ts: 0, last_activity: new Date(now).toISOString() },
    { id: 'pinned_thread', contact_name: 'Pinned VIP', pinned: 1, pinned_at: new Date(twoDaysAgo).toISOString(), is_unread: 0, last_message: 'VIP', last_msg_ts: twoDaysAgo },
  ]);
  assert.deepEqual(
    sortedUi.map((t) => t.id),
    ['pinned_thread', 'new_sidebar_unopened', 'new_read_today', 'old_unread', 'empty_shell']
  );

  // 2. Backend AssignmentManager + attachRealActivity match exact same chronological Messenger order
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (1, ?, ?, ?, 1, ?)').run('admin', 'x', 'ADMIN', 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status, owner_user_id, company_id) VALUES (?, ?, ?, ?, 1, 1)').run('acc1', 'Lê Văn Khang', '/unused', 'ACTIVE');

    ConversationRepository.upsertThread({ id: 't_old_unread', account_id: 'acc1', contact_name: 'Old Unread', last_message: 'Báo cáo hôm qua', is_unread: 1, last_activity_ms: yesterday }, db);
    db.prepare('UPDATE threads SET unread_manual = 1 WHERE id = ?').run('t_old_unread');
    ConversationRepository.saveMessagesTransaction('t_old_unread', [
      { fb_message_id: 'mid.old1', content: 'Báo cáo hôm qua', media_type: 'text', is_outgoing: 0, timestamp_ms: yesterday, timestamp_source: 'facebook_payload' },
    ], db);

    ConversationRepository.upsertThread({ id: 't_new_replied', account_id: 'acc1', contact_name: 'New Replied', last_message: 'Bạn: Ok chốt đơn', is_unread: 0, last_activity_ms: now - 4000 }, db);
    db.prepare('UPDATE threads SET unread_manual = -1 WHERE id = ?').run('t_new_replied');
    ConversationRepository.saveMessagesTransaction('t_new_replied', [
      { fb_message_id: 'mid.new1', content: 'Ok chốt đơn', media_type: 'text', is_outgoing: 1, timestamp_ms: now - 4000, timestamp_source: 'facebook_payload' },
    ], db);

    // Media / sidebar bump arrived NOW on a thread whose stored message is still from 2 days ago
    ConversationRepository.upsertThread({ id: 't_fresh_media_bump', account_id: 'acc1', contact_name: 'Fresh Media Bump', last_message: '[Video]', is_unread: 1, last_activity_ms: now }, db);
    ConversationRepository.saveMessagesTransaction('t_fresh_media_bump', [
      { fb_message_id: 'mid.two_days_ago', content: 'Tin cũ 2 ngày trước', media_type: 'text', is_outgoing: 0, timestamp_ms: twoDaysAgo, timestamp_source: 'facebook_payload' },
    ], db);
    db.prepare("UPDATE threads SET last_activity = strftime('%Y-%m-%d %H:%M:%S', ? / 1000, 'unixepoch') WHERE id = ?").run(now, 't_fresh_media_bump');

    const mgr = new AssignmentManager.constructor(db);
    const dbRows = mgr.getThreadsByFilter(1, 'ADMIN', 'ALL', 'all', 1, 'ADMIN', 'admin');
    assert.deepEqual(
      dbRows.map((r) => r.id),
      ['t_fresh_media_bump', 't_new_replied', 't_old_unread']
    );
  } finally {
    db.close();
  }

  // 3. Relative sidebar row_time_text estimation preserves Messenger top-to-bottom rank
  const tsJustNow0 = estimateSidebarRowTimestampMs('Just now', 0, now);
  const ts1m1 = estimateSidebarRowTimestampMs('1m', 1, now);
  const ts1m2 = estimateSidebarRowTimestampMs('1m', 2, now);
  const ts2h = estimateSidebarRowTimestampMs('2 giờ', 3, now);
  const ts1w = estimateSidebarRowTimestampMs('1w', 4, now);
  assert.equal(tsJustNow0 > ts1m1 && ts1m1 > ts1m2 && ts1m2 > ts2h && ts2h > ts1w, true);
});

test('2026-12-10 v1.0.65: heals missing messages.delivery_channel from v20261014001 version collision so CampaignService.createDraft succeeds', () => {
  const fs = require('fs');
  const path = require('path');
  const Database = require('better-sqlite3');
  const migrations = require('../../backend/database/migrations');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const CampaignService = require('../../backend/services/CampaignService');

  const db = new Database(':memory:');
  try {
    // Simulate a legacy DB created before delivery_channel existed in schema.sql
    // and where migration version 20261014001 was already claimed by 'comment_lead_thread_after_send_only'.
    const legacySchemaSql = fs
      .readFileSync(path.resolve('desktop/backend/database/schema.sql'), 'utf8')
      .replace(/delivery_channel\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'graph',\s*/i, '');
    db.exec(legacySchemaSql);
    db.exec(fs.readFileSync(path.resolve('desktop/backend/database/campaignSchema.sql'), 'utf8'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    for (const m of migrations) {
      if (m.version === 20261014001) {
        db.prepare('INSERT INTO migrations (version, name) VALUES (?, ?)').run(20261014001, 'comment_lead_thread_after_send_only');
        continue;
      }
      if (m.version === 20261210001) continue;
      m.up(db);
      db.prepare('INSERT OR IGNORE INTO migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
    }

    assert.equal(
      db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'delivery_channel'),
      false
    );

    // Running pending migration v20261210001 heals messages.delivery_channel automatically
    const healMigration = migrations.find((m) => m.version === 20261210001);
    assert.ok(healMigration, 'Expected migration v20261210001 to exist');
    healMigration.up(db);

    assert.equal(
      db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'delivery_channel'),
      true
    );

    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (1, ?, ?, ?, 1, ?)').run('admin', 'x', 'ADMIN', 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status, owner_user_id, company_id) VALUES (?, ?, ?, ?, 1, 1)').run('acc1', 'Lê Văn Khang', '/unused', 'ACTIVE');
    db.prepare("INSERT OR IGNORE INTO inbox_sources (id, source_type, external_id, display_name, status) VALUES ('src_personal_acc1', 'personal_messenger', 'acc1', 'Lê Văn Khang', 'ACTIVE')").run();

    ConversationRepository.upsertThread({ id: 't1', account_id: 'acc1', source_id: 'src_personal_acc1', contact_name: 'Trần Thị Sáng', last_message: 'Vậy mình cảm ơn nha' }, db);
    ConversationRepository.upsertThread({ id: 't2', account_id: 'acc1', source_id: 'src_personal_acc1', contact_name: 'Thiều Minh Hoàng', last_message: 'You: Về chưa b' }, db);

    const draft = CampaignService.createDraft({
      name: 'Test Chiến Dịch v1.0.65',
      thread_ids: ['t1', 't2'],
      messages: [{ text_content: 'Tin 1' }, { text_content: 'Tin 2' }],
      created_by: 1
    }, db);

    assert.equal(draft.name, 'Test Chiến Dịch v1.0.65');
    assert.equal(draft.recipients.length, 2);
    assert.equal(draft.messages.length, 2);
    assert.equal(draft.recipients[0].delivery_channel, null);
  } finally {
    db.close();
  }
});

test('2026-12-10 v1.0.66: campaign image & video staging issues loopback local_url, detaches Puppeteer CDP lock, and confirms campaign media dispatches', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const LocalAttachmentStageTokenStore = require('../../backend/services/LocalAttachmentStageTokenStore');
  const QueueWorker = require('../../backend/services/QueueWorker');
  const MessageQueueRepository = require('../../backend/repositories/MessageQueueRepository');
  const { checksumSha256 } = require('../../backend/services/attachmentValidation');
  const { validateQueuedEnvelope } = require('../../extension/queueEnvelopeValidation');
  const { createOutboundQueueWsHandler } = require('../../backend/ws/handlers/outboundQueue.ws');

  // 1. Verify ProcessManager releases Puppeteer CDP lock after startup verification
  const pmSource = fs.readFileSync(path.resolve('desktop/backend/services/ProcessManager.js'), 'utf8');
  assert.match(pmSource, /intentionallyDetachedDebugger\s*=\s*true/);
  assert.match(pmSource, /browser\.disconnect\(\)/);

  // 2. Verify QueueWorker.buildAttachment issues valid loopback local_url for both image & video and passes envelope validation
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-v66-'));
  const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const vidBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const imgPath = path.join(tmpDir, 'sample.jpg');
  const vidPath = path.join(tmpDir, 'sample.mp4');
  fs.writeFileSync(imgPath, imgBytes);
  fs.writeFileSync(vidPath, vidBytes);

  const builtImg = QueueWorker.buildAttachment({
    attachment_id: 'att_img_1',
    attachment_path: imgPath,
    attachment_mime_type: 'image/jpeg',
    attachment_media_type: 'image',
    attachment_name: 'sample.jpg',
    attachment_byte_size: imgBytes.length,
    attachment_checksum: checksumSha256(imgBytes),
    contract_version: 2
  });
  const builtVid = QueueWorker.buildAttachment({
    attachment_id: 'att_vid_1',
    attachment_path: vidPath,
    attachment_mime_type: 'video/mp4',
    attachment_media_type: 'video',
    attachment_name: 'sample.mp4',
    attachment_byte_size: vidBytes.length,
    attachment_checksum: checksumSha256(vidBytes),
    contract_version: 2
  });

  assert.match(builtImg.local_url, /^http:\/\/127\.0\.0\.1:\d+\/api\/internal\/staged-attachment\/[a-f0-9]+$/);
  assert.match(builtVid.local_url, /^http:\/\/127\.0\.0\.1:\d+\/api\/internal\/staged-attachment\/[a-f0-9]+$/);
  const resolvedVidToken = LocalAttachmentStageTokenStore.resolveStageToken(builtVid.local_url.split('/').pop());
  assert.equal(resolvedVidToken.filePath, vidPath);
  assert.equal(resolvedVidToken.mimeType, 'video/mp4');

  for (const att of [builtImg, builtVid]) {
    assert.doesNotThrow(() => validateQueuedEnvelope({
      contract_version: 2,
      campaign_id: 'camp_1',
      campaign_attempt_id: 'att_1',
      queue_id: 'q_1',
      thread_id: '1411372724455599',
      account_id: '100066325187762',
      source_type: 'personal_messenger',
      source_id: 'personal:100066325187762',
      page_id: null,
      content: 'Caption test',
      attachment: att
    }, { expectedAccountId: '100066325187762' }));
  }

  // 3. Verify outboundQueue.ws confirms campaign image & video COMPOSER_DISPATCHED to 'sent' + delivery_channel='dom'
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (1, ?, ?, ?, 1, ?)').run('admin', 'x', 'ADMIN', 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status, owner_user_id, company_id) VALUES (?, ?, ?, ?, 1, 1)').run('acc1', 'Lê Văn Khang', '/unused', 'ACTIVE');
    db.prepare('INSERT INTO threads (id, account_id, contact_name) VALUES (?, ?, ?)').run('t_vid', 'acc1', 'Nguyễn Bảo Long');

    const dispatched = MessageQueueRepository.insertCampaignDispatch({
      thread_id: 't_vid',
      account_id: 'acc1',
      source_id: 'personal:acc1',
      source_type: 'personal_messenger',
      page_id: null,
      content: 'Video chiến dịch',
      attachment_id: 'att_vid_1',
      attachment_path: vidPath,
      attachment_mime_type: 'video/mp4',
      attachment_name: 'sample.mp4',
      attachment_media_type: 'video',
      attachment_byte_size: vidBytes.length,
      attachment_checksum: checksumSha256(vidBytes),
      campaign_id: 'camp_v66',
      campaign_recipient_id: 'rec_1',
      campaign_attempt_id: 'catt_1',
      idempotency_key: 'idem_v66_vid'
    }, db);

    MessageQueueRepository.popPending(db);

    const wsHandler = createOutboundQueueWsHandler({
      db,
      io: { emit: () => {} },
      queueWorker: { acknowledgeDispatch: () => {} },
      MessageQueueRepository,
      OutboundAttachmentRepository: {},
      OutboundAttemptRepository: {},
      OutboundDomCorrelationService: {},
      messageDeliveryHelpers: {
        deleteOutboundMessageRows: () => {},
        updateQueueStatusFromClientMessage: (cid, st) => MessageQueueRepository.updateStatus(cid.replace(/^queue_/, ''), st, null, db)
      }
    });

    await wsHandler({
      type: 'SEND_MESSAGE_RESULT',
      data: {
        thread_id: 't_vid',
        client_message_id: dispatched.clientMessageId,
        success: false,
        error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION',
        error_code: 'COMPOSER_DISPATCHED'
      }
    });

    const qRow = MessageQueueRepository.getStatus(dispatched.queueId, db);
    const mRow = db.prepare('SELECT delivery_status, delivery_channel, media_type FROM messages WHERE id = ?').get(dispatched.messageId);
    assert.equal(qRow.status, 'sent');
    assert.equal(mRow.delivery_status, 'sent');
    assert.equal(mRow.delivery_channel, 'dom');
    assert.equal(mRow.media_type, 'video');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2026-12-10 v1.0.67: 24-hour Time24Input utilities handle 00:00..23:59 without 12h AM/PM coercion and AutoReplyModal removes native type="time"', async () => {
  const fs = require('fs');
  const path = require('path');
  const { pathToFileURL } = require('url');
  const time24Mod = await import(pathToFileURL(path.resolve('desktop/frontend/utils/time24.js')).href);
  const { formatTypedTime24, finalizeTime24OnBlur, validateTime24Window } = time24Mod;

  // 1. Typing "00" keeps "00" (never turns into "12"), and 4-digit entry formats cleanly
  assert.equal(formatTypedTime24('0', ''), '0');
  assert.equal(formatTypedTime24('00', '0'), '00:');
  assert.equal(formatTypedTime24('0000', ''), '00:00');
  assert.equal(formatTypedTime24('0100', ''), '01:00');
  assert.equal(formatTypedTime24('2359', ''), '23:59');
  assert.equal(formatTypedTime24('830', ''), '08:30');
  assert.equal(formatTypedTime24('29', '2'), '23');
  assert.equal(formatTypedTime24('08:99', '08:9'), '08:59');
  // Smooth backspace across colon
  assert.equal(formatTypedTime24('08', '08:'), '08');

  // 2. Blur finalization pads hours/minutes cleanly
  assert.equal(finalizeTime24OnBlur(''), '');
  assert.equal(finalizeTime24OnBlur('0'), '00:00');
  assert.equal(finalizeTime24OnBlur('00:'), '00:00');
  assert.equal(finalizeTime24OnBlur('8'), '08:00');
  assert.equal(finalizeTime24OnBlur('23:5'), '23:05');

  // 3. Window validation supports 24/7 empty, full day 00:00 -> 23:59, overnight 22:00 -> 06:00, and rejects half-filled
  assert.deepEqual(validateTime24Window('', ''), { valid: true, active_from: null, active_to: null });
  assert.deepEqual(validateTime24Window('00:00', '23:59'), { valid: true, active_from: '00:00', active_to: '23:59' });
  assert.deepEqual(validateTime24Window('22:00', '06:00'), { valid: true, active_from: '22:00', active_to: '06:00' });
  assert.equal(validateTime24Window('08:00', '').valid, false);
  assert.equal(validateTime24Window('', '17:30').valid, false);

  // 4. AutoReplyModal no longer contains locale-dependent <input type="time">
  const modalSrc = fs.readFileSync(path.resolve('desktop/frontend/components/AutoReplyModal.jsx'), 'utf8');
  assert.doesNotMatch(modalSrc, /type=["']time["']/);
  assert.match(modalSrc, /Time24Input/);
});

test('2026-12-10 v1.0.68: eliminates duplicate personal Messenger image sends in composer tray and prevents text-caption echo from duplicating image rows in CRM', () => {
  const fs = require('fs');
  const path = require('path');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const OutboundDomCorrelationService = require('../../backend/services/OutboundDomCorrelationService');
  const { pickExcessRemovalDescriptors } = require('../../extension/composerAttachmentDedup');

  // 1. Pre-submit composer tray deduplicator:
  //    - Nested/overlapping remove icons on ONE card are not over-counted
  const singleWithNested = pickExcessRemovalDescriptors([
    { id: 'outer', cx: 412, cy: 640, label: 'Remove attachment', isContainedInAnother: false },
    { id: 'inner_svg_btn', cx: 413, cy: 640, label: 'Remove attachment', isContainedInAnother: true },
    { id: 'close_neighbor', cx: 416, cy: 641, label: 'Remove photo', isContainedInAnother: false },
  ], 1);
  assert.equal(singleWithNested.distinctCount, 1);
  assert.equal(singleWithNested.excess.length, 0);

  //    - Two genuinely distinct attachment cards when expectedCount=1 returns the 2nd card as excess
  const twoDistinctCards = pickExcessRemovalDescriptors([
    { id: 'card_1', cx: 412, cy: 640, label: 'Remove attachment', isContainedInAnother: false },
    { id: 'card_2', cx: 496, cy: 640, label: 'Gỡ file đính kèm', isContainedInAnother: false },
  ], 1);
  assert.equal(twoDistinctCards.distinctCount, 2);
  assert.deepEqual(twoDistinctCards.excess.map((x) => x.id), ['card_2']);

  // 2. background.js source checks: no synthetic re-dispatch of 'change' on setFileInputFiles, and pre-submit dedupe wired
  const bgSrc = fs.readFileSync(path.resolve('desktop/extension/background.js'), 'utf8');
  assert.doesNotMatch(bgSrc, /dispatchedSyntheticChange/);
  assert.match(bgSrc, /await dedupeExcessStagedAttachments\(tab\.id,/);
  assert.match(bgSrc, /await clearComposerStagedAttachmentsOnly\(tabId\)/);

  // 3. Exact 08:20:30 reproduction: [1 Image + Caption "fdfdfdfdf"]
  //    Text caption echo arriving BEFORE image echo must NOT hijack the pending image row!
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (1, ?, ?, ?, 1, ?)').run('admin', 'x', 'ADMIN', 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status, owner_user_id, company_id) VALUES (?, ?, ?, ?, 1, 1)').run('acc1', 'Lê Văn Khang', '/unused', 'ACTIVE');
    db.prepare('INSERT INTO threads (id, account_id, contact_name) VALUES (?, ?, ?)').run('1411372724455599', 'acc1', 'Nguyễn Bảo Long');

    const nowMs = Date.now();
    const sfTextMid = `100034206860298@msgr.${((BigInt(nowMs + 1000) << 22n) | 111n).toString()}`;
    const sfImgMid = `100034206860298@msgr.${((BigInt(nowMs + 2500) << 22n) | 222n).toString()}`;
    const checksum = 'b'.repeat(64);
    db.prepare(`
      INSERT INTO outbound_attachments (id, thread_id, created_by, original_name, safe_name, media_type, mime_type, byte_size, storage_path, checksum_sha256, status)
      VALUES ('att_img_v68', '1411372724455599', 1, 'photo.jpg', 'photo.jpg', 'image', 'image/jpeg', 12345, '/tmp/photo.jpg', ?, 'sending')
    `).run(checksum);

    const ins = db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, client_message_id, sender_id, content, media_type, media_url, attachment_id, is_outgoing, sender_role, delivery_status, timestamp_ms, created_at)
      VALUES ('1411372724455599', 'pending_client_v68', 'client_v68', 'acc1', 'fdfdfdfdf', 'image', '/api/outbound-attachments/att_img_v68/content', 'att_img_v68', 1, 'operator', 'pending', ?, ?)
    `).run(nowMs, new Date(nowMs).toISOString());
    const pendingRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(ins.lastInsertRowid);

    // Step A: Facebook emits text caption echo first — confirmPendingOutbound MUST reject it!
    const textHijacked = OutboundDomCorrelationService.confirmPendingOutbound(db, null, pendingRow, {
      fbMessageId: sfTextMid,
      tsMs: nowMs + 1000,
      tsSource: 'dom_observer',
      rawMessage: {
        thread_id: '1411372724455599',
        fb_message_id: sfTextMid,
        content: 'fdfdfdfdf',
        media_type: 'text',
        media_url: null,
        is_outgoing: 1
      }
    });
    assert.equal(textHijacked, false);

    // Step B: Real image echo arrives 2s later — matches & confirms the pending image row!
    const matchedMedia = OutboundDomCorrelationService.matchPendingImageOutbound(
      db,
      '1411372724455599',
      'image',
      nowMs + 2500,
      sfImgMid
    );
    assert.ok(matchedMedia);
    assert.equal(Number(matchedMedia.id), Number(pendingRow.id));

    const mediaConfirmed = OutboundDomCorrelationService.confirmPendingOutbound(db, null, matchedMedia, {
      fbMessageId: sfImgMid,
      tsMs: nowMs + 2500,
      tsSource: 'dom_observer',
      rawMessage: {
        thread_id: '1411372724455599',
        fb_message_id: sfImgMid,
        content: '',
        media_type: 'image',
        media_url: '/data/media/1411372724455599/e2ee_v68.jpg',
        is_outgoing: 1
      }
    });
    assert.equal(mediaConfirmed, true);

    // Step C: History sync scanning both Facebook bubbles produces ZERO duplicate image or duplicate caption rows!
    ConversationRepository.saveMessagesTransaction('1411372724455599', [
      {
        fb_message_id: sfTextMid,
        content: 'fdfdfdfdf',
        media_type: 'text',
        is_outgoing: 1,
        timestamp_ms: nowMs + 1000,
        timestamp_source: 'facebook_payload'
      },
      {
        fb_message_id: sfImgMid,
        content: '',
        media_type: 'image',
        media_url: '/data/media/1411372724455599/e2ee_v68.jpg',
        local_media_path: '/data/media/1411372724455599/e2ee_v68.jpg',
        is_outgoing: 1,
        timestamp_ms: nowMs + 2500,
        timestamp_source: 'facebook_payload'
      }
    ], db);

    const allRows = db.prepare('SELECT id, fb_message_id, content, media_type, delivery_status FROM messages WHERE thread_id = ?').all('1411372724455599');
    assert.equal(allRows.length, 1);
    assert.equal(allRows[0].fb_message_id, sfImgMid);
    assert.equal(allRows[0].media_type, 'image');
    assert.equal(allRows[0].content, 'fdfdfdfdf');
    assert.equal(allRows[0].delivery_status, 'sent');
  } finally {
    db.close();
  }
});

test('2026-12-10 v1.0.69: dragging image + caption ("sdbvfbv") never triggers COMPOSER_CONTENT_MISMATCH deletion and renders both image and caption in CRM', async () => {
  const fs = require('fs');
  const path = require('path');

  // 1. Verify COMPOSER_CONTENT_MISMATCH in newMessageReceived.ws.js excludes attachments and requires pendingContent !== domContent
  const wsSource = fs.readFileSync(
    path.resolve(__dirname, '../../backend/ws/handlers/personal/newMessageReceived.ws.js'),
    'utf8'
  );
  const mismatchStart = wsSource.indexOf('COMPOSER_CONTENT_MISMATCH');
  assert.ok(mismatchStart > 0);
  const mismatchWindow = wsSource.slice(Math.max(0, mismatchStart - 1600), mismatchStart + 250);
  assert.match(mismatchWindow, /attachment_id IS NULL/);
  assert.match(mismatchWindow, /media_type IS NULL OR media_type = 'text'/);
  assert.match(mismatchWindow, /pendingContent !== domContent/);

  // 2. Verify MessageBubble.jsx renders outgoing captions alongside media while still filtering system placeholders
  const bubbleSource = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/components/MessageBubble.jsx'),
    'utf8'
  );
  assert.match(bubbleSource, /const visibleContent = \(hasMedia && isMediaPlaceholderText\) \? '' : content;/);
  assert.doesNotMatch(bubbleSource, /hasMedia && \(isOutgoing \|\| isMediaPlaceholderText\)/);

  // 3. Verify frontend dedup/state helpers preserve caption content when merging empty-content media confirmation echoes
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const collapsed = collapseMessengerMediaCompanions([
    {
      client_message_id: 'client_sdbvfbv',
      attachment_id: 'att_sdbvfbv',
      media_type: 'image',
      media_url: '/api/outbound-attachments/att_sdbvfbv/content?expires=9999999999999&token=abc',
      content: 'sdbvfbv',
      is_outgoing: true,
      status: 'sending',
      delivery_status: 'pending'
    },
    {
      id: 901,
      fb_message_id: '100034206860298@msgr.7536710000000000001',
      client_message_id: 'client_sdbvfbv',
      attachment_id: 'att_sdbvfbv',
      media_type: 'image',
      media_url: '/api/outbound-attachments/att_sdbvfbv/content?expires=9999999999999&token=abc',
      content: '',
      is_outgoing: true,
      status: 'sent',
      delivery_status: 'sent'
    }
  ]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].content, 'sdbvfbv');
  assert.equal(collapsed[0].attachment_id, 'att_sdbvfbv');
  assert.ok(collapsed[0].media_url.includes('att_sdbvfbv'));
});

test('2026-12-10 v1.0.70: sidebar renders VIP badge from thread.tags and email auto-capture saves fill-only + backfills on getContact', async () => {
  const fs = require('fs');
  const path = require('path');
  const Database = require('better-sqlite3');
  const { extractLeadInfo, captureContactEmailIfEmpty } = require('../../backend/utils/leadExtractor');
  const { createCrmResourcesController } = require('../../backend/controllers/crmResources.controller');

  // 1. Verify ConversationItem VIP badge & CONTACT_UPDATED tags/email sync
  const itemSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/components/ConversationItem.jsx'),
    'utf8'
  );
  assert.match(itemSrc, /const isVip = hasTag\(parseTags\(thread\.tags\), 'VIP'\);/);
  assert.match(itemSrc, /Khách hàng VIP/);

  const socketSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/hooks/useCrmSocketEvents.js'),
    'utf8'
  );
  assert.match(socketSrc, /\.\.\.\(tags !== undefined \? \{ tags \} : \{\}\)/);
  assert.match(socketSrc, /hasEmailPatch \? \{ email: String\(email\)\.trim\(\) \} : \{\}/);

  // 2. Verify extractLeadInfo filters asset false positives and captureContactEmailIfEmpty is fill-only
  assert.deepEqual(extractLeadInfo('Ảnh retina icon@2x.png không phải email').emails, []);
  assert.deepEqual(extractLeadInfo('Gửi vào mail Long.Nguyen99@Gmail.com giúp em').emails, ['Long.Nguyen99@Gmail.com']);

  const { getTestDatabase } = require('../helpers/testDatabase');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (1, ?, ?, ?, 1, ?)').run('admin', 'x', 'ADMIN', 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status, owner_user_id, company_id) VALUES (?, ?, ?, ?, 1, 1)').run('acc1', 'Lê Văn Khang', '/unused', 'ACTIVE');
    db.prepare('INSERT INTO threads (id, account_id, contact_name) VALUES (?, ?, ?)').run('t_vip_email', 'acc1', 'Nguyễn Bảo Long');

    // First email auto-fills contacts.email normalized to lowercase
    const first = captureContactEmailIfEmpty(db, {
      threadId: 't_vip_email',
      contactName: 'Nguyễn Bảo Long',
      content: 'Email của mình là BaoLong.VIP@Gmail.com nha'
    });
    assert.equal(first.changed, true);
    assert.equal(first.savedEmail, 'baolong.vip@gmail.com');

    // Second email does NOT overwrite existing email (fill-only rule matching phone capture)
    const second = captureContactEmailIfEmpty(db, {
      threadId: 't_vip_email',
      contactName: 'Nguyễn Bảo Long',
      content: 'Mail phụ là other_mail@yahoo.com'
    });
    assert.equal(second.changed, false);
    assert.equal(second.savedEmail, 'baolong.vip@gmail.com');
    const savedRow = db.prepare('SELECT email, lead_captured FROM contacts WHERE thread_id = ?').get('t_vip_email');
    assert.equal(savedRow.email, 'baolong.vip@gmail.com');
    assert.equal(Number(savedRow.lead_captured), 1);

    // 3. Verify getContact instant <1ms email backfill from historical incoming messages
    db.prepare('INSERT INTO threads (id, account_id, contact_name) VALUES (?, ?, ?)').run('t_backfill_email', 'acc1', 'Đoàn Tuyền');
    db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, sender_id, content, is_outgoing, timestamp_ms)
      VALUES ('t_backfill_email', 'mid.$hist_email_1', 'cust_dt', 'thế add nick này đi doantuyen200701@gmail.com', 0, ?)
    `).run(Date.now());

    const emittedEvents = [];
    const ctrl = createCrmResourcesController({
      db,
      io: { emit: (ev, payload) => emittedEvents.push({ ev, payload }) },
      enterpriseAccess: { canAccessThread: () => true },
      assignmentManager: {},
      processManager: {},
      searchService: {},
      exportService: {},
      autoReplyEngine: {},
      aiMediator: {},
      serveAvatar: () => {}
    });
    let jsonResult = null;
    ctrl.getContact(
      { user: { id: 1, role: 'ADMIN' }, params: { thread_id: 't_backfill_email' } },
      { status: () => ({ json: (d) => { jsonResult = d; } }), json: (d) => { jsonResult = d; } }
    );
    assert.ok(jsonResult);
    assert.equal(jsonResult.email, 'doantuyen200701@gmail.com');
    assert.ok(emittedEvents.some((e) => e.ev === 'CONTACT_UPDATED' && e.payload.email === 'doantuyen200701@gmail.com'));
  } finally {
    db.close();
  }
});

test('2026-12-10 v1.0.71: Page send [Image + Text] dispatches both attachment and caption via Graph API, deduplicates caption webhook echo, and supports 24h DOM fallback', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const { runMigrations } = require('../../backend/database/migrations');
  const { createMessageDeliveryHelpers } = require('../../backend/runtime/messageDeliveryHelpers');
  const { insertGraphMessage } = require('../../backend/services/pageApi/pageLeadAndMessageIngest');

  const db = getTestDatabase(':memory:');
  if (typeof runMigrations === 'function') runMigrations(db);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-page-att-v71-'));
  const imgPath = path.join(tmpDir, 'banner.jpg');
  const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  fs.writeFileSync(imgPath, imgBytes);

  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (1, ?, ?, ?)').run('admin_v71', 'x', 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status) VALUES (?, ?, ?, ?)').run('acc_admin', 'Lê Văn Khang', '/unused', 'ACTIVE');
    db.prepare(`
      INSERT INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, status)
      VALUES ('src_page_999', 'page_messenger', 'acc_admin', '999888777', 'Fanpage EasyChat', 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT INTO threads (id, external_thread_id, account_id, source_id, contact_name)
      VALUES ('page:999888777:555111', '555111', 'acc_admin', 'src_page_999', 'Trần Thị Sáng')
    `).run();

    const checksum = 'c'.repeat(64);
    db.prepare(`
      INSERT INTO outbound_attachments (id, thread_id, created_by, original_name, safe_name, media_type, mime_type, byte_size, storage_path, checksum_sha256, status)
      VALUES ('att_page_1', 'page:999888777:555111', 1, 'banner.jpg', 'banner.jpg', 'image', 'image/jpeg', ?, ?, ?, 'staged')
    `).run(imgBytes.length, imgPath, checksum);
    db.prepare(`
      INSERT INTO outbound_attachments (id, thread_id, created_by, original_name, safe_name, media_type, mime_type, byte_size, storage_path, checksum_sha256, status)
      VALUES ('att_page_2', 'page:999888777:555111', 1, 'banner.jpg', 'banner.jpg', 'image', 'image/jpeg', ?, ?, ?, 'staged')
    `).run(imgBytes.length, imgPath, checksum);

    const graphCalls = [];
    let replyWindowMode = 'within';
    const wsSentPayloads = [];
    const extensionConnections = new Map([
      ['acc_admin', { readyState: 1, send: (raw) => wsSentPayloads.push(JSON.parse(raw)) }]
    ]);

    const helpers = createMessageDeliveryHelpers({
      db,
      io: { emit: () => {} },
      mediaDownloader: {},
      pageApiService: {
        classifyReplyWindow: () => ({ status: replyWindowMode }),
        sendPageAttachment: async (sourceId, psid, att) => {
          graphCalls.push({ kind: 'attachment', sourceId, psid, attId: att.id });
          return { success: true, messageId: 'm_page_att_1' };
        },
        sendPageMessage: async (sourceId, psid, text) => {
          graphCalls.push({ kind: 'text', sourceId, psid, text });
          return { success: true, messageId: 'm_page_txt_2' };
        },
        refreshMessageMediaUrl: async () => null
      },
      state: { extensionConnections }
    });

    // 1. Within 24h window: sends attachment FIRST, then sends caption text SECOND!
    await helpers.sendPageThreadViaGraphAttachment(
      'page:999888777:555111',
      'Gửi chị bảng giá ưu đãi nhé!',
      'client_page_v71_1',
      'att_page_1',
      null
    );
    assert.equal(graphCalls.length, 2);
    assert.deepEqual(graphCalls[0], { kind: 'attachment', sourceId: 'src_page_999', psid: '555111', attId: 'att_page_1' });
    assert.deepEqual(graphCalls[1], { kind: 'text', sourceId: 'src_page_999', psid: '555111', text: 'Gửi chị bảng giá ưu đãi nhé!' });

    // 2. When Page poller/webhook ingests both Graph API messages back, ZERO duplicate caption rows are created!
    const sourceObj = { id: 'src_page_999', external_id: '999888777', owner_account_id: 'acc_admin' };
    const nowIso = new Date().toISOString();
    insertGraphMessage('page:999888777:555111', sourceObj, {
      id: 'm_page_att_1',
      from: { id: '999888777' },
      created_time: nowIso,
      attachments: { data: [{ mime_type: 'image/jpeg', image_data: { url: 'https://scontent.xx.fbcdn.net/v/banner.jpg' } }] }
    }, db);
    const dupInsert = insertGraphMessage('page:999888777:555111', sourceObj, {
      id: 'm_page_txt_2',
      from: { id: '999888777' },
      message: 'Gửi chị bảng giá ưu đãi nhé!',
      created_time: nowIso
    }, db);
    assert.equal(dupInsert, null);

    const storedRows = db.prepare('SELECT id, fb_message_id, content, media_type, attachment_id, delivery_status FROM messages WHERE thread_id = ?').all('page:999888777:555111');
    assert.equal(storedRows.length, 1);
    assert.equal(storedRows[0].fb_message_id, 'm_page_att_1');
    assert.equal(storedRows[0].content, 'Gửi chị bảng giá ưu đãi nhé!');
    assert.equal(storedRows[0].attachment_id, 'att_page_1');
    assert.equal(storedRows[0].delivery_status, 'sent');

    // 3. Outside 24h window: automatically falls back to Business Suite DOM with both attachment + content!
    replyWindowMode = 'outside';
    await helpers.sendPageThreadViaGraphAttachment(
      'page:999888777:555111',
      'Tin ngoài 24h kèm ảnh',
      'client_page_v71_2',
      'att_page_2',
      null
    );
    assert.equal(wsSentPayloads.length, 1);
    assert.equal(wsSentPayloads[0].type, 'SEND_QUEUED_MESSAGE');
    assert.equal(wsSentPayloads[0].data.contract_version, 2);
    assert.equal(wsSentPayloads[0].data.content, 'Tin ngoài 24h kèm ảnh');
    assert.equal(wsSentPayloads[0].data.attachment.id, 'att_page_2');
    assert.ok(wsSentPayloads[0].data.attachment.local_url.includes('/api/internal/staged-attachment/'));
  } finally {
    db.close();
  }
});

test('2026-12-11 v1.0.72: rapid message bursts serialize strictly FIFO without composer/CDP collision, and orphan/foreign Pages are isolated', async () => {
  const fs = require('fs');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const { createMessageDeliveryHelpers } = require('../../backend/runtime/messageDeliveryHelpers');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const MessageQueueRepository = require('../../backend/repositories/MessageQueueRepository');
  const OutboundDomCorrelationService = require('../../backend/services/OutboundDomCorrelationService');
  const AccountService = require('../../backend/services/AccountService');
  const { AssignmentManager } = require('../../backend/services/AssignmentManager');
  const { handleWebhookBody } = require('../../backend/services/pageApi/pageWebhookAndPoller');

  // 1. Extension background.js must serialize direct SEND_MESSAGE on runPersonalSendSerialized and tab debugger on runTabDebuggerSerialized
  const bgSource = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const sendCaseIdx = bgSource.indexOf("case 'SEND_MESSAGE':");
  const sendQueuedIdx = bgSource.indexOf("case 'SEND_QUEUED_MESSAGE':");
  assert.ok(sendCaseIdx > 0 && sendQueuedIdx > sendCaseIdx);
  const sendCaseBlock = bgSource.slice(sendCaseIdx, sendQueuedIdx);
  assert.match(sendCaseBlock, /runPersonalSendSerialized\(sendLaneKey,\s*\(\)\s*=>\s*handleSendMessage\(/);
  assert.match(bgSource, /function runTabDebuggerSerialized\(tabId,\s*operation\)/);

  const db = getTestDatabase();
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (?, ?, ?, ?, ?, ?)')
      .run(1, 'admin_v72', 'hash', 'ADMIN', 1, 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status) VALUES (?, ?, ?, ?)')
      .run('100066325187762', 'Lê Văn Khang', 'data/profiles/100066325187762', 'ACTIVE');
    db.prepare(`
      INSERT INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, status)
      VALUES ('src_personal_100066325187762', 'personal_messenger', NULL, '100066325187762', 'Lê Văn Khang', 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT INTO threads (id, external_thread_id, account_id, source_id, contact_name, inbox_folder)
      VALUES ('1411372724455599', '1411372724455599', '100066325187762', 'src_personal_100066325187762', 'Nguyễn Bảo Long', 'INBOX')
    `).run();

    // 2. Rapid burst of 6 messages ("alo", "sa", "sả", "s", "a", "alo") preserves strict sequence_order & FIFO WS dispatch even across socket reconnect
    const extensionConnections = new Map();
    const wsFrames = [];
    setTimeout(() => {
      extensionConnections.set('100066325187762', {
        readyState: 1,
        send(raw) { wsFrames.push(JSON.parse(raw)); }
      });
    }, 30);

    const helpers = createMessageDeliveryHelpers({
      db,
      io: { emit() {} },
      state: { extensionConnections },
      ConversationRepository,
      MessageQueueRepository,
      CampaignEligibilityService: {},
      CampaignService: {},
      CampaignRepository: {},
      CommentLeadsService: {},
      InboxSourceService: {},
      pageApiService: {},
      isInvalidContactName: () => false,
      cleanContactName: (n) => n,
    });

    const burstTexts = ['alo', 'sa', 'sả', 's', 'a', 'alo'];
    await Promise.all(
      burstTexts.map((txt, idx) => helpers.sendViaExtension('1411372724455599', txt, `client_burst_${idx + 1}`))
    );

    assert.equal(wsFrames.length, 6);
    assert.deepEqual(wsFrames.map((f) => f.data.content), burstTexts);
    assert.deepEqual(wsFrames.map((f) => f.data.client_message_id), burstTexts.map((_, i) => `client_burst_${i + 1}`));

    const dbBurstRows = db.prepare('SELECT id, client_message_id, fb_message_id, content, sequence_order FROM messages WHERE thread_id = ? ORDER BY sequence_order ASC').all('1411372724455599');
    assert.deepEqual(dbBurstRows.map((r) => r.content), burstTexts);

    // 3. Duplicate rapid texts ("alo" #1 and "alo" #6) upgrade temporary IDs in strict FIFO order without overwriting #1
    const liveSf1 = String((BigInt(Date.now()) << 22n) + 1n);
    const liveSf6 = String((BigInt(Date.now()) << 22n) + 6n);
    const upg1 = OutboundDomCorrelationService.findTemporaryIdUpgrade(db, '1411372724455599', {
      fb_message_id: liveSf1,
      content: 'alo',
      timestamp_ms: Date.now()
    }, false);
    assert.equal(upg1?.client_message_id, 'client_burst_1');
    db.prepare('UPDATE messages SET fb_message_id = ?, delivery_status = ? WHERE id = ?').run(liveSf1, 'sent', upg1.id);

    const upg2 = OutboundDomCorrelationService.findTemporaryIdUpgrade(db, '1411372724455599', {
      fb_message_id: liveSf6,
      content: 'alo',
      timestamp_ms: Date.now()
    }, false);
    assert.equal(upg2?.client_message_id, 'client_burst_6');

    // 4. Foreign Page webhook from Cloud Bridge is never auto-created or attached to active FB account
    handleWebhookBody({
      object: 'page',
      entry: [{
        id: '888777666555',
        messaging: [{ sender: { id: 'psid_stranger' }, recipient: { id: '888777666555' }, timestamp: Date.now(), message: { mid: 'm_stranger_1', text: 'Xin chào shop lạ' } }]
      }]
    }, null, db);
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM inbox_sources WHERE external_id = '888777666555'").get().cnt, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE id LIKE '%psid_stranger%'").get().cnt, 0);

    // 5. Orphaned Page threads (owner_account_id = NULL, account_id = NULL) are hidden by AssignmentManager and purged by purgeOrphanedAccountData
    db.prepare(`
      INSERT INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, status)
      VALUES ('src_page_orphan', 'page_messenger', NULL, '777000111', 'Orphan Old Page', 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT INTO threads (id, account_id, source_id, contact_name, inbox_folder)
      VALUES ('thread_orphan_page', NULL, 'src_page_orphan', 'Old Customer', 'INBOX')
    `).run();

    const am = new AssignmentManager(db);
    const visibleBeforePurge = am.getThreadsByFilter(1, 'ADMIN', 'ALL', 'all', 1, 'ADMIN', 'admin_v72');
    assert.equal(visibleBeforePurge.some((t) => t.id === 'thread_orphan_page'), false);
    assert.equal(visibleBeforePurge.some((t) => t.id === '1411372724455599'), true);

    const purged = AccountService.purgeOrphanedAccountData(db);
    assert.equal(purged.orphanSources, 1);
    assert.equal(purged.orphanThreads, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE id = '1411372724455599'").get().cnt, 1);
  } finally {
    db.close();
  }
});

test('2026-12-11 v1.0.74: inflated last_activity on old threads does not outrank newer real messages', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const { AssignmentManager } = require('../../backend/services/AssignmentManager');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');

  const db = getTestDatabase();
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role, company_id, company_role) VALUES (?, ?, ?, ?, ?, ?)')
      .run(1, 'admin_v74', 'hash', 'ADMIN', 1, 'ADMIN');
    db.prepare('INSERT INTO accounts (id, name, profile_dir, status) VALUES (?, ?, ?, ?)')
      .run('acc_v74', 'Account Test', 'data/profiles/acc_v74', 'ACTIVE');

    const oldTs = Date.now() - 25 * 24 * 60 * 60 * 1000;
    const recentTs = Date.now() - 10 * 60 * 60 * 1000;
    const inflatedNow = new Date().toISOString().slice(0, 19).replace('T', ' ');

    db.prepare(`
      INSERT INTO threads (id, external_thread_id, account_id, contact_name, last_message, last_activity, is_unread, inbox_folder)
      VALUES ('t_old_inflated', 't_old_inflated', 'acc_v74', 'Công', 'K', ?, 0, 'INBOX'),
             ('t_recent_real', 't_recent_real', 'acc_v74', '000. ORDER TIỀN QC', '[Ảnh]', ?, 0, 'INBOX')
    `).run(inflatedNow, new Date(recentTs).toISOString().slice(0, 19).replace('T', ' '));

    db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, sender_id, content, is_outgoing, timestamp_ms, sequence_order)
      VALUES ('t_old_inflated', 'm_old_1', 'cust1', 'K', 0, ?, 1),
             ('t_recent_real', 'm_recent_1', 'cust2', '[Ảnh]', 0, ?, 1)
    `).run(oldTs, recentTs);

    const am = new AssignmentManager(db);
    const list = am.getThreadsByFilter(1, 'ADMIN', 'ALL', 'all', 1, 'ADMIN', 'admin_v74');
    assert.equal(list[0].id, 't_recent_real');
    assert.equal(list[1].id, 't_old_inflated');

    const rows = [
      { id: 't_old_inflated', last_activity: inflatedNow },
      { id: 't_recent_real', last_activity: new Date(recentTs).toISOString().slice(0, 19).replace('T', ' ') },
    ];
    ConversationRepository.attachRealActivity(rows, db);
    assert.ok(rows[0].last_msg_ts < rows[1].last_msg_ts);
  } finally {
    db.close();
  }
});

test('2026-12-11 v1.0.75: closes extra about:blank tabs and reuses blank tabs when opening Messenger', () => {
  const fs = require('fs');
  const bgSource = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const pmSource = fs.readFileSync('desktop/backend/services/ProcessManager.js', 'utf8');
  assert.match(bgSource, /async function closeBlankTabsIfRealTabExists\(\)/);
  assert.match(bgSource, /async function openOrReuseBlankMessengerTab\(/);
  assert.match(bgSource, /closeBlankTabsIfRealTabExists\(\)\.catch/);
  assert.match(pmSource, /if \(!u \|\| u === 'about:blank'\)[\s\S]{0,80}extraPage\.close/);
});

test('2026-12-11 v1.0.76: filters "Có một file đính kèm nội dung phong phú" and extracts shared card links in content.js', () => {
  const fs = require('fs');
  const backendFilter = require('../../backend/utils/textFilter');
  assert.equal(backendFilter.isSystemOrMetadataText('Có một file đính kèm nội dung phong phú'), true);
  assert.equal(backendFilter.cleanMessageText('Có một file đính kèm nội dung phong phú'), '');

  const extFilterSrc = fs.readFileSync('desktop/extension/textFilter.js', 'utf8');
  assert.match(extFilterSrc, /file\|tệp\|tập\\s\+tin\)\\s\+đính\\s\+kèm\\s\+nội\\s\+dung\\s\+phong\\s\+phú/);

  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  assert.match(contentSrc, /extractSharedCardLink/);
});

test('2026-12-11 v1.0.78: E2EE @msgr outgoing IDs are durable in content.js and MediaViewer lightbox renders via createPortal', () => {
  const fs = require('fs');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  assert.match(contentSrc, /hasDurableMidId\s*=\s*\/\^\(\?:mid\\.\|\\d\+@\(\?:msgr\|g\\.us\)\\.\\d\+\)\/\.test/);

  const mediaViewerSrc = fs.readFileSync('desktop/frontend/components/MediaViewer.jsx', 'utf8');
  assert.match(mediaViewerSrc, /createPortal\(/);
  assert.match(mediaViewerSrc, /document\.body/);
  assert.match(mediaViewerSrc, /z-\[9999\]/);
});

test('2026-12-12 v1.0.80: personal Messenger sync budgets, rows_settling recovery, and ondemand_older lazy-load', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /ROUND_BUDGET\s*=\s*\{\s*incremental:\s*1,\s*ondemand_initial:\s*1,\s*ondemand_older:\s*3,\s*initial:\s*12,\s*deep_backfill:\s*20,\s*bulk_full:\s*12\s*\}/);
  assert.match(bgSrc, /if \(lastReason === 'rows_settling'\)/);
  assert.match(bgSrc, /if \(loadOnePagePastBoundary && loadResult\.moved\)/);

  const wsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  assert.match(wsSrc, /TRANSIENT_REASONS\s*=\s*new Set\(\[[^\]]*'rows_settling'/);
});

test('2026-12-12 v1.0.82: new/relogged accounts auto-scroll Inbox and Message Requests with streaming batches', () => {
  const fs = require('fs');
  const sessionSrc = fs.readFileSync('desktop/backend/ws/handlers/accountSession.ws.js', 'utf8');
  assert.match(sessionSrc, /!isSameConnection && !AccountService\.hasCompletedInitialPersonalSync\(account_id, db\)[\s\S]{0,160}scheduleNewAccountBootstrapSync\(account_id\)/);

  const schedulerSrc = fs.readFileSync('desktop/backend/services/InboxSyncScheduler.js', 'utf8');
  assert.match(schedulerSrc, /effectiveTimeoutMs\s*=\s*state\.activeScanMode === 'full'\s*\?\s*Math\.max\(this\.sidebarTimeoutMs,\s*1805000\)/);

  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /shouldStreamBatch\s*=\s*\(!isRealtimeInboxScan && \(\(target\.inboxFolder \|\| 'INBOX'\) === 'INBOX' \|\| Boolean\(target\.requestSection\)\)\)/);
  assert.match(bgSrc, /maxDiscoveryRounds\s*=\s*isRealtimeScan \? 1 : \(target\.requestSection \? \(isRealtimeRequestScan \? 8 : 120\) : 1000\)/);
});

test('2026-12-12 v1.0.83: closes temporary requests/discovery/history tabs, allows personal initial_sweep, and requires scopedRequestIds for requests', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /scopedRequestIds\.has\(String\(thread\?\.thread_id \|\| ''\)\)\s*&&\s*isExplicitRequestUrl\(thread\?\.thread_url\)/);
  assert.match(bgSrc, /FbCrmMessengerTabRoles\.roleKey\(account_id,\s*'requests'\)/);
  assert.match(bgSrc, /const pageOnlyReasons = new Set\(\);/);
  assert.match(bgSrc, /closeLeftoverTransientTabs\(\)\.catch/);
});

test('2026-12-12 v1.0.84: full conversation sync runs 10m budget (250 rounds / 2000 threads) and distinguishes completed vs paused', () => {
  const fs = require('fs');
  const schedulerSrc = fs.readFileSync('desktop/backend/services/InboxSyncScheduler.js', 'utf8');
  assert.match(schedulerSrc, /1805000/);
  assert.match(schedulerSrc, /1800000/);

  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /1000/);
  assert.match(bgSrc, /discovered\.size\s*<\s*5000/);

  const sidebarSrc = fs.readFileSync('desktop/frontend/components/ConversationSidebar.jsx', 'utf8');
  assert.match(sidebarSrc, /Đã đồng bộ hết toàn bộ hội thoại/);
  assert.match(sidebarSrc, /Tạm dừng đồng bộ/);
});

test('2026-12-12 v1.0.85: completes sync after 60s stuck without countdown timer and scrolls Message Requests container', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /STUCK_DONE_MS\s*=\s*60000/);
  assert.match(bgSrc, /isRealtimeScan && roundsWithoutNew >= 8/);
  assert.match(bgSrc, /isRealtimeScan && moveState\.atEnd && roundsWithoutNew >= 3/);
  assert.match(bgSrc, /Tin nhắn chờ/);
  assert.match(bgSrc, /Message requests/);

  const sidebarSrc = fs.readFileSync('desktop/frontend/components/ConversationSidebar.jsx', 'utf8');
  assert.doesNotMatch(sidebarSrc, /\{sidebarSyncSecondsRemaining\}s/);
});

test('2026-12-12 v1.0.87: redirects login.php tabs to Messenger immediately once c_user+xs cookies are injected', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /async function redirectLoginTabsToMessages\(/);
  assert.match(bgSrc, /redirectLoginTabsToMessages\(pending_key\)\.catch/);
});

test('2026-12-12 v1.0.88: avoids redundant reload when already on target thread, raises campaign composer wait to 25s, and separates composer timeout from THREAD_ROUTE_MISMATCH', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /prepareCampaignRecipientComposer\(tabId, targetThreadId, timeoutMs = 25000\)/);
  assert.match(bgSrc, /strict_recipient_identity \? 25000 : 10000/);
  assert.match(bgSrc, /const alreadyOnTarget = validTargetIds\.includes\(String\(currentFromPage\)\)/);
  assert.match(bgSrc, /const errorCode = !routeMatched \? 'THREAD_ROUTE_MISMATCH' : 'CAMPAIGN_RECIPIENT_COMPOSER_NOT_READY'/);
});

test('2026-12-12 v1.0.90: group member scanner matches textContent headers, fallback list containers, and thread-matching tab', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /function findGroupMemberScanTab\(expectedThreadId = null\)/);
  assert.match(bgSrc, /MEMBER_HEADER_RE\.test\(text\)/);
  assert.match(bgSrc, /div\[role="listitem"\], \[role="listitem"\], \[role="row"\]/);
});

test('2026-12-12 v1.0.91: captures 52px+ sticker/GIF images and CSS background-image stickers while skipping bare "Sender:" previews', () => {
  const fs = require('fs');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  assert.match(contentSrc, /width >= 52 && height >= 52/);
  assert.match(contentSrc, /\[role="img"\]\[style\*="background-image"\], div\[style\*="background-image"\]/);

  const syncWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  assert.match(syncWsSrc, /\/\^\[\^:\\n\]\{1,80\}:\\s\*\$\/\.test\(previewContent\)/);
});

test('2026-12-12 v1.0.97: attaches CDP browser from DevToolsActivePort on direct fallback and skips login.php pre-navigation during cookie import', () => {
  const fs = require('fs');
  const pmSrc = fs.readFileSync('desktop/backend/services/ProcessManager.js', 'utf8');
  assert.match(pmSrc, /async connectBrowserFromProfilePortFile\(/);
  assert.match(pmSrc, /browser:\s*attachedDirectBrowser/);
  assert.match(pmSrc, /findCrmExtensionWorker\(browser,\s*4000\)/);

  const importSrc = fs.readFileSync('desktop/backend/services/SessionBundleImportService.js', 'utf8');
  assert.match(importSrc, /initialUrl:\s*'about:blank'/);
});

test('2026-12-12 v1.0.98: filters non-friend Facebook banner, preserves CRM unread when Messenger is clicked, and extends operator read guard', () => {
  require('../../extension/textFilter.js');
  const f = globalThis.FbCrmTextFilter;
  assert.equal(f.isSystemOrMetadataText('Các bạn không phải là bạn bè trên Facebook'), true);
  assert.equal(f.isSystemOrMetadataText("You're not friends on Facebook"), true);

  const fs = require('fs');
  const syncWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  assert.doesNotMatch(syncWsSrc, /if\s*\(userReadOnFb\)\s*\{\s*syncUnread\s*=\s*0;/);
  assert.match(syncWsSrc, /else if \(Number\(previousThread\.is_unread\) === 1\) syncUnread = 1;/);

  const newMsgWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/newMessageReceived.ws.js', 'utf8');
  assert.match(newMsgWsSrc, /SELECT last_read_ts FROM threads WHERE id = /);
  assert.match(newMsgWsSrc, /incomingAt <= operatorReadAt/);
});

test('2026-12-12 v1.0.99: NEW_MESSAGE updates unread_manual=1 for fresh incoming messages so THREADS_SYNCED does not clear unread 1s later', () => {
  const fs = require('fs');
  const sockSrc = fs.readFileSync('desktop/frontend/hooks/useCrmSocketEvents.js', 'utf8');
  assert.match(sockSrc, /isFreshIncoming && isNewestMsg \? 1 : updated\[idx\]\.unread_manual/);
  assert.match(sockSrc, /Number\(synced\.unread_manual\) !== 1 && Number\(updatedThreads\[idx\]\.unread_manual\) === -1/);
});

test('2026-12-12 v1.0.100: extractRowSenderAvatar skips emoji.php/rsrc.php assets, bubble [dir="auto"] imgs, and emoji-only alt labels', () => {
  const fs = require('fs');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  assert.ok(contentSrc.includes('/transparent|blank|\\/emoji\\.php|\\/rsrc\\.php|\\/images\\/emoji|\\/stickers\\/|\\/reaction/i.test(src)'));
  assert.ok(contentSrc.includes("img.closest?.('[dir=\"auto\"], a[href], [role=\"link\"]"));
  assert.ok(contentSrc.includes('!/[\\p{L}\\p{N}]/u.test(altRaw)'));
});

test('2026-12-12 v1.0.101: purges poisoned message_sender_avatars via migration, guards upsertMemberAvatar, and requires square name-matched avatar', () => {
  const fs = require('fs');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');
  const helperSrc = fs.readFileSync('desktop/backend/runtime/messageDeliveryHelpers.js', 'utf8');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  const bubbleSrc = fs.readFileSync('desktop/frontend/components/MessageBubble.jsx', 'utf8');
  assert.ok(migSrc.includes('purge_poisoned_sender_avatars'));
  assert.ok(migSrc.includes('DELETE FROM message_sender_avatars'));
  assert.ok(helperSrc.includes('upsertMemberAvatar') && helperSrc.includes('\\/emoji\\.php|\\/rsrc\\.php'));
  assert.ok(contentSrc.includes('Math.abs(width - height) <= 4') && contentSrc.includes('label.includes(nameLower)'));
  assert.ok(bubbleSrc.includes('isCleanAvatarUrl'));
});

test('2026-12-13 v1.0.102: preserves @mention outer message bubbles, enforces DOM order after normalize, and syncs fresh repeated sidebar previews', () => {
  const fs = require('fs');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  const seqSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageSequenceAndReconcile.js', 'utf8');
  const sidebarWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');

  assert.ok(contentSrc.includes('filteredVisibleBubbles'));
  assert.ok(bgSrc.includes('filteredVisibleBubblesInRow'));
  assert.ok(
    syncedWsSrc.indexOf('ConversationRepository.normalizeMessageSequence(thread_id, db);')
    < syncedWsSrc.indexOf('ConversationRepository.reconcileObservedDomSequence(thread_id, sequencedMessages, db);')
  );
  assert.ok(
    seqSrc.indexOf('ConversationRepository.normalizeMessageSequence(thread_id, database);')
    < seqSrc.indexOf('ConversationRepository.reconcileObservedDomSequence(thread_id, messages, database);')
  );
  assert.ok(sidebarWsSrc.includes("reason: 'sidebar_fresh_repeat'"));
});

test('2026-12-13 v1.0.103: skips destructive normalize on message read, dedups ::threadId media/bubble companions, and self-heals DB via migration', () => {
  const fs = require('fs');
  const ctrlSrc = fs.readFileSync('desktop/backend/controllers/threads.controller.js', 'utf8');
  const corrSrc = fs.readFileSync('desktop/backend/services/OutboundDomCorrelationService.js', 'utf8');
  const ingestSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageIngestTransaction.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(ctrlSrc.includes('hasUnsequencedRows'));
  assert.ok(corrSrc.includes('scopedParentId'));
  assert.ok(corrSrc.includes("%_media::%"));
  assert.ok(ingestSrc.includes('scopedBubbleFamilyId'));
  assert.ok(migSrc.includes('heal_scoped_duplicates_and_resync_threads'));
});

test('2026-12-13 v1.0.104: strips ::threadId before __bubble_N family check, supports _media_N collapse, and heals remaining duplicates', () => {
  const fs = require('fs');
  const ingestSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageIngestTransaction.js', 'utf8');
  const corrSrc = fs.readFileSync('desktop/backend/services/OutboundDomCorrelationService.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(ingestSrc.includes('unscopedStableId'));
  assert.ok(corrSrc.includes('_media(?:_(\\d+))?'));
  assert.ok(migSrc.includes('heal_scoped_bubble_and_media_n_duplicates'));
});

test('2026-12-13 v1.0.105: frontend sortMessagesChronologically prioritizes backend sequence_order over skewed timestamps', async () => {
  const { sortMessagesChronologically } = await import('../../frontend/models/contactIdentity.model.js');
  const sorted = sortMessagesChronologically([
    { id: 1, fb_message_id: 'mid.$a', content: 'second_in_dom_older_ts', timestamp_ms: 1797146636526, sequence_order: 14 },
    { id: 2, fb_message_id: 'mid.$b', content: 'first_in_dom_newer_ts', timestamp_ms: 1797146703947, sequence_order: 12 },
  ]);
  assert.deepEqual(sorted.map((m) => m.content), ['first_in_dom_newer_ts', 'second_in_dom_older_ts']);
});

test('2026-12-13 v1.0.106: startup/realtime normalize only runs when unsequenced or historical, realtime blocks __bubble_N::threadId duplicates, and opening thread triggers incremental refresh', () => {
  const fs = require('fs');
  const healerSrc = fs.readFileSync('desktop/backend/bootstrap/startupDataHealer.js', 'utf8');
  const wsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/newMessageReceived.ws.js', 'utf8');
  const ctrlSrc = fs.readFileSync('desktop/backend/controllers/threads.controller.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(healerSrc.includes('hasUnsequencedStartup') && healerSrc.includes('hasUnsequencedAfterClean'));
  assert.ok(wsSrc.includes('unscopedRealtimeId'));
  assert.ok(ctrlSrc.includes("reason: 'open_thread_refresh'"));
  assert.ok(migSrc.includes('heal_realtime_bubble_duplicates'));
});

test('2026-12-13 v1.0.107: locks DOM-ordered sequence_order permanently across saveMessagesTransaction, upgradeMessageTimestamp, and threadMessagesSynced', () => {
  const fs = require('fs');
  const ingestSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageIngestTransaction.js', 'utf8');
  const seqSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageSequenceAndReconcile.js', 'utf8');
  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');

  assert.ok(ingestSrc.includes('hasUnsequencedIngest'));
  assert.ok(seqSrc.includes('hasUnsequencedUpgrade'));
  assert.ok(syncedWsSrc.includes('hasUnsequencedOrLargeInversion'));
});

test('2026-12-13 v1.0.108: heals scoped/unscoped duplicates and >5m inverted threads', () => {
  const fs = require('fs');
  const ingestSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageIngestTransaction.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(ingestSrc.includes('ON CONFLICT(thread_id, fb_message_id)'));
  assert.ok(migSrc.includes('heal_unscoped_vs_scoped_same_thread_duplicates'));
});

test('2026-12-13 v1.0.109: repairs >5m facebook_payload sequence inversions while preserving <5m DOM order', () => {
  const fs = require('fs');
  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(syncedWsSrc.includes('hasUnsequencedOrLargeInversion'));
  assert.ok(migSrc.includes('heal_inverted_payload_threads_v2'));
});

test('2026-12-14 v1.0.110: per-thread UNIQUE(thread_id, fb_message_id) allows multi-account groups without ::threadId duplicates, and last_read_ts re-arms unread on new history', () => {
  const fs = require('fs');
  const Database = require('better-sqlite3');
  const migs = require('../../backend/database/migrations/03_enterpriseAndPageApi.js');
  const m20261214001 = migs.find((m) => m.version === 20261214001);
  assert.ok(m20261214001, 'migration 20261214001 must exist');

  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, is_unread INTEGER DEFAULT 0, unread_manual INTEGER DEFAULT 0, last_activity DATETIME);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      fb_message_id TEXT UNIQUE,
      sender_id TEXT NOT NULL,
      content TEXT,
      media_type TEXT DEFAULT 'text',
      media_url TEXT,
      local_media_path TEXT,
      is_outgoing INTEGER DEFAULT 0,
      sender_role TEXT DEFAULT 'customer',
      sequence_order INTEGER,
      direction_status TEXT DEFAULT 'confirmed',
      timestamp_ms INTEGER DEFAULT 0,
      timestamp_source TEXT DEFAULT 'unknown',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(content, thread_id UNINDEXED, sender_id UNINDEXED);
  `);
  db.prepare("INSERT INTO threads (id, is_unread, unread_manual, last_activity) VALUES ('t1', 0, -1, '2026-12-14 06:00:00')").run();
  db.prepare("INSERT INTO threads (id, is_unread, unread_manual, last_activity) VALUES ('t2', 0, -1, '2026-12-14 06:00:00')").run();
  db.prepare("INSERT INTO messages (thread_id, fb_message_id, sender_id, content, timestamp_ms) VALUES ('t1', 'mid.$abc', 'CONTACT', 'hello', 1000)").run();
  db.prepare("INSERT INTO messages (thread_id, fb_message_id, sender_id, content, timestamp_ms) VALUES ('t2', 'mid.$abc::t2', 'CONTACT', 'hello', 1000)").run();

  m20261214001.up(db);

  // ::t2 suffix was cleaned and same fb_message_id can now exist in both t1 and t2
  const rows = db.prepare('SELECT thread_id, fb_message_id FROM messages ORDER BY thread_id').all();
  assert.deepEqual(rows, [
    { thread_id: 't1', fb_message_id: 'mid.$abc' },
    { thread_id: 't2', fb_message_id: 'mid.$abc' },
  ]);
  const t1 = db.prepare('SELECT last_read_ts FROM threads WHERE id = ?').get('t1');
  assert.equal(t1.last_read_ts, 1000);
  db.close();

  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  const ctrlSrc = fs.readFileSync('desktop/backend/controllers/threads.controller.js', 'utf8');
  assert.ok(syncedWsSrc.includes('hasIncomingNewerThanRead'));
  assert.ok(ctrlSrc.includes('last_read_ts = MAX(COALESCE(last_read_ts, 0), ?)'));
});

test('2026-12-14 v1.0.111: background.js geometryConfirmedRight prevents ownSenderMatch from flipping outgoing group messages to incoming', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const ingestSrc = fs.readFileSync('desktop/backend/repositories/conversation/messageIngestTransaction.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(bgSrc.includes('geometryConfirmedRight') && bgSrc.includes('if (ownSenderMatch && !geometryConfirmedRight)'));
  assert.ok(ingestSrc.includes('isGeometryRightCorrection'));
  assert.ok(migSrc.includes('heal_self_named_outgoing_messages'));
});

test('2026-12-14 v1.0.112: ownAccountName ingest guard flips self-named label_name to outgoing & sortMessagesChronologically honors negative/zero sequence_order', () => {
  const Database = require('better-sqlite3');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');

  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, account_id TEXT, contact_name TEXT, last_message TEXT, last_activity DATETIME, is_unread INTEGER DEFAULT 0, unread_manual INTEGER DEFAULT 0, last_read_ts INTEGER DEFAULT 0);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT,
      fb_message_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      content TEXT,
      media_type TEXT DEFAULT 'text',
      media_url TEXT,
      timestamp_ms INTEGER,
      timestamp_source TEXT,
      is_outgoing INTEGER,
      sender_role TEXT,
      sequence_order REAL,
      direction_status TEXT DEFAULT 'confirmed',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reply_to_text TEXT,
      client_message_id TEXT,
      attachment_id TEXT,
      local_media_path TEXT,
      delivery_status TEXT,
      delivery_error TEXT,
      UNIQUE(thread_id, fb_message_id)
    );
    CREATE TABLE group_members (thread_id TEXT, name TEXT, avatar_url TEXT, PRIMARY KEY(thread_id, name));
  `);
  db.prepare('INSERT INTO accounts (id, name) VALUES (?, ?)').run('acc1', 'Minh Trang Bình');
  db.prepare('INSERT INTO threads (id, account_id, contact_name) VALUES (?, ?, ?)').run('t1', 'acc1', '00. DNC TỰ PAY');

  ConversationRepository.saveMessagesTransaction('t1', [
    {
      fb_message_id: 'mid.$self_named_1',
      content: 'dạ, tk em hết tiền ạ , em còn 20k ạ',
      is_outgoing: 0,
      member_name: 'Minh Trang Bình',
      direction_evidence: 'label_name',
      timestamp_ms: 1700000000000,
      timestamp_source: 'facebook_label',
      sequence_order: 1
    }
  ], db);

  const row = db.prepare('SELECT is_outgoing, sender_id, sender_name FROM messages WHERE fb_message_id = ?').get('mid.$self_named_1');
  assert.equal(row.is_outgoing, 1);
  assert.equal(row.sender_name, null);
  db.close();

  const fs = require('fs');
  const modelSrc = fs.readFileSync('desktop/frontend/models/contactIdentity.model.js', 'utf8');
  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  assert.ok(modelSrc.includes('if (Number.isFinite(seqA) && Number.isFinite(seqB) && seqA !== seqB)'));
  assert.ok(syncedWsSrc.includes('sequence_order IS NULL OR sequence_order <= 0'));
});

test('2026-12-15 v1.0.113: extension blocks circular/unmounted/seen-by avatar imgs from photo messages and migration purges saved avatar rows', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(bgSrc.includes('isCircularAvatar') && bgSrc.includes('const width = rect.width || stampedW || 0;'));
  assert.ok(contentSrc.includes('isCircularAvatar') && contentSrc.includes('const width = hasVisibleLayout ? rectW'));
  assert.ok(migSrc.includes('purge_avatar_scraped_as_message_image'));
});

test('2026-12-15 v1.0.114: syncThreadsResult.ws.js uses existingInternalThreadId instead of uninitialized canonicalThreadId', () => {
  const fs = require('fs');
  const syncThreadsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  const declIdx = syncThreadsSrc.indexOf('const canonicalThreadId = String(storedThread.id');
  assert.ok(declIdx > 0);
  const beforeDecl = syncThreadsSrc.slice(0, declIdx);
  assert.ok(!beforeDecl.includes('canonicalThreadId'));
  assert.ok(beforeDecl.includes('getThreadSource(existingInternalThreadId, db)'));
});

test('2026-12-15 v1.0.115: background.js uses fast SPA nav instead of forceCleanViewport reload and guards discoverySyncInFlight in try/finally', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');

  assert.ok(bgSrc.includes('const forceCleanViewport = false;'));
  assert.ok(bgSrc.includes('activeDiscoveryScanMode = scan_mode;\r\n  try {') || bgSrc.includes('activeDiscoveryScanMode = scan_mode;\n  try {'));
  assert.ok(syncedWsSrc.includes("syncDebug('HISTORY_EMPTY'"));
});

test('2026-12-15 v1.0.116: background.js does not permanently fail group/nickname threads on contact_identity_pending or null verifiedThreadAfterParse', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const syncedWsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');

  assert.ok(bgSrc.includes('if (!identityReady && hasStaleStampedRows)'));
  assert.ok(bgSrc.includes('if (verifiedThreadAfterParse && String(verifiedThreadAfterParse) !== navigationThreadId)'));
  assert.ok(syncedWsSrc.includes("syncDebug('HISTORY_FAILED'"));
});

test('2026-12-15 v1.0.117: captures CSS background-image GIF/stickers in history sync and blocks/resets bare "Bạn:" thread names', () => {
  const fs = require('fs');
  const { isInvalidContactName } = require('../../backend/utils/textFilter');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const obsSrc = fs.readFileSync('desktop/extension/sidebarActivityObserver.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.equal(isInvalidContactName('Bạn:'), true);
  assert.equal(isInvalidContactName('You:'), true);
  assert.equal(isInvalidContactName('Em Gái Đeo Kính'), false);
  assert.ok(bgSrc.includes('bgStickerElements'));
  assert.ok(obsSrc.includes('! /^(?:Bạn|Tôi|You)\\s*:?$/iu.test') || obsSrc.includes('!/^(?:Bạn|Tôi|You)\\s*:?$/iu.test'));
  assert.ok(migSrc.includes('reset_bare_you_thread_contact_names'));
});

test('2026-12-15 v1.0.118: preserves emoji contact names in sidebar, allows sidebar_fresh_repeat/outgoing sync, and purges sender-header junk', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const obsSrc = fs.readFileSync('desktop/extension/sidebarActivityObserver.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');

  assert.ok(!obsSrc.includes("if (sp.querySelector('span, [dir=\"auto\"]')) continue;"));
  assert.ok(bgSrc.includes("'sidebar_fresh_repeat'") && bgSrc.includes("'sidebar_outgoing'"));
  assert.ok(bgSrc.includes('normTxt === normSender'));
  assert.ok(migSrc.includes('purge_sender_name_header_junk_messages'));
});

test('2026-12-15 v1.0.119: handleSendMessage always waits for and verifies visible/composer recipient identity before typing', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.ok(bgSrc.includes('visible_contact_name: composerContactName || conversationName || headingName || null'));
  assert.ok(bgSrc.includes('if (interactionState?.route_ready && interactionState?.composer_ready && identityOk) break;'));
  assert.ok(bgSrc.replace(/\s+/g,' ').includes('const textMismatch = identityAvailable && visibleContactName && !isGenericContactName(visibleContactName) && !identityMatches(expected_contact_name, visibleContactName);'));
  assert.ok(bgSrc.includes('if (strict_recipient_identity && textMismatch)'));
  assert.ok(bgSrc.includes('await verifyPersonalRecipient(tab.id, recipientThreadId, known_message_ids, Boolean(textMismatch))'));
});

test('2026-12-15 v1.0.120: re-resolves live mainContainer and active [role=log] before scraping ondemand_initial', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.ok(bgSrc.includes('const resolveLiveMainContainer = () =>'));
  assert.ok(bgSrc.includes('const resolveActiveMessageLog = (rootEl) =>'));
  assert.ok(bgSrc.includes('for (let remountWait = 0; remountWait < 6; remountWait += 1)'));
});

test('2026-12-15 v1.0.121: preserves <5m sequence_order in normalizeMessageSequence and extracts svg image / row-wrapper group avatars', () => {
  const fs = require('fs');
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');

  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc1', 'Ngọc Khanh', '/unused');
    db.prepare('INSERT INTO threads (id, account_id, contact_name, thread_url) VALUES (?, ?, ?, ?)').run('t_dnc', 'acc1', '00. DNC TỰ PAY', 'https://www.facebook.com/messages/t/1248576730664552/');
    db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, sender_id, sender_name, content, media_type, is_outgoing, timestamp_ms, timestamp_source, sequence_order)
      VALUES
        ('t_dnc', 'mid.$gAAR1', 'cust1', 'Minh Trang', 'Tài khoản hết rồi ạ', 'text', 0, 1797304921265, 'facebook_payload', 1),
        ('t_dnc', 'mid.$gAAR2_media', 'cust2', 'Tôi', '', 'image', 0, 1797304919813, 'facebook_payload', 2)
    `).run();

    ConversationRepository.normalizeMessageSequence('t_dnc', db);
    const ordered = db.prepare('SELECT fb_message_id, sequence_order FROM messages WHERE thread_id = ? ORDER BY sequence_order ASC').all('t_dnc');
    assert.deepEqual(ordered.map((r) => r.fb_message_id), ['mid.$gAAR1', 'mid.$gAAR2_media']);
  } finally {
    db.close();
  }

  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const contentSrc = fs.readFileSync('desktop/extension/content.js', 'utf8');
  assert.ok(bgSrc.includes("querySelectorAll?.('img, svg image')"));
  assert.ok(contentSrc.includes("querySelectorAll?.('img, svg image')"));
});

test('2026-12-15 v1.0.122: reduces ondemand_initial settle/hydration/media wait budgets for snappy thread opening', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.ok(bgSrc.includes("const requiredStableRounds = mode === 'ondemand_initial' ? 2 : 3;"));
  assert.ok(bgSrc.includes("const maxHydrationRounds = mode === 'ondemand_initial' ? 6 : 15;"));
  assert.ok(bgSrc.includes("const maxMediaWait = mode === 'ondemand_initial' ? 6 : 8;"));
});

test('2026-12-15 v1.0.123: snaps scroller to bottom inside waitForThreadDomReady and waits after bottom scroll before harvesting', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.ok(bgSrc.includes('scrollerForBottom.scrollHeight - scrollerForBottom.scrollTop - scrollerForBottom.clientHeight'));
  assert.ok(bgSrc.includes('Math.abs(bottomScroller.scrollTop - beforeBottomTop) > 16'));
});

test('2026-12-15 v1.0.124: gives E2EE threads 14s DOM ready timeout and tries fast canvas capture before 4s blob bridge timeout', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.ok(bgSrc.includes("location.href.includes('/messages/e2ee/') ? 14000 : 8000"));
  assert.ok(bgSrc.includes('// 2) Fast canvas capture for already-decoded <img> / <video> BEFORE waiting 4s on bridge'));
});

test('2026-12-15 v1.0.125: blocks avatar CDN URLs from injected.js video poster stamping and background.js stampedFiberPosterUrl', () => {
  const fs = require('fs');
  const injSrc = fs.readFileSync('desktop/extension/injected.js', 'utf8');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const migSrc = fs.readFileSync('desktop/backend/database/migrations/03_enterpriseAndPageApi.js', 'utf8');
  assert.ok(injSrc.includes('const isLikelyAvatarPosterUrl = (u) =>'));
  assert.ok(injSrc.includes('if (posterUrl && !isLikelyAvatarPosterUrl(posterUrl))'));
  assert.ok(bgSrc.includes('const rawStampedPosterUrl ='));
  assert.ok(migSrc.includes('purge_avatar_video_poster_urls'));
});

test('2026-12-15 v1.0.126: catches executeScript errors in ondemand_older, handles column-reverse scroller, and keeps stop_reason=null as PARTIAL', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const HistorySyncManager = require('../../backend/services/HistorySyncManager');
  assert.ok(bgSrc.includes('const isColumnReverse ='));
  assert.ok(bgSrc.includes("reason: 'empty_script_result'"));
  assert.ok(bgSrc.includes('script_error:'));
  assert.equal(HistorySyncManager.resolveStatusFromCheckpoint({ mode: 'ondemand_older', stop_reason: null }), 'PARTIAL');
});

test('2026-12-15 v1.0.127: declares COMPOSER_EXCLUDE before harvestMountedRows to prevent TDZ ReferenceError on scroll sync', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const declIdx = bgSrc.indexOf('const COMPOSER_EXCLUDE =');
  const harvestIdx = bgSrc.indexOf('function harvestMountedRows(container)');
  assert.ok(declIdx > 0 && harvestIdx > 0 && declIdx < harvestIdx);
});

test('2026-12-15 v1.0.128: Messenger PIN gate validates 6-digit PIN and blocks personal message sync until set', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const { isValidMessengerPin, hasAccountMessengerPin } = require('../../backend/utils/accountPinGate');
  const { encryptToken } = require('../../backend/utils/tokenEncryption');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc_pin_1', 'Test User', '/unused');
    assert.equal(isValidMessengerPin('123456'), true);
    assert.equal(isValidMessengerPin('12345'), false);
    assert.equal(isValidMessengerPin('abcdef'), false);
    assert.equal(hasAccountMessengerPin(db, 'acc_pin_1'), false);
    assert.equal(hasAccountMessengerPin(db, 'page:123'), true);
    db.prepare('UPDATE accounts SET fb_e2ee_pin_encrypted = ? WHERE id = ?').run(encryptToken('654321'), 'acc_pin_1');
    assert.equal(hasAccountMessengerPin(db, 'acc_pin_1'), true);
  } finally {
    db.close();
  }
});

test('2026-12-15 v1.0.130: preserves sole-bubble messages whose text matches contact/sender name or literal "ĐÃ XEM"', () => {
  const fs = require('fs');
  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.ok(bgSrc.includes('const isSoleNativeBubble ='));
  assert.ok(bgSrc.includes('const isLiteralStatusMessage ='));
  assert.ok(bgSrc.includes('!isSoleNativeBubble && contactName'));
  assert.ok(bgSrc.includes('const cleaned = isLiteralStatusMessage ? rawTextTrimmed : cleanText(textContent);'));
});

test('2026-12-15 v1.0.132: backend ingest preserves is_verified_literal "ĐÃ XEM" and contact-name messages in SQLite', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc1', 'Minh Trang Bình', '/unused');
    db.prepare('INSERT INTO threads (id, account_id, contact_name, thread_url) VALUES (?, ?, ?, ?)').run('t_nk', 'acc1', 'Ngọc Khanh', 'https://www.facebook.com/messages/e2ee/t/1179247754691466');
    ConversationRepository.saveMessagesTransaction('t_nk', [
      {
        fb_message_id: 'acc1@msgr.100',
        sender_id: 'cust1',
        sender_name: 'Ngọc Khanh',
        content: 'NGỌC KHANH',
        media_type: 'text',
        is_outgoing: 0,
        is_verified_literal: true,
        timestamp_ms: 1797328000000,
        timestamp_source: 'facebook_payload',
        sequence_order: 1,
      },
      {
        fb_message_id: 'acc1@msgr.101',
        sender_id: 'current_user',
        sender_name: 'Bạn',
        content: 'ĐÃ XEM',
        media_type: 'text',
        is_outgoing: 1,
        is_verified_literal: true,
        timestamp_ms: 1797329800000,
        timestamp_source: 'facebook_payload',
        sequence_order: 2,
      },
    ], db);
    const saved = db.prepare('SELECT content FROM messages WHERE thread_id = ? ORDER BY sequence_order ASC').all('t_nk');
    assert.deepEqual(saved.map((r) => r.content), ['NGỌC KHANH', 'ĐÃ XEM']);
  } finally {
    db.close();
  }
});

test('2026-12-15 v1.0.134: MessageList renders persisted contact-name messages and prepareMessagesForClient preserves stored "ĐÃ XEM"', () => {
  const fs = require('fs');
  const msgListSrc = fs.readFileSync('desktop/frontend/components/MessageList.jsx', 'utf8');
  assert.match(msgListSrc, /isPersistedOrVerified\s*=\s*Boolean\(msg\?\.id\s*\|\|\s*msg\?\.fb_message_id\s*\|\|\s*msg\?\.is_verified_literal\)/);
  assert.match(msgListSrc, /const isContactHeading\s*=\s*!isPersistedOrVerified/);

  const helpersSrc = fs.readFileSync('desktop/backend/runtime/messageDeliveryHelpers.js', 'utf8');
  assert.match(helpersSrc, /function resolveRenderableMessageText\(/);
  assert.match(helpersSrc, /LITERAL_STATUS_TEXT_RE\.test\(rawText\)\s*&&\s*\(message\.id != null \|\| message\.is_verified_literal\)/);
});

test('2026-12-16 v1.0.135: retries thread_changed_after_parse, catches up stale sidebar previews, and heals/renders edited messages like Messenger', () => {
  const fs = require('fs');
  const Database = require('better-sqlite3');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const enterpriseMigrations = require('../../backend/database/migrations/03_enterpriseAndPageApi');

  const wsSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  assert.match(wsSrc, /TRANSIENT_REASONS\s*=\s*new Set\(\[[^\]]*'thread_changed_after_parse'/);
  assert.match(wsSrc, /NAV_RACE_REASONS\s*=\s*new Set\(\['navigation_superseded',\s*'thread_changed_after_parse'\]\)/);

  const sidebarSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  assert.match(sidebarSrc, /reason:\s*'sidebar_catchup'/);
  assert.match(sidebarSrc, /const changedExternalOutgoing\s*=/);

  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  assert.match(bgSrc, /let rowHasEditedHeader = false;/);
  assert.match(bgSrc, /is_edited:\s*rowHasEditedHeader \? 1 : 0/);

  const bubbleSrc = fs.readFileSync('desktop/frontend/components/MessageBubble.jsx', 'utf8');
  assert.match(bubbleSrc, /Boolean\(msg\.is_edited\)[\s\S]{0,160}Đã chỉnh sửa/);

  // Verify migration v20261216001 heals "AnĐã chỉnh sửa" + __bubble_1 pair and ingest updates edited content
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, external_thread_id TEXT, account_id TEXT, source_id TEXT,
        thread_url TEXT, contact_name TEXT, last_message TEXT, last_activity DATETIME,
        is_unread INTEGER DEFAULT 0, unread_manual INTEGER DEFAULT 0, sync_status TEXT,
        sync_cursor TEXT, sync_error TEXT, last_read_ts INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT, fb_message_id TEXT,
        client_message_id TEXT, sender_id TEXT, sender_name TEXT, content TEXT,
        media_type TEXT, media_url TEXT, local_media_path TEXT, attachment_id TEXT,
        timestamp_ms INTEGER, timestamp_source TEXT, is_outgoing INTEGER,
        sender_role TEXT, sequence_order INTEGER, direction_status TEXT,
        created_at TEXT, reply_to_text TEXT, delivery_status TEXT,
        UNIQUE(thread_id, fb_message_id)
      );
      INSERT INTO threads (id, external_thread_id, account_id, contact_name) VALUES ('t_an', 't_an', 'acc1', 'Nguyễn Thành An');
      INSERT INTO messages (thread_id, fb_message_id, sender_name, content, media_type, timestamp_ms, is_outgoing, sequence_order)
        VALUES ('t_an', '100@msgr.1', 'An', 'AnĐã chỉnh sửa', 'text', 1797354939830, 0, 1);
      INSERT INTO messages (thread_id, fb_message_id, sender_name, content, media_type, timestamp_ms, is_outgoing, sequence_order)
        VALUES ('t_an', '100@msgr.1__bubble_1', 'An', 'alo m ơi', 'text', 1797354939831, 0, 2);
    `);
    const mig = enterpriseMigrations.find((m) => m.version === 20261216001);
    assert.ok(mig, 'Migration v20261216001 must exist');
    mig.up(db);

    const healed = db.prepare('SELECT fb_message_id, content, is_edited FROM messages WHERE thread_id = ?').all('t_an');
    assert.equal(healed.length, 1);
    assert.equal(healed[0].fb_message_id, '100@msgr.1');
    assert.equal(healed[0].content, 'alo m ơi');
    assert.equal(healed[0].is_edited, 1);

    // Re-syncing edited content updates both content and is_edited=1
    ConversationRepository.saveMessagesTransaction('t_an', [
      {
        fb_message_id: '100@msgr.2',
        sender_id: 'cust1',
        sender_name: 'An',
        content: 'tin gốc',
        media_type: 'text',
        is_outgoing: 0,
        timestamp_ms: 1797354950000,
        timestamp_source: 'facebook_payload',
        sequence_order: 3,
      }
    ], db);
    ConversationRepository.saveMessagesTransaction('t_an', [
      {
        fb_message_id: '100@msgr.2',
        sender_id: 'cust1',
        sender_name: 'An',
        content: 'tin đã sửa',
        media_type: 'text',
        is_outgoing: 0,
        is_edited: 1,
        timestamp_ms: 1797354950000,
        timestamp_source: 'facebook_payload',
        sequence_order: 3,
      }
    ], db);
    const editedRow = db.prepare('SELECT content, is_edited FROM messages WHERE fb_message_id = ?').get('100@msgr.2');
    assert.equal(editedRow.content, 'tin đã sửa');
    assert.equal(editedRow.is_edited, 1);
  } finally {
    db.close();
  }
});

test('2026-12-16 v1.0.136: blocks group-prefix sidebar_preview leaks into 1-on-1 DMs and purges stale sidebar_preview rows after live sync and migration', () => {
  const fs = require('fs');
  const Database = require('better-sqlite3');
  const enterpriseMigrations = require('../../backend/database/migrations/03_enterpriseAndPageApi');

  const syncSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/syncThreadsResult.ws.js', 'utf8');
  assert.match(syncSrc, /const looksLikeGroupLeakIntoDm = Boolean\(/);
  assert.match(syncSrc, /if \(!normalizedDupe && !looksLikeGroupLeakIntoDm\)/);
  assert.match(syncSrc, /message\\s\+failed\\s\+to\\s\+send/i);

  const histSrc = fs.readFileSync('desktop/backend/ws/handlers/personal/threadMessagesSynced.ws.js', 'utf8');
  assert.match(histSrc, /DELETE FROM messages[\s\S]{0,120}fb_message_id LIKE 'sidebar_preview_%'/);

  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT,
        fb_message_id TEXT,
        content TEXT,
        timestamp_ms INTEGER
      );
      INSERT INTO messages (thread_id, fb_message_id, content, timestamp_ms)
        VALUES ('dm1', 'sidebar_preview_leak1', 'Bảo Long: Dkdkdkd', ${Date.now()});
      INSERT INTO messages (thread_id, fb_message_id, content, timestamp_ms)
        VALUES ('dm1', 'mid.$real1', 'Dkdkdk', ${Date.now()});
      INSERT INTO messages (thread_id, fb_message_id, content, timestamp_ms)
        VALUES ('dm2', 'sidebar_preview_fresh', 'hello', ${Date.now()});
    `);
    const mig = enterpriseMigrations.find((m) => m.version === 20261216002);
    assert.ok(mig, 'Migration v20261216002 must exist');
    mig.up(db);

    const dm1 = db.prepare('SELECT fb_message_id FROM messages WHERE thread_id = ?').all('dm1');
    assert.deepEqual(dm1.map((r) => r.fb_message_id), ['mid.$real1']);
    const dm2 = db.prepare('SELECT fb_message_id FROM messages WHERE thread_id = ?').all('dm2');
    assert.deepEqual(dm2.map((r) => r.fb_message_id), ['sidebar_preview_fresh']);
  } finally {
    db.close();
  }
});

test('2026-12-16: strips "Nhóm chat:" / "Group chat:" prefix from group names in cleanContactName and migration v20261216003', () => {
  const Database = require('better-sqlite3');
  const { cleanContactName } = require('../../backend/utils/textFilter');
  const enterpriseMigrations = require('../../backend/database/migrations/03_enterpriseAndPageApi');

  assert.equal(cleanContactName('Nhóm chat: Cfggh'), 'Cfggh');
  assert.equal(cleanContactName('Group chat: Team Dev'), 'Team Dev');
  assert.equal(cleanContactName('Nhóm chat: Fc An Thanh'), 'Fc An Thanh');

  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, contact_name TEXT);
      CREATE TABLE contacts (thread_id TEXT PRIMARY KEY, name TEXT);
      INSERT INTO threads VALUES ('g1', 'Nhóm chat: Cfggh'), ('g2', 'Group chat: Sales');
      INSERT INTO contacts VALUES ('g1', 'Nhóm chat: Cfggh'), ('g2', 'Group chat: Sales');
    `);
    const mig = enterpriseMigrations.find((m) => m.version === 20261216003);
    assert.ok(mig, 'Migration v20261216003 must exist');
    mig.up(db);
    assert.deepEqual(
      db.prepare('SELECT contact_name FROM threads ORDER BY id ASC').all().map((r) => r.contact_name),
      ['Cfggh', 'Sales']
    );
    assert.deepEqual(
      db.prepare('SELECT name FROM contacts ORDER BY thread_id ASC').all().map((r) => r.name),
      ['Cfggh', 'Sales']
    );
  } finally {
    db.close();
  }
});

test('2026-12-16: prevents href_spoof_click avatar/preview leak, fixes group send header identity & findMainContainer, and heals ghost threads via v20261216004', () => {
  const fs = require('fs');
  const Database = require('better-sqlite3');
  const enterpriseMigrations = require('../../backend/database/migrations/03_enterpriseAndPageApi');

  const bgSrc = fs.readFileSync('desktop/extension/background.js', 'utf8');
  const obsSrc = fs.readFileSync('desktop/extension/sidebarActivityObserver.js', 'utf8');

  assert.ok(bgSrc.includes("donor.setAttribute('data-crm-href-spoof', '1')"));
  assert.ok(bgSrc.includes("link.hasAttribute('data-crm-href-spoof')"));
  assert.ok(obsSrc.includes("link.hasAttribute('data-crm-href-spoof')"));
  assert.ok(bgSrc.includes('Tin nhắn trong cuộc trò chuyện có tiêu đề '));
  assert.ok(!bgSrc.includes('findMainContainer()'));

  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, contact_name TEXT, last_message TEXT, is_unread INTEGER DEFAULT 0, last_activity TEXT);
      CREATE TABLE contacts (thread_id TEXT PRIMARY KEY, name TEXT, avatar_url TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT, fb_message_id TEXT, content TEXT);
      INSERT INTO threads VALUES ('ghost_dup', 'CfgghCfggh', 'Bạn: dsdsdsd', 0, '2026-12-16 06:33:27');
      INSERT INTO contacts VALUES ('ghost_dup', 'CfgghCfggh', 'avatar_ghost.jpg');
      INSERT INTO messages (thread_id, fb_message_id, content) VALUES ('ghost_dup', 'sidebar_preview_1', 'dsdsdsd');

      INSERT INTO threads VALUES ('victim_dvt', 'Đỗ Văn Thắng', 'dsdsdsd', 1, '2026-12-16 06:33:30');
      INSERT INTO contacts VALUES ('victim_dvt', 'Đỗ Văn Thắng', 'avatar_stolen.jpg');
      INSERT INTO messages (thread_id, fb_message_id, content) VALUES ('victim_dvt', 'sidebar_preview_2', 'dsdsdsd');

      INSERT INTO threads VALUES ('real_cfg', 'Cfggh', 'Bạn: dsdsdsd', 0, '2026-12-16 06:32:52');
      INSERT INTO contacts VALUES ('real_cfg', 'Cfggh', 'avatar_real.jpg');
      INSERT INTO messages (thread_id, fb_message_id, content) VALUES ('real_cfg', 'mid.$real1', 'dsdsdsd');
    `);
    const mig = enterpriseMigrations.find((m) => m.version === 20261216004);
    assert.ok(mig && mig.allowsRowCountReduction && mig.allowsMessageRowReduction);
    mig.up(db);

    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM threads WHERE id = ?').get('ghost_dup').cnt, 0);
    assert.equal(db.prepare('SELECT last_message FROM threads WHERE id = ?').get('victim_dvt').last_message, null);
    assert.equal(db.prepare('SELECT avatar_url FROM contacts WHERE thread_id = ?').get('victim_dvt').avatar_url, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?').get('victim_dvt').cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?').get('real_cfg').cnt, 1);
  } finally {
    db.close();
  }
});

test('2026-12-16: waitForThreadDomReady never false-triggers error_screen on "Status unavailable" story cards inside active chats', () => {
  const fs = require('fs');
  const path = require('path');
  const bgSrc = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
  const start = bgSrc.indexOf('const hasActiveChatSurface = Boolean(');
  assert.notEqual(start, -1, 'waitForThreadDomReady must check hasActiveChatSurface before reporting error_screen');
  const snippet = bgSrc.slice(start, start + 1400);
  assert.ok(snippet.includes('if (!hasActiveChatSurface)'), 'must skip error_screen scan when chat surface is mounted');
  assert.ok(
    snippet.includes('[role="log"], [role="grid"], [role="navigation"], [role="complementary"], [role="row"]'),
    'must ignore message list / sidebar / complementary nodes during error_screen scan'
  );
  assert.equal(
    snippet.includes("txt.includes('unavailable')"),
    false,
    'must not match bare "unavailable" substring (which matches expired "Status unavailable" story cards)'
  );
});

test('2026-12-16: campaign image messages strip "Đã gửi" caption, preserve text companion, and disable automatic upward scroll sync', () => {
  const fs = require('fs');
  const path = require('path');
  const bgSrc = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
  const ingestSrc = fs.readFileSync(path.join(__dirname, '../../backend/repositories/conversation/messageIngestTransaction.js'), 'utf8');
  const wiringSrc = fs.readFileSync(path.join(__dirname, '../../backend/bootstrap/workerAndSyncWiring.js'), 'utf8');
  const msgListSrc = fs.readFileSync(path.join(__dirname, '../../frontend/components/MessageList.jsx'), 'utf8');

  // 1. isLiteralStatusMessage must never fire on image/video rows
  const statusIdx = bgSrc.indexOf('const isLiteralStatusMessage = Boolean(');
  assert.notEqual(statusIdx, -1);
  const statusSnippet = bgSrc.slice(statusIdx, statusIdx + 360);
  assert.ok(statusSnippet.includes('!mediaUrl') && statusSnippet.includes('!isVideoMessage'));
  assert.equal(statusSnippet.includes('rowImages'), false);

  // 2. messageIngestTransaction strips delivery-status captions on media rows & upgrades _media child rows
  assert.ok(ingestSrc.includes("mediaType !== 'text' && content && /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i"));
  assert.ok(ingestSrc.includes("const mediaChildId = `${String(msg.fb_message_id)}_media`"));

  // 3. No automatic deep_backfill upward scrolling — only explicit user scroll-up (ondemand_older)
  assert.equal(wiringSrc.includes("mode = 'deep_backfill'"), false);
  assert.equal(bgSrc.includes("mode === 'ondemand_older' || mode === 'deep_backfill'"), false);
  assert.ok(msgListSrc.includes('if (delta >= 0) return;') && msgListSrc.includes('if (!hadUserWheelUp) return;'));
});

test('2026-12-16: Facebook session logout detection updates status to DISCONNECTED and triggers CRM popup modal', () => {
  const fs = require('fs');
  const path = require('path');
  const bgSrc = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
  const wsSrc = fs.readFileSync(path.join(__dirname, '../../backend/ws/handlers/accountSession.ws.js'), 'utf8');
  const hookSrc = fs.readFileSync(path.join(__dirname, '../../frontend/hooks/useCrmSocketEvents.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, '../../frontend/App.jsx'), 'utf8');

  assert.ok(bgSrc.includes('reportFacebookSessionLoggedOutIfMissing') && bgSrc.includes("sendToBackend('ACCOUNT_LOGGED_OUT'"));
  assert.ok(bgSrc.includes("changeInfo.cause !== 'overwrite'"));
  assert.ok(wsSrc.includes("case 'ACCOUNT_LOGGED_OUT':") && wsSrc.includes("io.emit('ACCOUNT_SESSION_LOGGED_OUT'"));
  assert.ok(hookSrc.includes("socket.on('ACCOUNT_SESSION_LOGGED_OUT'") && hookSrc.includes('onAccountLoggedOut'));
  assert.ok(appSrc.includes('loggedOutAlerts') && appSrc.includes('Tài khoản Facebook đã bị đăng xuất'));
});

test('2026-12-17: group activity notices like "3 đã xóa Hưng Nguyễn Khắc khỏi nhóm." are scraped and rendered centered like Messenger', () => {
  const fs = require('fs');
  const path = require('path');
  const backendFilter = require('../../backend/utils/textFilter');
  const bgSrc = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
  const bubbleSrc = fs.readFileSync(path.join(__dirname, '../../frontend/components/MessageBubble.jsx'), 'utf8');

  // Must NOT be filtered out as junk text
  assert.equal(backendFilter.isSystemOrMetadataText('3 đã xóa Hưng Nguyễn Khắc khỏi nhóm.'), false);
  assert.equal(backendFilter.isSystemOrMetadataText('Bảo Long đã rời khỏi nhóm.'), false);
  assert.equal(backendFilter.isSystemOrMetadataText('Khang đã thêm Hùng vào nhóm.'), false);
  // Still blocked from ever becoming a contact/group name
  assert.equal(backendFilter.isInvalidContactName('3 đã xóa Hưng Nguyễn Khắc khỏi nhóm.'), true);

  assert.ok(bgSrc.includes('GROUP_ACTIVITY_NOTICE_RE') && bgSrc.includes('admin_notice_'));
  assert.ok(bubbleSrc.includes('isGroupActivityNotice') && bubbleSrc.includes('text-center'));
});

test('2026-12-17: disables provisional sidebar_preview message bubbles and enforces strict left-edge member avatars with self-heal migration', () => {
  const fs = require('fs');
  const path = require('path');
  const syncSrc = fs.readFileSync(path.join(__dirname, '../../backend/ws/handlers/personal/syncThreadsResult.ws.js'), 'utf8');
  const bgSrc = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
  const helperSrc = fs.readFileSync(path.join(__dirname, '../../backend/runtime/messageDeliveryHelpers.js'), 'utf8');
  const enterpriseMigrations = require('../../backend/database/migrations/03_enterpriseAndPageApi');

  assert.equal(syncSrc.includes("source: 'sidebar_preview'"), false, 'must not insert provisional sidebar_preview rows into messages');
  assert.ok(bgSrc.includes('verifiedSenderAvatars') && bgSrc.includes('leftGap >= -8 && leftGap <= 96 && leftGap < rightGap'));
  assert.ok(helperSrc.includes('onlyIfMissing = false'));
  const mig = enterpriseMigrations.find((m) => m.version === 20261217001);
  assert.ok(mig && mig.allowsMessageRowReduction);
});

test('2026-12-17: INCOMING_DESKTOP_NOTIFY fires Zalo-style popup for both sidebar incoming and history-synced new messages', () => {
  const fs = require('fs');
  const path = require('path');
  const syncSrc = fs.readFileSync(path.join(__dirname, '../../backend/ws/handlers/personal/syncThreadsResult.ws.js'), 'utf8');
  const histSrc = fs.readFileSync(path.join(__dirname, '../../backend/ws/handlers/personal/threadMessagesSynced.ws.js'), 'utf8');
  const hookSrc = fs.readFileSync(path.join(__dirname, '../../frontend/hooks/useCrmSocketEvents.js'), 'utf8');

  assert.ok(syncSrc.includes("io.emit('INCOMING_DESKTOP_NOTIFY'"));
  assert.ok(histSrc.includes("io.emit('INCOMING_DESKTOP_NOTIFY'"));
  assert.ok(hookSrc.includes("socket.on('INCOMING_DESKTOP_NOTIFY'") && hookSrc.includes('window.electronAPI?.notifyIncomingMessage?.'));
  assert.equal(hookSrc.includes('showIncomingNotification'), false, 'must use preload notifyIncomingMessage API');
});

test('2026-12-18: outgoing pending_client_* with ASCII emoticon :( reconciles with emoji-stripped Facebook @msgr echo without duplicating', () => {
  const { getTestDatabase } = require('../helpers/testDatabase');
  const ConversationRepository = require('../../backend/repositories/ConversationRepository');
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acc1', 'Lê Văn Khang', '/unused');
    ConversationRepository.upsertThread({ id: 't_an', account_id: 'acc1', contact_name: 'Nguyễn Thành An' }, db);

    // 1. User submits from CRM with trailing ASCII emoticon :(
    ConversationRepository.saveMessagesTransaction('t_an', [{
      fb_message_id: 'pending_client_1797565941472_ch0gwd',
      client_message_id: 'client_1797565941472_ch0gwd',
      content: 'bạn gửi lại tôi cái cần thêm đi tôi quên rồi :(',
      media_type: 'text',
      is_outgoing: 1,
      sender_role: 'operator',
      delivery_status: 'sent',
      timestamp_ms: 1797565941478,
      timestamp_source: 'client_submit',
    }], db);

    // 2. Messenger converts :( to <img alt="😞">, scraper sends emoji-stripped text 121ms later
    ConversationRepository.saveMessagesTransaction('t_an', [{
      fb_message_id: '100028695804029@msgr.7539538019053763618',
      content: 'bạn gửi lại tôi cái cần thêm đi tôi quên rồi',
      media_type: 'text',
      is_outgoing: 1,
      sender_role: 'operator',
      timestamp_ms: 1797565941599,
      timestamp_source: 'facebook_payload',
    }], db);

    const rows = db.prepare('SELECT fb_message_id, content FROM messages WHERE thread_id = ?').all('t_an');
    assert.equal(rows.length, 1, 'must reconcile into a single message without duplicating');
    assert.equal(rows[0].fb_message_id, '100028695804029@msgr.7539538019053763618');
    assert.equal(rows[0].content, 'bạn gửi lại tôi cái cần thêm đi tôi quên rồi :(');
  } finally {
    db.close();
  }
});

test('2026-12-18: wide left-aligned incoming Fanpage/customer bubbles stay incoming and self-heal via geometry', () => {
  const fs = require('fs');
  const path = require('path');
  const bgSrc = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
  const ingestSrc = fs.readFileSync(path.join(__dirname, '../../backend/repositories/conversation/messageIngestTransaction.js'), 'utf8');

  assert.ok(bgSrc.includes('leftGap <= 110 && leftGap + 12 < rightGap'));
  assert.ok(bgSrc.includes('rightGap <= 48 && rightGap + 12 < leftGap'));
  assert.ok(ingestSrc.includes('isGeometryLeftCorrection') && ingestSrc.includes('!isGeometryLeftCorrection'));
});

test('2026-12-19: real Vietnamese messages containing "tin nhạn" / "tin nhắn" / "tin nhanh" are never dropped by placeholder filter', () => {
  const { cleanMessageText, isSystemOrMetadataText } = require('../../backend/utils/textFilter');
  for (const realMsg of ['a thông tin nhạn v', 'anh gửi tin nhắn cho em nhé', 'gửi thông tin nhanh giúp e', '3: a thông tin nhạn v']) {
    assert.strictEqual(isSystemOrMetadataText(realMsg), false, `should NOT drop: ${realMsg}`);
    assert.strictEqual(cleanMessageText(realMsg), realMsg, `should preserve: ${realMsg}`);
  }
  for (const placeholder of ['Chưa có tin nhắn', 'No messages', 'No message', 'ChÃ†Â°a cÃƒÂ° tin nhÃ¡ÂºÂ¯n']) {
    assert.strictEqual(isSystemOrMetadataText(placeholder), true, `should still filter placeholder: ${placeholder}`);
  }
});




