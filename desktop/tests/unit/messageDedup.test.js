const test = require('node:test');
const assert = require('node:assert/strict');

test('hides only a nearby provisional sidebar echo of an outbound text', async () => {
  const { collapseSidebarOutboundEchoes } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseSidebarOutboundEchoes([
    { id: 1, fb_message_id: 'mid.$OUT', content: 'same text', is_outgoing: 1, timestamp_ms: 100000 },
    { id: 2, fb_message_id: 'sidebar_preview_echo', content: 'same text', is_outgoing: 0, timestamp_ms: 110000 },
    { id: 3, fb_message_id: 'mid.$CUSTOMER', content: 'same text', is_outgoing: 0, timestamp_ms: 111000 },
    { id: 4, fb_message_id: 'sidebar_preview_old', content: 'same text', is_outgoing: 0, timestamp_ms: 5000000 }
  ]);
  assert.deepEqual(rows.map((row) => row.id), [1, 3, 4]);
});

test('collapses an exact Messenger _media companion into the base message', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const result = collapseMessengerMediaCompanions([
    { id: 1, fb_message_id: 'mid.$ONE', content: 'caption', media_type: 'image', media_url: '/local.jpg', attachment_id: 'attachment-1' },
    { id: 2, fb_message_id: 'mid.$ONE_media', content: '', media_type: 'image', media_url: 'https://facebook/image.jpg' }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 1);
  assert.equal(result[0].content, 'caption');
  assert.equal(result[0].media_url, '/local.jpg');
});

test('does not collapse unrelated images', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const result = collapseMessengerMediaCompanions([
    { id: 1, fb_message_id: 'mid.$ONE_media', media_type: 'image', media_url: 'https://facebook/one.jpg' },
    { id: 2, fb_message_id: 'mid.$TWO_media', media_type: 'image', media_url: 'https://facebook/two.jpg' }
  ]);
  assert.equal(result.length, 2);
});


test('collapses an optimistic and durable copy of the same outbound attachment', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { client_message_id: 'client-local', attachment_id: 'att-1', local_media_path: 'C:/a.jpg', media_type: 'image', is_outgoing: 1, status: 'sent', ui_render_key: 'crm_client-local', ui_position_locked: true, sequence_order: 7 },
    { id: 99, client_message_id: 'client-server', fb_message_id: 'mid.$REAL', attachment_id: 'att-1', media_url: '/api/a', media_type: 'image', is_outgoing: 1, status: 'sent' }
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 99);
  assert.equal(rows[0].fb_message_id, 'mid.$REAL');
  assert.equal(rows[0].client_message_id, 'client-local');
  assert.equal(rows[0].ui_render_key, 'crm_client-local');
  assert.equal(rows[0].ui_position_locked, true);
  assert.equal(rows[0].sequence_order, 7);
});

test('keeps native video confirmation and removes the CRM duplicate', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { id: 1, fb_message_id: 'dom_video', client_message_id: 'client-video', attachment_id: 'att-video', media_type: 'video', is_outgoing: 1, timestamp_ms: 100000 },
    { id: 2, fb_message_id: 'mid.$VIDEO', media_type: 'video', media_url: 'https://facebook/video.mp4', is_outgoing: 1, timestamp_ms: 104000 },
    { id: 3, fb_message_id: 'mid.$CUSTOMER', media_type: 'video', media_url: 'https://facebook/incoming.mp4', is_outgoing: 0, timestamp_ms: 105000 }
  ]);
  assert.deepEqual(rows.map((row) => row.id), [2, 3]);
});

test('keeps ambiguous rapid outgoing videos instead of hiding an intentional send', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { id: 1, client_message_id: 'client-1', attachment_id: 'att-1', media_type: 'video', media_url: '/api/one', is_outgoing: 1, timestamp_ms: 100000 },
    { id: 2, client_message_id: 'client-2', attachment_id: 'att-2', media_type: 'video', media_url: '/api/two', is_outgoing: 1, timestamp_ms: 110000 },
    { id: 3, fb_message_id: 'mid.$VIDEO', media_type: 'video', media_url: 'https://facebook/video.mp4', is_outgoing: 1, timestamp_ms: 115000 }
  ]);
  assert.equal(rows.length, 3);
});

test('hides a delayed provisional sidebar echo of the same outbound text', async () => {
  const { collapseSidebarOutboundEchoes } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseSidebarOutboundEchoes([
    { id: 1, fb_message_id: 'mid.$OUT', content: 'cxxcxcxc', is_outgoing: 1, timestamp_ms: 100000 },
    { id: 2, fb_message_id: 'sidebar_preview_delayed', content: 'cxxcxcxc', is_outgoing: 0, timestamp_ms: 1500000 },
    { id: 3, fb_message_id: 'mid.$REAL_INCOMING', content: 'cxxcxcxc', is_outgoing: 0, timestamp_ms: 1500001 }
  ]);
  assert.deepEqual(rows.map((row) => row.id), [1, 3]);
});

test('removes a CRM video duplicate even when its Facebook timestamp is stale', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    {
      id: 1, fb_message_id: 'mid.$OLD__bubble_1', client_message_id: 'client-video',
      attachment_id: 'att-video', media_type: 'video', is_outgoing: 1,
      timestamp_ms: 1789395660000, created_at: '2026-09-15 03:32:11'
    },
    {
      id: 2, fb_message_id: 'mid.$REAL_media', media_type: 'video',
      media_url: 'https://facebook/video.mp4', is_outgoing: 1,
      timestamp_ms: 1789443120000, created_at: '2026-09-15T03:32:00.000Z', sequence_order: 22
    }
  ]);
  assert.deepEqual(rows.map((row) => row.id), [2]);
  assert.equal(rows[0].sequence_order, 22);
});

test('2026-12-11 v1.0.77: does not hide a repeated link message >2m after an earlier outgoing send with the same URL', async () => {
  const { collapseSidebarOutboundEchoes } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseSidebarOutboundEchoes([
    { id: 824515, fb_message_id: 'mid.$cAAAB_Lmi4FaolVPpIWiZA6dy22cb', content: 'https://www.facebook.com/profile.php?id=100004449999465', is_outgoing: 1, timestamp_ms: 1796975009238 },
    { id: 824502, fb_message_id: 'sidebar_preview_b22b714b67091243', content: 'https://www.facebook.com/profile.php?id=100004449999465', is_outgoing: 0, timestamp_ms: 1796975764613 },
    { id: 824540, fb_message_id: 'mid.$cAAAB_Lmi4FaolV-ULWiZBpItWJ55', content: 'https://www.facebook.com/le.van.khang.84358348', is_outgoing: 1, timestamp_ms: 1796975773877 },
    { id: 824551, fb_message_id: 'mid.$cAAAB_Lmi4FaolV-vJWiZBpkAm1qK', content: 'https://www.facebook.com/le.van.khang.84358348', is_outgoing: 1, timestamp_ms: 1796975780866 }
  ]);
  assert.deepEqual(rows.map((row) => row.id), [824515, 824502, 824540, 824551]);
});

test('2026-12-12 v1.0.84: never collapses distinct durable mid.$ outgoing link-card messages sharing the same local_media_path', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { id: 1, fb_message_id: 'mid.$A1', content: 'https://www.facebook.com/profile.php?id=100004449999465', media_type: 'image', local_media_path: '/data/media/100/avatar.jpg', is_outgoing: 1 },
    { id: 2, fb_message_id: 'mid.$A2', content: 'https://www.facebook.com/profile.php?id=100004449999465', media_type: 'image', local_media_path: '/data/media/100/avatar.jpg', is_outgoing: 1 },
    { id: 3, fb_message_id: 'mid.$A3', content: 'https://www.facebook.com/le.van.khang.84358348', media_type: 'image', local_media_path: '/data/media/100/avatar.jpg', is_outgoing: 1 },
    { id: 4, fb_message_id: 'mid.$A4', content: 'https://www.facebook.com/le.van.khang.84358348', media_type: 'image', local_media_path: '/data/media/100/avatar.jpg', is_outgoing: 1 }
  ]);
  assert.deepEqual(rows.map((row) => row.id), [1, 2, 3, 4]);
});

test('2026-12-12 v1.0.89: preserves campaign/personal media caption when synced DOM _media row arrives with empty content', async () => {
  const { resolveMergedMessageContent, mergeMessagesWithoutReordering } = await import('../../frontend/utils/messageStateHelpers.js');
  const existingMsg = {
    id: 827751,
    fb_message_id: 'mid.$cAAAB_G0IEYuomeMWb2iaJ3JsjoES',
    content: 'dsdsds',
    media_type: 'image',
    local_media_path: '/api/campaign-attachments/test.png',
    is_outgoing: 1,
    sequence_order: 24
  };
  const syncedDomMedia = {
    fb_message_id: 'mid.$cAAAB_G0IEYuomeMWb2iaJ3JsjoES',
    content: '',
    media_type: 'image',
    local_media_path: '/data/media/100091876592610/img.jpg',
    is_outgoing: 1,
    sequence_order: 24
  };
  assert.equal(resolveMergedMessageContent(syncedDomMedia, existingMsg), 'dsdsds');
  const merged = mergeMessagesWithoutReordering([existingMsg], [syncedDomMedia]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].content, 'dsdsds');
});

test('2026-12-12 v1.0.90: collapses group sidebar_preview_ echoes prefixed with "Sender: " when durable mid.$ messages exist', async () => {
  const { collapseSidebarOutboundEchoes } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseSidebarOutboundEchoes([
    { id: 828549, fb_message_id: 'mid.$gAARCBQDNzUKomk1qA2iaQggpxjDC', content: 'zmmzmz', sender_name: 'Hai', is_outgoing: 0, timestamp_ms: 1797058470055 },
    { id: 828552, fb_message_id: 'mid.$gAARCBQDNzUKomk1zjmiaQgq0uZGk', content: 'sksk', sender_name: 'Hai', is_outgoing: 0, timestamp_ms: 1797058472658 },
    { id: 828550, fb_message_id: 'sidebar_preview_34961d4ed4273652', content: 'Hai: zmmzmz', sender_name: null, is_outgoing: 0, timestamp_ms: 1797058472128 },
    { id: 828553, fb_message_id: 'sidebar_preview_0103ddbdbd7dff63', content: 'Hai: sksk', sender_name: null, is_outgoing: 0, timestamp_ms: 1797058475675 }
  ]);
  assert.deepEqual(rows.map((r) => r.id), [828549, 828552]);
});

test('2026-12-12 v1.0.91: drops bare "Sender:" sidebar_preview_ artefacts from group sticker/GIF messages', async () => {
  const { collapseSidebarOutboundEchoes } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseSidebarOutboundEchoes([
    { id: 828987, fb_message_id: 'mid.$gAARCBQDNzUKommTgQmiaR-Xcw0WL', content: '💯', sender_name: 'Hai', is_outgoing: 0, timestamp_ms: 1797060007795 },
    { id: 828988, fb_message_id: 'sidebar_preview_d77f7922f00eba00', content: 'Hai:', sender_name: null, is_outgoing: 0, timestamp_ms: 1797060009230 }
  ]);
  assert.deepEqual(rows.map((r) => r.id), [828987]);
});

test('2026-12-12 v1.0.92: collapses Messenger poll __bubble_1..4 rows into a single poll_card bubble', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { id: 829100, fb_message_id: 'mid.$POLL1', content: 'Danh đã bình chọn cho "đá luôn" trong cuộc thăm dò ý kiến. Xem cuộc thăm dò ý kiến', is_outgoing: 0 },
    { id: 829101, fb_message_id: 'mid.$POLL1__bubble_1', content: 'đá nó', is_outgoing: 0 },
    { id: 829102, fb_message_id: 'mid.$POLL1__bubble_2', content: 'đá luôn', is_outgoing: 0 },
    { id: 829103, fb_message_id: 'mid.$POLL1__bubble_3', content: 'chưa đá', is_outgoing: 0 },
    { id: 829104, fb_message_id: 'mid.$POLL1__bubble_4', content: 'Bình chọn', is_outgoing: 0 }
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, 829100);
  assert.equal(rows[1].id, 829101);
  assert.deepEqual(rows[1].poll_card, {
    question: 'đá nó',
    options: [
      { label: 'đá luôn', votes: null },
      { label: 'chưa đá', votes: null }
    ],
    buttonLabel: 'Bình chọn'
  });
});

test('2026-12-12 v1.0.93: prefers structured __CRM_POLL__ child over stale __bubble_N fragments', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { id: 829100, fb_message_id: 'mid.$POLL1', content: 'Danh đã bình chọn cho "đá luôn" trong cuộc thăm dò ý kiến. Xem cuộc thăm dò ý kiến', is_outgoing: 0 },
    { id: 829101, fb_message_id: 'mid.$POLL1__bubble_1', content: '__CRM_POLL__' + JSON.stringify({ question: 'đá nó', options: [{ label: 'đá luôn', votes: null }, { label: 'chưa đá', votes: null }] }), is_outgoing: 0 },
    { id: 829103, fb_message_id: 'mid.$POLL1__bubble_3', content: 'chưa đá', is_outgoing: 0 },
    { id: 829104, fb_message_id: 'mid.$POLL1__bubble_4', content: 'Bình chọn', is_outgoing: 0 }
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].poll_card, {
    question: 'đá nó',
    options: [
      { label: 'đá luôn', votes: null },
      { label: 'chưa đá', votes: null }
    ]
  });
});

test('2026-12-12 v1.0.95: collapses "Thay đổi bình chọn" poll cards and keeps only the latest poll_card per question', async () => {
  const { collapseMessengerMediaCompanions } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseMessengerMediaCompanions([
    { id: 1, fb_message_id: 'mid.$P1', content: 'Bạn đã tạo cuộc thăm dò ý kiến: Mxmkxkx. Xem cuộc thăm dò ý kiến', is_outgoing: 1 },
    { id: 2, fb_message_id: 'mid.$P1__bubble_1', content: '__CRM_POLL__' + JSON.stringify({ question: 'Mxmkxkx', options: [{ label: 'Có', votes: null }, { label: 'Không', votes: null }], buttonLabel: 'Bình chọn' }), is_outgoing: 1 },
    { id: 3, fb_message_id: 'mid.$P2', content: 'Cuộc thăm dò ý kiến của bạn có nhiều điểm cập nhật. Xem cuộc thăm dò ý kiến', is_outgoing: 0 },
    { id: 4, fb_message_id: 'mid.$P2__bubble_1', content: 'Mxmkxkx', is_outgoing: 0 },
    { id: 5, fb_message_id: 'mid.$P2__bubble_2', content: 'Có', is_outgoing: 0 },
    { id: 6, fb_message_id: 'mid.$P2__bubble_3', content: 'Không', is_outgoing: 0 },
    { id: 7, fb_message_id: 'mid.$P2__bubble_4', content: 'Thay đổi bình chọn', is_outgoing: 0 }
  ]);
  assert.deepEqual(rows.map((r) => r.id), [1, 3, 4]);
  assert.equal(rows[2].poll_card.question, 'Mxmkxkx');
  assert.equal(rows[2].poll_card.buttonLabel, 'Thay đổi bình chọn');
});

test('2026-12-12 v1.0.96: collapses sidebar_preview_ poll notices missing "Xem cuộc thăm dò ý kiến" suffix', async () => {
  const { collapseSidebarOutboundEchoes } = await import('../../frontend/utils/messageDedup.js');
  const rows = collapseSidebarOutboundEchoes([
    { id: 1, fb_message_id: 'mid.$P1', content: 'Bạn đã bình chọn cho "Có" trong cuộc thăm dò ý kiến. Xem cuộc thăm dò ý kiến', is_outgoing: 1, timestamp_ms: 1797062500000 },
    { id: 2, fb_message_id: 'sidebar_preview_p1', content: 'Bạn đã bình chọn cho "Có" trong cuộc thăm dò ý kiến', is_outgoing: 0, timestamp_ms: 1797062501000 }
  ]);
  assert.deepEqual(rows.map((r) => r.id), [1]);
});