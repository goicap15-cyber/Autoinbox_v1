// AutoChatbot FB Engine - Service Worker Background Script
importScripts('tabCreationCoordinator.js', 'queueEnvelopeValidation.js', 'callTabDeduplicator.js', 'messengerTabDeduplicator.js', 'messengerTabRoles.js', 'pageVideoUploader.js', 'pageNameExtractor.js', 'pageDiscovery.js', 'pageIdentityGate.js', 'tabAudit.js', 'idleTabReaper.js');
console.log('[BG_VERSION] group-h3-article-label-fix 2026-10-11c');
const tabCreationCoordinator = self.FbCrmTabCreationCoordinator.createTabCreationCoordinator();

async function blockFacebookNativeNotifications() {
  if (!chrome?.contentSettings?.notifications) return;
  const patterns = [
    'https://[*.]facebook.com/*',
    'https://[*.]messenger.com/*'
  ];
  for (const primaryPattern of patterns) {
    try {
      await chrome.contentSettings.notifications.set({
        primaryPattern,
        setting: 'block',
        scope: 'regular'
      });
    } catch (_) {}
  }
}

blockFacebookNativeNotifications();
let ws = null;
const BACKEND_OUTBOX_STORAGE_KEY = 'fb_engine_realtime_outbox_v1';
const QUEUED_BACKEND_TYPES = new Set(['NEW_MESSAGE_RECEIVED', 'PAGE_NAME_DETECTED', 'PAGE_EXTENSION_READY']);
let backendOutbox = [];
let backendOutboxLoaded = null;
let backendOutboxFlushInFlight = false;
let backendAccountRegistered = false;
let cachedMessengerPin = null;
const pinRequiredTabs = new Map(); // tabId -> reason
let lastEmittedAggregatedPinKey = null;
try {
  chrome.tabs.onRemoved.addListener((removedTabId) => {
    if (!pinRequiredTabs.has(removedTabId)) return;
    pinRequiredTabs.delete(removedTabId);
    const effectiveRequired = pinRequiredTabs.size > 0;
    const effectiveReason = effectiveRequired ? Array.from(pinRequiredTabs.values())[0] : null;
    const nextKey = `${effectiveRequired ? '1' : '0'}:${effectiveReason || ''}`;
    if (nextKey !== lastEmittedAggregatedPinKey) {
      lastEmittedAggregatedPinKey = nextKey;
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendToBackend('E2EE_PIN_STATUS', {
          account_id: user_id || null,
          pin_required: effectiveRequired,
          reason: effectiveReason,
        });
      }
    }
  });
} catch (_) {}
let backendOutboxAckTimer = null;

function backendOutboxIdentity(entry) {
  const data = entry?.data || {};
  return [
    entry?.type || '', data.account_id || '', data.thread_id || '',
    data.fb_message_id || data.client_message_id || '', data.source || '',
    data.media_type || 'text', data.timestamp_ms || data.created_at || '',
    data.content || ''
  ].join('|');
}

function loadBackendOutbox() {
  if (!backendOutboxLoaded) {
    backendOutboxLoaded = chrome.storage.local.get([BACKEND_OUTBOX_STORAGE_KEY])
      .then((stored) => {
        const persisted = Array.isArray(stored?.[BACKEND_OUTBOX_STORAGE_KEY])
          ? stored[BACKEND_OUTBOX_STORAGE_KEY]
          : [];
        const combined = [...persisted, ...backendOutbox];
        const seen = new Set();
        backendOutbox = combined.filter((entry) => {
          const identity = backendOutboxIdentity(entry);
          if (seen.has(identity)) return false;
          seen.add(identity);
          return true;
        }).slice(-500);
        return backendOutbox;
      })
      .catch(() => backendOutbox);
  }
  return backendOutboxLoaded;
}

function persistBackendOutbox() {
  return chrome.storage.local.set({ [BACKEND_OUTBOX_STORAGE_KEY]: backendOutbox.slice(-500) }).catch(() => {});
}

function enqueueBackendPayload(type, data) {
  const entry = {
    type, data, queued_at: Date.now(),
    outbox_id: (globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`)
  };
  loadBackendOutbox().then(() => {
    const identity = backendOutboxIdentity(entry);
    if (!backendOutbox.some((candidate) => backendOutboxIdentity(candidate) === identity)) {
      backendOutbox.push(entry);
      if (backendOutbox.length > 500) backendOutbox.splice(0, backendOutbox.length - 500);
    }
    return persistBackendOutbox();
  }).catch(() => {});
}

async function flushBackendOutbox() {
  // Keep queued incoming messages until the server has bound this socket to
  // the Facebook account. A socket can be open before registration is ready.
  if (backendOutboxFlushInFlight || !backendAccountRegistered || !ws || ws.readyState !== WebSocket.OPEN) return;
  backendOutboxFlushInFlight = true;
  try {
    await loadBackendOutbox();
    const entry = backendOutbox[0];
    if (!entry) return;
    const data = entry?.data || {};
    if (!data.account_id && !user_id) return;
    if (!entry.outbox_id) {
      entry.outbox_id = (globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`);
      await persistBackendOutbox();
    }
    ws.send(JSON.stringify({
      type: entry.type,
      outbox_id: entry.outbox_id,
      data: { ...data, account_id: data.account_id || user_id }
    }));
    clearTimeout(backendOutboxAckTimer);
    backendOutboxAckTimer = setTimeout(() => {
      backendOutboxFlushInFlight = false;
      flushBackendOutbox().catch(() => {});
    }, 5000);
  } catch (error) {
    console.warn('[FB Engine] Không thể phát lại realtime outbox:', error?.message || error);
  } finally {
    if (!backendOutbox.length) backendOutboxFlushInFlight = false;
  }
}
const pendingSetupRegistrationAccounts = new Set();

function waitForPendingSetupCompletion(accountId, attempt = 0) {
  const accountKey = String(accountId || '');
  if (!accountKey || pendingSetupRegistrationAccounts.has(accountKey)) return;
  pendingSetupRegistrationAccounts.add(accountKey);

  const check = async () => {
    try {
      const tab = await getFacebookTab(accountKey);
      if (!tab?.id) throw new Error('MESSENGER_TAB_NOT_READY');
      const recoveryCheck = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const pattern = /kh\u00f4i ph\u1ee5c|restore (?:chat|message)|m\u00e3 pin|\bpin\b|secure storage/i;
          const recoveryDialogOpen = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].some((dialog) => {
            const rect = dialog.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const text = `${dialog.innerText || ''} ${dialog.getAttribute('aria-label') || ''}`;
            return pattern.test(text) || Boolean(dialog.querySelector('input[type="password"], input[inputmode="numeric"], input[autocomplete="one-time-code"]'));
          });
          return { recoveryDialogOpen };
        }
      });
      if (recoveryCheck?.[0]?.result?.recoveryDialogOpen) {
        throw new Error('MESSENGER_RECOVERY_DIALOG_OPEN');
      }
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => sessionStorage.removeItem('crm_pending_account_setup')
      }).catch(() => {});
      pendingSetupRegistrationAccounts.delete(accountKey);
      sendToBackend('REGISTER_ACCOUNT', {
        account_id: accountKey,
        fb_dtsg: fb_dtsg || '',
        pending_key: null,
        name: account_name || null, avatar_url: account_avatar_url || null
      });
      console.log(`[FB Engine] Setup/PIN completed; normal sync enabled for account=${accountKey}`);
    } catch (_) {
      pendingSetupRegistrationAccounts.delete(accountKey);
      if (attempt < 120) {
        setTimeout(() => waitForPendingSetupCompletion(accountKey, attempt + 1), 5000);
      }
    }
  };

  setTimeout(check, attempt === 0 ? 8000 : 0);
}
let fb_dtsg = null;
const TRUSTED_SEND_ADAPTER_VERSION = "trusted-send-v1";

// ── GraphQL template replay: bắt tin nhắn thread không cần mở tab ──
// Messenger trang đẩy delta tin nhắn xuống transport không thấy được từ
// trang, nên intercept WebSocket luôn cụt. Thay vào đó ghi lại body query
// GraphQL messenger.com dùng khi mở thread (CRM_QUERY_TEMPLATE từ injected),
// rồi phát lại cho thread sidebar vừa báo có tin mới — tin + URL media về
// trong ~1s, không điều hướng, server dedup theo mid + promote preview.
let crmGraphqlTemplate = null;
const crmFastFetchLastAt = new Map();

function bgDebug(data) {
  try { sendToBackend('CONTENT_DEBUG', { kind: 'bg', ...data }); } catch (_) {}
}

function handleCrmQueryTemplate(data) {
  if (!data || !data.doc_id || !data.variables || !Array.isArray(data.slots) || !data.slots.length) return;
  crmGraphqlTemplate = data;
  try { chrome.storage.session.set({ crmGraphqlTemplate: data }).catch(() => {}); } catch (_) {}
  console.log(`[FB Engine] 🧩 Bắt được GraphQL thread-messages template: doc_id=${data.doc_id} slots=${data.slots.join(',')}`);
  bgDebug({ stage: 'TEMPLATE_CAPTURED', doc_id: data.doc_id, slots: data.slots, page: data.page || '' });
}

function triggerGraphqlFastFetch(tabId, threads, senderUrl) {
  const list = (Array.isArray(threads) ? threads : []).filter((t) => t && t.thread_id);
  bgDebug({ stage: 'HINT', tab: tabId != null ? String(tabId) : null, url: String(senderUrl || '').substring(0, 80), template: Boolean(crmGraphqlTemplate), threads: list.slice(0, 8).map((t) => ({ id: String(t.thread_id).substring(0, 20), unread: Boolean(t.is_unread), out: Boolean(t.preview_is_outgoing), e2ee: Boolean(t.is_e2ee) })) });
  if (!crmGraphqlTemplate || !tabId) return;
  const now = Date.now();
  if (crmFastFetchLastAt.size > 400) crmFastFetchLastAt.clear();
  for (const t of list) {
    const key = String(t.thread_id);
    const last = crmFastFetchLastAt.get(key) || 0;
    if (now - last < 4000) continue;
    crmFastFetchLastAt.set(key, now);
    bgDebug({ stage: 'FAST_FETCH_DISPATCH', thread_id: key.substring(0, 20) });
    chrome.tabs.sendMessage(tabId, { type: 'CRM_FETCH_THREAD', data: { thread_id: key } }).catch(() => {});
  }
}

// Phát lại query thread-messages trên tab chat đang có sẵn thay vì navigate
// tab để scrape DOM: tin + URL ảnh/video về trong ~1s kể cả khi tab nền.
// Server giao SYNC_THREAD_MESSAGES (preview đổi / media hint) là bắn ngay;
// pass DOM history vẫn chạy sau như nguồn chuẩn, mid trùng bị dedupe.
function dispatchPersonalGraphqlFastFetch(threadId) {
  if (!crmGraphqlTemplate) return;
  const bare = extractBareThreadId(threadId);
  if (!bare) return;
  const now = Date.now();
  const last = crmFastFetchLastAt.get(bare) || 0;
  if (now - last < 4000) return;
  crmFastFetchLastAt.set(bare, now);
  (async () => {
    try {
      const accId = String(user_id || '');
      if (!accId) return;
      const chatTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(accId, 'chat'))
        || await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(accId, 'interaction'));
      if (!chatTab?.id) return;
      // Bộ nhớ trang mất template sau mỗi lần navigate; trả lại trước khi
      // giao việc để fetch đầu tiên sau reload vẫn chạy được.
      chrome.tabs.sendMessage(chatTab.id, { type: 'CRM_QUERY_TEMPLATE_RESTORE', data: crmGraphqlTemplate }).catch(() => {});
      bgDebug({ stage: 'FAST_FETCH_DISPATCH', thread_id: bare.substring(0, 24), tab: String(chatTab.id) });
      chrome.tabs.sendMessage(chatTab.id, { type: 'CRM_FETCH_THREAD', data: { thread_id: bare } }).catch(() => {});
    } catch (_) {}
  })();
}

try {
  chrome.storage.session.get('crmGraphqlTemplate').then((res) => {
    if (res?.crmGraphqlTemplate) crmGraphqlTemplate = res.crmGraphqlTemplate;
  }).catch(() => {});
} catch (_) {}
let user_id = null;
let account_name = null;
let account_avatar_url = null;
let lastMessengerTabDedupAt = 0;
let pending_key = null;
let reconnectTimer = null;
let reconnectDelay = 3000;

// Personal Messenger navigation is latest-click-wins per account. A slow
// navigation/sync for an older click must never move the tab back after the
// user has already selected another conversation.
const personalNavigationSequences = new Map();
// A single Messenger composer cannot process overlapping text/media sends.
// Keep one promise chain per Facebook account so repeated image/video sends
// finish in order instead of stealing each other's tab, focus or file input.
const personalSendChains = new Map();
// A queue envelope can be replayed after reconnect before the backend receives
// its acknowledgement. Dispatch each outbound attempt only once; a real retry
// receives a new outbound_attempt_id and is therefore still allowed.
const recentQueuedDispatchAttempts = new Map();
const QUEUED_DISPATCH_IDEMPOTENCY_MS = 10 * 60 * 1000;
// History navigation uses the same Messenger surface. Serialize requests per
// account so repeated wheel events wait for the active scrape instead of
// invalidating its navigation token and returning navigation_superseded.
const personalHistoryChains = new Map();
// Job cua operator (click/cuon) dang chiem tab history: job tin khach (priority)
// khong duoc gianh tab giua chung, neu khong navigation cua no keo tab di lam
// job cuon cua operator bi abort url_mismatch (log 2026-10-01 10:27:27-38).
const personalHistoryUserJobActive = new Map();
// A failed upload can leave Messenger's hidden attachment draft mounted in
// Track active Page tab navigation locks so background sweeps do not navigate
// the single Business Suite tab away while the user is chatting or sending messages.
const pageNavigationLockThreadId = new Map(); // page_id -> thread_id
const pageNavigationLockUntil = new Map();    // page_id -> timestamp ms

function extractBareThreadId(threadId) {
  if (!threadId) return '';
  const str = String(threadId).trim();
  const parts = str.split(':').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : str;
}

const dirtyAttachmentDraftTabs = new Set();

// ── Luồng DOM Business Suite cho chiến dịch Page (quá 24h) ────────────────
// Tab đang gửi tin chiến dịch được bảo vệ khỏi runTabAudit + dọn tab lúc
// REGISTER_ACCOUNT_ACK (nếu không, audit có thể giết tab giữa chừng).
const domSendProtectedTabIds = new Set();
// Mutex: 1 nick chỉ xử lý 1 tab Business Suite một lúc — các lệnh DOM khác
// (chiến dịch song song) xếp hàng tuần tự, không mở nhiều tab đâm nhau.
const pageDomSendChains = new Map();
function runPageDomSendSerialized(pageId, operation) {
  const key = String(pageId || 'page');
  const previous = pageDomSendChains.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  pageDomSendChains.set(key, current);
  current.finally(() => {
    if (pageDomSendChains.get(key) === current) pageDomSendChains.delete(key);
  }).catch(() => {});
  return current;
}
function withTimeout(promise, ms, code) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Hết thời gian chờ: ' + code);
      err.code = code;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}
const personalSendPendingCount = new Map();
function runPersonalSendSerialized(accountId, operation) {
  const key = String(accountId || user_id || 'default');
  personalSendPendingCount.set(key, (personalSendPendingCount.get(key) || 0) + 1);
  const previous = personalSendChains.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  personalSendChains.set(key, current);
  current.finally(() => {
    const rem = Math.max(0, (personalSendPendingCount.get(key) || 1) - 1);
    if (rem === 0) personalSendPendingCount.delete(key);
    else personalSendPendingCount.set(key, rem);
    if (personalSendChains.get(key) === current) personalSendChains.delete(key);
  }).catch(() => {});
  return current;
}

const tabDebuggerChains = new Map();
function runTabDebuggerSerialized(tabId, operation) {
  const key = String(tabId || 'default');
  const previous = tabDebuggerChains.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  tabDebuggerChains.set(key, current);
  current.finally(() => {
    if (tabDebuggerChains.get(key) === current) tabDebuggerChains.delete(key);
  }).catch(() => {});
  return current;
}

async function attachTabDebuggerWithRetry(target) {
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (err) {
    if (/already attached/i.test(String(err?.message || ''))) {
      try { await chrome.debugger.detach(target); } catch (_) {}
      await new Promise((r) => setTimeout(r, 50));
      await chrome.debugger.attach(target, '1.3');
    } else {
      throw err;
    }
  }
}
function runPersonalHistorySerialized(accountId, operation, isPriority = false, isUserJob = false) {
  const key = String(accountId || user_id || 'default');
  const userJobOccupiesLane = !isUserJob && personalHistoryUserJobActive.get(key) === true;
  if (isPriority && userJobOccupiesLane) {
    // Tin khach toi khi operator dang click/cuon: xep hang sau, khong gianh tab.
    bgDebug({ stage: 'SYNC_DEFERRED', lane: key, why: 'user_job_occupies_history_lane' });
  } else if (isPriority) {
    personalHistoryChains.delete(key);
  }
  // 2026-10-03: da bo takeover "tin khach gianh lane sau 15s" - sidebar_incoming
  // khong con dieu huong tab history ca nhan (bump chay o server), khong con
  // job nao can kick token cua job operator nua.
  const previous = personalHistoryChains.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  personalHistoryChains.set(key, current);
  if (isUserJob) personalHistoryUserJobActive.set(key, true);
  current.finally(() => {
    if (isUserJob) personalHistoryUserJobActive.delete(key);
    if (personalHistoryChains.get(key) === current) personalHistoryChains.delete(key);
  }).catch(() => {});
  return current;
}

// A Chrome scripting/navigation promise can occasionally never settle while
// Messenger remounts its virtualized tree. Release the serialized history lane
// after a bounded wait and invalidate the old navigation token so realtime
// customer replies are not trapped behind it for one or two minutes.
const pageBatchSeenAt = new Map(); // thread_id -> last PAGE_THREAD_MESSAGES_SYNCED_V1 relay time
function runPersonalHistoryWithDeadline(historyKey, data, operation) {
  const mode = String(data?.mode || 'initial');
  // 2026-09-29: page scans took 20-40s per thread (background tabs render
  // throttled), so the 18s deadline fired mid-scan and reported successful
  // syncs as extension_history_timeout - the SW console caught a batch
  // committing AFTER its own deadline had already failed it. Tab activation
  // shrinks the cycle; keep the deadline above the real one - it releases
  // the lane, it must not cut a working scan. The server's 120s timeout
  // still bounds genuinely stuck operations.
  const timeoutMs = mode === 'older' ? 60000 : 45000;
  const startedAt = Date.now();
  let timeout = null;
  const timedOperation = Promise.resolve().then(operation);
  const deadline = new Promise((resolve) => {
    timeout = setTimeout(() => {
      beginPersonalNavigation(historyKey);
      const batchAt = data?.thread_id ? pageBatchSeenAt.get(String(data.thread_id)) || 0 : 0;
      if (batchAt > startedAt) {
        // 2026-09-29: batches for THIS thread arrived while we waited - the
        // scan is alive and delivering. Reporting a failure here marked
        // successful syncs as FAILED and triggered duplicate rescans.
        console.log(`[FB Engine] [HISTORY] Deadline reached but batches are flowing for thread=${data?.thread_id} - not reporting failure`);
        resolve({ timed_out: true });
        return;
      }
      sendToBackend('THREAD_MESSAGES_SYNCED', {
        account_id: data?.account_id || user_id,
        thread_id: data?.thread_id,
        messages: [],
        reason: 'extension_history_timeout',
        mode: data?.mode || 'initial',
        cursor: data?.cursor || null
      });
      console.warn('[FB Engine] [HISTORY] Released stalled sync lane:', historyKey, data?.thread_id);
      resolve({ timed_out: true });
    }, timeoutMs);
  });
  return Promise.race([timedOperation, deadline]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}
// While CRM deliberately navigates/scrolls the visible Messenger tab, its
// MutationObserver must be treated as history replay, not realtime input.
const manualHistoryTabOwners = new Map();
// The Messenger URL changes before React always replaces the virtualized rows.
// Keep the last CRM-owned conversation per tab so a request for another person
// gets a clean viewport instead of scrolling the previous person's row cache.
const crmHistoryThreadByTab = new Map();
function beginPersonalNavigation(accountId) {
  const key = String(accountId || 'default');
  const next = (personalNavigationSequences.get(key) || 0) + 1;
  personalNavigationSequences.set(key, next);
  return { key, sequence: next };
}
function isPersonalNavigationCurrent(token) {
  return !token || personalNavigationSequences.get(token.key) === token.sequence;
}

async function dispatchTrustedEnter(tabId) {
  return runTabDebuggerSerialized(tabId, async () => {
    const target = { tabId };
    try {
      await attachTabDebuggerWithRetry(target);
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      return { success: true };
    } catch (error) {
      const domFallback = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const SEND_ARIA_RE = /^(?:nhấn enter để gửi|press enter to send|gửi tin nhắn|send(?:\s+a)?\s+message|gửi|send)$/i;
          const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label], button[title], [role="button"][title]')]
            .find((el) => {
              const r = el.getBoundingClientRect?.();
              if (!r || r.width <= 0 || r.height <= 0) return false;
              const lbl = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
              return SEND_ARIA_RE.test(lbl) && !/thích|like|sticker|emoji|thumbs/i.test(lbl);
            });
          if (btn) {
            btn.click();
            return { success: true, method: 'dom_send_btn_fallback' };
          }
          return { success: false };
        }
      }).then((rows) => rows?.[0]?.result || null).catch(() => null);
      if (domFallback?.success) return domFallback;
      return { success: false, error: error.message, error_code: 'CDP_ENTER_FAILED' };
    } finally {
      try { await chrome.debugger.detach(target); } catch (error) {}
    }
  });
}

// Ensures the message composer box has focus before a trusted Enter is
// dispatched via CDP. After chrome.debugger.detach() the browser can
// silently move keyboard focus to whatever element is "next" in tab order –
// which on Messenger is often the 👍 Like button sitting beside the text
// input.  Firing Enter on that element sends a Like reaction instead of
// submitting the typed message.  Re-focusing here prevents that.
async function dispatchTrustedPointerClick(tabId, point) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return { success: false, error: 'Invalid trusted-click coordinates', error_code: 'CDP_CLICK_POINT_INVALID' };
  }
  return runTabDebuggerSerialized(tabId, async () => {
    const target = { tabId };
    try {
      await attachTabDebuggerWithRetry(target);
      // mouseMoved trước press/release: FB Business Suite chỉ mở thread khi
      // nhận đủ chuỗi di chuyển + nhấn chuột thật (CDP isTrusted) - thiếu
      // mouseMoved, click không được tính là tương tác chuột hoàn chỉnh.
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: point.x, y: point.y
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1
      });
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message, error_code: 'CDP_POINTER_CLICK_FAILED' };
    } finally {
      try { await chrome.debugger.detach(target); } catch (error) {}
    }
  });
}

async function dispatchTrustedHistoryWheel(tabId, point, deltaY) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return { success: false, error_code: 'CDP_WHEEL_POINT_INVALID' };
  }
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: point.x,
      y: point.y,
      deltaX: 0,
      deltaY: Number(deltaY) || -900,
      modifiers: 0,
      pointerType: 'mouse'
    });
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message, error_code: 'CDP_HISTORY_WHEEL_FAILED' };
  } finally {
    try { await chrome.debugger.detach(target); } catch (_) {}
  }
}
async function resetFailedMessengerComposerDraft(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: async () => {
        const visible = (element) => {
          const rect = element?.getBoundingClientRect?.();
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        };
        const textboxes = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((element) => {
            if (!visible(element)) return false;
            const label = String(element.getAttribute('aria-label') || '').toLowerCase();
            return !label.includes('search') && !label.includes('tìm kiếm');
          })
          .sort((left, right) => {
            const a = left.getBoundingClientRect();
            const b = right.getBoundingClientRect();
            return (b.width * b.height) - (a.width * a.height);
          });
        const composer = textboxes[0] || null;
        if (composer) {
          composer.focus();
          try {
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
          } catch (_) {}
          composer.textContent = '';
          composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
        }
        const composerRect = composer?.getBoundingClientRect?.() || { top: window.innerHeight * 0.65 };
        const removalPattern = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo|media)|(?:file|tệp|ảnh|hình|video|attachment|photo|media).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
        const getControlLbl = (el) => [
          el?.getAttribute?.('aria-label') || '',
          el?.getAttribute?.('title') || '',
          el?.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
          el?.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
          el?.querySelector?.('title')?.textContent || ''
        ].map((s) => String(s || '').trim()).filter(Boolean).join(' ').trim();
        const rawControls = [...document.querySelectorAll('button, [role="button"]')]
          .filter((element) => {
            if (!visible(element)) return false;
            const rect = element.getBoundingClientRect();
            if (rect.top < composerRect.top - 600) return false;
            return removalPattern.test(getControlLbl(element));
          });
        const controls = rawControls.filter((el) => !rawControls.some((other) => other !== el && other.contains(el)));
        controls.forEach((element) => element.click());
        document.querySelectorAll('input[type="file"]').forEach((inp) => {
          try { inp.value = ''; } catch (_) {}
        });
        await new Promise((resolve) => setTimeout(resolve, 350));
        const staleSendControl = [...document.querySelectorAll('button, [role="button"]')].some((el) => {
          if (!visible(el)) return false;
          const lbl = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
          return /^(?:nhấn enter để gửi|press enter to send|gửi tin nhắn|send(?:\s+a)?\s+message|gửi|send)$/i.test(lbl);
        });
        return { success: Boolean(composer) && !staleSendControl, removed_controls: controls.length, composer_found: Boolean(composer), stale_send_control: staleSendControl };
      }
    });
    let cleaned = result?.[0]?.result || { success: false };
    if (!cleaned.success) {
      await chrome.tabs.reload(tabId).catch(() => null);
      await Promise.race([waitForTabComplete(tabId, 10000), delay(2500)]);
      cleaned = { ...cleaned, success: true, reloaded: true };
    }
    sendToBackend('COMPOSER_DEBUG', { stage: 'failed_media_draft_cleanup', ...cleaned });
    return cleaned;
  } catch (error) {
    const failed = { success: false, error: error?.message || 'Unable to clean failed media draft' };
    sendToBackend('COMPOSER_DEBUG', { stage: 'failed_media_draft_cleanup', ...failed });
    return failed;
  }
}

async function isolateFailedMediaDraftBeforeSend(tabId) {
  const mustClean = dirtyAttachmentDraftTabs.has(tabId);
  // A normal empty Messenger composer can still expose a visible Send control.
  // Treating that control alone as a stale attachment draft reloads/clears the
  // composer before the next plain-text send and can turn a valid text into a
  // false retry. Only a media attempt that actually failed marks this tab dirty.
  if (!mustClean) return { success: true, cleaned: false };
  const cleanup = await resetFailedMessengerComposerDraft(tabId);
  if (!cleanup?.success) {
    const error = new Error(cleanup?.error || 'Unable to isolate failed media draft');
    error.code = 'STALE_MEDIA_DRAFT_CLEANUP_FAILED';
    throw error;
  }
  dirtyAttachmentDraftTabs.delete(tabId);
  return { ...cleanup, cleaned: true };
}

async function resetFailedBusinessSuiteComposerDraft(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return Boolean(r && r.width > 0 && r.height > 0);
        };

        // 1. Clear any stuck text inside contenteditable composer
        const textboxes = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((el) => {
            if (!visible(el)) return false;
            const label = String(el.getAttribute('aria-label') || '').toLowerCase();
            return !label.includes('search') && !label.includes('tìm kiếm');
          });
        for (const box of textboxes) {
          if (box.innerText && box.innerText.trim()) {
            box.focus();
            try {
              document.execCommand('selectAll', false, null);
              document.execCommand('delete', false, null);
            } catch (_) {}
            box.textContent = '';
            box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
          }
        }

        // 2. Dismiss or remove any suggested reply / draft chips / attachment chips
        const dismissButtons = [...document.querySelectorAll('button, [role="button"]')]
          .filter((el) => {
            if (!visible(el)) return false;
            const label = (el.getAttribute('aria-label') || '').toLowerCase();
            const title = (el.getAttribute('title') || '').toLowerCase();
            const text = (el.textContent || '').trim().toLowerCase();
            const combined = `${label} ${title} ${text}`;
            return /^(?:đóng|close|xóa|gỡ|remove|dismiss|huỷ|hủy)$/i.test(combined) ||
                   /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|gợi ý|draft)/i.test(combined);
          });

        let clickedCount = 0;
        for (const btn of dismissButtons) {
          const r = btn.getBoundingClientRect();
          if (r.top > window.innerHeight * 0.4) {
            btn.click();
            clickedCount++;
          }
        }

        return { success: true, cleared_boxes: textboxes.length, dismissed_buttons: clickedCount };
      }
    });
    const cleaned = result?.[0]?.result || { success: false };
    sendToBackend('COMPOSER_DEBUG', { stage: 'business_suite_draft_cleanup', ...cleaned });
    return cleaned;
  } catch (error) {
    return { success: false, error: error.message };
  }
}


async function waitForMessengerAttachmentReady(tabId, attachmentOrManifest) {
  const items = Array.isArray(attachmentOrManifest) ? attachmentOrManifest : [attachmentOrManifest];
  const hasVideo = items.some((item) => item?.media_type === 'video' || String(item?.mime_type || '').startsWith('video/'));
  const byteSize = items.reduce((sum, item) => sum + Number(item?.byte_size || 0), 0);
  // Ảnh trước đây cứng 30s - upload xong nhưng DOM ready chưa thỏa trong khung
  // này là văng ATTACHMENT_UPLOAD_TIMEOUT dù file đã nằm trong composer. Giờ ảnh
  // co giãn theo dung lượng (min 45s, trần 120s).
  // Video: Facebook xử lý phía server rất lâu (bandicam 9MB thực tế vượt
  // trần 120s cũ) - co giãn chậm hơn theo dung lượng, tối đa 5 phút.
  const timeoutMs = hasVideo
    ? Math.min(300000, Math.max(60000, 30000 + Math.ceil(byteSize / (100 * 1024)) * 1000))
    : Math.min(120000, Math.max(45000, 12000 + Math.ceil(byteSize / (256 * 1024)) * 1000));
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  let readyStreak = 0;
  const probeReady = () => chrome.scripting.executeScript({
      target: { tabId },
      func: (expectVideo) => {
        const visible = (element) => {
          const rect = element?.getBoundingClientRect?.();
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        };
        const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((element) => {
            if (!visible(element)) return false;
            const label = String(element.getAttribute('aria-label') || '').toLowerCase();
            return !label.includes('search') && !label.includes('tìm kiếm');
          })
          .sort((left, right) => {
            const a = left.getBoundingClientRect();
            const b = right.getBoundingClientRect();
            return (b.width * b.height) - (a.width * a.height);
          })[0] || null;
        const composerRect = composer?.getBoundingClientRect?.() || null;
        const mainEl = composer?.closest?.('[role="main"]') || document.querySelector('div[role="main"]');
        const mainRect = mainEl?.getBoundingClientRect?.() || null;
        const nearComposer = (element) => {
          if (!visible(element)) return false;
          if (!composerRect) return true;
          const rect = element.getBoundingClientRect();
          const centerX = rect.left + rect.width / 2;
          const minX = mainRect && mainRect.width > 0 ? mainRect.left - 40 : composerRect.left - 160;
          const maxX = mainRect && mainRect.width > 0 ? mainRect.right + 40 : window.innerWidth;
          return rect.bottom >= composerRect.top - 650 &&
            rect.top <= composerRect.bottom + 140 &&
            centerX >= minX &&
            centerX <= maxX;
        };
        const getControlLabel = (el) => {
          if (!el) return '';
          const parts = [
            el.getAttribute?.('aria-label') || '',
            el.getAttribute?.('title') || '',
            el.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
            el.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
            el.querySelector?.('title')?.textContent || ''
          ].map((s) => String(s || '').trim()).filter(Boolean);
          return parts.join(' ').trim();
        };
        const isNotLikeControl = (el) => {
          if (!el) return false;
          const combined = getControlLabel(el).toLowerCase();
          return !/thích|like|cảm xúc|sticker|emoji|thả tim|biểu tượng|nhãn dán|icon|thumbs/i.test(combined);
        };
        const SEND_ARIA_RE = /(?:nhấn|bấm)\s+(?:phím\s+)?enter\s+để\s+gửi|press\s+enter\s+to\s+send|gửi\s+tin\s+nhắn|send(?:\s+a)?\s+message|^(?:gửi|send)$/i;
        let sendButton = [...document.querySelectorAll('button, [role="button"]')].find((element) => {
          if (!nearComposer(element) || element.disabled || element.getAttribute('aria-disabled') === 'true' || !isNotLikeControl(element)) return false;
          const lbl = getControlLabel(element);
          return Boolean(lbl) && SEND_ARIA_RE.test(lbl);
        });
        if (!sendButton) {
          sendButton = [...document.querySelectorAll('button, [role="button"]')].find((el) =>
            nearComposer(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && isNotLikeControl(el) &&
            /^(Gửi|Send)$/i.test((el.textContent || '').trim())
          );
        }
        const busy = [...document.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].filter(nearComposer).length;
        const uploadLabels = [...document.querySelectorAll('[aria-label]')]
          .filter((element) => nearComposer(element) && /đang (?:tải|gửi|xử lý)|uploading|processing video/i.test(element.getAttribute('aria-label') || '')).length;
        const stagedVideoInput = expectVideo && [...document.querySelectorAll('input[type="file"]')].some((input) =>
          [...(input.files || [])].some((file) => String(file?.type || '').startsWith('video/'))
        );
        const removalChipRe = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo)|(?:file|tệp|ảnh|hình|video|attachment|photo).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
        const hasStagedPreview = [...document.querySelectorAll('img[src^="blob:"], video')].some(nearComposer) ||
          [...document.querySelectorAll('button, [role="button"]')].some((el) =>
            nearComposer(el) && removalChipRe.test(getControlLabel(el))
          );
        // The enabled composer Send control OR a verified staged preview with
        // zero upload/busy indicators confirms the attachment is ready to send.
        return {
          ready: (Boolean(sendButton) || hasStagedPreview || stagedVideoInput) && busy === 0 && uploadLabels === 0,
          send_found: Boolean(sendButton),
          has_staged_preview: Boolean(hasStagedPreview),
          staged_video_input: Boolean(stagedVideoInput),
          busy,
          upload_labels: uploadLabels
        };
      },
      args: [hasVideo]
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);

  let firstReadyAt = 0;
  while (Date.now() < deadline) {
    lastState = await probeReady();
    readyStreak = lastState?.ready ? readyStreak + 1 : 0;
    if (lastState?.ready && !firstReadyAt) firstReadyAt = Date.now();
    if (!lastState?.ready) firstReadyAt = 0;
    // Video cần trụ 8s liên tục; ảnh khi chưa match send_found mà dựa trên
    // has_staged_preview thì chờ trụ 1.2s để đảm bảo upload preview đã xong hẳn.
    const requiredDwellMs = hasVideo ? 8000 : (lastState?.send_found ? 0 : 1200);
    const dwellOk = requiredDwellMs === 0 || (firstReadyAt && Date.now() - firstReadyAt >= requiredDwellMs);
    if (readyStreak >= (hasVideo ? 2 : 1) && dwellOk) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'attachment_ready', dwell_ms: firstReadyAt ? Date.now() - firstReadyAt : 0, timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...lastState });
      return lastState;
    }
    await delay(hasVideo ? 150 : 100);
  }

  // Hết hạn lần 1: thăm dò lại một nhịp 10s với điều kiện nới lỏng - CHỈ cho
  // ảnh. Nút Gửi của video có lúc bật sớm trong lúc Facebook còn xử lý, submit
  // lúc đó là mất tin; video phải chờ đủ chỉ báo sẵn sàng trong ngân sách dài.
  if (!hasVideo) {
  sendToBackend('COMPOSER_DEBUG', { stage: 'attachment_ready_first_timeout', timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...(lastState || {}) });
  const reprobeDeadline = Date.now() + 10000;
  while (Date.now() < reprobeDeadline) {
    lastState = await probeReady();
    if (lastState?.send_found) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'attachment_ready_after_reprobe', timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...lastState });
      return lastState;
    }
    await delay(200);
  }
  }

  const error = new Error('Messenger chưa tải xong file đính kèm để gửi');
  error.code = 'ATTACHMENT_UPLOAD_TIMEOUT';
  sendToBackend('COMPOSER_DEBUG', { stage: 'attachment_ready_timeout', timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...(lastState || {}) });
  throw error;
}

async function waitForBusinessSuiteAttachmentReady(tabId, attachmentOrManifest) {
  if (!attachmentOrManifest) return null;
  const items = Array.isArray(attachmentOrManifest) ? attachmentOrManifest : [attachmentOrManifest];
  const hasVideo = items.some((item) => item?.media_type === 'video' || String(item?.mime_type || '').toLowerCase().startsWith('video/'));
  const byteSize = items.reduce((sum, item) => sum + Number(item?.byte_size || 0), 0);
  // Ảnh co giãn theo dung lượng (min 45s, trần 120s); video chậm hơn và tối
  // đa 5 phút - Facebook xử lý video phía server lâu (thực tế bandicam 9MB
  // vượt trần 120s cũ).
  const timeoutMs = hasVideo
    ? Math.min(300000, Math.max(60000, 30000 + Math.ceil(byteSize / (100 * 1024)) * 1000))
    : Math.min(120000, Math.max(45000, 15000 + Math.ceil(byteSize / (256 * 1024)) * 1000));
  const deadline = Date.now() + timeoutMs;
  const basenames = items.map((i) => (i?.local_path || i?.name || '').split(/[\\/]/).pop()).filter(Boolean);
  let lastState = null;
  let readyStreak = 0;
  let firstReadyAt = 0;

  while (Date.now() < deadline) {
    lastState = await chrome.scripting.executeScript({
      target: { tabId },
      func: (searchNames, expectVideo) => {
        const uploader = typeof FbPageVideoUploader !== 'undefined' ? FbPageVideoUploader : null;
        if (uploader && typeof uploader.evaluateBusinessSuiteUploadState === 'function') {
          return uploader.evaluateBusinessSuiteUploadState(document, searchNames, expectVideo);
        }

        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        const composerCandidates = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')];
        const composer = composerCandidates
          .filter((el) => {
            if (!visible(el)) return false;
            const label = String(el.getAttribute('aria-label') || '').toLowerCase();
            return !label.includes('search') && !label.includes('tìm kiếm');
          })
          .sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return (rb.width * rb.height) - (ra.width * ra.height);
          })[0] || null;

        const scope = (composer && typeof composer.closest === 'function')
          ? (composer.closest('[role="main"], form, [data-surface*="composer"], footer') || document.body)
          : document.body;

        const SEND_SELECTOR = 'button[aria-label="Nhấn Enter để gửi"], [role="button"][aria-label="Nhấn Enter để gửi"], ' +
          'button[aria-label="Gửi"], [role="button"][aria-label="Gửi"], ' +
          'button[aria-label="Send"], [role="button"][aria-label="Send"], ' +
          'button[aria-label="Gửi tin nhắn"], [role="button"][aria-label="Gửi tin nhắn"]';

        const isNotLikeButton = (el) => {
          if (!el) return false;
          const label = (el.getAttribute('aria-label') || '').toLowerCase();
          const title = (el.getAttribute('title') || '').toLowerCase();
          return !/thích|like|cảm xúc|sticker|emoji|thả tim|biểu tượng|nhãn dán|icon|thumbs/i.test(label + ' ' + title);
        };

        const isReadySendButton = (el) => el && visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && isNotLikeButton(el);

        let sendButton = [...scope.querySelectorAll(SEND_SELECTOR)].find(isReadySendButton);
        if (!sendButton) {
          sendButton = [...scope.querySelectorAll('button, [role="button"]')].find((el) =>
            isReadySendButton(el) && /^(Gửi|Send)$/i.test((el.textContent || '').trim())
          );
        }

        const busyElements = [...scope.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].filter(visible);
        const uploadLabels = [...scope.querySelectorAll('[aria-label]')].filter((el) =>
          visible(el) && /đang (?:tải|gửi|xử lý)|uploading|processing/i.test(el.getAttribute('aria-label') || '')
        );
        const spinnerElements = [...scope.querySelectorAll('svg circle[stroke-dasharray], [class*="loading" i], [class*="spinner" i]')].filter(visible);
        const totalBusy = busyElements.length + uploadLabels.length + spinnerElements.length;

        const videos = scope.querySelectorAll('video, [role="img"][aria-label*="video" i]');
        const blobImages = scope.querySelectorAll('img[src^="blob:"]');
        const stagedFileInput = [...scope.querySelectorAll('input[type="file"]')].some((inp) =>
          [...(inp.files || [])].length > 0
        );

        const names = (searchNames || []).filter(Boolean);
        const haystacks = [scope.innerText || ''];
        scope.querySelectorAll('[aria-label]').forEach((el) => haystacks.push(el.getAttribute('aria-label') || ''));
        const text = haystacks.join('\n');
        const matchedNames = names.filter((name) => text.includes(name));

        const hasStagedMedia = videos.length > 0 || blobImages.length > 0 || stagedFileInput || matchedNames.length > 0;
        const ready = Boolean(sendButton) && totalBusy === 0 && (hasStagedMedia || Boolean(sendButton));

        return {
          ready,
          send_found: Boolean(sendButton),
          has_staged_media: hasStagedMedia,
          busy: totalBusy,
          matched_names: matchedNames
        };
      },
      args: [basenames, hasVideo]
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);

    readyStreak = lastState?.ready ? readyStreak + 1 : 0;
    if (lastState?.ready && !firstReadyAt) firstReadyAt = Date.now();
    if (!lastState?.ready) firstReadyAt = 0;
    // Video: chờ trụ 8s liên tục như bản Messenger tab (nút Gửi bật sớm).
    const dwellOk = !hasVideo || (firstReadyAt && Date.now() - firstReadyAt >= 8000);
    if (readyStreak >= (hasVideo ? 2 : 1) && dwellOk) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'page_attachment_ready', dwell_ms: firstReadyAt ? Date.now() - firstReadyAt : 0, timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...lastState });
      return lastState;
    }
    await delay(hasVideo ? 250 : 150);
  }

  // Thăm dò lại một nhịp 10s với điều kiện nới lỏng (nút Gửi đã bật là đủ) -
  // CHỈ cho ảnh: nút Gửi của video bật sớm khi Facebook còn xử lý.
  if (!hasVideo) {
  sendToBackend('COMPOSER_DEBUG', { stage: 'page_attachment_ready_first_timeout', timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...(lastState || {}) });
  const bsReprobeDeadline = Date.now() + 10000;
  while (Date.now() < bsReprobeDeadline) {
    lastState = await chrome.scripting.executeScript({
      target: { tabId },
      func: (searchNames, expectVideo) => {
        const visible = (element) => {
          const rect = element?.getBoundingClientRect?.();
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        };
        const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter(visible)
          .sort((left, right) => {
            const a = left.getBoundingClientRect();
            const b = right.getBoundingClientRect();
            return b.width * b.height - a.width * a.height;
          })[0] || null;
        const nearComposer = (element) => {
          if (!composer || !element) return true;
          const a = composer.getBoundingClientRect();
          const b = element.getBoundingClientRect();
          return Math.abs(a.bottom - b.bottom) < 260;
        };
        const sendButton = [...document.querySelectorAll('[role="button"], button')]
          .filter(nearComposer)
          .find((element) => /^(Gửi|Send)$/i.test(String(element.getAttribute('aria-label') || element.textContent || '').trim()));
        return { send_found: Boolean(sendButton) };
      },
      args: [basenames, hasVideo]
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);
    if (lastState?.send_found) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'page_attachment_ready_after_reprobe', timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...lastState });
      return lastState;
    }
    await delay(250);
  }
  }

  const error = new Error('Business Suite chưa tải xong file đính kèm để gửi');
  error.code = 'ATTACHMENT_UPLOAD_TIMEOUT';
  sendToBackend('COMPOSER_DEBUG', { stage: 'page_attachment_ready_timeout', timeout_ms: timeoutMs, byte_size: byteSize, has_video: hasVideo, ...(lastState || {}) });
  throw error;
}

async function refocusComposer(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const candidates = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .map((el) => {
            const rect = el.getBoundingClientRect();
            const label = (el.getAttribute('aria-label') || '').toLowerCase();
            const isSearch = label.includes('search') || label.includes('tìm kiếm');
            const isContentEditable = el.getAttribute('contenteditable') === 'true';
            return { el, rect, isSearch, isContentEditable, area: rect.width * rect.height };
          })
          .filter((candidate) => candidate.rect.width > 0 && candidate.rect.height > 0 && !candidate.isSearch);
        if (!candidates.length) return { success: false, error: 'Không tìm thấy ô soạn tin đang hiển thị' };
        const contentEditableCandidates = candidates.filter((candidate) => candidate.isContentEditable);
        const pool = contentEditableCandidates.length ? contentEditableCandidates : candidates;
        pool.sort((left, right) => right.area - left.area);
        const box = pool[0].el;
        box.focus();
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(box);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        return { success: document.activeElement === box, candidateCount: candidates.length, chosenArea: pool[0].area };
      }
    });
    const focused = result?.[0]?.result || { success: false, error: 'Không có kết quả focus' };
    sendToBackend('COMPOSER_DEBUG', { stage: 'refocus_before_enter', ...focused });
    await new Promise((resolve) => setTimeout(resolve, 120));
    return focused;
  } catch (error) {
    const failure = { success: false, error: error?.message || 'Lỗi focus composer' };
    sendToBackend('COMPOSER_DEBUG', { stage: 'refocus_before_enter', ...failure });
    return failure;
  }
}
async function dispatchTrustedText(tabId, text) {
  return runTabDebuggerSerialized(tabId, async () => {
    const target = { tabId };
    try {
      await attachTabDebuggerWithRetry(target);
      await chrome.debugger.sendCommand(target, 'Input.insertText', { text });
      return { success: true };
    } catch (error) {
      // Fallback to execCommand('insertText') if another debugger is attached
      const fallback = await chrome.scripting.executeScript({
        target: { tabId },
        func: (txt) => {
          try {
            const active = document.activeElement;
            if (active && (active.isContentEditable || active.getAttribute('role') === 'textbox')) {
              const ok = document.execCommand('insertText', false, txt);
              if (ok) return { success: true, method: 'execCommand' };
            }
          } catch (_) {}
          return { success: false };
        },
        args: [String(text || '')]
      }).then((r) => r?.[0]?.result).catch(() => null);
      if (fallback?.success) return { success: true, method: 'execCommand_fallback' };
      return { success: false, error: error.message, error_code: 'CDP_INSERT_TEXT_FAILED' };
    } finally {
      try { await chrome.debugger.detach(target); } catch (error) {}
    }
  });
}

const WS_URLS = ['ws://127.0.0.1:5050/extension', 'ws://localhost:5050/extension'];
let currentWsIndex = 0;

// Was previously declared INSIDE connectWebSocket() - since that function
// runs again on every reconnect, each reconnect registered a brand new
// chrome.cookies.onChanged listener and a brand new setInterval on top of
// whichever ones were already running, so the number of live 2-second
// timers (each capable of firing REGISTER_ACCOUNT) only ever grew. Moved out
// here so this is set up exactly once for the service worker's lifetime.
// Also: the REGISTER_ACCOUNT send below was unconditional on every 2-second
// tick regardless of whether the user actually changed - together with the
// duplicate-timer bug this is what flooded the server with REGISTER_ACCOUNT
// (and everything it broadcasts) roughly once a second.
// Lấy tên + avatar của chính tài khoản đang đăng nhập (operator). Server lưu
// qua COALESCE nên chỉ điền chỗ còn trống/thay thế tên generic. Chạy tối đa
// một lần cho mỗi user mỗi phiên service worker; thất bại thì cho thử lại.
const ownProfileFetchedFor = new Set();
// Đặt true khi profile đã lấy được nhưng backend chưa sẵn sàng nhận (race với
// REGISTER_ACCOUNT đầu tiên) - vòng cookie-check 2s sẽ gửi lại khi đủ điều kiện.
let ownProfileSendPending = false;
let account_avatar_data_uri = '';
function decodeFbHtmlEntities(value) {
  let str = String(value || '');
  if (!str.includes('&')) return str;
  str = str.replace(/&amp;(?=#(?:x[0-9a-fA-F]+|\d+);)/gi, '&');
  return str
    .replace(/&#x([0-9a-fA-F]+);/gi, (match, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}
function decodeFbJsonEscaped(value) {
  if (!value) return '';
  try { return JSON.parse(`"${value}"`); } catch (_) { return decodeFbHtmlEntities(value); }
}
async function resolveBestAccountAvatarPayload(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return null;
  if (url.startsWith('data:image/')) return url;
  if (!/^https?:\/\//i.test(url)) return null;
  if (account_avatar_data_uri && url === account_avatar_url) return account_avatar_data_uri;
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (res.ok) {
      const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
      if (/^image\//i.test(contentType)) {
        const buf = await res.arrayBuffer();
        if (buf.byteLength > 300 && buf.byteLength <= 512 * 1024) {
          const bytes = new Uint8Array(buf);
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
          }
          const dataUri = `data:${contentType};base64,${btoa(binary)}`;
          if (url === account_avatar_url) account_avatar_data_uri = dataUri;
          return dataUri;
        }
      }
    }
  } catch (_) {}
  return url;
}
function extractOwnProfileFromHtmlText(html, accountId) {
  const safeId = String(accountId || '').replace(/[^0-9]/g, '');
  if (!html || !safeId) return { name: '', avatar: '' };
  const genericNameRe = /^(?:facebook|messenger|meta|meta business suite|trang cá nhân|profile|người dùng facebook|log in|đăng nhập)\s*(?:\|.*)?$/i;
  let foundName = '';
  let foundAvatar = '';

  const jsonNamePatterns = [
    new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"ACCOUNT_ID":"${safeId}"[^{}]{0,600}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"NAME":"((?:\\\\.|[^"\\\\])*)"[^{}]{0,600}?"ACCOUNT_ID":"${safeId}"`),
    new RegExp(`"ACCOUNT_ID":"${safeId}"[^{}\\]\\[]{0,400}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"__typename":"User"[^{}]{0,180}?"id":"${safeId}"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"id":"${safeId}"[^{}]{0,180}?"__typename":"User"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"userID":"${safeId}"[^{}]{0,300}?"name":"((?:\\\\.|[^"\\\\])*)"`)
  ];
  for (const pat of jsonNamePatterns) {
    const m = html.match(pat);
    const cand = decodeFbJsonEscaped(m?.[1] || '').trim();
    if (cand && cand.length <= 100 && !genericNameRe.test(cand)) {
      foundName = cand;
      break;
    }
  }
  if (!foundName) {
    const ogName = html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i)
      || html.match(/<meta\s+content="([^"]*)"\s+property="og:title"/i);
    const titleTag = !ogName ? html.match(/<title[^>]*>([^<]+)<\/title>/i) : null;
    const cand = ogName
      ? decodeFbHtmlEntities(ogName[1]).trim()
      : (titleTag ? decodeFbHtmlEntities(titleTag[1]).replace(/\s*[|\-–]\s*Facebook\s*$/i, '').replace(/^\(\d+\)\s*/, '').trim() : '');
    if (cand && cand.length <= 100 && !genericNameRe.test(cand)) foundName = cand;
  }

  const jsonAvatarPatterns = [
    new RegExp(`"id":"${safeId}"[^{}]{0,700}?"profilePicLarge":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"id":"${safeId}"[^{}]{0,700}?"profile_picture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"id":"${safeId}"[^{}]{0,700}?"profilePicture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"ACCOUNT_ID":"${safeId}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"[^{}\\]\\[]{0,500}?"ACCOUNT_ID":"${safeId}"`),
    new RegExp(`"USER_ID":"${safeId}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`)
  ];
  for (const pat of jsonAvatarPatterns) {
    const m = html.match(pat);
    const cand = decodeFbJsonEscaped(m?.[1] || '').trim();
    if (/^https?:\/\//i.test(cand) && cand.length <= 4096) {
      foundAvatar = cand;
      break;
    }
  }
  if (!foundAvatar) {
    const ogImg = html.match(/<meta\s+property="og:image"\s+content="([^"]*)"/i)
      || html.match(/<meta\s+content="([^"]*)"\s+property="og:image"/i);
    const cand = ogImg ? decodeFbHtmlEntities(ogImg[1]).trim() : '';
    if (/^https?:\/\//i.test(cand) && !/fb_icon|rsrc\.php/i.test(cand)) foundAvatar = cand;
  }
  return { name: foundName, avatar: foundAvatar };
}
async function extractOwnProfileFromLiveTabs(accountId) {
  const safeId = String(accountId || '').replace(/[^0-9]/g, '');
  if (!safeId || !chrome?.scripting?.executeScript) return { name: '', avatar: '' };
  try {
    const tabs = await chrome.tabs.query({ url: ['*://www.facebook.com/*', '*://web.facebook.com/*'] });
    for (const tab of tabs || []) {
      if (tab.id == null || /\/login|\/checkpoint/i.test(tab.url || '')) continue;
      try {
        const injected = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [safeId],
          func: (uid) => {
            const dec = (v) => { try { return JSON.parse(`"${v}"`); } catch (_) { return String(v || ''); } };
            const badRe = /^(?:facebook|messenger|meta|meta business suite|trang cá nhân|profile|người dùng facebook|log in|đăng nhập)$/i;
            let name = '';
            let avatar = '';
            const namePats = [
              new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"ACCOUNT_ID":"${uid}"[^{}]{0,600}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"NAME":"((?:\\\\.|[^"\\\\])*)"[^{}]{0,600}?"ACCOUNT_ID":"${uid}"`),
              new RegExp(`"ACCOUNT_ID":"${uid}"[^{}\\]\\[]{0,400}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"__typename":"User"[^{}]{0,180}?"id":"${uid}"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"id":"${uid}"[^{}]{0,180}?"__typename":"User"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`)
            ];
            const avPats = [
              new RegExp(`"id":"${uid}"[^{}]{0,700}?"profilePicLarge":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"id":"${uid}"[^{}]{0,700}?"profile_picture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"id":"${uid}"[^{}]{0,700}?"profilePicture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"ACCOUNT_ID":"${uid}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`),
              new RegExp(`"USER_ID":"${uid}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`)
            ];
            for (const s of document.querySelectorAll('script')) {
              const txt = s.textContent || '';
              if (!txt.includes(uid)) continue;
              if (!name) {
                for (const p of namePats) {
                  const m = txt.match(p);
                  const c = dec(m?.[1] || '').trim();
                  if (c && c.length <= 100 && !badRe.test(c)) { name = c; break; }
                }
              }
              if (!avatar) {
                for (const p of avPats) {
                  const m = txt.match(p);
                  const c = dec(m?.[1] || '').trim();
                  if (/^https?:\/\//i.test(c) && c.length <= 4096) { avatar = c; break; }
                }
              }
              if (name && avatar) break;
            }
            if (!avatar) {
              const el = document.querySelector('[aria-label="Trang cá nhân"] image, [aria-label="Your profile"] image, [aria-label*="Trang cá nhân của bạn"] image, [aria-label="Tài khoản"] image, [aria-label="Account"] image, [aria-label*="Tài khoản"] svg image, [aria-label*="Account"] svg image');
              if (el) {
                const href = (el.getAttribute('xlink:href') || el.getAttribute('href') || '').trim();
                if (/^https?:\/\//i.test(href) && /scontent|fbcdn/i.test(href)) avatar = href;
              }
            }
            return { name, avatar };
          }
        });
        const res = injected?.[0]?.result;
        if (res && (res.name || res.avatar)) return res;
      } catch (_) {}
    }
  } catch (_) {}
  return { name: '', avatar: '' };
}
async function fetchOwnProfileViaTab(accountId) {
  try {
    const safeId = String(accountId || '').replace(/[^0-9]/g, '');
    if (!safeId) return null;
    await closeOrphanMarkerTabs();
    const created = await openMarkerTabInMessengerWindow('https://www.facebook.com/profile.php?id=' + encodeURIComponent(safeId) + '&crm_own_profile=1');
    if (created?.id == null) return null;
    trackMarkerTab(created.id, safeId);
    // Facebook redirect profile.php?id=X&crm_own_profile=1 sang vanity URL sẽ làm mất
    // query param crm_own_profile=1 -> chủ động đọc trực tiếp theo tab.id bằng executeScript!
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (_) {}
        clearTimeout(timer);
        untrackMarkerTab(created.id);
        try { chrome.tabs.remove(created.id).catch(() => {}); } catch (_) {}
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), 14000);
      const tryExtractFromCreatedTab = async () => {
        try {
          const injected = await chrome.scripting.executeScript({
            target: { tabId: created.id },
            args: [safeId],
            func: (uid) => {
              const badRe = /^(?:facebook|messenger|meta|meta business suite|trang cá nhân|profile|người dùng facebook|log in|đăng nhập)$/i;
              const ogEl = document.querySelector('meta[property="og:title"]');
              const h1Text = ((document.querySelector('h1') || {}).textContent || '').trim();
              const titleText = (document.title || '').replace(/\s*[|\-–]\s*Facebook\s*$/i, '').replace(/^\(\d+\)\s*/, '').trim();
              let name = ((ogEl && ogEl.content) || '').trim() || h1Text || titleText;
              if (badRe.test(name)) name = '';
              let avatar = '';
              const svgImgs = [...document.querySelectorAll('svg image, img[src*="scontent"]')];
              for (const el of svgImgs) {
                const href = (el.getAttribute('xlink:href') || el.getAttribute('href') || el.src || '').trim();
                if (/^https?:\/\//i.test(href) && /scontent|fbcdn/i.test(href)) {
                  const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 80, height: 80 };
                  if (!r.width || r.width >= 60) { avatar = href; break; }
                  if (!avatar) avatar = href;
                }
              }
              return { name: name || '', avatar: avatar || '' };
            }
          });
          const r = injected?.[0]?.result;
          if (r && (r.name || r.avatar)) finish(r);
        } catch (_) {}
      };
      const onUpdated = (tabId, changeInfo) => {
        if (tabId === created.id && changeInfo.status === 'complete') {
          setTimeout(tryExtractFromCreatedTab, 1200);
          setTimeout(tryExtractFromCreatedTab, 3500);
        }
      };
      try { chrome.tabs.onUpdated.addListener(onUpdated); } catch (_) {}
      setTimeout(tryExtractFromCreatedTab, 2500);
    });
  } catch (_) {}
  return null;
}

async function fetchAndApplyOwnFbProfile(accountId, opts = {}) {
  const key = String(accountId || '');
  if (!key) return;
  if (!opts.forceSend && ownProfileFetchedFor.has(key) && account_name && account_avatar_url) return;
  ownProfileFetchedFor.add(key);
  try {
    // Chiến lược 1: Đọc trực tiếp từ tab Messenger/Facebook đang mở sẵn (nhanh <50ms, chạy tốt cả khi ẩn Chrome)
    if (!account_name || !account_avatar_url) {
      const fromLive = await extractOwnProfileFromLiveTabs(key);
      if (fromLive.name && fromLive.name !== account_name) account_name = fromLive.name;
      if (fromLive.avatar && /^https?:\/\//i.test(fromLive.avatar) && fromLive.avatar !== account_avatar_url) {
        account_avatar_url = fromLive.avatar;
        account_avatar_data_uri = '';
      }
    }
    // Chiến lược 2: Fetch HTML trang profile (kèm cookie) và bóc cả JSON Comet lẫn thẻ og:title / og:image
    if (!account_name || !account_avatar_url) {
      try {
        const res = await fetch('https://www.facebook.com/profile.php?id=' + encodeURIComponent(key), {
          credentials: 'include',
          headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
        });
        if (res.ok) {
          const html = await res.text();
          const parsed = extractOwnProfileFromHtmlText(html, key);
          if (parsed.name && parsed.name !== account_name) account_name = parsed.name;
          if (parsed.avatar && /^https?:\/\//i.test(parsed.avatar) && parsed.avatar !== account_avatar_url) {
            account_avatar_url = parsed.avatar;
            account_avatar_data_uri = '';
          }
        }
      } catch (_) {}
    }
    // Chiến lược 3: Mở tab nền và đọc bằng scripting.executeScript theo tabId (không sợ mất query param khi redirect vanity URL)
    if (!account_name || !account_avatar_url) {
      const viaTab = await fetchOwnProfileViaTab(key);
      if (viaTab) {
        if (viaTab.name && viaTab.name !== account_name) account_name = viaTab.name;
        if (viaTab.avatar && /^https?:\/\//i.test(viaTab.avatar) && viaTab.avatar !== account_avatar_url) {
          account_avatar_url = viaTab.avatar;
          account_avatar_data_uri = '';
        }
      }
    }
    if (!account_name || !account_avatar_url) {
      ownProfileFetchedFor.delete(key);
    }
    if (account_name || account_avatar_url) {
      const bestAvatarPayload = account_avatar_url ? await resolveBestAccountAvatarPayload(account_avatar_url) : null;
      if (ws && ws.readyState === WebSocket.OPEN && backendAccountRegistered) {
        console.log('[FB Engine] 🙋 Gửi REGISTER_ACCOUNT kèm profile operator:', { name: account_name, has_avatar: Boolean(bestAvatarPayload) });
        sendToBackend('REGISTER_ACCOUNT', {
          account_id: key,
          fb_dtsg: fb_dtsg || '',
          pending_key: null,
          name: account_name || null,
          avatar_url: bestAvatarPayload || account_avatar_url || null,
          is_operator_profile: true
        });
        ownProfileSendPending = false;
      } else {
        ownProfileSendPending = true;
      }
    }
  } catch (_) {
    ownProfileFetchedFor.delete(key);
  }
}

// Nhan ten + avatar operator tu content script trong tab profile (tab co
// marker crm_own_profile=1). Content script doc DOM sau hydration - tin cay
// hon bat ky luc SW con song hay vua du danh thuc.
// Hang doi profile Page cho WS san sang (mẫu ownProfileSendPending).
let pendingPageProfileQueue = [];
const linkImageFetchedFor = new Set();
const pageProfileFetchedFor = new Set();
function flushPendingPageProfiles() {
  if (!pendingPageProfileQueue.length) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const batch = pendingPageProfileQueue.splice(0, pendingPageProfileQueue.length);
  for (const item of batch) {
    console.log('[FB Engine] 📄 Gui UPDATE_PAGE_PROFILE:', { page_id: item.pageId, name: item.data && item.data.name });
    sendToBackend('UPDATE_PAGE_PROFILE', {
      page_id: item.pageId,
      name: (item.data && item.data.name) || null,
      avatar_url: (item.data && item.data.avatar) || null
    });
  }
}
// Tab phu (profile/link-image) phai nam TRONG cua so Messenger ca nhan -
// tao ngoai windowId khi moi cua so dang an/parked thi Chrome sinh mot cua
// so rieng nho (133x38) o goc - chinh la "2 cai gi do" user thay.
//
// Theo doi tab marker bang id (khong dua vao URL): Facebook redirect
// profile.php?id=X&crm_page_profile=X sang URL vanity cua Page lam mat
// marker, content script khong con biet de gui ket qua -> tab mo coi nam lai
// vinh vien. TTL 90s: qua han ma chua co ket qua la dong tab (ke ca khi URL
// da mat marker).
const markerTabIds = new Map(); // tabId -> { openedAt, pageId }
const MARKER_TAB_TTL_MS = 90 * 1000;

function trackMarkerTab(tabId, pageId) {
  if (tabId == null) return;
  markerTabIds.set(Number(tabId), { openedAt: Date.now(), pageId: String(pageId || '') });
}
function untrackMarkerTab(tabId) {
  if (tabId == null) return;
  markerTabIds.delete(Number(tabId));
}

// Đóng toàn bộ tab about:blank rác khi trong cửa sổ đã có ít nhất 1 tab Facebook/Messenger thật,
// hoặc tái sử dụng tab about:blank có sẵn khi cần mở tab Messenger mới.
let blankTabSweepTimer = null;
async function closeBlankTabsIfRealTabExists() {
  try {
    const wins = await chrome.windows.getAll({ populate: true });
    for (const win of wins || []) {
      const tabs = win.tabs || [];
      const hasRealTab = tabs.some((t) => {
        const u = String(t.url || t.pendingUrl || '').trim();
        return Boolean(u) && u !== 'about:blank' && !u.startsWith('chrome://newtab');
      });
      if (!hasRealTab) continue;
      for (const t of tabs) {
        const u = String(t.url || t.pendingUrl || '').trim();
        if (t.id != null && (!u || u === 'about:blank')) {
          try { await chrome.tabs.remove(t.id); } catch (_) {}
        }
      }
    }
  } catch (_) {}
}
function scheduleBlankTabSweep(delayMs = 1500) {
  if (blankTabSweepTimer) clearTimeout(blankTabSweepTimer);
  blankTabSweepTimer = setTimeout(() => {
    blankTabSweepTimer = null;
    closeBlankTabsIfRealTabExists().catch(() => {});
  }, delayMs);
}
try {
  chrome.tabs.onCreated.addListener((tab) => {
    const u = String(tab?.pendingUrl || tab?.url || '').trim();
    if (!u || u === 'about:blank') scheduleBlankTabSweep(2000);
  });
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo?.status === 'complete' && changeInfo?.url && changeInfo.url !== 'about:blank') {
      scheduleBlankTabSweep(800);
    }
  });
} catch (_) {}

async function openOrReuseBlankMessengerTab(targetUrl, { active = false, windowId = undefined } = {}) {
  try {
    const allTabs = await chrome.tabs.query(windowId != null ? { windowId } : {});
    const blankTab = (allTabs || []).find((t) => {
      const u = String(t.url || t.pendingUrl || '').trim();
      return t.id != null && (!u || u === 'about:blank');
    });
    if (blankTab?.id) {
      return await chrome.tabs.update(blankTab.id, { url: targetUrl, active });
    }
  } catch (_) {}
  return await new Promise((resolve) => {
    chrome.tabs.create({ url: targetUrl, active, ...(windowId != null ? { windowId } : {}) }, resolve);
  });
}

async function openMarkerTabInMessengerWindow(url) {
  try {
    const wins = await chrome.windows.getAll({ populate: true });
    const target = wins.find((w) => (w.tabs || []).some((t) => /facebook\.com\/(messages|business\.facebook)/.test(t.url || '')));
    return await chrome.tabs.create({ url, active: false, pinned: true, windowId: target ? target.id : undefined });
  } catch (_) {
    return null;
  }
}
// Quet don tab marker mo coi (mat ket noi SW luc content script gui ket qua,
// hoac redirect lam handler khong chay) - goi khi SW thuc day va truoc khi
// mo tab marker moi.
async function closeOrphanMarkerTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['*://www.facebook.com/*'] });
    const now = Date.now();
    for (const t of tabs) {
      if (t.id == null) continue;
      const info = markerTabIds.get(t.id);
      const hasMarker = /crm_link_img=|crm_page_profile=|crm_own_profile=/.test(t.url || '');
      const timedOut = Boolean(info) && now - info.openedAt >= MARKER_TAB_TTL_MS;
      if (hasMarker || timedOut) {
        markerTabIds.delete(t.id);
        try { await chrome.tabs.remove(t.id); } catch (_) {}
      }
    }
  } catch (_) {}
}
async function fetchPageProfileViaTab(pageId) {
  try {
    const pid = String(pageId);
    await closeOrphanMarkerTabs();
    // Khong mo them tab neu da co tab profile cung page con dang mo (ke ca
    // tab cu da bi redirect mat marker) - tranh don dong tab trung lap.
    const existing = await chrome.tabs.query({ url: ['*://www.facebook.com/*'] });
    const dup = existing.find((t) => {
      const u = String(t.url || '');
      return u.includes('profile.php') && u.includes('id=' + pid)
        && !u.includes('crm_page_profile=')
        && t.pinned && !t.active;
    });
    if (dup && dup.id != null) {
      trackMarkerTab(dup.id, pid);
      return;
    }
    const created = await openMarkerTabInMessengerWindow('https://www.facebook.com/profile.php?id=' + encodeURIComponent(pid) + '&crm_page_profile=' + encodeURIComponent(pid));
    if (created?.id != null) trackMarkerTab(created.id, pid);
  } catch (_) {}
}

let isPageDiscoveryRunning = false;
let lastPageDiscoveryAt = 0;

async function triggerPageDiscovery(accountId, force = false) {
  if (!accountId) return;
  const now = Date.now();
  if (!force && now - lastPageDiscoveryAt < 60000) {
    console.log('[FB Engine] ⏱️ Bỏ qua auto-discovery vì vừa quét trong vòng 60s');
    return;
  }
  if (isPageDiscoveryRunning) {
    console.log('[FB Engine] ⏳ Quá trình discovery đang chạy, bỏ qua request trùng');
    return;
  }
  isPageDiscoveryRunning = true;
  lastPageDiscoveryAt = now;
  try {
    console.log('[FB Engine] 🔍 Bắt đầu quét danh sách Fanpage cho account:', accountId);
    const discovery = self.FbPageDiscovery || (typeof require !== 'undefined' ? require('./pageDiscovery') : null);
    if (!discovery || typeof discovery.discoverPages !== 'function') {
      console.warn('[FB Engine] Không tìm thấy helper FbPageDiscovery.discoverPages');
      return;
    }
    const pages = await discovery.discoverPages(accountId);
    console.log(`[FB Engine] 📄 Đã phát hiện ${pages.length} Fanpage cho account ${accountId}`);
    sendToBackend('ACCOUNT_PAGES_DISCOVERED', {
      account_id: String(accountId),
      pages: pages
    });
  } catch (err) {
    console.warn('[FB Engine] Lỗi khi quét Fanpage:', err?.message || err);
  } finally {
    isPageDiscoveryRunning = false;
  }
}

closeOrphanMarkerTabs();
chrome.runtime.onMessage.addListener((msg, sender) => {
  try {
    if (msg && msg.type === 'CRM_READ_RECEIPT' && msg.thread_id && msg.watermark_ms > 0) {
      // Read receipt MQTT (deltaReadReceipt) - 'Đã xem' chuẩn của Facebook.
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendToBackend('THREAD_SEEN', {
          thread_id: String(msg.thread_id),
          account_id: user_id || null,
          watermark_ms: Number(msg.watermark_ms) || 0,
          actor: msg.actor || '',
          alt: '',
          bubble_text: '',
          source: 'mqtt_read_receipt',
        });
      }
      return;
    }
    if (msg && msg.type === 'CRM_THREAD_SEEN' && msg.thread_id) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendToBackend('THREAD_SEEN', {
          thread_id: String(msg.thread_id),
          account_id: user_id || null,
          alt: msg.alt || '',
          bubble_text: msg.bubble_text || '',
        });
      }
      return;
    }
    if (msg && msg.type === 'CRM_E2EE_PIN_STATUS') {
      const pinRequired = Boolean(msg.pin_required);
      const reason = msg.reason ? String(msg.reason) : null;
      const tabKey = sender?.tab?.id != null ? sender.tab.id : 'unknown';
      if (pinRequired) {
        pinRequiredTabs.set(tabKey, reason || 'pin_prompt_visible');
      } else {
        pinRequiredTabs.delete(tabKey);
      }
      const effectiveRequired = pinRequiredTabs.size > 0;
      const effectiveReason = effectiveRequired ? Array.from(pinRequiredTabs.values())[0] : null;
      const nextKey = `${effectiveRequired ? '1' : '0'}:${effectiveReason || ''}`;
      if (nextKey !== lastEmittedAggregatedPinKey && ws && ws.readyState === WebSocket.OPEN) {
        lastEmittedAggregatedPinKey = nextKey;
        sendToBackend('E2EE_PIN_STATUS', {
          account_id: user_id || null,
          pin_required: effectiveRequired,
          reason: effectiveReason,
        });
      }
      if (pinRequired && reason !== 'invalid_pin' && cachedMessengerPin && sender?.tab?.id != null) {
        try {
          chrome.tabs.sendMessage(sender.tab.id, {
            type: 'CRM_AUTOFILL_MESSENGER_PIN',
            pin: cachedMessengerPin,
          }).catch(() => {});
        } catch (_) {}
      }
      return;
    }
    if (msg && msg.type === 'CRM_LINK_IMAGE' && msg.hash && /^[0-9a-f]{40}$/.test(String(msg.hash))) {
      if (msg.image && /^https?:\/\//.test(String(msg.image)) && ws && ws.readyState === WebSocket.OPEN) {
        sendToBackend('UPDATE_LINK_PREVIEW_IMAGE', { url_hash: msg.hash, image_url: msg.image });
      }
      if (sender && sender.tab && sender.tab.id != null) {
        untrackMarkerTab(sender.tab.id);
        try { chrome.tabs.remove(sender.tab.id).catch(() => {}); } catch (_) {}
      }
      return;
    }
    if (msg && msg.type === 'CRM_PAGE_PROFILE' && msg.pageId && /^\d+$/.test(String(msg.pageId))) {
      pendingPageProfileQueue.push({ pageId: String(msg.pageId), data: msg.data || {} });
      flushPendingPageProfiles();
      if (sender && sender.tab && sender.tab.id != null) {
        untrackMarkerTab(sender.tab.id);
        try { chrome.tabs.remove(sender.tab.id).catch(() => {}); } catch (_) {}
      }
      return;
    }
    if (!msg || msg.type !== 'CRM_OPERATOR_PROFILE' || !sender || !sender.tab || sender.tab.id == null) return;
    const data = msg.data || {};
    let changed = false;
    if (data.name && data.name !== account_name) { account_name = data.name; changed = true; }
    if (data.avatar && /^https?:\/\//.test(data.avatar) && data.avatar !== account_avatar_url) { account_avatar_url = data.avatar; changed = true; }
    untrackMarkerTab(sender.tab.id);
    try { chrome.tabs.remove(sender.tab.id).catch(() => {}); } catch (_) {}
    if (changed && user_id) {
      if (ws && ws.readyState === WebSocket.OPEN && backendAccountRegistered) {
        console.log('[FB Engine] 🙋 Gửi REGISTER_ACCOUNT kèm profile operator (từ tab):', { name: account_name, has_avatar: Boolean(account_avatar_url) });
        sendToBackend('REGISTER_ACCOUNT', { account_id: user_id, fb_dtsg: fb_dtsg || '', pending_key: null, name: account_name || null, avatar_url: account_avatar_url || null, is_operator_profile: true });
        ownProfileSendPending = false;
      } else {
        ownProfileSendPending = true;
      }
    }
  } catch (_) {}
});

const loginCookieRedirectCooldown = new Map();
async function redirectLoginTabsToMessages(activePendingKey = null) {
  try {
    if (!chrome?.tabs?.query || !chrome?.tabs?.update) return;
    const tabs = await chrome.tabs.query({ url: ['*://*.facebook.com/*', '*://facebook.com/*'] });
    const now = Date.now();
    for (const t of tabs || []) {
      const rawUrl = String(t?.url || '');
      if (!t?.id || !/^https?:\/\/(?:www\.|m\.|mbasic\.|web\.)?facebook\.com\/login(?:\.php|\/|\?|$)/i.test(rawUrl)) continue;
      const lastAt = loginCookieRedirectCooldown.get(t.id) || 0;
      if (now - lastAt < 15000) continue;
      loginCookieRedirectCooldown.set(t.id, now);
      let keyFromUrl = activePendingKey || null;
      try {
        const parsed = new URL(rawUrl);
        keyFromUrl = parsed.searchParams.get('crm_pending_key') || keyFromUrl;
        if (!keyFromUrl && parsed.searchParams.get('next')) {
          const nextParsed = new URL(parsed.searchParams.get('next'));
          keyFromUrl = nextParsed.searchParams.get('crm_pending_key') || keyFromUrl;
        }
      } catch (_) {}
      const targetUrl = keyFromUrl
        ? `https://www.facebook.com/messages/?crm_pending_key=${encodeURIComponent(keyFromUrl)}`
        : 'https://www.facebook.com/messages/';
      console.log(`[FB Engine] 🍪 Phát hiện cookie đã nạp trên tab login.php -> chuyển hướng thẳng vào Messenger (tab=${t.id})`);
      await chrome.tabs.update(t.id, { url: targetUrl }).catch(() => {});
    }
  } catch (_) {}
}

let consecutiveMissingSessionChecks = 0;
let lastLoggedOutReportedAccountId = null;

async function reportFacebookSessionLoggedOutIfMissing(triggerSource = 'cookie_poll') {
  try {
    if (!chrome?.cookies || !user_id) return;
    const prevAccountId = String(user_id).trim();
    if (!prevAccountId || prevAccountId === '0') return;
    const [cWww, xsWww, cWeb, xsWeb] = await Promise.all([
      chrome.cookies.get({ url: 'https://www.facebook.com', name: 'c_user' }).catch(() => null),
      chrome.cookies.get({ url: 'https://www.facebook.com', name: 'xs' }).catch(() => null),
      chrome.cookies.get({ url: 'https://web.facebook.com', name: 'c_user' }).catch(() => null),
      chrome.cookies.get({ url: 'https://web.facebook.com', name: 'xs' }).catch(() => null),
    ]);
    const cVal = String((cWww?.value || cWeb?.value || '')).trim();
    const xsVal = String((xsWww?.value || xsWeb?.value || '')).trim();
    if (cVal && cVal !== '0' && /^\d+$/.test(cVal) && xsVal) {
      consecutiveMissingSessionChecks = 0;
      lastLoggedOutReportedAccountId = null;
      return;
    }
    if (lastLoggedOutReportedAccountId === prevAccountId) return;
    let reason = 'logged_out';
    try {
      const fbTabs = await chrome.tabs.query({ url: ['*://*.facebook.com/*', '*://*.messenger.com/*'] });
      if (fbTabs.some((t) => /\/checkpoint/i.test(String(t?.url || '')))) {
        reason = 'checkpoint';
      }
    } catch (_) {}
    lastLoggedOutReportedAccountId = prevAccountId;
    backendAccountRegistered = false;
    console.warn(`[FB Engine] 🚨 Phát hiện tài khoản Facebook ${prevAccountId} đã bị đăng xuất (${reason}, trigger=${triggerSource})`);
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendToBackend('ACCOUNT_LOGGED_OUT', {
        account_id: prevAccountId,
        reason,
        trigger: triggerSource,
        detected_at: Date.now()
      });
    }
  } catch (err) {
    console.warn('[FB Engine] reportFacebookSessionLoggedOutIfMissing error:', err);
  }
}

async function checkFacebookCookiesAndRegister() {
  try {
    if (!chrome?.cookies) return;
    const cookie = await chrome.cookies.get({ url: 'https://www.facebook.com', name: 'c_user' });
    const xsCookie = await chrome.cookies.get({ url: 'https://www.facebook.com', name: 'xs' });
    if (cookie && cookie.value && xsCookie && xsCookie.value) {
      const newUserId = String(cookie.value).trim();
      if (newUserId && newUserId !== '0' && /^\d+$/.test(newUserId)) {
        consecutiveMissingSessionChecks = 0;
        if (lastLoggedOutReportedAccountId === newUserId) {
          lastLoggedOutReportedAccountId = null;
        }
        const hadUser = Boolean(user_id);
        const userChanged = newUserId !== user_id;
        const needsRegistration = !hadUser || userChanged || !backendAccountRegistered;
        user_id = newUserId;
        if (needsRegistration) {
          await persistFacebookSessionCookies();
          if (!account_name || !account_avatar_url) {
            fetchAndApplyOwnFbProfile(newUserId);
          }
          enforceSingleMessengerTabThrottled(user_id).then(async (tab) => {
            if (!tab?.id) return;
            await registerTab(FbCrmMessengerTabRoles.roleKey(user_id, 'chat'), tab.id);
            await registerTab(FbCrmMessengerTabRoles.legacyInteractionKey(user_id), tab.id);
          }).catch(() => {});
          if (!pending_key && chrome?.storage?.local) {
            const stored = await chrome.storage.local.get(['crm_pending_key']);
            pending_key = stored?.crm_pending_key || null;
          }
        }
        redirectLoginTabsToMessages(pending_key).catch(() => {});
        flushPendingPageProfiles();
        if (ownProfileSendPending && backendAccountRegistered && ws && ws.readyState === WebSocket.OPEN) {
          ownProfileSendPending = false;
          const bestDelayedAvatar = account_avatar_url ? await resolveBestAccountAvatarPayload(account_avatar_url) : null;
          console.log('[FB Engine] 🙋 Gửi lại REGISTER_ACCOUNT kèm profile operator (delayed):', { name: account_name });
          sendToBackend('REGISTER_ACCOUNT', { account_id: user_id, fb_dtsg: fb_dtsg || '', pending_key: null, name: account_name || null, avatar_url: bestDelayedAvatar || account_avatar_url || null, is_operator_profile: true });
        }
        if (!hadUser || userChanged || !backendAccountRegistered) {
          if (ws && ws.readyState === WebSocket.OPEN) {
            console.log('[FB Engine] 📤 Gửi REGISTER_ACCOUNT (từ cookie check):', { account_id: user_id, pending_key });
            sendToBackend('REGISTER_ACCOUNT', { account_id: user_id, fb_dtsg: fb_dtsg || '', pending_key, name: account_name || null, avatar_url: account_avatar_url || null });
          } else {
            connectWebSocket();
          }
        }
      } else if (user_id) {
        consecutiveMissingSessionChecks += 1;
        if (consecutiveMissingSessionChecks >= 2) {
          await reportFacebookSessionLoggedOutIfMissing('c_user_zero');
        }
      }
    } else if (user_id) {
      consecutiveMissingSessionChecks += 1;
      if (consecutiveMissingSessionChecks >= 2) {
        await reportFacebookSessionLoggedOutIfMissing('cookie_missing_poll');
      }
    }
  } catch (err) {
    console.warn('[FB Engine] Cookie check error:', err);
  }
}

if (chrome?.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    const name = changeInfo?.cookie?.name;
    const domain = String(changeInfo?.cookie?.domain || '');
    if (!domain.includes('facebook.com')) return;
    if (name === 'c_user' && !changeInfo.removed && changeInfo.cookie.value && changeInfo.cookie.value !== '0') {
      console.log('[FB Engine] 🍪 c_user cookie changed/set:', changeInfo.cookie.value);
      checkFacebookCookiesAndRegister();
    } else if ((name === 'c_user' || name === 'xs') && changeInfo.removed && changeInfo.cause !== 'overwrite') {
      setTimeout(() => {
        reportFacebookSessionLoggedOutIfMissing(`cookie_removed_${name}`);
      }, 600);
    }
  });
}

// xs may be written after c_user. Catch that second write too so both login
// cookies are durable even when the setup page redirects immediately.
if (chrome?.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    if (changeInfo?.cookie?.name === 'xs' && !changeInfo.removed && changeInfo.cookie.value) {
      persistFacebookSessionCookies().catch(() => {});
      checkFacebookCookiesAndRegister();
    }
  });
}

setInterval(checkFacebookCookiesAndRegister, 2000);

const realtimeObserverHeartbeats = new Map();
function startRealtimeObserverHeartbeat(accountId) {
  const key = String(accountId || '');
  if (!key) return;
  const previous = realtimeObserverHeartbeats.get(key);
  if (previous) clearInterval(previous);
  const timer = setInterval(async () => {
    try {
      const tab = await ensureRoleMessengerTab(key, 'interaction');
      if (tab?.id) await ensureRealtimeObserver(tab.id);
    } catch (error) {
      console.warn('[FB Engine] Realtime observer heartbeat failed:', error?.message || error);
    }
  }, 5000);
  if (typeof timer.unref === 'function') timer.unref();
  realtimeObserverHeartbeats.set(key, timer);
}
async function ensureRealtimeObserver(tabId) {
  if (!tabId) return false;
  const alive = await chrome.tabs.sendMessage(tabId, { type: 'FB_CRM_HEALTH_CHECK' })
    .then((result) => Boolean(result?.success))
    .catch(() => false);
  if (alive) return true;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['textFilter.js', 'callDirection.js', 'sidebarActivityObserver.js', 'content.js']
    });
    console.log(`[FB Engine] Restored realtime observer in tab ${tabId}`);
    return true;
  } catch (error) {
    console.warn('[FB Engine] Unable to restore realtime observer:', error.message);
    return false;
  }
}

async function detectAndReportOpenPageTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['*://business.facebook.com/*', '*://*.facebook.com/*'] });
    for (const tab of tabs || []) {
      const url = String(tab.url || '');
      const isBiz = url.includes('business.facebook.com') || url.includes('asset_id=') || url.includes('mailbox_id=');
      if (!isBiz) continue;

      const pId = url.match(/[?&](?:asset_id|mailbox_id)=(\d+)/)?.[1];
      if (!pId) continue;

      // (Phase 0 debug) Gửi CẶP param asset_id/mailbox_id tách riêng (không
      // first-match) để server log - kênh 2 truy vết ID thật vs mailbox.
      const assetParam = url.match(/[?&]asset_id=(\d+)/)?.[1] || null;
      const mailboxParam = url.match(/[?&]mailbox_id=(\d+)/)?.[1] || null;
      if (assetParam || mailboxParam) {
        sendToBackend('PAGE_URL_DEBUG', {
          account_id: user_id,
          asset_id: assetParam,
          mailbox_id: mailboxParam,
          url: url.slice(0, 300),
          title: tab?.title || null
        });
      }

      let detectedName = null;
      if (tab.id) {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: (pageId) => {
              const ext = window.FbPageNameExtractor;
              if (ext && typeof ext.detectPageName === 'function') {
                return ext.detectPageName({ document, pageId, title: document.title });
              }
              return null;
            },
            args: [pId]
          });
          detectedName = results?.[0]?.result || null;
        } catch (_) {}
      }

      if (!detectedName && self.FbPageNameExtractor && tab.title) {
        detectedName = self.FbPageNameExtractor.detectPageName({ title: tab.title, pageId: pId });
      }

      console.log(`[FB Engine] 🏷️ Quét tab Page ${pId}: name="${detectedName || 'null'}" (tab=${tab.id})`);
      sendToBackend('PAGE_EXTENSION_READY', {
        account_id: user_id,
        page_id: pId,
        page_name: detectedName || null
      });
      if (detectedName) {
        sendToBackend('PAGE_NAME_DETECTED', {
          account_id: user_id,
          page_id: pId,
          page_name: detectedName
        });
      }
    }
  } catch (err) {
    console.warn('[FB Engine] detectAndReportOpenPageTabs error:', err?.message || err);
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' || changeInfo.title) {
    const url = String(tab?.url || '');
    if (url.includes('business.facebook.com') || url.includes('asset_id=') || url.includes('mailbox_id=')) {
      // (Phase 0 debug) Kênh 2: log cặp asset_id/mailbox_id riêng biệt mỗi
      // khi tab Business Suite load xong (B.S. hay tự redirect URL).
      const assetParam = url.match(/[?&]asset_id=(\d+)/)?.[1] || null;
      const mailboxParam = url.match(/[?&]mailbox_id=(\d+)/)?.[1] || null;
      if (assetParam || mailboxParam) {
        sendToBackend('PAGE_URL_DEBUG', {
          account_id: user_id,
          asset_id: assetParam,
          mailbox_id: mailboxParam,
          url: url.slice(0, 300),
          title: tab?.title || null
        });
      }
      const pId = url.match(/[?&](?:asset_id|mailbox_id)=(\d+)/)?.[1];
      if (pId && tabId) {
        chrome.scripting.executeScript({
          target: { tabId },
          func: (pageId) => {
            const ext = window.FbPageNameExtractor;
            if (ext && typeof ext.detectPageName === 'function') {
              return ext.detectPageName({ document, pageId, title: document.title });
            }
            return null;
          },
          args: [pId]
        }).then((results) => {
          const name = results?.[0]?.result;
          if (name) {
            console.log(`[FB Engine] 🏷️ Tab ${tabId} cập nhật -> Page ${pId}: "${name}"`);
            sendToBackend('PAGE_NAME_DETECTED', {
              account_id: user_id,
              page_id: pId,
              page_name: name
            });
          }
        }).catch(() => {});
      }
    }
  }
});

let wsConnectingTimer = null;
const wsRecvLogAt = new Map(); // type -> last WS_RECV log time (chan lo log)
let staleReRegisterUntil = 0;

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  clearTimeout(wsConnectingTimer);
  const targetWsUrl = WS_URLS[currentWsIndex % WS_URLS.length];
  console.log('[FB Engine] Đang kết nối WebSocket Backend:', targetWsUrl);

  let socket = null;
  try {
    socket = new WebSocket(targetWsUrl);
    ws = socket;
  } catch (e) {
    console.error('[FB Engine] Không thể tạo WebSocket:', e.message);
    currentWsIndex++;
    scheduleReconnect();
    return;
  }

  wsConnectingTimer = setTimeout(() => {
    if (ws === socket && socket.readyState === WebSocket.CONNECTING) {
      console.warn('[FB Engine] ⚠️ WebSocket CONNECTING timeout (5s). Đóng socket treo & kết nối lại...');
      try { socket.close(); } catch (_) {}
      ws = null;
      currentWsIndex++;
      scheduleReconnect();
    }
  }, 5000);

  socket.onopen = async () => {
    if (ws !== socket) {
      try { socket.close(1000, 'SUPERSEDED_CONNECTION'); } catch (_) {}
      return;
    }
    clearTimeout(wsConnectingTimer);
    wsConnectingTimer = null;
    backendAccountRegistered = false;
    console.log('[FB Engine] ✅ WebSocket Backend đã kết nối thành công.');
    console.log('[FB Engine] 🔍 WS readyState:', ws.readyState, '(1=OPEN)');
    console.log('[FB Engine] 🔍 fb_dtsg:', fb_dtsg ? 'có' : 'null', '| user_id:', user_id, '| pending_key:', pending_key);
    reconnectDelay = 3000; // reset delay
    if (user_id) {
      console.log('[FB Engine] 📤 Gửi REGISTER_ACCOUNT (tại onopen):', { account_id: user_id, pending_key });
      sendToBackend('REGISTER_ACCOUNT', { account_id: user_id, fb_dtsg: fb_dtsg || '', pending_key, name: account_name || null, avatar_url: account_avatar_url || null });
    } else {
      await checkFacebookCookiesAndRegister();
    }
    detectAndReportOpenPageTabs().catch(() => {});
  };

  socket.onmessage = async (event) => {
    if (ws !== socket) {
      // Server van ban message vao socket NAY tuc la mapping ben server
      // con tro socket cu. Neu khong dang ky lai, SYNC_THREAD_MESSAGES se
      // roi vao socket chet yen tinh - khach nhan khong bao gio duoc hydrate.
      let staleType = 'unparsed';
      try { staleType = JSON.parse(event.data)?.type || 'unknown'; } catch (_) {}
      bgDebug({ stage: 'WS_RECV_STALE', type: staleType });
      if (ws && ws.readyState === WebSocket.OPEN && user_id && Date.now() > staleReRegisterUntil) {
        staleReRegisterUntil = Date.now() + 10000;
        sendToBackend('REGISTER_ACCOUNT', { account_id: user_id, fb_dtsg: fb_dtsg || '', pending_key, name: account_name || null, avatar_url: account_avatar_url || null });
        bgDebug({ stage: 'WS_RE_REGISTER', why: 'stale_socket_recv' });
      }
      return;
    }
    try {
      const message = JSON.parse(event.data);
      const recvKey = String(message.type || 'unknown');
      if (Date.now() - (wsRecvLogAt.get(recvKey) || 0) > 5000) {
        wsRecvLogAt.set(recvKey, Date.now());
        bgDebug({ stage: 'WS_RECV', type: recvKey });
      }
      console.log('[FB Engine] 📩 Nhận từ Backend:', message.type, '| raw:', event.data.substring(0, 300));

      switch (message.type) {
        case 'COMMAND_PROBE':
          sendToBackend('COMMAND_PROBE_ACK', { probe_id: message.data?.probe_id || null, at: Date.now() });
          break;
        case 'GET_FB_COOKIES': {
          // Backend xin cookie Facebook của account này (dùng cho tự động hóa
          // "Tạo app & Webhook" chạy trong Chrome riêng do server mở).
          const cookieReqId = String(message.data?.request_id || '');
          (async () => {
            try {
              const seen = new Map();
              for (const domain of ['facebook.com', 'messenger.com']) {
                const cookies = await chrome.cookies.getAll({ domain });
                for (const c of cookies) {
                  seen.set(c.name + '|' + c.domain + '|' + c.path, c);
                }
              }
              const cookies = [...seen.values()].map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path,
                expires: c.expirationDate || 0,
                secure: !!c.secure,
                httpOnly: !!c.httpOnly,
              }));
              console.log('[FB Engine] 🍪 Gửi FB_COOKIES về backend:', cookies.length, 'cookie (req', cookieReqId.slice(0, 8) + '…)');
              sendToBackend('FB_COOKIES', { request_id: cookieReqId, cookies });
            } catch (e) {
              console.warn('[FB Engine] Lỗi lấy cookie:', e?.message || e);
              sendToBackend('FB_COOKIES', { request_id: cookieReqId, cookies: [], error: String(e?.message || e) });
            }
          })();
          break;
        }
        case 'RELOAD_EXTENSION': {
          console.warn('[FB Engine] Backend requested worker recovery:', message.data || {});
          // Keep WebSocket open during in-place worker recovery (never call chrome.runtime.reload on CDP-installed extension)
          backendAccountRegistered = false; checkFacebookCookiesAndRegister().catch(() => {}); recoverRealtimeReceiver().catch(() => {});
          break;
        }
        case 'BACKEND_OUTBOX_ACK': {
          const ackId = String(message.data?.outbox_id || '');
          const headId = String(backendOutbox[0]?.outbox_id || '');
          if (ackId && ackId === headId) {
            clearTimeout(backendOutboxAckTimer);
            backendOutbox.shift();
            await persistBackendOutbox();
            backendOutboxFlushInFlight = false;
            realtimePreviewSeen.clear(); lastHintRelaySig.clear(); sidebarActivityHints.clear(); await flushBackendOutbox();
          }
          break;
        }
        case 'FETCH_LINK_IMAGE': {
          // Server nhờ đọc og:image của link facebook share trong Chrome đã
          // đăng nhập (fetch server-side bị chặn og cho link ảnh). Tab nền
          // tự đóng sau khi content script gửi CRM_LINK_IMAGE.
          try {
            const payload = message.data || {};
            const hash = String(payload.url_hash || '');
            const linkUrl = String(payload.url || '');
            if (!/^[0-9a-f]{40}$/.test(hash) || !/^https?:\/\//i.test(linkUrl)) break;
            if (linkImageFetchedFor.has(hash)) break;
            linkImageFetchedFor.add(hash);
            // Gửi cho content script trong tab Messenger có sẵn (fetch
            // same-origin trong đó) — KHÔNG mở tab/window mới nữa.
            const msgTabsL = await chrome.tabs.query({ url: ['*://www.facebook.com/messages/*', '*://web.facebook.com/messages/*'] });
            const liveTabL = (msgTabsL || []).find((t) => t.id != null);
            if (liveTabL) {
              chrome.tabs.sendMessage(liveTabL.id, { type: 'CRM_FETCH_LINK_PREVIEW', url: linkUrl, hash }).catch(() => {});
            }
          } catch (_) {}
          break;
        }
        case 'FETCH_PAGE_PROFILES': {
          // Server giao viec lay profile (ten + avatar) cho cac Page con ten
          // generic / chua co avatar. Mo tab profile cho tung Page; content
          // script doc xong se gui CRM_PAGE_PROFILE ve (queue + flush).
          try {
            const ids = (message.data && message.data.page_ids) || [];
            for (const pid of ids) {
              const idStr = String(pid);
              if (/^\d+$/.test(idStr) && !pageProfileFetchedFor.has(idStr)) {
                pageProfileFetchedFor.add(idStr);
                fetchPageProfileViaTab(idStr);
              }
            }
          } catch (_) {}
          break;
        }
        case 'FETCH_OWN_PROFILE': {
          try {
            const reqAccId = String(message.data?.account_id || user_id || '').trim();
            if (reqAccId && /^\d+$/.test(reqAccId)) {
              ownProfileFetchedFor.delete(reqAccId);
              fetchAndApplyOwnFbProfile(reqAccId, { forceSend: true }).catch(() => {});
            }
          } catch (_) {}
          break;
        }
        case 'REGISTER_ACCOUNT_ACK': {
          const ackAccountId = String(message.data?.account_id || '');
          if (user_id && ackAccountId && ackAccountId !== String(user_id)) {
            console.warn('[FB Engine] Ignore stale REGISTER_ACCOUNT_ACK:', ackAccountId, 'expected:', user_id);
            bgDebug({ stage: 'WS_STALE_ACK', ack: ackAccountId.substring(0, 20), expected: String(user_id || '').substring(0, 20) });
            backendAccountRegistered = false;
            break;
          }
          backendAccountRegistered = true;
          closeBlankTabsIfRealTabExists().catch(() => {});
          console.log('[FB Engine] ✅ Backend ACK đăng ký tài khoản thành công:', message.data);
          if (user_id && (!account_name || !account_avatar_url)) {
            fetchAndApplyOwnFbProfile(user_id, { forceSend: true }).catch(() => {});
          } else if (user_id && ownProfileSendPending) {
            ownProfileSendPending = false;
            resolveBestAccountAvatarPayload(account_avatar_url).then((bestAv) => {
              sendToBackend('REGISTER_ACCOUNT', {
                account_id: user_id,
                fb_dtsg: fb_dtsg || '',
                pending_key: null,
                name: account_name || null,
                avatar_url: bestAv || account_avatar_url || null,
                is_operator_profile: true
              });
            }).catch(() => {});
          }
          // Dọn tab Business Suite còn sót: đường Page DOM đã ngừng (Page chạy
          // qua Messenger Platform API) — tab cũ không tự biến mất khi Chrome
          // reuse qua nhiều phiên app (báo lỗi 2026-10-06: 2 tab biz kẹt mãi).
          // Trừ tab đang gửi tin chiến dịch (luồng DOM hybrid mới).
          try {
            chrome.tabs.query({ url: ['*://business.facebook.com/*'] }, (bizTabs) => {
              const ids = (bizTabs || []).map((t) => t?.id).filter(Boolean).filter((id) => !domSendProtectedTabIds.has(id));
              if (ids.length) {
                console.log('[FB Engine] 🧹 Đóng', ids.length, 'tab Business Suite còn sót (đường Page cũ).');
                for (const id of ids) chrome.tabs.remove(id).catch(() => {});
              }
            });
          } catch (_) {}
          const setupPendingKey = message.data?.pending_key || pending_key;
          pending_key = null;
          try {
            if (chrome?.storage?.local) {
              chrome.storage.local.remove(['crm_pending_key']);
            }
            chrome.tabs.query({ url: ['*://*.facebook.com/*', '*://*.messenger.com/*'] }, (tabs) => {
              tabs.forEach(tab => {
                if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: 'CLEAR_PENDING_KEY' }).catch(() => {});
              });
            });
          } catch (e) {}
          if (setupPendingKey && user_id) waitForPendingSetupCompletion(user_id);
          realtimePreviewSeen.clear(); lastHintRelaySig.clear(); sidebarActivityHints.clear(); await flushBackendOutbox();
          const ackWarmupMs = Math.max(0, Number(message.data?.warmup_ms) || 0);
          const runPostRegisterAutomation = () => {
            if (!setupPendingKey && user_id) {
              // Establish the Messenger interaction surface after warm-up.
              ensureRoleMessengerTab(user_id, 'interaction').then(async (interactionTab) => {
                await ensureRealtimeObserver(interactionTab?.id);
                startRealtimeObserverHeartbeat(user_id);
                realtimePreviewSeen.clear(); lastHintRelaySig.clear(); sidebarActivityHints.clear(); await flushBackendOutbox();
              }).catch((error) => {
                console.warn('[FB Engine] Không thể khởi tạo tab nhận realtime:', error.message);
              });
            }
            if (user_id) {
              triggerPageDiscovery(user_id, false);
            }
          };

          if (user_id) {
            const uidKey = String(user_id);
            const storageKey = `crm_account_warmed_up_${uidKey}`;
            const checkAndScheduleWarmup = async () => {
              let alreadyWarmed = false;
              try {
                if (chrome?.storage?.local) {
                  const stored = await chrome.storage.local.get([storageKey]);
                  alreadyWarmed = Boolean(stored && stored[storageKey]);
                }
              } catch (_) {}
              const needWarmup = Boolean(setupPendingKey) || ackWarmupMs > 0 || !alreadyWarmed;
              if (!needWarmup) {
                runPostRegisterAutomation();
                return;
              }
              const waitMs = ackWarmupMs > 0 ? ackWarmupMs : (45000 + Math.floor(Math.random() * 15000));
              const until = Date.now() + waitMs;
              globalThis.__crmWarmupUntil = globalThis.__crmWarmupUntil || new Map();
              globalThis.__crmWarmupUntil.set(uidKey, until);
              console.log(`[FB Engine] 🛡️ Warm-up an toàn ${Math.round(waitMs / 1000)}s cho tài khoản mới ${uidKey} trước khi mở tab Messenger & đồng bộ...`);
              setTimeout(() => {
                try { globalThis.__crmWarmupUntil?.delete(uidKey); } catch (_) {}
                try { chrome?.storage?.local?.set({ [storageKey]: Date.now() }); } catch (_) {}
                runPostRegisterAutomation();
              }, waitMs);
            };
            checkAndScheduleWarmup();
          }
          break;
        }
        case 'REQ_REFRESH_PAGES': {
          // TẮT: discovery page qua extension ngừng sử dụng — Page chuyển sang
          // Messenger Platform (tạo app + webhook + page token qua server).
          console.log('[FB Engine] REQ_REFRESH_PAGES bị bỏ qua: chức năng Page đã chuyển sang Page API.');
          break;
        }
        case 'PREPARE_CHAT_THREAD': {
          // Best-effort pre-navigation must never enter the authoritative send
          // chain. A Messenger SPA navigation can remain unresolved while its
          // React tree remounts; when queued here it blocks every real
          // text/image/video command behind it. handleSendMessage already
          // validates and opens the exact destination before dispatch, so the
          // safe behavior is to skip this optional optimization.
          console.log('[SEND_PREWARM] Skipped; the send command owns navigation.');
          break;
        }
        case 'SEND_MESSAGE': {
          // Cold Messenger navigation can take longer than 24 seconds. Reloading
          // the MV3 worker here destroys the command channel and the send.
          // CRITICAL: Serialize every direct personal SEND_MESSAGE on the exact
          // same `${accountId}:${role}` lane used by handleSendQueuedMessage so
          // rapid operator message bursts ("spam tin nhắn") execute strictly
          // one-by-one in FIFO order instead of colliding in the same composer
          // and CDP debugger session.
          const sendPayload = message.data || {};
          const sendRole = (sendPayload.campaign_id || sendPayload.send_via_profile)
            ? 'campaign'
            : (sendPayload.tab_role || 'interaction');
          const sendLaneKey = `${sendPayload.account_id || user_id}:${sendRole}`;
          if (sendRole !== 'campaign') {
            if (sendPayload.thread_id) {
              userNavigationLockThreadId = String(sendPayload.thread_id);
              userNavigationLockUntil = Math.max(userNavigationLockUntil, Date.now() + 30000);
            }
            if (bulkHistorySyncInFlight) {
              bulkHistorySyncAbortRequested = true;
            }
            personalOutboundSendActiveCount += 1;
            personalOutboundSendLockUntil = Date.now() + 25000;
          }
          runPersonalSendSerialized(sendLaneKey, () => handleSendMessage({
            ...sendPayload,
            tab_role: sendRole
          })).catch((err) => {
            console.error('[FB Engine] Serialized SEND_MESSAGE unexpected error:', err);
          }).finally(() => {
            if (sendRole !== 'campaign') {
              personalOutboundSendActiveCount = Math.max(0, personalOutboundSendActiveCount - 1);
              personalOutboundSendLockUntil = personalOutboundSendActiveCount > 0 ? (Date.now() + 25000) : (Date.now() + 1500);
            }
          });
          break;
        }
        case 'SEND_QUEUED_MESSAGE': {
          const queuedPayload = message.data || {};
          const isPersonalInteractiveQueue = queuedPayload.source_type !== 'page_messenger'
            && !queuedPayload.page_id
            && !queuedPayload.campaign_id
            && !queuedPayload.send_via_profile;
          if (isPersonalInteractiveQueue) {
            if (queuedPayload.thread_id) {
              userNavigationLockThreadId = String(queuedPayload.thread_id);
              userNavigationLockUntil = Math.max(userNavigationLockUntil, Date.now() + 30000);
            }
            if (bulkHistorySyncInFlight) {
              bulkHistorySyncAbortRequested = true;
            }
            personalOutboundSendActiveCount += 1;
            personalOutboundSendLockUntil = Date.now() + 35000;
          }
          handleSendQueuedMessage(queuedPayload).catch((err) => {
            console.error('[FB Engine] SEND_QUEUED_MESSAGE unexpected error:', err);
          }).finally(() => {
            if (isPersonalInteractiveQueue) {
              personalOutboundSendActiveCount = Math.max(0, personalOutboundSendActiveCount - 1);
              personalOutboundSendLockUntil = personalOutboundSendActiveCount > 0 ? (Date.now() + 35000) : (Date.now() + 1500);
            }
          });
          break;
        }
        case 'SYNC_GROUP_MEMBERS':
          // CRM nhờ quét panel "Thành viên trong đoạn chat" của thread đang mở.
          // Fire-and-forget: kết quả đi qua SYNC_GROUP_MEMBERS_RESULT.
          handleSyncGroupMembers(message.data || {}).catch(() => {});
          break;
        case 'SYNC_PAGE_SIDEBAR': {
          // TẮT: quét sidebar Business Suite ngừng sử dụng (Page chạy qua API).
          console.log('[FB Engine] SYNC_PAGE_SIDEBAR bị bỏ qua: chức năng Page đã chuyển sang Page API.');
          break;
        }
        case 'SOFT_RELIEF_RELOAD': {
          // Xả RAM tự nhiên cho tab Messenger đang phình DOM/cache + dọn tab Business Suite thừa (Page đã dùng API)
          (async () => {
            try {
              if (message.data?.close_extra_business_tabs !== false) {
                const bizTabs = await chrome.tabs.query({ url: ['*://business.facebook.com/*'] }).catch(() => []);
                for (const bt of bizTabs || []) {
                  if (bt?.id != null && !bt.active) {
                    await chrome.tabs.remove(bt.id).catch(() => {});
                  }
                }
              }
              const msgTabs = await chrome.tabs.query({
                url: ['*://www.facebook.com/messages*', '*://facebook.com/messages*', '*://*.messenger.com/*']
              }).catch(() => []);
              if (Array.isArray(msgTabs) && msgTabs.length > 0) {
                const primary = msgTabs.find((t) => t.active) || msgTabs[0];
                // Đóng các tab Messenger dư thừa nếu có >1 tab trùng
                for (const extra of msgTabs) {
                  if (extra?.id != null && extra.id !== primary.id) {
                    await chrome.tabs.remove(extra.id).catch(() => {});
                  }
                }
                if (primary?.id != null) {
                  console.log(`[FB Engine] 🧹 SOFT_RELIEF_RELOAD tab=${primary.id} (${message.data?.reason || 'periodic'})`);
                  await chrome.tabs.reload(primary.id).catch(() => {});
                }
              }
            } catch (reliefErr) {
              console.warn('[FB Engine] SOFT_RELIEF_RELOAD error:', reliefErr?.message || reliefErr);
            }
          })();
          break;
        }
        case 'SYNC_THREADS': {
          console.log("[FB Engine] Sync threads sidebar:", message.data);
          const syncUid = String(message.data?.account_id || user_id || '');
          const warmupUntil = globalThis.__crmWarmupUntil?.get(syncUid) || 0;
          const isManualSync = Boolean(message.data?.manual || message.data?.force || message.data?.reason === 'manual');
          if (!isManualSync && warmupUntil > Date.now()) {
            const deferMs = Math.min(65000, Math.max(1000, warmupUntil - Date.now() + 1000));
            console.log(`[FB Engine] 🛡️ Hoãn auto SYNC_THREADS ${Math.round(deferMs / 1000)}s (đang warm-up an toàn cho ${syncUid}).`);
            setTimeout(() => {
              handleSync100Threads(message.data).catch((err) => {
                console.warn('[FB Engine] handleSync100Threads error:', err?.message || err);
              });
            }, deferMs);
          } else {
            handleSync100Threads(message.data).catch((err) => {
              console.warn('[FB Engine] handleSync100Threads error:', err?.message || err);
            });
          }
          break;
        }
        case 'CANCEL_THREADS_SYNC':
          discoverySyncCancelledAccounts.add(String(message.data?.account_id || user_id || ''));
          console.log('[FB Engine] [DISCOVERY] Cancel requested for account:', message.data?.account_id || user_id);
          break;
        case 'SET_SIDEBAR_SYNC_WINDOW':
          if (message.data?.enabled === false) {
            const syncAccountKey = String(message.data?.account_id || user_id || '');
            discoverySyncCancelledAccounts.add(syncAccountKey);
            pendingDiscoveryScans.delete(syncAccountKey);
            await closeSidebarSyncTabs(syncAccountKey);
          }
          break;
        case 'REQUEST_PAGE_PROFILE_SCRAPE':
          console.log('[FB Engine] 🔗 REQUEST_PAGE_PROFILE_SCRAPE:', JSON.stringify(message.data || {}).substring(0, 200));
          handlePageProfileScrape(message.data || {}).catch((e) => console.warn('[FB Engine] PROFILE_SCRAPE lỗi:', e.message));
          break;
        case 'REQUEST_PERSONAL_PROFILE_SCRAPE':
          console.log('[FB Engine] 🔗 REQUEST_PERSONAL_PROFILE_SCRAPE:', JSON.stringify(message.data || {}).substring(0, 200));
          handlePersonalProfileScrape(message.data || {}).catch((e) => console.warn('[FB Engine] PERSONAL_PROFILE_SCRAPE lỗi:', e.message));
          break;
        case 'SET_MESSENGER_PIN': {
          const pin = String(message.data?.pin || '').trim();
          if (/^\d{6}$/.test(pin)) {
            cachedMessengerPin = pin;
            try {
              chrome.tabs.query({ url: ['https://*.facebook.com/*', 'https://*.messenger.com/*'] }, (tabs) => {
                for (const t of (tabs || [])) {
                  if (t?.id != null) {
                    chrome.tabs.sendMessage(t.id, { type: 'CRM_AUTOFILL_MESSENGER_PIN', pin }).catch(() => {});
                  }
                }
              });
            } catch (_) {}
          }
          break;
        }
        case 'SYNC_THREAD_MESSAGES':
          console.log("[FB Engine] 🔄 Đang sync lịch sử tin nhắn thread:", message.data);
          {
            const isUserClick = ['crm_navigation', 'crm_scroll_older', 'crm_scroll_viewport'].includes(String(message.data?.reason || ''));
            bgDebug({ stage: 'SYNC_JOB', thread: String(message.data?.thread_id || '').substring(0, 24), reason: message.data?.reason || null, page: Boolean(message.data?.page_id), click: isUserClick });
            if (isUserClick) {
              if (message.data?.page_id) {
                const pid = String(message.data.page_id);
                const tid = String(message.data?.thread_id || '');
                pageNavigationLockThreadId.set(pid, tid);
                pageNavigationLockUntil.set(pid, Date.now() + 30000);
                console.log(`[FB Engine] [PAGE_NAV_LOCK] Business Suite tab for page=${pid} locked to thread=${tid}`);
              } else if (String(message.data?.reason || '') === 'crm_navigation') {
                userNavigationLockThreadId = String(message.data?.thread_id || '');
                userNavigationLockUntil = Date.now() + 30000;
                if (bulkHistorySyncInFlight) {
                  bulkHistorySyncAbortRequested = true;
                  console.log('[FB Engine] [BULK_HISTORY] Abort requested by user-click navigation.');
                }
                console.log('[FB Engine] [NAV_LOCK] History tab locked to thread:', userNavigationLockThreadId, 'until', new Date(userNavigationLockUntil).toISOString());
              }
            }
            const laneKey = message.data?.page_id
              ? `page:${message.data.page_id}`
              : `${message.data?.account_id || user_id}:history`;
            const activeSendLock = personalOutboundSendActiveCount > 0 || Date.now() < personalOutboundSendLockUntil;
            if (!message.data?.page_id && !isUserClick && (
              activeSendLock
              || (userNavigationLockThreadId
                && Date.now() < userNavigationLockUntil
                && userNavigationLockThreadId !== String(message.data?.thread_id || ''))
            )) {
              bgDebug({ stage: 'SYNC_SKIP', why: 'operator_click_sticky', thread: String(message.data?.thread_id || '').substring(0, 24), locked_to: String(userNavigationLockThreadId || '').substring(0, 24), reason: message.data?.reason || null });
              sendToBackend('THREAD_MESSAGES_SYNCED', {
                account_id: message.data?.account_id || user_id,
                thread_id: message.data?.thread_id,
                messages: [],
                reason: 'navigation_locked_by_user_selection',
                mode: message.data?.mode || 'incremental',
                cursor: message.data?.cursor || null
              });
              break;
            }
            if (message.data?.page_id) lastPageSyncJobStartAt = Date.now();
            if (!message.data?.page_id) {
              setPersonalSyncBusy(65000);
              dispatchPersonalGraphqlFastFetch(message.data?.thread_id);
            }
            const incomingBoost = String(message.data?.reason || '').startsWith('sidebar_incoming');
            runPersonalHistorySerialized(
              laneKey,
              () => runPersonalHistoryWithDeadline(laneKey, message.data, () => handleSyncThreadMessages(message.data)),
              isUserClick || incomingBoost,
              isUserClick
            ).then(() => {
              if (message.data?.page_id) scheduleReturnToMessengerTab();
            }).catch((err) => {
              console.warn('[FB Engine] runPersonalHistorySerialized error:', err?.message || err);
            });
          }
          break;
        case 'PAGE_BATCH_ACK': {
          console.log('[FB Engine] 📩 Nhận PAGE_BATCH_ACK từ backend:', message.data);
          chrome.tabs.query({ url: ['*://business.facebook.com/*', '*://*.facebook.com/*'] }, (tabs) => {
            tabs.forEach(tab => {
              if (tab?.id) {
                chrome.tabs.sendMessage(tab.id, {
                  type: 'PAGE_BATCH_ACK',
                  data: message.data
                }).catch(() => {});
              }
            });
          });
          break;
        }
        case 'BULK_HISTORY_SYNC':
          console.log('[FB Engine] Starting bulk history sync:', message.data);
          await handleBulkHistorySync(message.data);
          break;
        case 'TRIGGER_MESSENGER_CALL':
          console.log("[FB Engine] 📞 Nhận lệnh kích hoạt cuộc gọi Messenger:", message.data);
          await handleTriggerMessengerCall(message.data);
          break;
        case 'ANSWER_INCOMING_CALL':
          await handleAnswerIncomingCall(message.data || {});
          break;
        case 'MESSAGE_REQUEST_ACTION':
          await handleMessageRequestAction(message.data || {});
          break;
        default:
          console.log('[FB Engine] Không có handler cho message type:', message.type);
          break;
      }
    } catch (err) {
      console.error('[FB Engine] Lỗi xử lý WS message:', err);
    }
  };

  socket.onerror = (err) => {
    if (ws !== socket) return;
    clearTimeout(wsConnectingTimer);
    wsConnectingTimer = null;
    console.warn('[FB Engine] ⚠️ WebSocket lỗi kết nối. Đang đổi sang địa chỉ WebSocket dự phòng...');
    currentWsIndex++;
  };

  socket.onclose = (event) => {
    // A delayed close from an older connection must never clear a newer
    // socket or schedule another reconnect over it.
    if (ws !== socket) return;
    clearTimeout(wsConnectingTimer);
    wsConnectingTimer = null;
    console.log(`[FB Engine] WebSocket đóng (code=${event.code}). Thử lại sau ${reconnectDelay / 1000}s...`);
    bgDebug({ stage: 'WS_CLOSED', code: event.code });
    ws = null;
    backendAccountRegistered = false;
    scheduleReconnect();
  };
}

// Facebook can issue c_user/xs (the actual login-session cookies) as
// session-only (no expirationDate) for browsers it scores as automated -
// Chrome deletes session cookies on every full browser close, which is why a
// Chrome Portable profile that logged in successfully still shows a login
// screen on the next launch even though non-session cookies like datr/fr
// (confirmed via direct inspection of the Cookies sqlite db) survive fine.
// The "cookies" permission lets the extension read the cookie right after a
// real login and rewrite it locally with a long expirationDate - Chrome then
// treats it as persistent for future launches regardless of how Facebook
// originally flagged it, since this is a local browser-side rewrite, not
// something Facebook needs to agree to.
const FB_SESSION_COOKIE_NAMES = ['c_user', 'xs'];
const FB_COOKIE_URL = 'https://www.facebook.com/';

async function persistFacebookSessionCookies() {
  if (!chrome?.cookies) return;
  for (const name of FB_SESSION_COOKIE_NAMES) {
    try {
      const cookie = await chrome.cookies.get({ url: FB_COOKIE_URL, name });
      if (!cookie || !cookie.session) continue; // missing, or already persistent - nothing to do
      const oneYearFromNowSeconds = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365;
      await chrome.cookies.set({
        url: FB_COOKIE_URL,
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: oneYearFromNowSeconds
      });
      console.log(`[FB Engine] 🍪 Đã ép cookie "${name}" từ session-only thành bền (sống sót qua restart).`);
    } catch (err) {
      console.warn(`[FB Engine] Không thể ép cookie "${name}" thành bền:`, err.message);
    }
  }
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    connectWebSocket();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 1.2, 2500);
}

function sendToBackend(type, data) {
  if (type === 'CONTENT_DEBUG' && !self.__FB_CRM_CONTENT_DEBUG) {
    return false;
  }
  if (QUEUED_BACKEND_TYPES.has(type) && !backendAccountRegistered) {
    enqueueBackendPayload(type, data);
    connectWebSocket();
    checkFacebookCookiesAndRegister().catch(() => {});
    return true;
  }
  console.log('[FB Engine] 🔍 sendToBackend:', type, '| WS readyState:', ws?.readyState, '| WS null?:', ws === null);
  if (ws && ws.readyState === WebSocket.OPEN) {
    const payload = JSON.stringify({ type, data });
    console.log('[FB Engine] 📤 Gửi payload:', payload.substring(0, 200));
    try {
      ws.send(payload);
      console.log('[FB Engine] ✅ Đã gửi thành công:', type);
      return true;
    } catch (error) {
      if (QUEUED_BACKEND_TYPES.has(type)) enqueueBackendPayload(type, data);
      connectWebSocket();
      return QUEUED_BACKEND_TYPES.has(type);
    }
  } else {
    if (QUEUED_BACKEND_TYPES.has(type)) {
      enqueueBackendPayload(type, data);
      console.warn('[FB Engine] WebSocket chưa sẵn sàng; đã xếp hàng realtime:', type);
      connectWebSocket();
      checkFacebookCookiesAndRegister().catch(() => {});
      return true;
    }
    console.error('[FB Engine] ❌ Chưa kết nối backend, KHÔNG GỬI ĐƯỢC:', type, '| WS readyState:', ws?.readyState);
    return false;
  }
}

// Event-driven sidebar fallback. It runs beside the existing scheduled
// SYNC_THREADS pipeline and never navigates or scrolls a Messenger tab.
// Fingerprint dedupe keeps React mutation bursts to one lightweight scrape.
const sidebarActivityHints = new Map();

async function isRealtimeSidebarTab(tab) {
  if (!tab?.id || !user_id) return false;
  await loadTabRegistry();
  let role = FbCrmMessengerTabRoles.roleForTab([...tabRegistry.entries()], user_id, tab.id);
  const url = String(tab.url || tab.pendingUrl || '');
  if (!role && /facebook\.com\/messages|messenger\.com/i.test(url) && !/(?:\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)|[?&]crm_tab_role=(?:requests|discovery)\b)/i.test(url)) {
    role = 'chat';
    await registerTab(FbCrmMessengerTabRoles.roleKey(user_id, 'chat'), tab.id);
    await registerTab(FbCrmMessengerTabRoles.roleKey(user_id, 'interaction'), tab.id);
    await registerTab(FbCrmMessengerTabRoles.legacyInteractionKey(user_id), tab.id);
  }
  return FbCrmMessengerTabRoles.canForwardRealtime(role) || (role === 'discovery' && !/(?:\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)|[?&]crm_tab_role=requests\b)/i.test(url));
}

// 2026-10-09: 2 tab messenger cùng account đều có observer riêng -> cùng
// payload relay 2 lần. Ghi nhớ chữ ký relay gần nhất theo account, trùng
// trong 8s thì bỏ (server vẫn có pre-gate 60s nhưng chặn sớm ở đây đỡ tốn WS).
const lastHintRelaySig = new Map();
const knownMainInboxThreadsByAccount = new Map();

function isExplicitRequestSurfaceHref(urlStr) {
  return /\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)/i.test(String(urlStr || ''));
}

function isInlineRequestBadgePreview(text) {
  return /^(?:message\s+requests?|tin\s+nhắn\s+(?:đang\s+)?chờ|yêu\s+cầu\s+tin\s+nhắn)(?:\b|\s*[·•:]|(?=\p{Lu}))/iu.test(String(text || '').trim());
}

function recordKnownMainInboxThreads(accountId, threadRows) {
  const accKey = String(accountId || '').trim();
  if (!accKey || !Array.isArray(threadRows) || !threadRows.length) return;
  let known = knownMainInboxThreadsByAccount.get(accKey);
  if (!known) {
    known = new Set();
    knownMainInboxThreadsByAccount.set(accKey, known);
  }
  for (const row of threadRows) {
    const tid = String(row?.thread_id || row?.id || '').trim();
    const urlStr = String(row?.thread_url || '');
    if (!tid || isExplicitRequestSurfaceHref(urlStr) || isInlineRequestBadgePreview(row?.last_message)) continue;
    if (/\/messages\/(?:e2ee\/)?t\//i.test(urlStr) || !urlStr) {
      known.add(tid);
    }
  }
  if (known.size > 5000) {
    const recent = [...known].slice(-3000);
    knownMainInboxThreadsByAccount.set(accKey, new Set(recent));
  }
}

function relaySidebarActivityThreads(threads, origin, observedAt = 0) {
  const rawRows = Array.isArray(threads) ? threads : [];
  const rows = rawRows.filter((thread) =>
    thread?.thread_id
    && !isExplicitRequestSurfaceHref(thread?.thread_url)
    && !isInlineRequestBadgePreview(thread?.last_message)
  );
  if (!rows.length || !user_id) return false;
  recordKnownMainInboxThreads(user_id, rows);
  if (!(ws && ws.readyState === WebSocket.OPEN)) return false;
  const lightweightThreads = rows.map((thread, idx) => ({
    id: thread.thread_id,
    thread_id: thread.thread_id,
    sidebar_rank: idx,
    contact_name: thread.name || thread.contact_name,
    name: thread.name || thread.contact_name,
    last_message: thread.last_message,
    is_unread: thread.is_unread,
    user_read_on_fb: thread.user_read_on_fb === true,
    is_like: thread.is_like === true,
    preview_is_outgoing: thread.preview_is_outgoing === true,
    row_time_text: thread.row_time_text || '',
    row_media_thumb: thread.row_media_thumb || '',
    avatar_url: thread.avatar_url || null,
    avatar_base64: null,
    thread_url: thread.thread_url || null,
    is_e2ee: Boolean(thread.is_e2ee),
    source_type: 'personal_messenger',
    inbox_folder: 'INBOX'
  }));
  const relaySig = lightweightThreads.map((t) => `${t.thread_id}|${t.is_unread ? 1 : 0}|${t.user_read_on_fb ? 1 : 0}|${t.last_message || ''}|${t.row_time_text || ''}|${t.row_media_thumb || ''}`).join('\n');
  const prevRelay = lastHintRelaySig.get(user_id);
  if (prevRelay && prevRelay.sig === relaySig && Date.now() - prevRelay.at < 2500) return false;
  lastHintRelaySig.set(user_id, { sig: relaySig, at: Date.now() });
  sendToBackend('SYNC_THREADS_RESULT', {
    account_id: user_id,
    threads: lightweightThreads,
    partial: true,
    sync_status: 'realtime_hint',
    origin,
    observed_at: observedAt || undefined
  });
  return true;
}

// ── Nhịp chuyển tab khi sync nền ────────────────────────────────────────────
// Page lane và lane cá nhân chạy song song, mỗi job đều muốn tab của mình
// active (tab nền bị Chrome throttle làm quét chậm 20-40s) -> nếu mỗi job tự
// tabs.update thì tab nhảy liên tục. Gom về một điểm: tối đa 1 lần chuyển/5s,
// request mới nhất thắng, tab Messenger cá nhân đè request Page đang chờ,
// page lane rảnh việc thì hẹn về lại tab Messenger để bắt tin cho chuẩn.
const crmTabSwitch = { lastAt: 0, activeTabId: null, pending: null, timer: null, personalBusyUntil: 0 };
const CRM_TAB_SWITCH_MIN_GAP_MS = 5000;
// Xin active tab Page bị hạ thêm một bậc (2026-10-01: "tab messenger page
// chiếm quyền kiểm soát nhiều quá"). Sau khi Messenger vừa active, Page phải
// đợi 15s mới được thay lượt; trong lúc tin khách đang về, request Messenger
// (mỗi job nền là isMessengerHome) luôn đè pending Page nên tab chat cá nhân
// giữ quyền. Khi rảnh, Page vẫn được active theo chu kỳ để render đủ row.
const CRM_PAGE_TAB_SWITCH_MIN_GAP_MS = 15000;
let lastPageSyncJobStartAt = 0;
let returnToMessengerTimer = null;

// Job đồng bộ cá nhân (history/media, gửi tin) cần tab active SUỐT quá trình
// render: Messenger chỉ mount/decode ảnh-video (blob, base64) khi tab được
// active. Page giành active giữa job là render đứng lại - ảnh/video chậm hoặc
// mất hẳn, gửi tin chậm (2026-10-01: 2-3 acc chat, page lane stream liên tục
// giành slot mỗi 15s). Busy chặn cả request Page mới lẫn timer Page đã hẹn.
function setPersonalSyncBusy(ms) {
  crmTabSwitch.personalBusyUntil = Date.now() + Math.max(1000, Number(ms) || 1000);
}
function isPersonalSyncBusy() {
  return Date.now() < crmTabSwitch.personalBusyUntil;
}

function requestTabActivation(tabId, { isMessengerHome = false, immediate = false } = {}) {
  const targetId = Number(tabId);
  if (!Number.isFinite(targetId) || targetId < 0 || !user_id) return;
  if (crmTabSwitch.activeTabId === targetId) return;
  // Messenger pending -> job Page phải chờ lượt (ưu tiên bắt tin).
  if (crmTabSwitch.pending && crmTabSwitch.pending.isMessengerHome && !isMessengerHome) return;
  // Job cá nhân đang chạy: request Page mới bị bỏ hẳn (click user vẫn qua).
  if (!isMessengerHome && !immediate && isPersonalSyncBusy()) return;
  crmTabSwitch.pending = { tabId: targetId, isMessengerHome, immediate };
  if (crmTabSwitch.timer) { clearTimeout(crmTabSwitch.timer); crmTabSwitch.timer = null; }
  const fire = async () => {
    crmTabSwitch.timer = null;
    const pending = crmTabSwitch.pending;
    crmTabSwitch.pending = null;
    if (!pending) return;
    // Timer Page hẹn từ trước không được bắn giữa job cá nhân.
    if (!pending.isMessengerHome && !pending.immediate && isPersonalSyncBusy()) return;
    try {
      const tab = await chrome.tabs.get(pending.tabId).catch(() => null);
      if (!tab) return;
      crmTabSwitch.activeTabId = pending.tabId;
      crmTabSwitch.lastAt = Date.now();
      await chrome.tabs.update(pending.tabId, { active: true }).catch(() => {});
    } catch (_) {}
  };
  const waitMs = immediate ? 0 : Math.max(0, crmTabSwitch.lastAt
    + (isMessengerHome ? CRM_TAB_SWITCH_MIN_GAP_MS : CRM_PAGE_TAB_SWITCH_MIN_GAP_MS)
    - Date.now());
  if (waitMs <= 0) fire();
  else crmTabSwitch.timer = setTimeout(fire, waitMs);
}

// Page lane vừa nhả job: nếu 2.5s sau không còn job Page nào mới bắt đầu thì
// đưa tab Messenger cá nhân trở lại vị trí active.
function scheduleReturnToMessengerTab() {
  if (returnToMessengerTimer) clearTimeout(returnToMessengerTimer);
  returnToMessengerTimer = setTimeout(async () => {
    returnToMessengerTimer = null;
    if (Date.now() - lastPageSyncJobStartAt < 2500) return;
    // Job cá nhân (history/media/send) đang giữ slot thì không kéo tab chat
    // về - tab history cần active để render tiếp ảnh/video.
    if (isPersonalSyncBusy()) return;
    if (!user_id) return;
    try {
      const chatTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(user_id, 'chat'));
      if (chatTab?.id != null) requestTabActivation(chatTab.id, { isMessengerHome: true });
    } catch (_) {}
  }, 2000);
}

function scheduleSidebarActivitySync(tab, fingerprint, observedThreads = [], observedAt = 0) {
  if (!tab?.id || !fingerprint) return false;
  const key = String(tab.id);
  const previous = sidebarActivityHints.get(key) || {};
  if (previous.fingerprint === fingerprint) return false;
  if (previous.timer) clearTimeout(previous.timer);
  const state = { ...previous, fingerprint };
  state.timer = setTimeout(async () => {
    state.timer = null;
    try {
      if (!await isRealtimeSidebarTab(tab)) {
        bgDebug({ stage: 'HINT_TAB_REJECTED', tab_id: tab.id });
        // Tab role check can fail after a registry swap while the mutation
        // was real; the content-script snapshot still proves it happened.
        if (!/(?:\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)|[?&]crm_tab_role=requests\b)/i.test(String(tab?.url || tab?.pendingUrl || ''))) relaySidebarActivityThreads(observedThreads, 'sidebar_hint_snapshot_fallback', observedAt);
        return;
      }
      let threads = [];
      try {
        const result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: scrapeFacebookSidebar
        });
        threads = Array.isArray(result?.[0]?.result) ? result[0].result : [];
      } catch (scrapeError) {
        bgDebug({ stage: 'HINT_SCRAPE_FAIL', tab_id: tab.id, error: String(scrapeError?.message || scrapeError).substring(0, 120) });
      }
      // Messenger virtualizes sidebar rows aggressively: keep the mutation-time
      // snapshot whenever the scrape came back empty.
      if (!threads.length && Array.isArray(observedThreads) && observedThreads.length) {
        threads = observedThreads;
      }
      if (!threads.length) {
        bgDebug({ stage: 'HINT_RELAY_EMPTY', tab_id: tab.id });
        return;
      }
      const relayed = relaySidebarActivityThreads(threads, 'sidebar_activity_observer', observedAt);
      bgDebug({ stage: 'HINT_RELAYED', tab_id: tab.id, threads: threads.length, sent: relayed });
    } catch (error) {
      console.warn('[FB Engine] Sidebar activity fallback failed:', error?.message || error);
      bgDebug({ stage: 'HINT_RELAY_FAIL', error: String(error?.message || error).substring(0, 120) });
    }
  }, 180);
  if (typeof state.timer.unref === 'function') state.timer.unref();
  sidebarActivityHints.set(key, state);
  return true;
}

// ── Phục hồi tab Business Suite bị trắng ────────────────────────────────────
// Tab inbox trắng (không render) thì không thao tác/đồng bộ được gì. page_content
// phát PAGE_TAB_BLANK_DETECTED; ở đây mở tab mới cùng page (hoặc dùng tab healthy
// sẵn có) và đóng tab trắng khi tab mới báo PAGE_CONTEXT_READY — hoặc sau 25s
// dự phòng. Giới hạn 3 lần/15 phút + tối thiểu cách nhau 60s để không rơi vào
// vòng lặp tạo tab khi mạng/cookie có vấn đề.
const blankTabRecoveryState = { lastAt: 0, attempts: [], pending: new Map() };

async function handleBlankBizTabPage(data, oldTabId) {
  try {
    const pageId = String(
      data?.page_id
      || String(data?.url || '').match(/[?&](?:asset_id|mailbox_id)=(\d+)/)?.[1]
      || ''
    );
    if (!pageId) {
      console.warn('[FB Engine] Bỏ qua phục hồi tab trắng: không xác định được page_id.');
      return;
    }
    const now = Date.now();
    blankTabRecoveryState.attempts = blankTabRecoveryState.attempts.filter((t) => now - t < 15 * 60 * 1000);
    if (blankTabRecoveryState.attempts.length >= 3) {
      console.warn('[FB Engine] 🏳️ Bỏ qua phục hồi tab trắng: đã thử 3 lần trong 15 phút.');
      return;
    }
    if (now - blankTabRecoveryState.lastAt < 60 * 1000) {
      console.log('[FB Engine] 🏳️ Bỏ qua phục hồi tab trắng: vừa phục hồi cách đây chưa đầy 1 phút.');
      return;
    }
    blankTabRecoveryState.lastAt = now;
    blankTabRecoveryState.attempts.push(now);

    // Đã có tab business khác cho cùng page -> đánh thức nó, bỏ tab trắng
    const bizTabs = await new Promise((resolve) => chrome.tabs.query({ url: '*://business.facebook.com/*' }, (tabs) => resolve(tabs || [])));
    const healthyOther = bizTabs.find((t) => String(t.id) !== String(oldTabId)
      && String(t.url || '').match(/[?&](?:asset_id|mailbox_id)=(\d+)/)?.[1] === pageId);

    let replacementTab = null;
    if (healthyOther?.id) {
      console.log(`[FB Engine] 🏳️ Tab trắng #${oldTabId} (page ${pageId}): đã có tab business #${healthyOther.id} — đánh thức thay vì tạo mới.`);
      replacementTab = healthyOther;
      try { await chrome.tabs.update(healthyOther.id, { active: true }); } catch (_) {}
    } else {
      const inboxUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(pageId)}&mailbox_id=${encodeURIComponent(pageId)}&thread_type=FB_MESSAGE`;
      replacementTab = await chrome.tabs.create({ url: inboxUrl, active: true }).catch(() => null);
      console.log(`[FB Engine] 🏳️ Tab Business Suite trắng (tab #${oldTabId}, page ${pageId}) -> đã mở tab mới #${replacementTab?.id}.`);
    }
    if (!replacementTab?.id || !oldTabId || String(replacementTab.id) === String(oldTabId)) return;

    const closeOldTab = async (reason) => {
      blankTabRecoveryState.pending.delete(String(oldTabId));
      try {
        const t = await chrome.tabs.get(Number(oldTabId)).catch(() => null);
        if (t) {
          await chrome.tabs.remove(Number(oldTabId));
          console.log(`[FB Engine] Đã đóng tab trắng cũ #${oldTabId} (${reason}).`);
        }
      } catch (_) {}
    };
    const timer = setTimeout(() => closeOldTab('fallback 25s'), 25000);
    blankTabRecoveryState.pending.set(String(oldTabId), { newTabId: replacementTab.id, pageId, closeOldTab, timer });
  } catch (err) {
    console.warn('[FB Engine] Lỗi phục hồi tab trắng:', err?.message || err);
  }
}

// Bắt events từ content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'SW_KEEPALIVE') {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      try { maintainBackendHeartbeat(); } catch (_) {}
    }
    try { sendResponse({ ok: true }); } catch (_) {}
    return;
  }
  console.log('[FB Engine] 📥 onMessage received from content:', message.type, JSON.stringify(message).substring(0, 300));

  // Helper to ensure tabRegistry is loaded and auto-register active Messenger tabs
  // allowAnyFbTab=true: bat ky tab facebook.com nao cung duoc coi la interaction (cho call events)
  async function resolveSenderTabRole(senderTab, allowAnyFbTab, allowIncomingRealtime = false) {
    await loadTabRegistry();
    if (senderTab?.id && manualHistoryTabOwners.has(senderTab.id)) return 'history_scrolling';
    let senderRole = FbCrmMessengerTabRoles.roleForTab([...tabRegistry.entries()], user_id, senderTab?.id);
    if (!senderRole && senderTab?.id) {
      var tabUrl = senderTab.url || senderTab.pendingUrl || '';
      var isMessagesUrl = /(^|\.)(facebook\.com\/messages|messenger\.com)/i.test(tabUrl);
      // Call popup co the xuat hien tren bat ky tab facebook.com nao
      var isAnyFbUrl = !!allowAnyFbTab && /(^|\.)facebook\.com/i.test(tabUrl);
      if (isMessagesUrl || isAnyFbUrl || !user_id) {
        if (user_id) {
          const interactionKey = FbCrmMessengerTabRoles.roleKey(user_id, 'chat');
          await registerTab(interactionKey, senderTab.id);
          await registerTab(FbCrmMessengerTabRoles.legacyInteractionKey(user_id), senderTab.id);
        }
        senderRole = 'chat';
      }
    }
    return senderRole;
  }

  if (message.type === 'CRM_QUERY_TEMPLATE') {
    handleCrmQueryTemplate(message.data);
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }
  if (message.type === 'CRM_FETCH_RESULT') {
    const d = message.data || {};
    console.log(`[FB Engine] 🧩 GraphQL fast fetch thread=${String(d.thread_id || '').substring(0, 20)} found=${d.found} http=${d.http || ''} ${d.reason || ''}`);
    bgDebug({ stage: 'FAST_FETCH_RESULT', thread_id: String(d.thread_id || '').substring(0, 20), found: d.found, http: d.http || null, reason: d.reason || null });
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }

  if (message.type === 'CHAT_THREAD_CHANGED') {
    // Tab vừa vào thread khác — quét panel thành viên nhóm (dedup 10 phút/lần)
    // để dropdown @ của CRM có đủ list member.
    setTimeout(() => { handleChatThreadChangedForMembers(message.data?.thread_id); }, 1200);
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }

  if (message.type === 'SIDEBAR_ACTIVITY_HINT') {
    const hintData = message.data || {};
    const observedAt = Number(hintData.observed_at || 0);
    bgDebug({ stage: 'HINT_RECEIVED', tab_id: sender?.tab?.id ?? null, threads: Array.isArray(hintData.threads) ? hintData.threads.length : 0, fingerprint: String(hintData.fingerprint || '').substring(0, 16) });
    triggerGraphqlFastFetch(sender?.tab?.id, hintData.threads, sender?.tab?.url || hintData.url);
    // Relay the mutation-time snapshot immediately: the server dedupes preview
    // bubbles, and the 180ms scrape below only refines what was observed.
    const hintUrl = String(sender?.tab?.url || hintData.url || '');
    if (user_id && /(^|\.)(facebook\.com\/messages|messenger\.com)/i.test(hintUrl) && !/(?:\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)|[?&]crm_tab_role=requests\b)/i.test(hintUrl)) {
      relaySidebarActivityThreads(hintData.threads, 'sidebar_hint_snapshot', observedAt);
    }
    scheduleSidebarActivitySync(
      sender?.tab,
      String(hintData.fingerprint || ''),
      Array.isArray(hintData.threads) ? hintData.threads : [],
      observedAt
    );
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }

  if (message.type === 'FB_TOKENS_EXTRACTED') {
    const newUserId = message.data.user_id;
    const newDtsg = message.data.fb_dtsg;
    const incomingPendingKey = message.data.pending_key;
    const incomingAccountName = typeof message.data.name === 'string' ? message.data.name.trim() : '';
    const incomingAccountAvatarUrl = typeof message.data.avatar_url === 'string' ? message.data.avatar_url.trim() : '';
    if (incomingPendingKey && !pending_key) pending_key = incomingPendingKey;

    const hadUser = Boolean(user_id && fb_dtsg);
    const userChanged = newUserId !== user_id;
    const gainedInitialProfile = Boolean(
      (!account_name && incomingAccountName)
      || (!account_avatar_url && incomingAccountAvatarUrl)
    );
    fb_dtsg = newDtsg;
    user_id = newUserId;
    if (incomingAccountName) account_name = incomingAccountName;
    if (incomingAccountAvatarUrl) {
      if (incomingAccountAvatarUrl !== account_avatar_url) account_avatar_data_uri = '';
      account_avatar_url = incomingAccountAvatarUrl;
    }

    console.log('[FB Engine] ✅ Đã lấy tokens cho user:', user_id, '| pending_key:', pending_key);
    persistFacebookSessionCookies().catch(() => {});
    if (ws && ws.readyState === WebSocket.OPEN) {
      const isNewPendingKey = Boolean(incomingPendingKey && incomingPendingKey !== pending_key);
      if (!hadUser || userChanged || !backendAccountRegistered || isNewPendingKey || gainedInitialProfile) {
        if (!hadUser || userChanged || isNewPendingKey) {
          backendAccountRegistered = false;
        }
        (async () => {
          const bestAv = account_avatar_url ? await resolveBestAccountAvatarPayload(account_avatar_url) : null;
          console.log('[FB Engine] 📤 Gửi REGISTER_ACCOUNT từ onMessage:', { account_id: user_id, pending_key, name: account_name || null, has_avatar: Boolean(bestAv) });
          sendToBackend('REGISTER_ACCOUNT', {
            account_id: user_id,
            fb_dtsg,
            pending_key,
            name: account_name || null,
            avatar_url: bestAv || account_avatar_url || null,
            is_operator_profile: Boolean(account_name || bestAv || account_avatar_url)
          });
        })();
      }
    } else {
      console.log('[FB Engine] ⚠️ WS chưa mở, đang kết nối...');
      connectWebSocket();
    }
  }

  // Forward tin nhắn Facebook đến backend CRM
  if (message.type === 'NEW_MESSAGE_FROM_FB') {
    (async () => {
      const isExplicitIncoming = message.data?.is_outgoing === false || message.data?.is_outgoing === 0;
      const senderRole = await resolveSenderTabRole(sender?.tab, false, isExplicitIncoming);
      const isCallLog = /cu\u1ed9c g\u1ecdi|g\u1ecdi tho\u1ea1i|g\u1ecdi video|missed call|voice call|video call/i.test(String(message.data?.content || ''));
      // History navigation mounts old call rows as if they were newly added
      // DOM nodes. Never let that surface feed the realtime call scanner: the
      // canonical history pass below persists those rows with Facebook IDs.
      const rawMidStr = String(message.data?.fb_message_id || '').replace(/__bubble_\d+$/, '').replace(/_media(?:_\d+)?$/, '');
      const hasRealNativeMid = Boolean(rawMidStr) && !/^(?:dom_|pending_|history_)/.test(rawMidStr);
      const isHydratedBlobMedia = String(message.data?.source || '') === 'dom_video_hydration'
        && hasRealNativeMid
        && String(message.data?.media_url || '').startsWith('data:');
      const isFreshHistoryIncomingMedia = senderRole === 'history'
        && isExplicitIncoming
        && hasRealNativeMid
        && ['image', 'video'].includes(String(message.data?.media_type || '').toLowerCase())
        && /^(?:https?:\/\/|data:(?:image|video)\/)/i.test(String(message.data?.media_url || ''))
        && (() => {
          const sfMatch = rawMidStr.match(/(?:@(?:msgr|g\.us)\.|^)(\d{15,21})$/);
          if (sfMatch) {
            try {
              const sfTs = Number(BigInt(sfMatch[1]) >> 22n);
              if (sfTs > 1577836800000) return (Date.now() - sfTs) <= 15 * 60 * 1000;
            } catch (_) {}
          }
          const msgTs = Number(message.data?.timestamp_ms || 0);
          return msgTs > 0 && (Date.now() - msgTs) <= 15 * 60 * 1000;
        })();
      const mayForward = (isHydratedBlobMedia || isFreshHistoryIncomingMedia)
        ? (senderRole !== 'requests' && senderRole !== 'request_action')
        : (isCallLog
          ? FbCrmMessengerTabRoles.canForwardCallRealtime(senderRole)
          : (FbCrmMessengerTabRoles.canForwardRealtime(senderRole)
            || (isExplicitIncoming && FbCrmMessengerTabRoles.canForwardIncomingRealtime?.(senderRole))));
      if (!mayForward) {
        console.log(`[FB Engine] Skip NEW_MESSAGE_FROM_FB from role=${senderRole || 'unregistered'} tab=${sender?.tab?.id || 'unknown'}`);
        try {
          if (chrome?.runtime?.id) sendToBackend('CONTENT_DEBUG', {
            at: new Date().toISOString(),
            source: 'bg_send',
            stage: 'BG_SKIP_ROLE',
            role: senderRole || 'unregistered',
            tab: sender?.tab?.id || 'unknown',
            thread: String(message.data?.thread_id || '').substring(0, 30),
            mid: String(message.data?.fb_message_id || '').substring(0, 45),
            out: message.data?.is_outgoing ? 1 : 0
          });
        } catch (_) {}
        return;
      }
      let msgData = message.data;
      // Echo outgoing text KHÔNG mid thật (dom_hash/pending) vẫn bỏ: composer/
      // network confirmation sở hữu chúng, forward sớm chỉ sinh ghost. Echo có
      // mid thật đi tiếp - server khớp theo mid (ghép pending hoặc bỏ trùng),
      // tin nhắn tay trong Messenger nhờ vậy được lưu thay vì mất
      // (reproduce 2026-10-09: 5 tin "alo" nhắn tay chỉ còn 1 vào CRM).
      const echoMid = String(msgData?.fb_message_id || '');
      // mid.$X__bubble_N là LÁ THẬT của tin đã hydrate (like-group hoặc
      // bubble_idx trôi), không phải echo optimistic của composer - strip
      // hậu tố trước khi test "có mid thật", nếu không tin thật bị nuốt câm
      // ở cổng này (reproduce 2026-10-09 12:00: bắn 4 "alo" chỉ 1 vào DB,
      // reading thật của 2 tin chết đúng cửa này). dom_/pending_/history_
      // (kể cả khi mang hậu tố __bubble_N) vẫn bị chặn như cũ.
      const echoFamilyMid = echoMid.replace(/__bubble_\d+$/, '');
      const echoHasRealMid = Boolean(echoFamilyMid)
        && !/^(?:dom_|pending_|history_)/.test(echoFamilyMid);
      const isPlainOutgoingDomEcho = Boolean(
        msgData?.is_outgoing
        && String(msgData?.source || '') === 'dom_observer'
        && !msgData?.media_url
        && (!msgData?.media_type || msgData.media_type === 'text')
        && !echoHasRealMid
      );
      if (isPlainOutgoingDomEcho) {
        console.log('[FB Engine] Skip duplicate plain outgoing DOM text; composer/network confirmation owns it.');
        return;
      }
      const messageThreadKey = String(msgData?.thread_id || '').split(':').pop();
      const recentOutgoingCallAt = recentOutgoingCallThreads.get(messageThreadKey) || 0;
      if (isCallLog && Date.now() - recentOutgoingCallAt < 5 * 60 * 1000 && msgData?.is_outgoing) {
        console.log(`[FB Engine] Skip duplicate outgoing DOM call log for thread=${messageThreadKey}`);
        return;
      }
      if (false && isCallLog && Date.now() - recentOutgoingCallAt < 5 * 60 * 1000) {
        msgData = { ...msgData, is_outgoing: true, sender_id: user_id, sender_name: 'Bạn' };
      }
      console.log('[FB Engine] 📨 NEW_MESSAGE_FROM_FB từ content:', JSON.stringify(msgData).substring(0, 300));
      console.log('[FB Engine] 🔍 user_id hiện tại:', user_id);
      // Đính kèm account_id cho backend biết tài khoản nào nhận tin
      sendToBackend('NEW_MESSAGE_RECEIVED', {
        ...msgData,
        account_id: user_id
      });
      console.log(`[FB Engine] 📤 Forward tin nhắn → Backend: "${(msgData.content || '').substring(0, 50)}"`);
    })().catch(() => {});
    try { sendResponse({ ok: true }); } catch (_) {}
    return false;
  }

  // Temporary diagnostic (spec 040 T020) - relays page_content.js's raw
  // <img> inspection for a text+image message that didn't match as media.
  if (message.type === 'CONTENT_DEBUG') {
    sendToBackend('CONTENT_DEBUG', message.data);
  }

  if (message.type === 'PAGE_SCROLLER_DEBUG') {
    sendToBackend('PAGE_SCROLLER_DEBUG', message.data);
  }

  // Crawler từ chối thu thập vì khung chat đang mở KHÁC thread được yêu cầu.
  // Relay về server để markThreadSyncResult nhả in-flight lock của lane.
  if (message.type === 'PAGE_THREAD_ROUTE_MISMATCH') {
    const msgData = message.data || {};
    console.warn(`[FB Engine] 🚫 PAGE_THREAD_ROUTE_MISMATCH thread=${msgData.thread_id} expected=${msgData.expected_bare_id || 'unknown'} current=${msgData.current_thread_id || 'unknown'}`);
    sendToBackend('THREAD_MESSAGES_SYNCED', {
      account_id: user_id || msgData.account_id,
      thread_id: msgData.thread_id,
      page_id: msgData.page_id || null,
      messages: [],
      reason: 'thread_route_mismatch',
      mode: 'page_sync'
    });
  }

  if (message.type === 'NEW_PAGE_MESSAGE_FROM_DOM') {
    // TẮT: page_content.js không còn được inject vào Business Suite (manifest
    // đã bỏ) — tin Page giờ đến từ webhook Meta qua PageApiService.
    console.log('[FB Engine] NEW_PAGE_MESSAGE_FROM_DOM bị bỏ qua (Page API).');
  }

  if (message.type === 'PAGE_TAB_BLANK_DETECTED') {
    handleBlankBizTabPage(message.data, sender?.tab?.id || null);
  }

  if (message.type === 'PAGE_CONTEXT_READY') {
    const msgData = message.data || {};
    if (msgData.page_id) {
      sendToBackend('PAGE_EXTENSION_READY', {
        account_id: user_id || msgData.account_id,
        page_id: String(msgData.page_id),
        page_name: msgData.page_name ? String(msgData.page_name) : null
      });
    }
    // Phục hồi tab trắng: tab thay thế vừa báo sẵn sàng -> đóng tab trắng cũ sớm
    for (const entry of blankTabRecoveryState.pending.values()) {
      if (String(entry.newTabId) === String(sender?.tab?.id || '') && String(entry.pageId) === String(msgData.page_id || '')) {
        try { clearTimeout(entry.timer); } catch (_) {}
        entry.closeOldTab?.('new tab ready');
      }
    }
  }

  if (message.type === 'PAGE_NAME_DETECTED') {
    const msgData = message.data || {};
    if (msgData.page_id && msgData.page_name) {
      console.log(`[FB Engine] 🏷️ PAGE_NAME_DETECTED: page=${msgData.page_id}, name="${msgData.page_name}"`);
      sendToBackend('PAGE_NAME_DETECTED', {
        account_id: user_id || msgData.account_id,
        page_id: String(msgData.page_id),
        page_name: String(msgData.page_name)
      });
      // Lay ten + avatar that cua Page (thay vi "Page <id>"): mo tab profile
      // Page (marker crm_page_profile=<id>), content script doc DOM roi gui
      // CRM_PAGE_PROFILE ve. Moi Page mot lan moi phien SW.
      const pid = String(msgData.page_id);
      if (/^\d+$/.test(pid) && !pageProfileFetchedFor.has(pid)) {
        pageProfileFetchedFor.add(pid);
        fetchPageProfileViaTab(pid);
      }
    }
  }

  if (message.type === 'PAGE_THREAD_MESSAGES_SYNCED_V1') {
    const msgData = message.data || {};
    if (msgData.thread_id) {
      pageBatchSeenAt.set(String(msgData.thread_id), Date.now());
      if (pageBatchSeenAt.size > 500) pageBatchSeenAt.clear();
    }
    sendToBackend('PAGE_THREAD_MESSAGES_SYNCED_V1', {
      ...msgData,
      account_id: user_id || msgData.account_id,
      source_type: 'page_messenger',
      reached_top: Boolean(msgData.reached_top)
    });
  }

  if (message.type === 'PAGE_MESSAGE_MEDIA_RESOLVED') {
    const msgData = message.data;
    console.log('[FB Engine] 🎬 PAGE_MESSAGE_MEDIA_RESOLVED từ page_content:', JSON.stringify(msgData));
    sendToBackend('PAGE_MESSAGE_MEDIA_RESOLVED', {
      ...msgData,
      account_id: user_id || msgData?.account_id,
      source_type: 'page_messenger'
    });
  }

  // Relay Business Suite sidebar threads through the existing backend sync.
  // Server-side source binding remains responsible for separating Page rows.
  if (message.type === 'PAGE_SIDEBAR_THREADS_DISCOVERED') {
    const msgData = message.data || {};
    const pageId = String(msgData.page_id || '');
    const threads = Array.isArray(msgData.threads) ? msgData.threads : [];
    if (!pageId || !threads.length) return false;
    sendToBackend('SYNC_THREADS_RESULT', {
      account_id: user_id || msgData.account_id,
      partial: true,
      source_type: 'page_messenger',
      page_id: pageId,
      threads: threads.map((thread) => ({
        ...thread,
        page_id: thread?.page_id || pageId,
        source_type: 'page_messenger'
      }))
    });
    console.log(`[FB Engine] Relayed ${threads.length} Page sidebar threads for page=${pageId}`);
  }

  if (message.type === 'UPGRADE_MESSAGE_TIMESTAMP') {
    const msgData = message.data;
    sendToBackend('UPGRADE_MESSAGE_TIMESTAMP', {
      ...msgData,
      account_id: user_id || msgData?.account_id
    });
  }

  if (message.type === 'UPDATE_THREAD_METADATA') {
    const msgData = message.data || {};
    console.log('[FB Engine] 👤 UPDATE_THREAD_METADATA:', JSON.stringify(msgData));
    sendToBackend('THREAD_METADATA_UPDATED', {
      ...msgData,
      account_id: user_id || msgData.account_id,
      source_type: msgData.source_type || 'personal_messenger'
    });
  }

  if (message.type === 'PAGE_PROFILE_EXTRACTED') {
    const msgData = message.data || {};
    const pending = pendingProfileScrapes.get(String(msgData.thread_id || ''));
    console.log('[FB Engine] 🔗 PAGE_PROFILE_EXTRACTED:', JSON.stringify(msgData).substring(0, 220));
    if (pending) {
      clearTimeout(pending.timer);
      pendingProfileScrapes.delete(String(msgData.thread_id || ''));
      pending.resolve(msgData);
    } else {
      // MV3 worker từng ngủ + hồi sinh giữa chờ → Map mất. Kết quả vẫn hợp lệ,
      // đưa thẳng backend (upsert phía server idempotent, trùng không sao).
      sendToBackend('PAGE_PROFILE_SCRAPE_RESULT', {
        ...msgData,
        account_id: user_id || msgData.account_id || null
      });
    }
  }

  if (message.type === 'INCOMING_CALL_RINGING' || message.type === 'INCOMING_CALL_ENDED') {
    sendToBackend(message.type, { ...(message.data || {}), account_id: user_id, source_tab_id: sender?.tab?.id || null, source_frame_id: Number.isInteger(sender?.frameId) ? sender.frameId : 0 });
  }



  // Lets a content script re-seed its client-side timestamp-anchor map after
  // a restart from the backend's persistent record (feature 014) - fixes
  // messages that are genuinely new to the backend getting stamped with "now"
  // when the content script's in-memory anchors were just wiped by a reload.
  if (message.type === 'GET_THREAD_TIMESTAMPS') {
    const { threadId } = message.data || {};
    fetchThreadTimestamps(threadId).then((timestamps) => sendResponse({ timestamps }));
    return true; // keep the message channel open for the async sendResponse above
  }

  return false;
});

function getBackendHttpBase() {
  try {
    if (ws && ws.url) {
      const u = new URL(ws.url);
      return `http://${u.host}`;
    }
  } catch (e) {}
  return 'http://127.0.0.1:5050';
}

// Never throws and never hangs the caller: resolves to [] on any failure or
// timeout, so a missing/slow backend degrades gracefully instead of blocking
// message capture (FR-003).
async function fetchThreadTimestamps(threadId, timeoutMs = 2000) {
  if (!threadId) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${getBackendHttpBase()}/api/threads/${encodeURIComponent(threadId)}/message-timestamps`, { signal: controller.signal });
    if (!res.ok) return [];
    return await res.json();
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

// ── Tab role registry (personal:<accountId> / page:<pageId> -> tabId) ──────
// The extension serves two independent flows (personal messenger + per-Page
// inbox) from the same Chrome install. Re-discovering "the right tab" by
// query/cookie-matching on every sync is what let a Business Suite tab get
// misidentified as the personal-messenger tab (same login cookie, no other
// personal tab open) and forcibly redirected away from the Page inbox the
// user was actively using. Once a tab is confirmed for a role, remember it
// here instead of re-guessing. Persisted in chrome.storage.session so it
// survives Manifest V3 service worker restarts, which happen often (visible
// as repeated REGISTER_ACCOUNT/SYNC_THREADS churn in the backend logs) and
// would otherwise force the flawed discovery path to run again on every wake.
const TAB_REGISTRY_STORAGE_KEY = 'fb_engine_tab_registry';
let tabRegistry = new Map();
let tabRegistryLoaded = null;

function loadTabRegistry() {
  if (!tabRegistryLoaded) {
    tabRegistryLoaded = new Promise((resolve) => {
      chrome.storage.session.get([TAB_REGISTRY_STORAGE_KEY], (result) => {
        const stored = result?.[TAB_REGISTRY_STORAGE_KEY];
        if (stored && typeof stored === 'object') {
          tabRegistry = new Map(Object.entries(stored));
        }
        resolve();
      });
    });
  }
  return tabRegistryLoaded;
}

function persistTabRegistry() {
  // Returned so callers can await it - the service worker may be suspended
  // immediately after this call returns, and a fire-and-forget write could
  // be lost before it reaches disk.
  return chrome.storage.session.set({ [TAB_REGISTRY_STORAGE_KEY]: Object.fromEntries(tabRegistry) });
}

const tabLastUsedAt = new Map();

function markTabUsed(tabId) {
  const tid = Number(tabId);
  if (Number.isFinite(tid) && tid > 0) {
    tabLastUsedAt.set(tid, Date.now());
  }
}

try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabLastUsedAt.delete(Number(tabId));
  });
} catch (_) {}

async function registerTab(role, tabId) {
  if (!tabId) return;
  markTabUsed(tabId);
  await loadTabRegistry();
  tabRegistry.set(role, tabId);
  await persistTabRegistry();
}

async function unregisterTab(role) {
  await loadTabRegistry();
  if (tabRegistry.delete(role)) await persistTabRegistry();
}

// Returns the registered tab for a role only if it still exists; evicts a
// stale entry (tab was closed) so the caller falls back to fresh discovery.
async function getRegisteredTab(role) {
  await loadTabRegistry();
  const tabId = tabRegistry.get(role);
  if (!tabId) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.id != null) markTabUsed(tab.id);
    return tab;
  } catch (e) {
    await unregisterTab(role);
    return null;
  }
}

// The operator-controlled one-minute sync window owns only these two costly
// Messenger surfaces. Closing them while idle releases their React/DOM memory;
// interaction, campaign and history tabs are intentionally left untouched.
async function closeSidebarSyncTabs(accountId) {
  const accountKey = String(accountId || user_id || '');
  if (!accountKey) return 0;
  let closed = 0;
  for (const roleName of ['discovery', 'requests']) {
    const role = FbCrmMessengerTabRoles.roleKey(accountKey, roleName);
    const tab = await getRegisteredTab(role);
    await unregisterTab(role);
    if (!tab?.id) continue;
    try {
      await chrome.tabs.remove(tab.id);
      closed += 1;
    } catch (_) {}
  }
  console.log('[FB Engine] [SYNC_WINDOW] Closed sidebar tabs account=' + accountKey + ' count=' + closed);
  return closed;
}

chrome.tabs.onRemoved.addListener((closedTabId) => {
  untrackMarkerTab(closedTabId);
  loadTabRegistry().then(async () => {
    let changed = false;
    for (const [role, tabId] of tabRegistry.entries()) {
      if (tabId === closedTabId) {
        tabRegistry.delete(role);
        changed = true;
      }
    }
    if (changed) await persistTabRegistry();
  });
});

function isBusinessSuiteUrl(url) {
  try {
    return new URL(String(url || '')).hostname === 'business.facebook.com';
  } catch (e) {
    return false;
  }
}

async function assertMessengerRecoveryDialogResolved(tabId) {
  // Never click, remove, or otherwise mutate Facebook's encrypted-history
  // recovery/PIN dialog. Removing React-owned dialog nodes leaves Facebook's
  // overlay mounted in a permanent loading-skeleton state and prevents the
  // operator from entering their PIN. While the dialog is visible, fail the
  // automated send safely and let the operator resolve it in Facebook.
  let state = {};
  for (let attempt = 0; attempt < 20; attempt += 1) {
    state = await executeScriptWithTimeout({
      target: { tabId },
      func: () => {
      const recoveryPattern = /kh\u00f4i ph\u1ee5c|restore (?:chat|message)|m\u00e3 pin|\bpin\b|secure storage/i;
      const visibleDialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
        .filter((dialog) => {
          const rect = dialog.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      const recoveryDialogOpen = visibleDialogs.some((dialog) => {
        const text = `${dialog.innerText || ''} ${dialog.getAttribute('aria-label') || ''}`;
        return recoveryPattern.test(text);
      });
      const composerAvailable = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
        .some((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
        });
        return { recoveryDialogOpen, composerAvailable };
      }
    }).then((rows) => rows?.[0]?.result || {}).catch(() => ({}));
    if (state.recoveryDialogOpen || state.composerAvailable) break;
    await delay(250);
  }
  if (state.recoveryDialogOpen) {
    const error = new Error('Messenger recovery dialog is blocking the composer');
    error.code = 'MESSENGER_RECOVERY_DIALOG_BLOCKED';
    throw error;
  }
  if (!state.composerAvailable) {
    const error = new Error('Messenger composer is not ready');
    error.code = 'MESSENGER_COMPOSER_NOT_READY';
    throw error;
  }
  return true;
}

function executeScriptWithTimeout(scriptInjection, timeoutMs = 2500) {
  return Promise.race([
    chrome.scripting.executeScript(scriptInjection),
    new Promise((_, reject) => setTimeout(() => reject(new Error('EXECUTE_SCRIPT_TIMEOUT')), timeoutMs))
  ]);
}

async function enforceSingleMessengerTab(accountId, preferredTabId = null) {
  const tabs = await chrome.tabs.query({});
  const messageTabs = tabs.filter((candidate) =>
    !candidate.discarded && candidate.id && MessengerTabDeduplicator.isMessagesUrl(candidate.url || candidate.pendingUrl)
  );
  if (preferredTabId != null) {
    const preferred = messageTabs.find((tab) => String(tab.id) === String(preferredTabId));
    if (preferred) return preferred;
  }
  const ownedTabs = [];
  for (const candidate of messageTabs) {
    try {
      const result = await executeScriptWithTimeout({
        target: { tabId: candidate.id },
        func: () => document.cookie.match(/c_user=(\d+)/)?.[1] || null
      }, 1500);
      if (String(result?.[0]?.result || '') === String(accountId || '')) ownedTabs.push(candidate);
    } catch (_) {}
  }

  // Spec 048: several Messenger tabs are intentional (interaction,
  // discovery, history). Never close an owned Messenger tab merely because
  // another owned tab exists. Prefer the requested tab and keep the old
  // fallback for profiles created before the role registry existed.
  return ownedTabs.find((tab) => String(tab.id) === String(preferredTabId)) || ownedTabs[0] || null;
}

async function enforceSingleMessengerTabThrottled(accountId, preferredTabId = null, force = false) {
  if (!accountId) return null;
  const now = Date.now();
  if (!force && now - lastMessengerTabDedupAt < 5000) return null;
  lastMessengerTabDedupAt = now;
  return enforceSingleMessengerTab(accountId, preferredTabId);
}

// Dedicated automation surfaces must never be adopted as the operator's chat
// tab. During account registration discovery and interaction initialization
// can race; getFacebookTab previously selected whichever /messages tab was
// visible first and registered the discovery tab under both roles.
const DEDICATED_MESSENGER_ROLES = new Set([
  'campaign', 'discovery', 'history', 'requests', 'request_action'
]);
async function isDedicatedMessengerRoleTab(accountId, tabId) {
  if (tabId == null) return false;
  await loadTabRegistry();
  const targetTabId = String(tabId);
  return [...tabRegistry.entries()].some(([key, value]) => {
    if (String(value) !== targetTabId) return false;
    const prefix = `personal:${String(accountId)}:`;
    if (!String(key).startsWith(prefix)) return false;
    return DEDICATED_MESSENGER_ROLES.has(String(key).slice(prefix.length));
  });
}

// ── Tab-creation cooldown (personal <-> Page shared-identity conflict) ────
const TAB_COOLDOWN_STORAGE_KEY = 'fb_engine_tab_cooldowns';
const TAB_CREATION_COOLDOWN_MS = 3 * 60 * 1000; // 3 minutes
let tabCreationCooldowns = new Map(); // role -> timestamp when cooldown ends
let tabCooldownsLoaded = null;

function loadTabCooldowns() {
  if (!tabCooldownsLoaded) {
    tabCooldownsLoaded = new Promise((resolve) => {
      chrome.storage.session.get([TAB_COOLDOWN_STORAGE_KEY], (result) => {
        const stored = result?.[TAB_COOLDOWN_STORAGE_KEY];
        if (stored && typeof stored === 'object') {
          tabCreationCooldowns = new Map(Object.entries(stored));
        }
        resolve();
      });
    });
  }
  return tabCooldownsLoaded;
}

function persistTabCooldowns() {
  return chrome.storage.session.set({ [TAB_COOLDOWN_STORAGE_KEY]: Object.fromEntries(tabCreationCooldowns) });
}

async function startTabCreationCooldown(role) {
  await loadTabCooldowns();
  tabCreationCooldowns.set(role, Date.now() + TAB_CREATION_COOLDOWN_MS);
  await persistTabCooldowns();
}

async function isTabCreationOnCooldown(role) {
  await loadTabCooldowns();
  const until = tabCreationCooldowns.get(role);
  if (!until) return false;
  if (Date.now() >= until) {
    tabCreationCooldowns.delete(role);
    await persistTabCooldowns();
    return false;
  }
  return true;
}

// ── Lấy tab Facebook tương ứng với account_id (khớp c_user cookie) ─────────
async function getFacebookTab(accountId) {
  const role = `personal:${accountId}`;
  const registered = await getRegisteredTab(role);
  const registeredIsDedicated = registered?.id
    ? await isDedicatedMessengerRoleTab(accountId, registered.id)
    : false;
  if (registered && !isBusinessSuiteUrl(registered.url) && !registeredIsDedicated) {
    return registered;
  }
  if (registeredIsDedicated) {
    await unregisterTab(role);
    await unregisterTab(FbCrmMessengerTabRoles.roleKey(accountId, 'chat'));
    await unregisterTab(FbCrmMessengerTabRoles.roleKey(accountId, 'interaction'));
  } else if (registered && isBusinessSuiteUrl(registered.url)) {
    await unregisterTab(role);
    await startTabCreationCooldown(role);
  }

  return new Promise((resolve) => {
    chrome.tabs.query({ url: ['*://*.facebook.com/*', '*://*.messenger.com/*'] }, async (tabs) => {
      const candidates = (tabs || []).filter(t => !isBusinessSuiteUrl(t.url));
      if (candidates.length === 0) return resolve(null);

      const matchingTabs = [];
      for (const tab of candidates) {
        if (tab.discarded || !tab.id) continue;
        try {
          const res = await executeScriptWithTimeout({
            target: { tabId: tab.id },
            func: () => document.cookie.match(/c_user=(\d+)/)?.[1] || null
          }, 1500);
          const tabUserId = res?.[0]?.result;
          if (accountId && String(tabUserId) === String(accountId)) {
            matchingTabs.push(tab);
          }
        } catch (e) {}
      }

      let resolved = null;
      if (matchingTabs.length > 0) {
        const interactionCandidates = [];
        for (const candidate of matchingTabs) {
          if (!await isDedicatedMessengerRoleTab(accountId, candidate.id)) {
            interactionCandidates.push(candidate);
          }
        }
        const messagesTab = interactionCandidates.find(t => /\/messages(?:\/|$|\?)/.test(String(t.url || '')));
        resolved = messagesTab || interactionCandidates[0] || null;
      }

      if (resolved?.id) {
        await registerTab(role, resolved.id);
        await registerTab(FbCrmMessengerTabRoles.roleKey(accountId, 'interaction'), resolved.id);
      }
      resolve(resolved);
    });
  });
}
async function ensureFacebookMessagesTab(accountId, reason = 'background_sync') {
  const role = `personal:${accountId}`;
  let tab = await getFacebookTab(accountId);
  if (!tab) {
    if (await isTabCreationOnCooldown(role)) {
      console.log(`[FB Engine] [BACKGROUND_TAB] account=${accountId} đang trong cooldown sau khi bị Facebook chuyển identity sang Page. Bỏ qua tạo tab lần này. reason=${reason}`);
      return null;
    }
    console.log(`[FB Engine] [BACKGROUND_TAB] Không có tab Messenger cho account=${accountId}. Tạo tab nền. reason=${reason}`);
    tab = await tabCreationCoordinator.run(
      role,
      () => getFacebookTab(accountId),
      async () => {
        const created = await openOrReuseBlankMessengerTab('https://www.facebook.com/messages', { active: false });
        if (created?.id) {
          await registerTab(role, created.id);
          await Promise.race([waitForTabComplete(created.id, 12000), delay(4000)]);
          await delay(1200);
          try {
            const settled = await chrome.tabs.get(created.id);
            if (isBusinessSuiteUrl(settled.url)) {
              console.log(`[FB Engine] [BACKGROUND_TAB] Tab mới cho account=${accountId} bị Facebook chuyển sang Business Suite ngay sau khi mở (identity dùng chung). Bắt đầu cooldown.`);
              await unregisterTab(role);
              await startTabCreationCooldown(role);
            }
          } catch (e) {}
        }
        return created || null;
      }
    );
    return tab || null;
  }

  if (!/\/messages(?:\/|$|\?)/.test(String(tab.url || ''))) {
    console.log(`[FB Engine] [BACKGROUND_TAB] Tab account=${accountId} không ở Messenger, chuyển sang /messages. reason=${reason}`);
    try {
      const loadPromise = waitForTabComplete(tab.id, 10000);
      await chrome.tabs.update(tab.id, { url: 'https://www.facebook.com/messages' });
      await Promise.race([loadPromise, delay(3500)]);
      await delay(1000);
      tab = await chrome.tabs.get(tab.id);
    } catch (e) {
      console.warn(`[FB Engine] [BACKGROUND_TAB] Không thể chuyển tab sang Messenger: ${e.message}`);
    }
  }

  return tab;
}

async function ensureRoleMessengerTab(accountId, role, { freshOnly = false } = {}) {
  if (role === 'interaction' || role === 'chat') {
    const interaction = await ensureFacebookMessagesTab(accountId, 'interaction');
    if (interaction?.id) {
      await registerTab(FbCrmMessengerTabRoles.roleKey(accountId, 'chat'), interaction.id);
      await registerTab(FbCrmMessengerTabRoles.roleKey(accountId, 'interaction'), interaction.id);
      await registerTab(FbCrmMessengerTabRoles.legacyInteractionKey(accountId), interaction.id);
    }
    return interaction;
  }

  const normalizedRole = role;
  const roleKey = FbCrmMessengerTabRoles.roleKey(accountId, normalizedRole);
  const allowedAliases = new Set(normalizedRole === 'chat' ? [
    roleKey,
    FbCrmMessengerTabRoles.roleKey(accountId, 'interaction'),
    FbCrmMessengerTabRoles.legacyInteractionKey(accountId)
  ] : [roleKey]);
  const isReservedByAnotherRole = async (tabId) => {
    await loadTabRegistry();
    return [...tabRegistry.entries()].some(([key, value]) => (
      String(value) === String(tabId) && key.startsWith(`personal:${String(accountId)}`) && !allowedAliases.has(key)
    ));
  };

  let tab = await getRegisteredTab(roleKey);
  if (!tab && normalizedRole === 'chat') {
    tab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(accountId, 'interaction'))
      || await getRegisteredTab(FbCrmMessengerTabRoles.legacyInteractionKey(accountId));
  }
  if (tab && (isBusinessSuiteUrl(tab.url) || await isReservedByAnotherRole(tab.id))) {
    tab = null;
  }

  tab = tab || await tabCreationCoordinator.run(
    roleKey,
    async () => {
      const existing = await getRegisteredTab(roleKey);
      return existing && !isBusinessSuiteUrl(existing.url) && !(await isReservedByAnotherRole(existing.id))
        ? existing
        : null;
    },
    async () => {
      // Ưu tiên tái sử dụng tab Messenger hiện có của account thay vì tạo
      // tab mới - registry stale trước đây khiến mỗi chu kỳ sync spawn thêm
      // tab /messages trùng lặp (reproduce 2026-09-30). freshOnly: bề mặt quét
      // định kỳ (requests 30s) KHÔNG mượn tab lạ - tránh lật tab user tự mở.
      const allTabs = await chrome.tabs.query({});
      const candidates = allTabs.filter((candidate) =>
        MessengerTabDeduplicator.isMessagesUrl(candidate.url || candidate.pendingUrl)
        && !isBusinessSuiteUrl(candidate.url)
      );
      for (const candidate of freshOnly ? [] : candidates) {
        if (await isReservedByAnotherRole(candidate.id)) continue;
        try {
          const result = await executeScriptWithTimeout({
            target: { tabId: candidate.id },
            func: () => document.cookie.match(/c_user=(\d+)/)?.[1] || null
          }, 2000);
          if (String(result?.[0]?.result || '') === String(accountId || '')) {
            await registerTab(roleKey, candidate.id);
            console.log(`[FB Engine] [BACKGROUND_TAB] Tái sử dụng tab Messenger ${candidate.id} cho role=${roleKey} (không tạo tab mới).`);
            return chrome.tabs.get(candidate.id).catch(() => candidate);
          }
        } catch (_) {}
      }
      const initialRoleUrl = normalizedRole === 'requests'
        ? 'https://www.facebook.com/messages/requests?crm_tab_role=requests'
        : `https://www.facebook.com/messages?crm_tab_role=${encodeURIComponent(normalizedRole)}`;
      const created = await openOrReuseBlankMessengerTab(initialRoleUrl, { active: false });
      if (!created?.id) return null;
      await registerTab(roleKey, created.id);
      await Promise.race([waitForTabComplete(created.id, 12000), delay(4000)]);
      await delay(900);
      return chrome.tabs.get(created.id).catch(() => created);
    }
  );

  if (tab?.id) {
    await registerTab(roleKey, tab.id);
    if (normalizedRole === 'chat') {
      await registerTab(FbCrmMessengerTabRoles.roleKey(accountId, 'interaction'), tab.id);
      await registerTab(FbCrmMessengerTabRoles.legacyInteractionKey(accountId), tab.id);
    }
  }
  return tab || null;
}

async function selectAttachmentCapableMessengerTab(accountId, role = 'interaction') {
  let primary = await ensureRoleMessengerTab(accountId, role);
  if (primary?.id && await isDedicatedMessengerRoleTab(accountId, primary.id)) {
    if (role === 'campaign') {
      // Tab campaign là tab riêng ĐỂ GỬI chiến dịch - dùng trực tiếp, không
      // được loại nó vì "dedicated" (trước đây hàm này tự tạo tab campaign
      // xong lại từ chối chính tab đó -> FACEBOOK_TAB_NOT_FOUND triệt để).
      return primary;
    }
    // Tab đang chạy role dedicated (history/discovery...) - trả null ngay sẽ
    // thành FACEBOOK_TAB_NOT_FOUND khi tab duy nhất cũng là tab sync. Thử tìm
    // tab messenger thường khác trước, chưa có thì tạo tab nền mới để gửi.
    console.warn(`[FB Engine] Tab ${primary.id} đang giữ role dedicated; tìm/tạo tab thường để gửi đính kèm.`);
    primary = null;
    try {
      const all = await chrome.tabs.query({ url: ['*://www.facebook.com/*'] });
      for (const t of all) {
        if (!/\/messages(?:\/|$|\?)/.test(String(t.url || ''))) continue;
        if (await isDedicatedMessengerRoleTab(accountId, t.id)) continue;
        primary = t;
        break;
      }
    } catch (e) {}
    if (!primary?.id) {
      const created = await new Promise((resolve) => {
        chrome.tabs.create({ url: 'https://www.facebook.com/messages', active: false }, resolve);
      });
      if (created?.id) {
        await Promise.race([waitForTabComplete(created.id, 12000), delay(4000)]).catch(() => null);
        await delay(800);
        try {
          const settled = await chrome.tabs.get(created.id);
          // Facebook chuyển identity sang Business -> tab này không dùng được.
          if (!isBusinessSuiteUrl(settled.url)) primary = settled;
        } catch (e) {}
      }
    }
  }
  if (!primary?.id) return primary || null;
  const capable = await chrome.scripting.executeScript({
    target: { tabId: primary.id },
    func: () => Boolean(
      [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
        .find((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }) && document.querySelector('input[type="file"]')
    )
  }).then((rows) => Boolean(rows?.[0]?.result)).catch(() => false);
  if (!capable) console.log(`[FB Engine] Dedicated ${role} tab has no mounted file input yet; attachment staging will wait for its composer.`);
  return primary;
}
// ── Gửi tin nhắn qua Facebook GraphQL API ──────────────────────────────────
// Attachments never use the GraphQL text mutation below (it has no media
// parameter) - they always go through the composer, staged via the same
// CDP file-chooser mechanism as the Page adapter, then submitted through
// typeAndSubmitComposer (DOM click on the real send control, CDP Enter
// fallback).
async function snapshotPersonalOutgoingMediaIds(tabId) {
  return chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const main = document.querySelector('div[role="main"]');
      const ids = [];
      const rows = [...(main || document).querySelectorAll('[data-message-id], [role="row"], [role="article"]')];
      for (const element of rows) {
        if (element.closest?.('form, footer, [contenteditable="true"], [role="textbox"], [role="complementary"]')) continue;
        const row = element.closest('[role="row"], [role="article"]') || element;
        const idEl = row.matches?.('[data-message-id]') ? row : row.querySelector?.('[data-message-id]');
        const msgId = String(idEl?.getAttribute('data-message-id') || '');
        if (msgId) ids.push(msgId);
        const mediaEls = row.querySelectorAll?.('img[src], video') || [];
        for (const mediaEl of mediaEls) {
          const srcSig = String(mediaEl.currentSrc || mediaEl.getAttribute('src') || mediaEl.getAttribute('poster') || '').slice(0, 140);
          if (srcSig) ids.push(`media_src:${srcSig}`);
        }
      }
      return [...new Set(ids)];
    }
  }).then((rows) => rows?.[0]?.result || []).catch(() => []);
}

async function confirmPersonalAttachmentFromRenderedBubble({ tabId, threadId, accountId, clientMessageId, mediaType, idsBefore = [] }) {
  const knownIds = new Set((idsBefore || []).map(String));
  const startedAt = Date.now();
  const deadline = startedAt + (mediaType === 'video' ? 20000 : 10000);
  while (Date.now() < deadline) {
    const allowSrcFallback = Date.now() - startedAt >= 2500;
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: (expectedType, excludedIds, rememberSeen, useSrcFallback, sendStartedAt) => {
        const extractNativeTsMs = (rawId) => {
          const cleaned = String(rawId || '').replace(/__bubble_\d+$/, '').replace(/_media(?:_\d+)?$/, '').trim();
          const sfMatch = cleaned.match(/(?:@(?:msgr|g\.us)\.|^)(\d{15,21})$/);
          if (sfMatch) {
            try {
              const ts = Number(BigInt(sfMatch[1]) >> 22n);
              if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return ts;
            } catch (_) {}
          }
          const midMatch = cleaned.match(/^mid\.\$([A-Za-z0-9_-]{20,44})$/);
          if (midMatch) {
            try {
              const b64 = midMatch[1].replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
              const usableLen = b64.length % 4 === 1 ? b64.length - 1 : b64.length;
              const padded = b64.slice(0, usableLen) + '='.repeat((4 - (usableLen % 4)) % 4);
              const bin = atob(padded);
              if (bin.length >= 16) {
                let last8 = 0n;
                for (let i = bin.length - 8; i < bin.length; i++) {
                  last8 = (last8 << 8n) | BigInt(bin.charCodeAt(i) & 0xff);
                }
                const sf = (last8 & 0x03ffffffffffffffn) << 6n;
                const ts = Number(sf >> 22n);
                if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return ts;
              }
            } catch (_) {}
          }
          return 0;
        };
        const excluded = new Set(excludedIds || []);
        if (rememberSeen && !window.__crmSeenAttachmentIds) {
          window.__crmSeenAttachmentIds = new Set(excluded);
        }
        const seen = window.__crmSeenAttachmentIds;
        const main = document.querySelector('div[role="main"]');
        const logEl = main?.querySelector?.('[role="log"], [role="grid"]') || main;
        const logRect = logEl?.getBoundingClientRect?.() || main?.getBoundingClientRect?.() || { left: 0, right: 0, width: 0 };
        const candidates = [...(main || document).querySelectorAll('[data-message-id], [role="article"], [role="row"]')].reverse();
        for (const row of candidates) {
          if (row.closest?.('form, footer, [contenteditable="true"], [role="textbox"], [role="complementary"], aside')) continue;
          const idElement = row.matches?.('[data-message-id]') ? row : row.querySelector('[data-message-id]');
          const rawMessageId = String(idElement?.getAttribute('data-message-id') || '');
          if (rawMessageId.startsWith('pending_')) continue;
          if (rawMessageId) {
            const msgTs = extractNativeTsMs(rawMessageId);
            if (msgTs > 0 && Number(sendStartedAt) > 0 && msgTs < Number(sendStartedAt) - 5000) {
              continue;
            }
          }
          const outerRow = row.closest?.('[role="article"], [role="row"]') || row;
          const label = `${idElement?.getAttribute('aria-label') || ''} ${outerRow.getAttribute('aria-label') || ''}`.trim();
          const labelSaysOtherSender = /(?:Tin nhắn do (?!Bạn\b).+ gửi|Message sent[^:]*by (?!You\b)[^:]+|(?:^|\s)Lúc\s+[^,]+,\s*(?!Bạn\b|You\b)[^:]+:)/i.test(label);
          if (labelSaysOtherSender) continue;
          const labelSaysOutgoing = /(?:Tin nhắn do Bạn gửi|Bạn đã gửi|Message sent[^:]*by You\b|sent by you|You sent|(?:^|\s)Lúc\s+[^,]+,\s*(?:Bạn|You)\s*:)/i.test(label);
          const videoEl = outerRow.querySelector('video, [aria-label*="Play video" i], [aria-label*="Phát video" i], [aria-label*="Xem video" i], [aria-label*="Open video" i]');
          const hasVideoDurationChip = Boolean(
            expectedType === 'video'
            && Array.from(outerRow.querySelectorAll('span, div')).some((el) => /^\d{1,2}:\d{2}$/.test(String(el.textContent || '').trim()))
          );
          const imageEl = [...outerRow.querySelectorAll('img[src]')].find((img) => {
            const alt = String(img.getAttribute('alt') || '');
            const isOpenPhoto = /^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i.test(alt);
            if (!isOpenPhoto && (/(?:đã xem|seen by|\bseen\b|ảnh đại diện|profile picture|avatar)/i.test(alt) || img.closest?.('[aria-label*="đã xem" i], [aria-label*="seen by" i]'))) {
              return false;
            }
            const attrW = Number(img.getAttribute('width') || 0);
            const attrH = Number(img.getAttribute('height') || 0);
            if (!isOpenPhoto && ((attrW > 0 && attrW <= 48) || (attrH > 0 && attrH <= 48))) return false;
            const r = img.getBoundingClientRect?.();
            const rw = Number(r?.width || 0);
            const rh = Number(r?.height || 0);
            const w = rw > 0 ? rw : (isOpenPhoto ? Number(img.naturalWidth || 0) : 0);
            const h = rh > 0 ? rh : (isOpenPhoto ? Number(img.naturalHeight || 0) : 0);
            if (expectedType === 'video' && isOpenPhoto && !videoEl && !hasVideoDurationChip) {
              return false;
            }
            return isOpenPhoto || (rw > 0 && rh > 0 && w >= 72 && h >= 72);
          });
          const targetMediaEl = expectedType === 'video'
            ? (videoEl || (hasVideoDurationChip ? imageEl : null))
            : imageEl;
          if (!targetMediaEl) continue;
          if (expectedType !== 'video' && outerRow.querySelector('video')) continue;
          let hasLeftAvatar = false;
          if (logRect.width > 0) {
            hasLeftAvatar = [...outerRow.querySelectorAll('img[src]')].some((img) => {
              const alt = String(img.getAttribute('alt') || '');
              if (/^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i.test(alt) || /đã xem|seen by/i.test(alt)) return false;
              const r = img.getBoundingClientRect?.();
              if (!r || r.width < 22 || r.width > 64 || r.height < 22 || r.height > 64) return false;
              const leftGap = r.left - logRect.left;
              const rightGap = logRect.right - r.right;
              return leftGap >= -8 && leftGap <= 96 && leftGap < rightGap;
            });
          }
          if (hasLeftAvatar && !labelSaysOutgoing) continue;
          let geometrySaysOutgoing = false;
          if (!labelSaysOutgoing && logRect.width > 0) {
            const mRect = targetMediaEl.getBoundingClientRect?.();
            if (mRect && mRect.width > 0) {
              const relCenter = (mRect.left + mRect.width / 2 - logRect.left) / logRect.width;
              geometrySaysOutgoing = relCenter >= 0.55;
            }
          }
          if (!labelSaysOutgoing && !geometrySaysOutgoing) continue;
          const srcSig = String(targetMediaEl.currentSrc || targetMediaEl.getAttribute?.('src') || targetMediaEl.getAttribute?.('poster') || '').slice(0, 140);
          const srcKey = srcSig ? `media_src:${srcSig}` : '';
          let messageId = rawMessageId;
          if (!messageId && useSrcFallback && srcKey && !excluded.has(srcKey) && !(seen && seen.has(srcKey))) {
            messageId = `dom_confirmed_${expectedType}_${Date.now()}`;
          }
          if (!messageId || excluded.has(messageId) || (seen && seen.has(messageId))) continue;
          if (srcKey && excluded.has(srcKey)) continue;
          if (seen) {
            seen.add(messageId);
            if (srcKey) seen.add(srcKey);
          }
          return { message_id: messageId, media_type: expectedType };
        }
        return null;
      },
      args: [mediaType, [...knownIds], true, allowSrcFallback, startedAt]
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);
    if (result?.message_id) {
      sendToBackend('NEW_MESSAGE_RECEIVED', {
        account_id: accountId,
        thread_id: threadId,
        sender_id: accountId,
        sender_name: 'Bạn',
        content: '',
        is_outgoing: true,
        sender_role: 'operator',
        fb_message_id: result.message_id,
        media_type: result.media_type,
        media_url: null,
        timestamp_ms: Date.now(),
        timestamp_source: 'composer_confirmation',
        created_at: new Date().toISOString(),
        source: 'composer_confirmation'
      });
      sendToBackend('COMPOSER_DEBUG', { stage: 'attachment_dom_confirmed', client_message_id: clientMessageId, media_type: result.media_type, fb_message_id: result.message_id });
      return result;
    }
    await delay(250);
  }
  sendToBackend('COMPOSER_DEBUG', { stage: 'attachment_dom_confirmation_timeout', client_message_id: clientMessageId, media_type: mediaType });
  return null;
}
function resolvePersonalRecipientThreadId(threadId, explicitRecipientThreadId = null) {
  const explicit = String(explicitRecipientThreadId || '').trim();
  if (explicit) return explicit;
  const parts = String(threadId || '').split(':').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function assertCampaignRecipientIdentity(expectedContactName, visibleContactName, strictRecipientIdentity, stage, routeVerified = false) {
  if (!strictRecipientIdentity) return true;
  const normalizeIdentity = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
  const isGeneric = (value) => !value || /^(khách hàng|chưa có liên hệ|khach hang|default|customer|user)$/i.test(String(value).trim());
  if (isGeneric(expectedContactName)) return true;
  if (isGeneric(visibleContactName)) {
    // Route thread id đã xác minh đúng hội thoại thì tên hiển thị không đọc
    // được chỉ là lỗi trích xuất DOM - cảnh báo, không chặn gửi nhầm ai.
    if (routeVerified) {
      console.warn('[CAMPAIGN] Visible contact name unreadable after verified route; allowing:', { expectedContactName, visibleContactName, stage });
      return true;
    }
    const error = new Error('Không xác minh được đúng người nhận chiến dịch trên Messenger; đã chặn gửi.');
    error.code = 'CAMPAIGN_RECIPIENT_IDENTITY_UNVERIFIED';
    error.stage = stage;
    throw error;
  }
  const expected = normalizeIdentity(expectedContactName);
  const visible = normalizeIdentity(visibleContactName);
  if (expected === visible || expected.includes(visible) || visible.includes(expected)) return true;
  // Route thread id đã xác minh đúng hội thoại: tên hiển thị lệch chỉ là do
  // CRM đặt biệt danh khác tên thật trên Messenger (vd 'thức đơ' vs tên thật)
  // - cảnh báo rồi gửi, không chặn người nhận đúng.
  if (routeVerified) {
    console.warn('[CAMPAIGN] Route verified; nickname differs from Messenger display name, allowing:', { expectedContactName, visibleContactName, stage });
    return true;
  }
  const error = new Error('Người nhận đang mở (' + visibleContactName + ') không khớp người đã chọn (' + expectedContactName + '); đã chặn gửi.');
  error.code = 'CAMPAIGN_RECIPIENT_IDENTITY_MISMATCH';
  error.stage = stage;
  throw error;
}

// Campaign sends reuse one dedicated Messenger tab. Facebook can update the
// URL and header before React rebinds the composer to the new conversation.
// Require the durable thread route plus an empty composer, then bind that exact
// DOM node to the recipient. The route is checked again immediately before and
// after insertion, so repeating this expensive Chrome probe only adds latency.
async function prepareCampaignRecipientComposer(tabId, targetThreadId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await chrome.scripting.executeScript({
      target: { tabId },
      func: (expectedThreadId) => {
        const routeMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
          location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
        const currentThreadId = routeMatch ? decodeURIComponent(routeMatch[1]) : null;
        const normalize = (value) => String(value || '')
          .replace(/[\u200B-\u200D\uFEFF]/g, '')
          .replace(/\u00A0/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const main = document.querySelector('div[role="main"]');
        const candidates = [...(main?.querySelectorAll('[contenteditable="true"], [role="textbox"]') || [])]
          .map((element) => {
            const rect = element.getBoundingClientRect();
            const label = String(element.getAttribute('aria-label') || '').toLowerCase();
            return {
              element,
              area: rect.width * rect.height,
              visible: rect.width > 0 && rect.height > 0,
              isSearch: label.includes('search') || /t.m ki.m/.test(label),
              isContentEditable: element.getAttribute('contenteditable') === 'true'
            };
          })
          .filter((candidate) => candidate.visible && !candidate.isSearch);
        const contentEditable = candidates.filter((candidate) => candidate.isContentEditable);
        const pool = contentEditable.length ? contentEditable : candidates;
        pool.sort((left, right) => right.area - left.area);
        const composer = pool[0]?.element || null;
        const routeReady = String(currentThreadId || '') === String(expectedThreadId || '');
        if (!routeReady || !composer) {
          return {
            success: false,
            current_thread_id: currentThreadId,
            route_ready: routeReady,
            composer_ready: Boolean(composer)
          };
        }
        const composerText = normalize(composer.innerText || composer.textContent || '');
        if (composerText) {
          return {
            success: false,
            error: 'Campaign composer is not empty before recipient send',
            error_code: 'CAMPAIGN_COMPOSER_NOT_EMPTY',
            current_thread_id: currentThreadId,
            composer_ready: true,
            composer_content_length: composerText.length
          };
        }
        composer.setAttribute('data-crm-campaign-recipient-thread', String(expectedThreadId));
        composer.focus();
        return {
          // A background Messenger tab may refuse document.activeElement even
          // though the composer is mounted and focusable. Readiness is route +
          // mounted empty composer; the send step focuses it again immediately.
          success: true,
          focused: document.activeElement === composer,
          current_thread_id: currentThreadId,
          composer_ready: true,
          composer_label: composer.getAttribute('aria-label') || '',
          chosen_area: pool[0]?.area || 0
        };
      },
      args: [String(targetThreadId)]
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);

    if (lastState?.error_code === 'CAMPAIGN_COMPOSER_NOT_EMPTY') break;
    if (lastState?.success) {
      // The campaign-only navigation loaded a fresh document. One authoritative
      // route + empty-composer probe is enough; the insertion step still rebinds
      // the node and rejects any route change before dispatching Enter.
      const ready = { ...lastState, stable_polls: 1 };
      sendToBackend('COMPOSER_DEBUG', { stage: 'campaign_recipient_composer_ready', target_thread_id: String(targetThreadId), ...ready });
      return ready;
    }
    await delay(200);
  }

  sendToBackend('COMPOSER_DEBUG', { stage: 'campaign_recipient_composer_timeout', target_thread_id: String(targetThreadId), ...(lastState || {}) });
  const error = new Error(lastState?.error || 'Messenger composer did not become stable on the requested campaign recipient');
  error.code = lastState?.error_code || 'CAMPAIGN_RECIPIENT_COMPOSER_NOT_READY';
  error.details = lastState;
  throw error;
}

// Sau khi submit video, Messenger vẫn xử lý phía server ("Đang xử lý").
// Điều hướng tab sang thread khác trong lúc đó làm hủy xử lý - video không
// bao giờ lên. Chờ spinner/progressbar quanh bubble biến mất rồi mới cho
// runner chuyển người nhận kế tiếp. Timeout chỉ ghi log, không coi là lỗi
// (video thường vẫn đăng thành công sau khi hết chờ).
async function waitPersonalVideoSettled(tabId, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const main = document.querySelector('div[role="main"]');
        if (!main) return { settled: true, reason: 'no_main' };
        const tail = (main.innerText || '').slice(-2500);
        // Spinner / tiến trình upload còn chạy?
        const processing = /đang xử lý|xử lý video|processing video|đang tải lên|uploading|đang gửi|sending/i.test(tail);
        const busy = [...main.querySelectorAll('[aria-busy="true"], [role="progressbar"]')]
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }).length;
        // Tín hiệu giao hàng chính thức của Messenger: dòng 'Đã gửi'/'Đã xem'
        // (hoặc tiếng Anh) dưới bubble - video chưa hiện dòng này là chưa xong.
        const sentMarker = /(đã gửi|đã xem|đã thấy|sent|seen|delivered)/i.test(tail);
        return { settled: !processing && busy === 0 && sentMarker, processing, busy, sent_marker: sentMarker };
      }
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);
    if (lastState?.settled) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'video_settled', waited_ms: timeoutMs - (deadline - Date.now()), ...lastState });
      return true;
    }
    // Log nhịp thăm dò mỗi 5s để nhìn thấy nó đang chờ điều kiện nào.
    if (Math.floor((timeoutMs - (deadline - Date.now())) / 5000) !== Math.floor((timeoutMs - (deadline - Date.now()) + 1000) / 5000)) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'video_settle_poll', ...lastState });
    }
    await delay(1000);
  }
  sendToBackend('COMPOSER_DEBUG', { stage: 'video_settle_timeout', timeout_ms: timeoutMs, ...(lastState || {}) });
  return false;
}

// Runs in the tab. URL-derived CRM stamps can veto a send, but cannot prove an alias.
function inspectPersonalRecipient(target, knownIds, requireHistory) {
  const route = location.pathname.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^/]+)/);
  if (!target || !route || decodeURIComponent(route[1]) !== target) return false;
  const visible = el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.closest('[aria-hidden="true"],[role="dialog"]');
  };
  const mains = [...document.querySelectorAll('div[role="main"]')].filter(visible);
  if (mains.length !== 1) return false;
  const main = mains[0];
  const inputs = [...main.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
    .filter(el => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''));
  if (!inputs.length || inputs.some(el => !el.contains(inputs[0]) && !inputs[0].contains(el))) return false;
  if ([...main.querySelectorAll('[data-crm-thread-id]')].some(el =>
    visible(el) && el.dataset.crmThreadId && el.dataset.crmThreadId !== target)) return false;
  const rows = [...main.querySelectorAll('[data-message-id]')].filter(visible);
  const matched = rows.some(el => knownIds.includes(el.getAttribute('data-message-id')));
  return matched || (!requireHistory && !knownIds.length);
}

async function verifyPersonalRecipient(tabId, threadId, knownIds, requireHistory) {
  const args = [String(threadId || ''), Array.isArray(knownIds) ? knownIds : [], requireHistory];
  const check = async () => {
    const rows = await executeScriptWithTimeout({ target: { tabId }, func: inspectPersonalRecipient, args }, 2000);
    return rows?.[0]?.result === true;
  };
  const blocked = () => Object.assign(new Error('Chưa xác minh được đúng hội thoại Messenger. Hãy đồng bộ lại cuộc trò chuyện.'), {
    code: 'RECIPIENT_IDENTITY_MISMATCH'
  });
  let stable = 0;
  const deadline = Date.now() + 4000;
  do {
    stable = await check() ? stable + 1 : 0;
    if (stable >= 2) return async () => { if (!await check()) throw blocked(); };
    await delay(stable ? 90 : 180);
  } while (Date.now() < deadline);
  throw blocked();
}

async function handleSendPersonalMessageWithAttachment({ thread_id, known_message_ids = [], recipient_thread_id = null, thread_url = null, expected_contact_name = null, strict_recipient_identity = false, content, attachment, attachmentManifest = null, client_message_id, account_id = user_id, tab_role = 'interaction', mentions = null }) {
  const trace = (stage, extra = {}) => console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage, thread_id: String(thread_id), client_message_id, at: new Date().toISOString(), ...extra }));
  trace('EXTENSION_SEND_RECEIVED', { text_length: String(content || '').length, has_attachment: true });
  let tab = null;
  try {
    tab = await selectAttachmentCapableMessengerTab(account_id, tab_role);
    if (!tab) {
      const missingTabError = new Error('Facebook tab not found for attachment send');
      missingTabError.code = 'FACEBOOK_TAB_NOT_FOUND';
      throw missingTabError;
      sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: 'Không tìm thấy Tab Facebook hoạt động', error_code: 'FACEBOOK_TAB_NOT_FOUND' });
      return;
    }
    await isolateFailedMediaDraftBeforeSend(tab.id);
    // Attachment/video cần tab active suốt upload + settle (có thể cả phút).
    setPersonalSyncBusy(90000);
    requestTabActivation(tab.id, { immediate: true, isMessengerHome: true });
    await delay(300);

    const recipientPsid = resolvePersonalRecipientThreadId(thread_id, recipient_thread_id);
    const onThread = await ensureTabOnThread(tab, recipientPsid, thread_url, null, null, expected_contact_name, { forceCleanViewport: strict_recipient_identity });
    if (!onThread) {
      const navigationError = new Error('Messenger thread navigation failed for attachment send');
      navigationError.code = 'THREAD_NAV_FAILED';
      throw navigationError;
      sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: 'Không thể điều hướng đúng hội thoại Messenger để gửi attachment', error_code: 'THREAD_NAV_FAILED' });
      return;
    }
    if (strict_recipient_identity) {
      await prepareCampaignRecipientComposer(tab.id, recipientPsid);
    }

    const visibleContactName = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const main = document.querySelector('div[role="main"]') || document;
        const mainRect = main.getBoundingClientRect ? main.getBoundingClientRect() : { top: 0 };
        const composer = [...main.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .find((element) => /^(?:Viết cho|Write to|Nhắn tin cho|Message to)\s+/i.test(element.getAttribute('aria-label') || ''));
        const composerLabel = (composer?.getAttribute('aria-label') || '').trim();
        if (composerLabel) return composerLabel.replace(/^(?:Viết cho|Write to|Nhắn tin cho|Message to)\s+/i, '').trim() || null;
        const conversation = main.querySelector('[aria-label^="Tin nhắn trong cuộc trò chuyện với "], [aria-label^="Tin nhắn trong cuộc trò chuyện có tiêu đề "], [aria-label^="Messages in conversation with "], [aria-label^="Messages in conversation titled "]');
        const convName = (conversation?.getAttribute('aria-label') || '')
          .replace(/^(?:Tin nhắn trong cuộc trò chuyện (?:với|có tiêu đề)|Messages in conversation (?:with|titled))\s+/i, '')
          .trim();
        if (convName) return convName;
        const headingNodes = [...main.querySelectorAll('header h1, header h2, h1, h2, span[aria-level="1"], span[aria-level="2"]')]
          .filter((el) => {
            if (el.closest('[role="log"], [role="grid"], [role="complementary"], [role="dialog"], [role="banner"], [contenteditable="true"], [role="textbox"]')) return false;
            const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (!r || r.width <= 0 || r.height <= 0 || (r.top - mainRect.top) > 110) return false;
            return true;
          });
        for (const h of headingNodes) {
          const txt = (h?.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt && !/^(?:đang hoạt động|hoạt động\s+.+|đã hoạt động\s+.+|active\s+now|active\s+.+|mã hóa đầu cuối|end-to-end encrypted|thông tin về đoạn chat|chi tiết đoạn chat|chat details)$/i.test(txt)) {
            return txt;
          }
        }
        return null;
      }
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);
    const isGenericContactName = (n) => !n || /^(khách hàng|chưa có liên hệ|khach hang|default|customer|user|thông tin về đoạn chat|chi tiết đoạn chat|chat details|tùy chỉnh đoạn chat|thành viên trong đoạn chat|hôm nay|hôm qua|today|yesterday)$/i.test(String(n).trim());
    const attachmentIdentityMatches = (expected, visible) => {
      const clean = (s) => String(s || '')
        .replace(/^(?:nhóm chat|group chat)\s*:\s*/i, '')
        .replace(/(?:\.{2,}|…)+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('vi-VN');
      const normExpected = clean(expected);
      const normVisible = clean(visible);
      if (!normExpected || !normVisible) return true;
      if (normExpected === normVisible || normExpected.includes(normVisible) || normVisible.includes(normExpected)) return true;
      const stripPunct = (s) => s.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
      const plainExpected = stripPunct(normExpected);
      const plainVisible = stripPunct(normVisible);
      if (!plainExpected || !plainVisible) return true;
      if (plainExpected === plainVisible || plainExpected.includes(plainVisible) || plainVisible.includes(plainExpected)) return true;
      const stopWords = new Set(['người', 'dùng', 'facebook', 'user', 'nhóm', 'chat', 'group', 'và', 'and', 'khác', 'others']);
      const toTokens = (s) => [...new Set(s.split(' ').filter((w) => w.length >= 2 && !stopWords.has(w)))];
      const expTokens = toTokens(plainExpected);
      const visTokens = toTokens(plainVisible);
      const visSet = new Set(visTokens);
      const sharedCount = expTokens.filter((w) => visSet.has(w)).length;
      const looksLikeGroup = /[,&]|\bvà\b|\band\b|\+\s*\d+/i.test(`${normExpected} ${normVisible}`);
      if (looksLikeGroup && sharedCount >= 1) return true;
      if (expTokens.length >= 2 && visTokens.length >= 2 && sharedCount >= 2) return true;
      return false;
    };
    assertCampaignRecipientIdentity(expected_contact_name, visibleContactName, strict_recipient_identity, 'PERSONAL_ATTACHMENT_IDENTITY', true);
    const attachmentMismatch = !isGenericContactName(expected_contact_name) && !isGenericContactName(visibleContactName)
      && !attachmentIdentityMatches(expected_contact_name, visibleContactName);
    if (strict_recipient_identity && attachmentMismatch) {
      throw Object.assign(new Error('Sai người nhận tệp chiến dịch.'), { code:'RECIPIENT_IDENTITY_MISMATCH' });
    }
    const recheckRecipient = strict_recipient_identity ? null :
      await verifyPersonalRecipient(tab.id, recipientPsid, known_message_ids, attachmentMismatch);

    await assertMessengerRecoveryDialogResolved(tab.id);
    const attachmentPayload = attachmentManifest || attachment;
    const attachmentItems = Array.isArray(attachmentPayload) ? attachmentPayload : [attachmentPayload];
    const mediaType = attachmentItems.some((item) => item?.media_type === 'video' || String(item?.mime_type || '').startsWith('video/')) ? 'video' : 'image';
    const outgoingMediaIdsBefore = await snapshotPersonalOutgoingMediaIds(tab.id);
    await recheckRecipient?.();
    await stagePersonalMessengerAttachment(tab.id, attachmentPayload);
    await waitForMessengerAttachmentReady(tab.id, attachmentPayload);
    await dedupeExcessStagedAttachments(tab.id, Math.max(1, attachmentItems.length));
    const verifiedThreadId = await getCurrentThreadIdInTab(tab.id);
    if (String(verifiedThreadId || '') !== String(recipientPsid)) {
      const routeError = new Error('Conversation changed while preparing attachment; send blocked');
      routeError.code = 'THREAD_ROUTE_MISMATCH';
      throw routeError;
    }
    await recheckRecipient?.();
    await typeAndSubmitComposer(tab.id, content, mentions, recheckRecipient);
    await delay(100);
    const confirmBubblePromise = confirmPersonalAttachmentFromRenderedBubble({
      tabId: tab.id,
      threadId: thread_id,
      accountId: account_id,
      clientMessageId: client_message_id,
      mediaType,
      idsBefore: outgoingMediaIdsBefore
    }).catch(() => null);

    if (strict_recipient_identity) {
      await confirmBubblePromise;
    }

    // Video: submit chỉ đưa bubble vào thread - Facebook vẫn xử lý phía server
    // ("Đang xử lý"). Nếu chuyển sang người nhận kế tiếp ngay, tab điều hướng
    // đi mất làm hủy xử lý -> video không bao giờ lên. Chờ bubble video hoàn
    // tất (spinner/progressbar biến mất, tối đa 90s) trước khi báo hoàn tất.
    if (mediaType === 'video') {
      await waitPersonalVideoSettled(tab.id, 90000);
    }

    console.log('[FB Engine] ✅ Đã dispatch tin nhắn (có đính kèm) qua Messenger cá nhân');
    sendToBackend('SEND_MESSAGE_RESULT', {
      thread_id,
      client_message_id,
      success: false,
      error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION',
      stage: 'PERSONAL_MESSENGER_CDP',
      error_code: 'COMPOSER_DISPATCHED'
    });
  } catch (error) {
    if (tab?.id) {
      dirtyAttachmentDraftTabs.add(tab.id);
      const resetResult = await resetFailedMessengerComposerDraft(tab.id);
      // Keep the dirty marker only when cleanup itself failed. Leaving it set
      // after a successful reset caused the next text/media send to clear a
      // healthy composer and surface a false Retry.
      if (resetResult?.success) dirtyAttachmentDraftTabs.delete(tab.id);
    }
    console.error('[FB Engine] ❌ Lỗi gửi attachment qua Messenger cá nhân:', error.message);
    sendToBackend('SEND_MESSAGE_RESULT', {
      thread_id,
      client_message_id,
      success: false,
      error: error.message || 'Lỗi gửi attachment qua Messenger cá nhân',
      error_code: error.code || 'ATTACHMENT_SEND_FAILED'
    });
    // Queue callers must receive the real failure. Swallowing it here made
    // handleSendQueuedMessage emit a second, contradictory "dispatched"
    // result, then the backend waited three minutes and rendered "Thử lại".
    throw error;
  }
}

// Cold outreach (khách cmt bài viết): khách chưa từng nhắn nên /messages/t/<uid>
// không mở được composer. Đi qua trang profile: bấm nút "Nhắn tin" → chat box
// "Viết cho <tên>" hiện ra → dán text → bấm Gửi (fallback Enter CDP). UID là
// thước nhận dạng chính; tên hiển thị chỉ dùng để log, không chặn gửi.
async function handleColdOutreachProfileSend({ thread_id, profile_uid, content, client_message_id, account_id = user_id, expected_contact_name = null }) {
  const trace = (stage, extra = {}) => console.log('[COLD_OUTREACH]', JSON.stringify({ stage, profile_uid, client_message_id, at: new Date().toISOString(), ...extra }));
  const messageText = String(content ?? '');
  const failSend = (error, errorCode) => {
    sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error, error_code: errorCode });
  };
  if (!String(profile_uid || '').trim() || !messageText.trim()) {
    failSend('Thiếu UID profile hoặc nội dung tin nhắn', 'COLD_OUTREACH_INVALID_INPUT');
    return;
  }
  let tab = null;
  try {
    // Lane 'campaign' — tab riêng, không giựt tab chat tương tác đang mở.
    tab = await ensureRoleMessengerTab(account_id, 'campaign');
    if (!tab) {
      failSend('Không tìm thấy Tab Facebook hoạt động', 'FACEBOOK_TAB_NOT_FOUND');
      return;
    }
    setPersonalSyncBusy(30000);
    requestTabActivation(tab.id, { immediate: true });
    await delay(300);
    trace('NAVIGATING_PROFILE');
    await chrome.tabs.update(tab.id, { url: `https://www.facebook.com/profile.php?id=${encodeURIComponent(String(profile_uid))}` });
    await Promise.race([waitForTabComplete(tab.id, 15000), delay(6000)]);
    await delay(800);
    const clicked = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const norm = (t) => String(t || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        const findMessageButton = () => [...document.querySelectorAll('[role="button"][aria-label], button[aria-label]')]
          .find((el) => /^(?:nhắn tin|message)$/i.test((el.getAttribute('aria-label') || '').trim()) && visible(el));
        // Cổng E2EE "Các bạn không phải là bạn bè..." — nút Tiếp tục/Continue
        // chặn composer, phải bấm rồi mới dán text được.
        const findContinueGate = () => [...document.querySelectorAll('[role="button"], button')]
          .find((el) => /^(?:tiếp tục|continue)$/i.test(norm(el.textContent)) && visible(el));
        const findComposer = () => {
          const boxes = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
          return boxes.find((el) => /^(?:viết cho|write to)\s/i.test(el.getAttribute('aria-label') || ''))
            || boxes.find((el) => /^aa$/i.test((el.getAttribute('aria-label') || '').trim()))
            || null;
        };
        let gateClicks = 0;
        const tryGate = () => {
          if (gateClicks >= 5 || findComposer()) return false;
          const gate = findContinueGate();
          if (!gate) return false;
          gate.click();
          gateClicks += 1;
          return true;
        };
        let button = null;
        for (let i = 0; i < 50 && !button; i += 1) {
          if (tryGate()) { await sleep(500); continue; }
          button = findMessageButton();
          if (!button) await sleep(400);
        }
        if (!button) return { success: false, error_code: 'PROFILE_MESSAGE_BUTTON_NOT_FOUND' };
        button.click();
        let box = null;
        for (let i = 0; i < 40 && !box; i += 1) {
          if (tryGate()) { await sleep(500); continue; }
          box = findComposer();
          if (!box) await sleep(400);
        }
        if (!box) return { success: false, error_code: 'PROFILE_COMPOSER_NOT_FOUND' };
        box.focus();
        return { success: true, composer_label: box.getAttribute('aria-label') || null, gate_clicks: gateClicks };
      }
    }).then((rows) => rows?.[0]?.result || null).catch((err) => ({ success: false, error: err.message, error_code: 'PROFILE_SCRIPT_FAILED' }));
    trace('PROFILE_CLICK_RESULT', { ok: !!clicked?.success, error_code: clicked?.error_code || null, label: clicked?.composer_label || null, gate_clicks: clicked?.gate_clicks ?? null });
    if (!clicked?.success) {
      failSend(
        clicked?.error_code === 'PROFILE_MESSAGE_BUTTON_NOT_FOUND'
          ? 'Trang profile không có nút "Nhắn tin" (tài khoản có thể chặn tin nhắn lạ)'
          : 'Không mở được khung soạn tin trên trang profile',
        clicked?.error_code || 'PROFILE_OPEN_FAILED'
      );
      return;
    }
    const visibleName = String(clicked.composer_label || '').replace(/^(?:viết cho|write to)\s+/i, '').trim();
    const expectedName = String(expected_contact_name || '').replace(/\s+/g, ' ').trim();
    const nameComparable = (n) => n && !/^(khách hàng|khach hang|customer|user)$/i.test(n);
    if (nameComparable(expectedName) && nameComparable(visibleName)) {
      const a = expectedName.toLocaleLowerCase('vi-VN');
      const b = visibleName.toLocaleLowerCase('vi-VN');
      if (a !== b && !a.includes(b) && !b.includes(a)) {
        trace('IDENTITY_NAME_DIFFERS', { expected: expectedName, visible: visibleName });
      }
    }
    const insertResult = await dispatchTrustedText(tab.id, messageText);
    if (!insertResult.success) {
      failSend(insertResult.error || 'Chèn text thất bại', insertResult.error_code || 'CDP_INSERT_TEXT_FAILED');
      return;
    }
    const sendResult = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const normalize = (t) => String(t || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const findComposer = () => {
          const boxes = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
          return boxes.find((el) => /^(?:viết cho|write to)\s/i.test(el.getAttribute('aria-label') || ''))
            || boxes.find((el) => /^aa$/i.test((el.getAttribute('aria-label') || '').trim()))
            || null;
        };
        const box = findComposer();
        if (!box) return { success: false, error_code: 'COMPOSER_NOT_FOUND' };
        let afterText = '';
        for (let i = 0; i < 10; i += 1) { afterText = normalize(box.innerText || box.textContent || ''); if (afterText) break; await sleep(70); }
        if (!afterText) return { success: false, error_code: 'COMPOSER_CONTENT_MISSING' };
        const findSendButton = () => [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
          .find((el) => {
            const label = (el.getAttribute('aria-label') || '').trim();
            return /^(?:nhấn enter để gửi|gửi|send)$/i.test(label) && visible(el);
          });
        let sendButton = findSendButton();
        for (let i = 0; !sendButton && i < 10; i += 1) { await sleep(75); sendButton = findSendButton(); }
        if (sendButton) {
          sendButton.click();
          for (let i = 0; i < 10; i += 1) {
            await sleep(300);
            const stillBox = findComposer();
            const remaining = stillBox ? normalize(stillBox.innerText || stillBox.textContent || '') : '';
            if (!stillBox || !remaining) return { success: true, method: 'profile-dom-click', label: sendButton.getAttribute('aria-label') };
          }
          return { success: false, error_code: 'ENTER_SUBMIT_FAILED', error: 'Composer không trống sau khi bấm gửi' };
        }
        return { success: false, error_code: 'SEND_BUTTON_NOT_FOUND' };
      }
    }).then((rows) => rows?.[0]?.result || null).catch((err) => ({ success: false, error: err.message, error_code: 'PROFILE_SEND_SCRIPT_FAILED' }));
    let finalResult = sendResult;
    if (!finalResult?.success && ['SEND_BUTTON_NOT_FOUND', 'ENTER_SUBMIT_FAILED'].includes(finalResult?.error_code)) {
      const refocused = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const boxes = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
          const box = boxes.find((el) => /^(?:viết cho|write to)\s/i.test(el.getAttribute('aria-label') || ''))
            || boxes.find((el) => /^aa$/i.test((el.getAttribute('aria-label') || '').trim()));
          if (!box) return { success: false, error_code: 'COMPOSER_NOT_FOUND' };
          box.focus();
          return { success: true };
        }
      }).then((rows) => rows?.[0]?.result || null).catch(() => null);
      if (refocused?.success) {
        const cdp = await dispatchTrustedEnter(tab.id);
        trace('CDP_ENTER_RESULT', { success: !!cdp.success });
        if (cdp.success) finalResult = { success: true, method: 'cdp-enter' };
      }
    }
    if (!finalResult?.success) {
      trace('COLD_SEND_FAILED', { error_code: finalResult?.error_code || 'UNKNOWN' });
      failSend(finalResult?.error || 'Không gửi được tin qua trang profile', finalResult?.error_code || 'PROFILE_SEND_FAILED');
      return;
    }
    trace('COLD_SEND_DISPATCHED', { method: finalResult.method });
    // Composer trống/đóng = Messenger đã nhận tin. Báo đúng hợp đồng
    // COMPOSER_DISPATCHED để server chuyển queue + lead sang sent (provisional).
    sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION', stage: 'PROFILE_SEND', error_code: 'COMPOSER_DISPATCHED' });
  } catch (err) {
    console.error('[COLD_OUTREACH] Lỗi gửi qua profile:', err);
    failSend(err.message || 'Lỗi không xác định khi gửi qua profile', 'PROFILE_SEND_FAILED');
  }
}

async function handleSendMessage({ thread_id, known_message_ids = [], recipient_thread_id = null, thread_url = null, expected_contact_name = null, strict_recipient_identity = false, content, text, attachment = null, attachmentManifest = null, client_message_id, account_id = user_id, tab_role = 'interaction', send_via_profile = false, profile_uid = null, mentions = null }) {
  const messageText = content ?? text;
  if (send_via_profile && profile_uid) {
    return handleColdOutreachProfileSend({ thread_id, profile_uid, content: messageText, client_message_id, account_id, expected_contact_name });
  }
  if (attachment || attachmentManifest) {
    return handleSendPersonalMessageWithAttachment({ thread_id, known_message_ids, recipient_thread_id, thread_url, expected_contact_name, strict_recipient_identity, content: messageText, attachment, attachmentManifest, client_message_id, account_id, tab_role, mentions: mentions || null });
  }
  let lastSendError = null;
  const trace = (stage, extra = {}) => {
    console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage, thread_id: String(thread_id), client_message_id, at: new Date().toISOString(), ...extra }));
    // stdout của app đóng gói bị mất -> relay kèm CONTENT_DEBUG để lần đo
    // sau nhìn thấy hành trình gửi trong composer-debug.log (mất tin 12:54
    // không xác định được vì mọi trace của flow này chỉ vào console).
    try {
      if (chrome?.runtime?.id) sendToBackend('CONTENT_DEBUG', {
        at: new Date().toISOString(),
        source: 'bg_send',
        stage: 'SEND_TRACE',
        send_stage: stage,
        thread: String(thread_id || '').substring(0, 30),
        cmid: String(client_message_id || '').substring(0, 45),
        ...Object.fromEntries(Object.entries(extra || {}).map(([k, v]) => [k, typeof v === 'string' ? v.substring(0, 60) : v]))
      });
    } catch (_) { /* relay best-effort */ }
  };
  const activeSendLaneKey = `${account_id || user_id}:${tab_role || 'interaction'}`;
  const confirmFromRenderedBubble = async (tabId, stage, knownIdsBefore = []) => {
    const hasQueuedFollowup = () => !strict_recipient_identity && (personalSendPendingCount.get(activeSendLaneKey) || 0) > 1;
    if (hasQueuedFollowup()) {
      trace('COMPOSER_DOM_CONFIRMATION_SKIPPED_BURST', { stage });
      return null;
    }
    const deadline = Date.now() + 8000;
    const knownArr = Array.isArray(knownIdsBefore) ? knownIdsBefore : [];
    while (Date.now() < deadline) {
      if (hasQueuedFollowup()) return null;
      const result = await executeScriptWithTimeout({
        target: { tabId },
        func: (expectedText, priorIds) => {
          const priorSet = new Set(Array.isArray(priorIds) ? priorIds : []);
          const normalize = (value) => String(value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
          const wanted = normalize(expectedText);
          const rows = [...document.querySelectorAll('[data-message-id]')].reverse();
          const row = rows.find((element) => {
            const mid = element.getAttribute('data-message-id') || '';
            if (mid && priorSet.has(mid)) return false;
            const label = element.getAttribute('aria-label') || '';
            const text = normalize(element.textContent);
            return text === wanted && /(?:Bạn|You)(?::|\s|$)/i.test(label);
          });
          if (row) {
            return { message_id: row.getAttribute('data-message-id'), content: normalize(row.textContent) };
          }
          const main = document.querySelector('div[role="main"]');
          if (main) {
            const mainRect = main.getBoundingClientRect();
            const dirAutoNodes = [...main.querySelectorAll('div[dir="auto"], span[dir="auto"]')].reverse();
            const matchedBubble = dirAutoNodes.find((el) => {
              if (el.closest('[contenteditable="true"], [role="textbox"], header, [role="banner"]')) return false;
              const parentMid = el.closest('[data-message-id]')?.getAttribute('data-message-id') || '';
              if (parentMid && priorSet.has(parentMid)) return false;
              if (normalize(el.textContent) !== wanted) return false;
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0 || mainRect.width <= 0) return false;
              const relCenter = (rect.left + rect.width / 2 - mainRect.left) / mainRect.width;
              return relCenter >= 0.5;
            });
            if (matchedBubble) {
              const parentMsgId = matchedBubble.closest('[data-message-id]')?.getAttribute('data-message-id');
              return { message_id: parentMsgId || `dom_confirmed_${Date.now()}`, content: wanted };
            }
          }
          return null;
        },
        args: [messageText, knownArr]
      }, 2000).then((rows) => rows?.[0]?.result || null).catch(() => null);
      if (result?.message_id && !String(result.message_id).startsWith('pending_')) {
        sendToBackend('NEW_MESSAGE_RECEIVED', {
          account_id,
          thread_id,
          client_message_id,
          sender_id: account_id,
          sender_name: 'Bạn',
          content: result.content,
          is_outgoing: true,
          sender_role: 'operator',
          fb_message_id: result.message_id,
          media_type: 'text',
          timestamp_ms: Date.now(),
          timestamp_source: 'composer_confirmation',
          created_at: new Date().toISOString(),
          source: 'composer_confirmation'
        });
        trace('COMPOSER_DOM_CONFIRMED', { stage, fb_message_id: result.message_id });
        return result;
      }
      if (hasQueuedFollowup()) return null;
      await delay(200);
    }
    trace('COMPOSER_DOM_CONFIRMATION_TIMEOUT', { stage });
    return null;
  };
  if (!messageText || !messageText.trim()) {
    console.warn('[SEND_MESSAGE] Lỗi: Nội dung tin nhắn trống', { thread_id, client_message_id });
    sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: 'Nội dung tin nhắn trống' });
    return;
  }
  trace('EXTENSION_SEND_RECEIVED', { text_length: String(messageText).length });

  console.log(`[SEND_MESSAGE] 📤 Đang gửi tin nhắn: account= thread= client_msg_id=${client_message_id}`);

  // Cách 1: Thử gửi trực tiếp qua Service Worker Fetch nếu có token
  // Private GraphQL can resolve legacy/E2EE thread identifiers differently
  // from the visible conversation. Keep sends on the verified interaction DOM.
  if (false && fb_dtsg) {
    trace('GRAPHQL_ATTEMPT_START', { token_available: true });
    try {
      const formData = new URLSearchParams();
      formData.append('fb_dtsg', fb_dtsg);
      formData.append('queries', JSON.stringify({
        o0: {
          doc_id: '3336396659757871',
          query_params: {
            data: {
              client_mutation_id: client_message_id || Date.now().toString(),
              actor_id: account_id,
              thread_id,
              message: { text: messageText }
            }
          }
        }
      }));

      const response = await fetch('https://www.facebook.com/api/graphql/', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formData.toString()
      });

      if (response.ok) {
        const rawBody = await response.text();
        let resJson = null;
        try { resJson = rawBody.trim() ? JSON.parse(rawBody) : null; } catch (parseError) {
          lastSendError = `Facebook response không phải JSON (HTTP ${response.status})`;
          console.warn('[SEND_MESSAGE] Facebook response parse thất bại:', { status: response.status, contentType: response.headers.get('content-type'), bodyLength: rawBody.length });
        }
        if (!resJson) {
          lastSendError = lastSendError || `Facebook trả response rỗng (HTTP ${response.status})`;
          trace('GRAPHQL_RESPONSE_EMPTY', { http_status: response.status });
        } else {
        const hasError = resJson?.errors?.length || resJson?.o0?.errors?.length;
        const messageId = resJson?.o0?.data?.message?.message_id || resJson?.data?.message?.message_id || resJson?.o0?.data?.message_id || resJson?.data?.message_id || resJson?.o0?.data?.send_message?.message?.message_id;

        if (!hasError && messageId) {
          console.log('[SEND_MESSAGE] ✅ ServiceWorker Fetch gửi thành công, message_id:', messageId);
          trace('GRAPHQL_CONFIRMED', { http_status: response.status, message_id: true });
          sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: true, message_id: messageId, result: resJson });
          return;
        }
        lastSendError = resJson?.errors?.[0]?.message || resJson?.o0?.errors?.[0]?.message || (hasError ? 'Facebook GraphQL trả về lỗi' : 'Facebook không trả message_id');
        }
      } else {
        lastSendError = `Facebook HTTP ${response.status}`;
        trace('GRAPHQL_HTTP_ERROR', { http_status: response.status });
      }
    } catch (e) {
      console.warn('[SEND_MESSAGE] ServiceWorker Fetch thất bại, thử lại qua Tab context:', e.message);
      lastSendError = e.message;
    }
  }

  // Cách 2: Fallback gửi tin nhắn trong Tab Context của Facebook (Đảm bảo đầy đủ Session, Cookie và Token dtsg)
  try {
    const tab = await ensureRoleMessengerTab(account_id, tab_role);
    if (!tab) {
      const tabError = new Error('Không tìm thấy Tab Facebook hoạt động');
      tabError.code = 'FACEBOOK_TAB_NOT_FOUND';
      sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: tabError.message, error_code: tabError.code });
      if (strict_recipient_identity) throw tabError;
      return;
    }
    // Gửi tin là hành động user: tab chat phải active NGAY và Page bị chặn
    // giành slot trong suốt quá trình gõ/gửi - tab nền bị throttle làm send
    // kéo dài hàng chục giây khi page lane đang stream.
    setPersonalSyncBusy(strict_recipient_identity ? 35000 : 25000);
    if (tab_role === 'interaction' || tab_role === 'chat') {
      requestTabActivation(tab.id, { immediate: true, isMessengerHome: true });
    }
    await isolateFailedMediaDraftBeforeSend(tab.id);
    const recipientThreadId = resolvePersonalRecipientThreadId(thread_id, recipient_thread_id);
    const onRecipientThread = await ensureTabOnThread(
      tab,
      recipientThreadId,
      thread_url,
      null,
      null,
      expected_contact_name,
      { forceCleanViewport: strict_recipient_identity }
    );
    const isGenericContactName = (n) => !n || /^(khách hàng|chưa có liên hệ|khach hang|default|customer|user|tin nhắn|soạn tin nhắn|message|aa|đoạn chat|chats|messenger|facebook|người dùng facebook|thông tin về đoạn chat|chi tiết đoạn chat|chat details|tùy chỉnh đoạn chat|thành viên trong đoạn chat|hôm nay|hôm qua|today|yesterday)$/i.test(String(n).trim());
    const identityMatches = (expected, visible) => {
      const clean = (s) => String(s || '')
        .replace(/^(?:nhóm chat|group chat)\s*:\s*/i, '')
        .replace(/(?:\.{2,}|…)+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('vi-VN');
      const normExpected = clean(expected);
      const normVisible = clean(visible);
      if (!normExpected || !normVisible) return true;
      if (normExpected === normVisible || normExpected.includes(normVisible) || normVisible.includes(normExpected)) return true;
      const stripPunct = (s) => s.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
      const plainExpected = stripPunct(normExpected);
      const plainVisible = stripPunct(normVisible);
      if (!plainExpected || !plainVisible) return true;
      if (plainExpected === plainVisible || plainExpected.includes(plainVisible) || plainVisible.includes(plainExpected)) return true;
      const stopWords = new Set(['người', 'dùng', 'facebook', 'user', 'nhóm', 'chat', 'group', 'và', 'and', 'khác', 'others']);
      const toTokens = (s) => [...new Set(s.split(' ').filter((w) => w.length >= 2 && !stopWords.has(w)))];
      const expTokens = toTokens(plainExpected);
      const visTokens = toTokens(plainVisible);
      const visSet = new Set(visTokens);
      const sharedCount = expTokens.filter((w) => visSet.has(w)).length;
      const looksLikeGroup = /[,&]|\bvà\b|\band\b|\+\s*\d+/i.test(`${normExpected} ${normVisible}`);
      if (looksLikeGroup && sharedCount >= 1) return true;
      if (expTokens.length >= 2 && visTokens.length >= 2 && sharedCount >= 2) return true;
      return false;
    };
    const identityAvailable = Boolean(expected_contact_name && !isGenericContactName(expected_contact_name));
    const interactionDeadline = Date.now() + (strict_recipient_identity ? 25000 : 10000);
    let interactionState = null;
    while (onRecipientThread && Date.now() < interactionDeadline) {
      interactionState = await executeScriptWithTimeout({
        target: { tabId: tab.id },
        func: (targetThreadId) => {
          const routeMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
            location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
          const currentThreadId = routeMatch ? decodeURIComponent(routeMatch[1]) : null;
          const main = document.querySelector('div[role="main"]');
          const composer = main && [...main.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
            .find((element) => {
              const rect = element.getBoundingClientRect();
              const label = (element.getAttribute('aria-label') || '').toLowerCase();
              return rect.width > 0 && rect.height > 0 && !label.includes('search') && !label.includes('tìm kiếm');
            });
          const mainRect = main ? main.getBoundingClientRect() : { top: 0 };
          const headingNodes = main ? [...main.querySelectorAll('header h1, header h2, h1, h2, span[aria-level="1"], span[aria-level="2"], header span[dir="auto"]')]
            .filter((el) => {
              if (el.closest('[role="log"], [role="grid"], [role="complementary"], [role="dialog"], [role="banner"], [contenteditable="true"], [role="textbox"]')) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && (r.top - mainRect.top) <= 110;
            }) : [];
          let headingName = '';
          for (const h of headingNodes) {
            const cand = (h?.textContent || '').replace(/\s+/g, ' ').trim();
            if (cand && !/^(?:đang hoạt động|hoạt động\s+.+|đã hoạt động\s+.+|active\s+now|active\s+.+|mã hóa đầu cuối|end-to-end encrypted|thông tin về đoạn chat|chi tiết đoạn chat|chat details)$/i.test(cand)) {
              headingName = cand;
              break;
            }
          }
          const composerLabel = (composer?.getAttribute('aria-label') || '').trim();
          const composerContactName = /^(?:Viết cho|Write to|Nhắn tin cho|Message to)\s+/i.test(composerLabel)
            ? composerLabel.replace(/^(?:Viết cho|Write to|Nhắn tin cho|Message to)\s+/i, '').trim()
            : '';
          const conversation = main?.querySelector('[aria-label^="Tin nhắn trong cuộc trò chuyện với "], [aria-label^="Tin nhắn trong cuộc trò chuyện có tiêu đề "], [aria-label^="Messages in conversation with "], [aria-label^="Messages in conversation titled "]');
          const conversationName = (conversation?.getAttribute('aria-label') || '')
            .replace(/^(?:Tin nhắn trong cuộc trò chuyện (?:với|có tiêu đề)|Messages in conversation (?:with|titled))\s+/i, '')
            .trim();
          const hasStaleStampedRows = main
            ? [...main.querySelectorAll('[data-crm-thread-id]')].some((el) => el.dataset.crmThreadId && el.dataset.crmThreadId !== String(targetThreadId))
            : false;
          return {
            current_thread_id: currentThreadId,
            composer_ready: Boolean(composer),
            has_stale_rows: hasStaleStampedRows,
            has_authoritative_label: Boolean(composerContactName || conversationName),
            visible_contact_name: composerContactName || conversationName || headingName || null,
            route_ready: String(currentThreadId || '') === String(targetThreadId || '')
          };
        },
        args: [recipientThreadId]
      }, 2500).then((rows) => rows?.[0]?.result || null).catch(() => null);
      const identityOk = (!strict_recipient_identity && known_message_ids.length > 0) || !identityAvailable || !interactionState?.visible_contact_name
        || isGenericContactName(interactionState.visible_contact_name)
        || identityMatches(expected_contact_name, interactionState.visible_contact_name)
        || (!strict_recipient_identity && !interactionState?.has_stale_rows && !interactionState?.has_authoritative_label);
      if (interactionState?.route_ready && interactionState?.composer_ready && identityOk) break;
      await delay(200);
    }
    const verifiedThreadId = interactionState?.current_thread_id || await getCurrentThreadIdInTab(tab.id);
    const routeMatched = Boolean(onRecipientThread && interactionState?.route_ready && String(verifiedThreadId || '') === recipientThreadId);
    if (!routeMatched || !interactionState?.composer_ready) {
      const errorCode = !routeMatched ? 'THREAD_ROUTE_MISMATCH' : 'CAMPAIGN_RECIPIENT_COMPOSER_NOT_READY';
      const errorMessage = !routeMatched
        ? 'Messenger tab is not on the requested conversation; send blocked to prevent a wrong recipient'
        : 'Messenger composer did not become ready on the requested conversation';
      trace(!routeMatched ? 'THREAD_ROUTE_REJECTED' : 'CAMPAIGN_COMPOSER_NOT_READY', {
        tab_id: tab.id,
        requested_thread_id: recipientThreadId,
        actual_thread_id: verifiedThreadId || null,
        composer_ready: Boolean(interactionState?.composer_ready)
      });
      sendToBackend('SEND_MESSAGE_RESULT', {
        thread_id,
        client_message_id,
        success: false,
        error: errorMessage,
        error_code: errorCode
      });
      if (strict_recipient_identity) {
        const sendError = new Error(errorMessage);
        sendError.code = errorCode;
        throw sendError;
      }
      return;
    }
    const visibleContactName = interactionState.visible_contact_name;
    assertCampaignRecipientIdentity(expected_contact_name, visibleContactName, strict_recipient_identity, 'PERSONAL_TEXT_IDENTITY', true);
    const textMismatch = identityAvailable && visibleContactName && !isGenericContactName(visibleContactName)
      && !identityMatches(expected_contact_name, visibleContactName);
    const recheckRecipient = strict_recipient_identity ? null :
      await verifyPersonalRecipient(tab.id, recipientThreadId, known_message_ids, Boolean(textMismatch));
    if (strict_recipient_identity && textMismatch) {
      trace('RECIPIENT_IDENTITY_REJECTED', { tab_id: tab.id, expected: expected_contact_name, visible: visibleContactName });
      sendToBackend('SEND_MESSAGE_RESULT', {
        thread_id,
        client_message_id,
        success: false,
        error: `Khung chat Messenger đang mở "${visibleContactName}" thay vì "${expected_contact_name}"; gửi bị chặn để tránh nhầm người nhận`,
        error_code: 'RECIPIENT_IDENTITY_MISMATCH'
      });
      if (strict_recipient_identity) {
        const sendError = new Error(`Khung chat Messenger đang mở "${visibleContactName}" thay vì "${expected_contact_name}"`);
        sendError.code = 'RECIPIENT_IDENTITY_MISMATCH';
        throw sendError;
      }
      return;
    }
    if (strict_recipient_identity) {
      const stableComposer = await prepareCampaignRecipientComposer(tab.id, recipientThreadId);
      trace('CAMPAIGN_RECIPIENT_COMPOSER_READY', {
        tab_id: tab.id,
        verified_thread_id: stableComposer.current_thread_id,
        stable_polls: stableComposer.stable_polls
      });
    }
    trace('TAB_CONTEXT_SELECTED', { tab_id: tab.id, verified_thread_id: verifiedThreadId });

    // Private GraphQL mutation is disabled because Facebook's private mutation
    // can reinterpret legacy/E2EE IDs across conversations. Skip the unused
    // executeScript IPC round-trip and go straight to verified composer send.
    const tabRes = { success: false, error: 'PRIVATE_GRAPHQL_DISABLED', error_code: 'PRIVATE_GRAPHQL_DISABLED' };
    if (tabRes && tabRes.success && tabRes.message_id) {
      console.log('[SEND_MESSAGE] ✅ Tab Context GraphQL gửi thành công, message_id:', tabRes.message_id);
      sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: true, message_id: tabRes.message_id });
    } else {
      // Facebook đôi khi trả body rỗng cho GraphQL. Fallback qua composer thật
      // của tab giúp gửi được trong phiên Messenger hiện tại mà không phụ thuộc
      // response JSON private API.
      const composerPrepResult = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async (msgTxt, expectedCampaignThreadId) => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const normalizeComposerText = (text) => {
            if (!text) return '';
            let norm = String(text).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ');
            norm = norm.replace(/\s+/g, ' ').trim();
            const lower = norm.toLowerCase();
            if (lower === 'aa' || lower === 'tin nhắn' || lower === 'soạn tin nhắn' || lower === 'message') return '';
            return norm;
          };
          const main = document.querySelector('div[role="main"]') || document;
          const candidates = [...main.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
            .filter((el) => {
              const rect = el.getBoundingClientRect();
              const label = (el.getAttribute('aria-label') || '').toLowerCase();
              return rect.width > 0 && rect.height > 0 && !label.includes('search') && !label.includes('tìm kiếm');
            });
          const routeMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
            location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
          const currentThreadId = routeMatch ? decodeURIComponent(routeMatch[1]) : null;
          if (expectedCampaignThreadId && String(currentThreadId || '') !== String(expectedCampaignThreadId)) {
            return { success: false, error: 'Campaign route changed before text insert', error_code: 'THREAD_ROUTE_MISMATCH', current_thread_id: currentThreadId };
          }
          const boundBox = expectedCampaignThreadId
            ? candidates.find((el) => el.getAttribute('data-crm-campaign-recipient-thread') === String(expectedCampaignThreadId))
            : null;
          const freshCampaignBox = expectedCampaignThreadId
            ? [...candidates].sort((left, right) => {
                const leftRect = left.getBoundingClientRect();
                const rightRect = right.getBoundingClientRect();
                return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
              })[0]
            : null;
          // React may replace the verified composer node between polls. Rebind
          // the newly mounted empty composer only after rechecking the durable
          // thread route; never fall back across a route mismatch.
          const box = boundBox || freshCampaignBox || candidates[candidates.length - 1];
          if (expectedCampaignThreadId && box) {
            box.setAttribute('data-crm-campaign-recipient-thread', String(expectedCampaignThreadId));
          }
          if (!box) return { success: false, error: 'Không tìm thấy ô soạn Messenger', error_code: 'COMPOSER_NOT_FOUND', candidates: candidates.length };
          box.focus();
          let beforeText = normalizeComposerText(box.innerText || box.textContent || '');
          // If a previous rapid send JUST clicked Send/Enter <200ms ago, wait briefly
          // for Lexical/React to finish clearing the composer naturally before wiping.
          for (let w = 0; beforeText !== '' && w < 5; w += 1) {
            await sleep(40);
            beforeText = normalizeComposerText(box.innerText || box.textContent || '');
          }
          if (beforeText !== '') {
            // Text thừa (thường từ lần gửi fail trước hoặc user gõ dở trên tab) — dọn sạch triệt để
            try {
              box.focus();
              document.execCommand('selectAll', false, null);
              document.execCommand('delete', false, null);
            } catch (_e) { /* best-effort */ }
            let cleaned = normalizeComposerText(box.innerText || box.textContent || '');
            if (cleaned !== '') {
              try {
                const sel = window.getSelection();
                if (sel) {
                  const range = document.createRange();
                  range.selectNodeContents(box);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
                  document.execCommand('delete', false, null);
                }
              } catch (_e2) {}
              await sleep(40);
              cleaned = normalizeComposerText(box.innerText || box.textContent || '');
            }
            if (cleaned !== '') {
              return { success: false, error: 'Composer đang có text lạ', error_code: 'COMPOSER_NOT_EMPTY', composer_content_length: cleaned.length };
            }
          }
          const knownMessageIds = [...document.querySelectorAll('[data-message-id]')]
            .slice(-30)
            .map((el) => el.getAttribute('data-message-id'))
            .filter(Boolean);
          return { success: true, method: 'composer-ready', known_message_ids: knownMessageIds };
        },
        args: [messageText, strict_recipient_identity ? recipientThreadId : null]
      });
      let composer = composerPrepResult?.[0]?.result;
      const knownMessageIdsBefore = Array.isArray(composer?.known_message_ids) ? composer.known_message_ids : [];

      if (composer?.success) {
        // Path gửi text (không attachment) — phải tự tách mention vì KHÔNG đi qua
        // typeAndSubmitComposer. Chip mention hiển thị name không '@', nên kỳ vọng
        // innerText của composer phụ thuộc dropdown có mở để bấm Enter hay không.
        const segments = mentions?.length ? splitContentByMentions(messageText, mentions) : [{ type: 'text', text: messageText }];
        let expectedComposerText = '';
        let insertResult = { success: true };
        if (segments.length === 1 && segments[0].type === 'text') {
          expectedComposerText = messageText;
          insertResult = await dispatchTrustedText(tab.id, messageText);
        } else {
          sendToBackend('CONTENT_DEBUG', {
            kind: 'mention', stage: 'segments_text_path', build: EXT_BUILD, mentionCount: mentions?.length || 0,
            segments: segments.map((s) => (s.type === 'mention'
              ? { type: 'mention', name: s.name }
              : { type: 'text', text: String(s.text || '').slice(0, 60) }))
          });
          for (const seg of segments) {
            if (seg.type === 'mention') {
              const insMention = await dispatchTrustedText(tab.id, '@' + seg.name);
              if (!insMention.success) {
                insertResult = { success: false, error: insMention.error || 'CDP insert text failed', error_code: 'CDP_INSERT_TEXT_FAILED' };
                break;
              }
              const picked = await dispatchMentionSelect(tab.id);
              expectedComposerText += picked ? seg.name : '@' + seg.name;
              sendToBackend('CONTENT_DEBUG', { kind: 'mention', stage: 'mention_pick', name: seg.name, method: 'keyboard', picked, path: 'text_send' });
            } else {
              if (!seg.text) continue;
              const segResult = await dispatchTrustedText(tab.id, seg.text);
              if (!segResult.success) {
                insertResult = { success: false, error: segResult.error || 'CDP insert text failed', error_code: 'CDP_INSERT_TEXT_FAILED' };
                break;
              }
              expectedComposerText += seg.text;
            }
          }
        }
        if (!insertResult.success) {
          composer = { success: false, method: 'cdp-insert-text', error: insertResult.error || 'CDP insert text failed', error_code: insertResult.error_code || 'CDP_INSERT_TEXT_FAILED' };
        } else {
          await recheckRecipient?.();
          const composerSendResult = await executeScriptWithTimeout({
            target: { tabId: tab.id },
            func: async (msgTxt, expectedThreadId, requireCampaignBinding, expectText) => {
              const currentThreadMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
                location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
              const currentThreadId = currentThreadMatch ? decodeURIComponent(currentThreadMatch[1]) : null;
              if (String(currentThreadId || '') !== String(expectedThreadId || '')) {
                return {
                  success: false,
                  error: 'Conversation changed before composer send',
                  error_code: 'THREAD_ROUTE_MISMATCH',
                  current_thread_id: currentThreadId
                };
              }
              const normalizeComposerText = (text) => {
                if (!text) return '';
                let norm = String(text).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ');
                norm = norm.replace(/\s+/g, ' ').trim();
                const lower = norm.toLowerCase();
                if (lower === 'aa' || lower === 'tin nhắn' || lower === 'soạn tin nhắn' || lower === 'message') return '';
                return norm;
              };
              const cleanupComposer = (box) => {
                try {
                  box.focus();
                  document.execCommand('selectAll', false, null);
                  document.execCommand('delete', false, null);
                } catch (_e) { /* best-effort */ }
              };
              const main = document.querySelector('div[role="main"]') || document;
              const candidates = [...main.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
                .filter((el) => {
                  const rect = el.getBoundingClientRect();
                  const label = (el.getAttribute('aria-label') || '').toLowerCase();
                  return rect.width > 0 && rect.height > 0 && !label.includes('search') && !label.includes('tìm kiếm');
                });
              const boundBox = candidates.find((el) => el.getAttribute('data-crm-campaign-recipient-thread') === String(expectedThreadId));
              const freshCampaignBox = requireCampaignBinding
                ? [...candidates].sort((left, right) => {
                    const leftRect = left.getBoundingClientRect();
                    const rightRect = right.getBoundingClientRect();
                    return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
                  })[0]
                : null;
              const box = boundBox || freshCampaignBox || candidates[candidates.length - 1];
              if (requireCampaignBinding && box && !boundBox) {
                box.setAttribute('data-crm-campaign-recipient-thread', String(expectedThreadId));
              }
              if (!box) return { success: false, error: 'Không tìm thấy ô soạn Messenger sau khi insert', error_code: 'COMPOSER_NOT_FOUND', candidates: candidates.length };

              const normalizedMsgTxt = normalizeComposerText(expectText ?? msgTxt);
              // FB biến chip mention sau Enter với độ trễ ~100-300ms — poll chờ
              // khớp dạng chip (không '@') hoặc text thường (có '@') trước khi
              // kết luận mismatch, tránh xóa tin do so quá sớm.
              const normalizedAltTxt = normalizeComposerText(msgTxt);
              let afterText = '';
              for (let i = 0; i < 30; i += 1) {
                afterText = normalizeComposerText(box.innerText || box.textContent || '');
                if (afterText && (afterText === normalizedMsgTxt || afterText === normalizedAltTxt)) break;
                await new Promise((resolve) => setTimeout(resolve, 70));
              }

              if (afterText === normalizedMsgTxt + normalizedMsgTxt || afterText === normalizedAltTxt + normalizedAltTxt) {
                cleanupComposer(box);
                return { success: false, error: 'Composer bị chèn lặp nội dung', error_code: 'COMPOSER_CONTENT_MISMATCH', composer_content_length: afterText.length };
              }
              if (afterText !== normalizedMsgTxt && afterText !== normalizedAltTxt) {
                cleanupComposer(box);
                return { success: false, error: 'Nội dung composer không khớp sau khi insert', error_code: afterText ? 'COMPOSER_CONTENT_MISMATCH' : 'COMPOSER_CONTENT_MISSING', composer_content_length: afterText.length };
              }

              const isNotLikeButton = (el) => {
                if (!el) return false;
                const label = (el.getAttribute('aria-label') || '').toLowerCase();
                const title = (el.getAttribute('title') || '').toLowerCase();
                const combined = label + ' ' + title;
                if (/thích|like|cảm xúc|sticker|emoji|thả tim|biểu tượng|nhãn dán|icon|thumbs/i.test(combined)) return false;
                return true;
              };
              const SEND_ARIA_RE = /^(?:nhấn enter để gửi|press enter to send|gửi tin nhắn|send(?:\s+a)?\s+message|gửi|send)$/i;
              const findSendButton = () => {
                const candidates = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label], button[title], [role="button"][title]')];
                return candidates.find((btn) => {
                  if (!isNotLikeButton(btn)) return false;
                  const r = btn.getBoundingClientRect?.();
                  if (!r || r.width <= 0 || r.height <= 0) return false;
                  const lbl = String(btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
                  return SEND_ARIA_RE.test(lbl);
                }) || null;
              };
              let sendButton = findSendButton();
              for (let i = 0; !sendButton && i < 10; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 75));
                sendButton = findSendButton();
              }
              const beforeSendMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
                location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
              const beforeSendThreadId = beforeSendMatch ? decodeURIComponent(beforeSendMatch[1]) : null;
              if (String(beforeSendThreadId || '') !== String(expectedThreadId || '')) {
                cleanupComposer(box);
                return {
                  success: false,
                  error: 'Conversation changed while preparing composer send',
                  error_code: 'THREAD_ROUTE_MISMATCH',
                  current_thread_id: beforeSendThreadId
                };
              }
              if (sendButton) {
                sendButton.click();
                for (let k = 0; k < 18; k += 1) {
                  await new Promise((resolve) => setTimeout(resolve, 35));
                  const remaining = normalizeComposerText(box.innerText || box.textContent || '');
                  if (remaining === '') {
                    return { success: true, method: 'composer-dom-click', aria_label: sendButton.getAttribute('aria-label'), composer_after_click: remaining };
                  }
                }
              }
              return {
                success: false,
                method: 'composer-enter-fallback',
                click_found: !!sendButton,
                click_label: sendButton?.getAttribute('aria-label') || null,
                composer_cleared: false,
                error: 'DOM click không thành công, chuyển sang CDP',
                error_code: 'ENTER_SUBMIT_FAILED'
              };
            },
            args: [messageText, recipientThreadId, strict_recipient_identity, expectedComposerText]
          }, 6000);
          composer = composerSendResult?.[0]?.result;
        }
      }
      trace('COMPOSER_RESULT', { success: !!composer?.success, method: composer?.method || null, error_code: composer?.error_code || null, composer_cleared: composer?.composer_cleared ?? null });
      if (!composer?.success && ['ENTER_SUBMIT_FAILED', 'COMPOSER_SEND_CONTROL_NOT_FOUND'].includes(composer?.error_code)) {
        trace('CDP_ENTER_ATTEMPT', { adapter_version: TRUSTED_SEND_ADAPTER_VERSION, tab_id: tab.id });
        // Re-focus composer BEFORE sending Enter via CDP. After debugger
        // detach, browser focus may have moved to the 👍 Like button - pressing
        // Enter on that sends a reaction instead of the typed message.
        await refocusComposer(tab.id);
        // refocus + debugger attach takes ~150ms; an SPA navigation in that
        // window would press Enter on a DIFFERENT conversation's composer
        // (wrong-recipient send or stray Like). Re-verify the route last.
        const enterRouteCheck = await executeScriptWithTimeout({
          target: { tabId: tab.id },
          func: () => {
            const m = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
              location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
            return m ? decodeURIComponent(m[1]) : null;
          }
        }, 2000).then((rows) => rows?.[0]?.result || null).catch(() => null);
        if (String(enterRouteCheck || '') !== String(recipientThreadId)) {
          trace('CDP_ENTER_ROUTE_REJECTED', { tab_id: tab.id, requested: recipientThreadId, actual: enterRouteCheck });
          sendToBackend('SEND_MESSAGE_RESULT', {
            thread_id, client_message_id, success: false,
            error: 'Conversation changed before Enter dispatch; send blocked to prevent a wrong recipient',
            error_code: 'THREAD_ROUTE_MISMATCH'
          });
          return;
        }
        await recheckRecipient?.();
        const cdpResult = await dispatchTrustedEnter(tab.id);
        trace('CDP_ENTER_RESULT', { adapter_version: TRUSTED_SEND_ADAPTER_VERSION, success: !!cdpResult.success, error_code: cdpResult.error_code || null });
        if (cdpResult.success) {
          // Wait until Messenger actually clears the composer after Enter before
          // releasing the serialized send lane so the next rapid message cannot
          // wipe or overwrite an un-submitted message!
          const enterCleared = await executeScriptWithTimeout({
            target: { tabId: tab.id },
            func: async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const norm = (t) => {
                const s = String(t || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
                return /^(?:aa|tin nhắn|soạn tin nhắn|message)$/i.test(s) ? '' : s;
              };
              const findBox = () => {
                const main = document.querySelector('div[role="main"]') || document;
                const boxes = [...main.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
                  .filter((el) => {
                    const r = el.getBoundingClientRect();
                    const l = (el.getAttribute('aria-label') || '').toLowerCase();
                    return r.width > 0 && r.height > 0 && !l.includes('search') && !l.includes('tìm kiếm');
                  });
                return boxes[boxes.length - 1] || null;
              };
              for (let i = 0; i < 15; i += 1) {
                await sleep(40);
                const b = findBox();
                if (!b || norm(b.innerText || b.textContent || '') === '') return { cleared: true };
                if (i === 5) {
                  const SEND_RE = /^(?:nhấn enter để gửi|press enter to send|gửi tin nhắn|send(?:\s+a)?\s+message|gửi|send)$/i;
                  const btn = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label], button[title], [role="button"][title]')]
                    .find((el) => {
                      const r = el.getBoundingClientRect?.();
                      const lbl = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
                      return r && r.width > 0 && r.height > 0 && SEND_RE.test(lbl) && !/thích|like|sticker|emoji|thumbs/i.test(lbl);
                    });
                  if (btn) btn.click();
                }
              }
              const b = findBox();
              return { cleared: !b || norm(b.innerText || b.textContent || '') === '' };
            }
          }, 2500).then((rows) => rows?.[0]?.result || null).catch(() => ({ cleared: true }));
          if (enterCleared?.cleared !== false) {
            sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, stage: 'CDP_ENTER', error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION', error_code: 'COMPOSER_DISPATCHED' });
            if (strict_recipient_identity) await confirmFromRenderedBubble(tab.id, 'CDP_ENTER', knownMessageIdsBefore);
            else confirmFromRenderedBubble(tab.id, 'CDP_ENTER', knownMessageIdsBefore).catch(() => null);
            return;
          }
          composer.error = 'Composer không trống sau khi gửi Enter';
          composer.error_code = 'ENTER_SUBMIT_FAILED';
        }
        composer.error = cdpResult.error || composer.error;
        composer.error_code = cdpResult.error_code || composer.error_code;
      }
      if (composer?.success) {
        console.log('[SEND_MESSAGE] ✅ Đã gửi qua Messenger composer fallback');
        // Chờ DOM/network observer xác nhận message thật; không tự gán message_id giả.
        sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION', stage: composer?.method === 'composer-dom-click' ? 'DOM_CLICK' : 'POLL_COMPOSER', error_code: 'COMPOSER_DISPATCHED' });
        if (strict_recipient_identity) await confirmFromRenderedBubble(tab.id, composer?.method || 'COMPOSER', knownMessageIdsBefore);
        else confirmFromRenderedBubble(tab.id, composer?.method || 'COMPOSER', knownMessageIdsBefore).catch(() => null);
      } else {
        const errMsg = composer?.error || tabRes?.error || lastSendError || 'Gửi tin nhắn qua Facebook thất bại';
        console.error('[SEND_MESSAGE] ❌ Gửi tin nhắn thất bại:', errMsg);
        sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: errMsg, error_code: composer?.error_code || 'FACEBOOK_SEND_REJECTED' });
        if (strict_recipient_identity) {
          const composerError = new Error(errMsg);
          composerError.code = composer?.error_code || 'FACEBOOK_SEND_REJECTED';
          throw composerError;
        }
      }
    }
  } catch (err) {
    console.error('[SEND_MESSAGE] ❌ Lỗi ngoại lệ Tab Context:', err.message);
    sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: err.message || lastSendError, error_code: err.code || 'FACEBOOK_SEND_EXCEPTION' });
    // Queue campaign calls need the rejection to reach
    // handleSendQueuedMessage; swallowing it here would emit a contradictory
    // QUEUED_MESSAGE_RESULT "dispatched" after the send was blocked.
    if (strict_recipient_identity) throw err;
  }
}

// ── Xử lý tin nhắn từ message_queue ──────────────────────────────────────────
async function validateRichQueuedEnvelope(payload) {
  return self.FbCrmQueueEnvelopeValidation.validateQueuedEnvelope(payload, {
    expectedAccountId: user_id
  });
}

// Feature 016: repeatedly checks for the Business Suite message composer
// instead of a single immediate check, mirroring the poll-loop idiom already
// used elsewhere in this file (e.g. waitForThreadDomReady) for DOM readiness
// that can't be pinned to a single "loaded" event. Business Suite's SPA
// render (see the loading-skeleton state confirmed live) can take longer than
// any single fixed delay, so this returns as soon as the composer appears
// rather than giving up (or checking too early) on one fixed wait.
// ── CDP-based native file-chooser interception ─────────────────────────────
// Live testing found that Business Suite's attach icon no longer exposes a
// scriptable <input type="file"> - clicking it opens the OS-native file
// chooser directly (zero <input type="file"> elements exist in the DOM
// before or after that click). A script-dispatched click() also cannot open
// that chooser, since only a browser-trusted input event satisfies the
// activation requirement modern file pickers enforce - the same reason
// dispatchTrustedEnter/dispatchTrustedText use CDP instead of DOM events.
// Page.setInterceptFileChooserDialog covers both the classic <input> and
// native-picker cases: instead of the OS dialog appearing, Chrome emits
// Page.fileChooserOpened (with the file input's backendNodeId), answered
// here with DOM.setFileInputFiles and a real local path - the extension and
// backend always run on the same machine, so the staged attachment's bytes
// already exist on disk (see QueueWorker.buildAttachment's local_path).
// There is no "Page.handleFileChooser" CDP method - DOM.setFileInputFiles
// against the event's backendNodeId is the actual fulfillment call.
const pendingFileChoosers = new Map(); // tabId -> resolve(params)

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.fileChooserOpened') return;
  const resolve = pendingFileChoosers.get(source.tabId);
  if (resolve) {
    pendingFileChoosers.delete(source.tabId);
    resolve(params);
  }
});

function waitForFileChooserOpened(tabId, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingFileChoosers.delete(tabId);
      reject(new Error('Hết thời gian chờ hộp thoại chọn file (Page.fileChooserOpened)'));
    }, timeoutMs);
    pendingFileChoosers.set(tabId, (params) => {
      clearTimeout(timer);
      resolve(params);
    });
  });
}

// Shared by both Business Suite and personal Messenger: the attach icon's
// accessible label has been observed as either "Đính kèm file" (generic) or
// split into "Đính kèm ảnh" / "Đính kèm PDF" on Business Suite. Personal
// Messenger's real label ("Đính kèm file có kích thước tối đa là 100MB") was
// confirmed live 2026-08-13 via DevTools inspection (the button is a
// `<div role="button" aria-label="...">`, not a real `<button>`, but the
// aria-label selector still matches it). If staging ever fails again with
// "Không tìm thấy icon đính kèm", check the real label live rather than
// guessing further blind.
async function findAttachButtonCenter(tabId, timeoutMs = 6000, preferredKind = 'file') {
  const execution = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (payload) => {
      // Exact-match labels for Business Suite, plus a starts-with match for
      // personal Messenger's longer label ("Đính kèm file có kích thước tối
      // đa là ...MB") - a prefix match avoids depending on getting every
      // diacritic in the trailing, size-dependent portion exactly right.
      const exactLabels = [
        'Đính kèm file', 'Đính kèm ảnh', 'Đính kèm PDF', 'Đính kèm tệp', 'Đính kèm hình ảnh',
        'Thêm file', 'Thêm ảnh', 'Attach a file', 'Attach photo', 'Attach file',
        'Đính kèm ảnh/video', 'Thêm ảnh/video', 'Attach photo or video', 'Attach video',
        'Đính kèm file hoặc ảnh', 'Đính kèm ảnh hoặc video', 'Mở tính năng chọn ảnh', 'Chọn ảnh',
        'Add a file', 'Add file', 'Add photos or videos', 'Add photo', 'Choose a photo or video',
        'Choose photo', 'Send a photo or video', 'Upload file', 'Upload photo',
        'Add Media', 'Add media', 'Photo/video', 'Ảnh/video', 'Đính kèm phương tiện'
      ];
      const prefixLabels = [
        'Đính kèm file', 'Đính kèm tệp', 'Đính kèm ảnh', 'Đính kèm hình ảnh', 'Đính kèm', 'Thêm file', 'Thêm ảnh', 'Attach',
        'Mở tính năng chọn ảnh', 'Chọn ảnh', 'Add a file', 'Add file', 'Add photo', 'Add media', 'Add Media', 'Choose a photo', 'Choose photo', 'Send a photo', 'Upload'
      ];
      const isInsideDrawerOrNav = (el) => Boolean(
        el?.closest?.('[role="complementary"], [role="navigation"], nav, header, [aria-label*="Thông tin về đoạn chat" i], [aria-label*="Conversation information" i], [aria-label*="Chi tiết cuộc trò chuyện" i], [aria-label*="Tùy chỉnh đoạn chat" i], [aria-label*="Customize chat" i]')
      );
      const normalizeLabel = (value) => String(value || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const scoreForKind = (element, composerRect = null) => {
        const rawLabel = String(element.getAttribute('aria-label') || '');
        const label = normalizeLabel(`${rawLabel} ${element.getAttribute('title') || ''}`);
        let score = 0;
        if (label.includes('dinh kem') || label.includes('attach') || label.includes('them')) score += 10;
        if (payload.preferredKind === 'video') {
          if (label.includes('video')) score += 120;
          if (label.includes('file') || label.includes('tep')) score += 70;
          if (label.includes('anh') || label.includes('photo') || label.includes('image')) score += 60;
        } else if (payload.preferredKind === 'image') {
          if (label.includes('anh') || label.includes('photo') || label.includes('image')) score += 120;
          if (label.includes('file') || label.includes('tep')) score += 40;
        } else {
          if (label.includes('file') || label.includes('tep') || label.includes('pdf')) score += 100;
          if (label.includes('anh') || label.includes('photo') || label.includes('image')) score -= 80;
        }
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          score += 20;
          // Proximity scoring: heavily prioritize attach button near the active chat composer
          // and penalize unrelated buttons in sidebar/top nav (e.g. "Thư viện video").
          if (composerRect) {
            const dy = Math.abs((rect.top + rect.bottom) / 2 - (composerRect.top + composerRect.bottom) / 2);
            const dx = Math.abs((rect.left + rect.right) / 2 - (composerRect.left + composerRect.right) / 2);
            if (dy <= 160) {
              score += 300;
              if (dx <= 600) score += 100;
            } else if (dy > 300) {
              score -= 250;
            }
          }
        }
        // Exact match boost for verified Business Suite paperclip and Messenger attach buttons
        if (/^(đính kèm file|đính kèm tệp|đính kèm ảnh|đính kèm hình ảnh|attach a file|attach file|attach photo)/i.test(rawLabel.trim())) {
          score += 150;
        }
        if (element.getAttribute('role') === 'button' || element.tagName === 'BUTTON') {
          score += 30;
        }
        return score;
      };
      const find = () => {
        const visibleComposers = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            const label = String(element.getAttribute('aria-label') || '').toLowerCase();
            return rect.width > 10 && rect.height > 10 && !label.includes('search') && !label.includes('tìm kiếm');
          })
          .sort((left, right) => {
            const leftRect = left.getBoundingClientRect();
            const rightRect = right.getBoundingClientRect();
            return rightRect.bottom - leftRect.bottom;
          });
        const activeComposer = visibleComposers[0] || null;
        const composerRect = activeComposer ? activeComposer.getBoundingClientRect() : null;
        const composerScope = activeComposer
          ? (activeComposer.closest('form, footer, [data-surface*="composer"], div[role="main"]') || activeComposer.parentElement?.parentElement?.parentElement || document)
          : document;

        const candidates = new Set();
        for (const label of exactLabels) {
          composerScope.querySelectorAll(`[aria-label="${label}"]`).forEach((element) => candidates.add(element));
          document.querySelectorAll(`[aria-label="${label}"]`).forEach((element) => candidates.add(element));
        }
        for (const prefix of prefixLabels) {
          composerScope.querySelectorAll(`[aria-label^="${prefix}"]`).forEach((element) => candidates.add(element));
          document.querySelectorAll(`[aria-label^="${prefix}"]`).forEach((element) => candidates.add(element));
        }
        composerScope.querySelectorAll('[role="button"][aria-label], button[aria-label]').forEach((element) => {
          const label = normalizeLabel(element.getAttribute('aria-label'));
          if (label.includes('dinh kem') || label.includes('attach')) candidates.add(element);
        });
        document.querySelectorAll('[aria-label]').forEach((element) => {
          const label = normalizeLabel(element.getAttribute('aria-label'));
          if (label.includes('dinh kem') || label.includes('attach')) candidates.add(element);
        });
        const ranked = [...candidates]
          .filter((el) => !isInsideDrawerOrNav(el))
          .sort((left, right) => scoreForKind(right, composerRect) - scoreForKind(left, composerRect));
        if (ranked.length && scoreForKind(ranked[0], composerRect) > 0) return ranked[0];
        const fileInputs = [...document.querySelectorAll('input[type="file"]')].filter((inp) => !isInsideDrawerOrNav(inp));
        const desired = String(payload.preferredKind || 'file');
        const compatible = fileInputs.find((input) => {
          const accept = String(input.getAttribute('accept') || '').toLowerCase();
          if (!accept) return true;
          if (desired === 'video') return /video|mp4|mov|webm|avi/.test(accept);
          if (desired === 'image') return /image|photo|png|jpe?g|webp/.test(accept);
          return true;
        });
        if (compatible) {
          const clickTarget = compatible.closest('[role="button"], button, label') || compatible.parentElement || compatible;
          const targetRect = clickTarget.getBoundingClientRect();
          if (targetRect.width > 0 && targetRect.height > 0) return clickTarget;
        }
        return compatible ? (compatible.parentElement || compatible) : null;
      };
      const deadline = Date.now() + (payload.timeoutMs || 6000);
      let el = find();
      while (!el && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        el = find();
      }
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    args: [{ timeoutMs, preferredKind }]
  });
  return execution?.[0]?.result || null;
}

// Spec 040 T020: two independent live sends (2026-08-17, a 2-file .txt
// manifest then a 2-file .png image manifest, both to the same authorized
// test thread) showed the fixed 800ms delay below was not proof the
// attachment ever registered - both times the caption sent and Facebook
// confirmed it, but zero files ever appeared in the real thread, with no
// error surfaced anywhere in the pipeline. A third live test (still
// 2026-08-17) proved the attach step itself is NOT the problem: Business
// Suite staged both files fine as generic-file preview chips, displayed by
// their on-disk storage filename (the hashed basename of local_path, e.g.
// "c414cd...ce77.png") - NOT the original upload name - so this polls for
// that basename, plus a new blob: image as a fallback signal for whatever
// Facebook's image-preview markup turns out to be. Any one signal appearing
// for a given file counts - the point is only to rule out "nothing happened
// at all", not to model Facebook's exact markup. Scoped to the file/manifest
// path only (media_type 'file', or any manifest) - the plain single-image
// path already has a live-verified-working 800ms delay (.env: "Page image:
// verified 2026-08-12") and is left untouched to avoid regressing it without
// its own live re-verification.
async function pollForAttachmentEvidence(tabId, fileNames, timeoutMs = 8000, intervalMs = 400) {
  const names = fileNames.filter(Boolean);
  const baseline = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => document.querySelectorAll('img[src^="blob:"]').length
  }).then((r) => r?.[0]?.result || 0).catch(() => 0);
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: (searchNames) => {
        const blobImages = document.querySelectorAll('img[src^="blob:"]').length;
        const haystacks = [document.body.innerText || ''];
        document.querySelectorAll('[aria-label]').forEach((el) => haystacks.push(el.getAttribute('aria-label') || ''));
        const text = haystacks.join('\n');
        return { blobImages, matchedNames: searchNames.filter((name) => text.includes(name)) };
      },
      args: [names]
    }).catch(() => null);
    const r = result?.[0]?.result;
    if (r && (r.blobImages > baseline || r.matchedNames.length >= names.length)) {
      return { ok: true, blobImages: r.blobImages, matchedNames: r.matchedNames };
    }
    await delay(intervalMs);
  }
  return { ok: false };
}

// Core CDP mechanic shared by every surface that stages an attachment via
// file-chooser interception (see Decision 9 in research.md): intercept the
// native chooser, CDP-click the attach control to open it, then fulfill it
// with DOM.setFileInputFiles against the backendNodeId the chooser reports.
// attachmentOrList: a single attachment object (spec 039 shape, unchanged)
// or an array of attachment objects (spec 040 manifest - several
// independently-selected files, or one folder ZIP as its single member).
// DOM.setFileInputFiles natively accepts multiple paths in one call, so a
// manifest attaches in the same one file-chooser interaction as a lone file
// - not verified live yet whether Facebook's composer actually keeps every
// member as a separate attachment vs. only the first; do not enable
// RICH_MESSAGE_*_FILE_ENABLED for more than one file per message until that
// live check happens (see research.md/quickstart.md).
async function stageAttachmentViaFileChooser(tabId, point, attachmentOrList, { preferDirectInput = false } = {}) {
  const items = Array.isArray(attachmentOrList) ? attachmentOrList : [attachmentOrList];
  const paths = items.map((item) => item.local_path);
  const isFileTransport = Array.isArray(attachmentOrList) || attachmentOrList?.media_type === 'file';
  const mediaKind = items.some((item) => item?.media_type === 'video' || String(item?.mime_type || '').startsWith('video/'))
    ? 'video'
    : items.some((item) => item?.media_type === 'image' || String(item?.mime_type || '').startsWith('image/'))
      ? 'image'
      : 'file';
  const target = { tabId };
  try { await chrome.debugger.detach(target); } catch (_) {}
  await chrome.debugger.attach(target, '1.3');
  try {
    await chrome.debugger.sendCommand(target, 'Page.enable');
    await chrome.debugger.sendCommand(target, 'DOM.enable');
    let chooserParams = null;

    if (preferDirectInput) {
      try {
        const countComposerStagedSignals = () => chrome.scripting.executeScript({
          target: { tabId },
          func: () => {
            const visible = (el) => {
              const r = el?.getBoundingClientRect?.();
              return Boolean(r && r.width > 0 && r.height > 0);
            };
            const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
              .filter((el) => {
                if (!visible(el)) return false;
                const lbl = String(el.getAttribute('aria-label') || '').toLowerCase();
                return !lbl.includes('search') && !lbl.includes('tìm kiếm');
              })
              .sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return (rb.width * rb.height) - (ra.width * ra.height);
              })[0] || null;
            const cr = composer?.getBoundingClientRect?.() || null;
            const mainEl = composer?.closest?.('[role="main"]') || document.querySelector('div[role="main"]');
            const mainRect = mainEl?.getBoundingClientRect?.() || null;
            const near = (el) => {
              if (!visible(el)) return false;
              if (!cr) return true;
              const r = el.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const minX = mainRect && mainRect.width > 0 ? mainRect.left - 40 : cr.left - 160;
              const maxX = mainRect && mainRect.width > 0 ? mainRect.right + 40 : window.innerWidth;
              return r.bottom >= cr.top - 650 && r.top <= cr.bottom + 140 && cx >= minX && cx <= maxX;
            };
            const getLbl = (el) => [
              el?.getAttribute?.('aria-label') || '',
              el?.getAttribute?.('title') || '',
              el?.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
              el?.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
              el?.querySelector?.('title')?.textContent || ''
            ].map((s) => String(s || '').trim()).filter(Boolean).join(' ').trim();
            const blobImgs = [...document.querySelectorAll('img[src^="blob:"]')].filter(near).length;
            const videos = [...document.querySelectorAll('video')].filter(near).length;
            const remRe = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo)|(?:file|tệp|ảnh|hình|video|attachment|photo).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
            const remChips = [...document.querySelectorAll('button, [role="button"]')].filter((el) =>
              near(el) && remRe.test(getLbl(el))
            ).length;
            const sendRe = /(?:nhấn|bấm)\s+(?:phím\s+)?enter\s+để\s+gửi|press\s+enter\s+to\s+send|gửi\s+tin\s+nhắn|send(?:\s+a)?\s+message|^(?:gửi|send)$/i;
            const sendBtns = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
              if (!near(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
              const lbl = getLbl(el);
              return Boolean(lbl) && sendRe.test(lbl) && !/thích|like|sticker|emoji|thumbs/i.test(lbl);
            }).length;
            const inputFiles = [...document.querySelectorAll('input[type="file"]')].reduce((sum, inp) => sum + (inp.files ? inp.files.length : 0), 0);
            return { blobImgs, videos, remChips, sendBtns, inputFiles };
          }
        }).then((rows) => rows?.[0]?.result || { blobImgs: 0, videos: 0, remChips: 0, sendBtns: 0, inputFiles: 0 }).catch(() => ({ blobImgs: 0, videos: 0, remChips: 0, sendBtns: 0, inputFiles: 0 }));

        const baselineSignals = await countComposerStagedSignals();
        const evaluated = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: `(() => {
            const desiredKind = ${JSON.stringify(mediaKind)};
            const isDrawerOrNav = (el) => Boolean(
              el?.closest?.('[role="complementary"], [role="navigation"], nav, header, [aria-label*="Thông tin về đoạn chat" i], [aria-label*="Conversation information" i], [aria-label*="Chi tiết cuộc trò chuyện" i], [aria-label*="Tùy chỉnh đoạn chat" i], [aria-label*="Customize chat" i]')
            );
            const visibleComposerControl = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
              .filter((element) => {
                const rect = element.getBoundingClientRect();
                const label = String(element.getAttribute('aria-label') || '').toLowerCase();
                return rect.width > 0 && rect.height > 0 && !label.includes('search') && !label.includes('tìm kiếm') && !isDrawerOrNav(element);
              })
              .sort((left, right) => {
                const leftRect = left.getBoundingClientRect();
                const rightRect = right.getBoundingClientRect();
                return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
              })[0] || null;
            const tightComposerBar = visibleComposerControl?.closest('form, footer, [data-surface*="composer"]') || null;
            const mainScope = visibleComposerControl?.closest('[role="main"]') || document;
            const rawInputs = [
              ...(tightComposerBar ? tightComposerBar.querySelectorAll('input[type="file"]') : []),
              ...mainScope.querySelectorAll('input[type="file"]')
            ].filter((inp, idx, arr) => arr.indexOf(inp) === idx && !isDrawerOrNav(inp));
            const acceptsKind = (input) => {
              const accept = String(input.getAttribute('accept') || '').toLowerCase();
              if (!accept) return true;
              if (desiredKind === 'video') return /video|mp4|mov|webm|avi|\\*/.test(accept);
              if (desiredKind === 'image') return /image|photo|png|jpe?g|webp|\\*/.test(accept);
              return true;
            };
            const explicitInput = rawInputs.find((input) => {
              const accept = String(input.getAttribute('accept') || '').toLowerCase();
              return Boolean(accept) && acceptsKind(input);
            }) || null;
            const genericInput = rawInputs.find((input) => !String(input.getAttribute('accept') || '').trim()) || null;
            const matchingInput = explicitInput || genericInput;
            return matchingInput || (desiredKind === 'file' ? rawInputs[0] : null);
          })()`,
          returnByValue: false
        }).catch(() => null);

        if (evaluated?.result?.objectId && evaluated?.result?.subtype === 'node') {
          const nodeResult = await chrome.debugger.sendCommand(target, 'DOM.requestNode', {
            objectId: evaluated.result.objectId
          }).catch(() => null);

          if (nodeResult?.nodeId) {
            await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
              files: paths,
              nodeId: nodeResult.nodeId
            });

            // IMPORTANT: Chromium's DOM.setFileInputFiles natively dispatches
            // 'input' and 'change' on <input type="file">. Never re-dispatch a
            // synthetic 'change' event on the same input while input.files is
            // populated — doing so causes Messenger's React onChange listener
            // to stage a second duplicate copy of the image into the composer.
            let directVerified = false;
            const verifyDeadline = Date.now() + 3800;
            while (Date.now() < verifyDeadline) {
              await delay(200);
              const cur = await countComposerStagedSignals();
              if (
                cur.blobImgs > baselineSignals.blobImgs
                || cur.videos > baselineSignals.videos
                || cur.remChips > baselineSignals.remChips
                || cur.sendBtns > baselineSignals.sendBtns
                || (cur.sendBtns > 0 && cur.inputFiles > 0)
              ) {
                directVerified = true;
                break;
              }
            }

            if (directVerified) {
              chooserParams = { nodeId: nodeResult.nodeId, directSuccess: true };
            } else {
              console.warn('[FB Engine] Direct input[type="file"] did not mount attachment preview in composer; clearing input before native file chooser fallback.');
              await chrome.debugger.sendCommand(target, 'Runtime.callFunctionOn', {
                objectId: evaluated.result.objectId,
                functionDeclaration: `function() { try { this.value = ''; } catch (e) {} }`
              }).catch(() => null);
              await clearComposerStagedAttachmentsOnly(tabId);
              chooserParams = null;
            }
          }
        }
      } catch (directError) {
        console.warn('[FB Engine] Direct file input failed, falling back to file chooser dialog interception:', directError?.message || directError);
        chooserParams = null;
      }
    }

    if (!chooserParams?.directSuccess) {
      if (!point) {
        const pointError = new Error('Không tìm thấy icon đính kèm hoặc input file của Messenger');
        pointError.code = 'ATTACHMENT_STAGE_FAILED';
        throw pointError;
      }
      await chrome.debugger.sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: true });
      try {
        const chooserOpened = waitForFileChooserOpened(tabId, 8000);
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1
        });
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1
        });
        chooserParams = await chooserOpened;
      } catch (error) {
        console.warn('[FB Engine] fileChooserOpened timeout, attempting DOM fallback for compatible input[type="file"]');
        const fallbackEval = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: `(() => {
            const desiredKind = ${JSON.stringify(mediaKind)};
            const inputs = [...document.querySelectorAll('input[type="file"]')].filter((inp) => !inp.closest('[role="complementary"], nav, header'));
            return inputs.find((inp) => {
              const acc = String(inp.getAttribute('accept') || '').toLowerCase();
              if (!acc) return true;
              if (desiredKind === 'video') return /video|mp4|mov|webm|avi|\\*/.test(acc);
              if (desiredKind === 'image') return /image|photo|png|jpe?g|webp|\\*/.test(acc);
              return true;
            }) || null;
          })()`,
          returnByValue: false
        }).catch(() => null);
        if (fallbackEval?.result?.objectId && fallbackEval?.result?.subtype === 'node') {
          const fallbackNode = await chrome.debugger.sendCommand(target, 'DOM.requestNode', {
            objectId: fallbackEval.result.objectId
          }).catch(() => null);
          if (fallbackNode?.nodeId) chooserParams = { nodeId: fallbackNode.nodeId };
        }
        if (!chooserParams) throw error;
      }

      if (!chooserParams?.backendNodeId && !chooserParams?.nodeId && !chooserParams?.objectId) {
        throw new Error('Không xác định được input file của Messenger');
      }
      await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', {
        files: paths,
        ...(chooserParams.objectId
          ? { objectId: chooserParams.objectId }
          : chooserParams.backendNodeId
            ? { backendNodeId: chooserParams.backendNodeId }
            : { nodeId: chooserParams.nodeId })
      });
    }

    if (isFileTransport) {
      const basenames = paths.map((filePath) => filePath.split(/[\\/]/).pop());
      const evidence = await pollForAttachmentEvidence(tabId, basenames);
      if (!evidence.ok) {
        const error = new Error('Facebook không hiển thị bằng chứng đã nhận file đính kèm sau khi chọn file');
        error.code = 'ATTACHMENT_STAGE_FAILED';
        throw error;
      }
    } else {
      // Only yield for Messenger to mount its upload state. The dedicated
      // readiness poll below is the real gate, so a fixed 3.5s video sleep
      // only added latency even when Facebook accepted the file instantly.
      await delay(250);
    }
  } finally {
    try { await chrome.debugger.sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: false }); } catch (error) {}
    try { await chrome.debugger.detach(target); } catch (error) {}
  }
}
function assertValidImageAttachment(attachment) {
  // Kept under the old name for compatibility with the image path, but the
  // campaign file transport intentionally accepts any backend-validated file.
  if (!attachment || !attachment.local_path || !attachment.mime_type) {
    const error = new Error('Attachment không hợp lệ hoặc không được hỗ trợ');
    error.code = 'ATTACHMENT_INVALID';
    throw error;
  }
}

function assertValidAttachmentOrManifest(attachmentOrList) {
  const list = Array.isArray(attachmentOrList) ? attachmentOrList : [attachmentOrList];
  if (Array.isArray(attachmentOrList) && list.length === 0) {
    const error = new Error('Manifest đính kèm không có file nào');
    error.code = 'ATTACHMENT_INVALID';
    throw error;
  }
  list.forEach(assertValidImageAttachment);
}

async function stageBusinessSuiteAttachment(tabId, attachmentOrManifest) {
  if (!attachmentOrManifest) return;
  assertValidAttachmentOrManifest(attachmentOrManifest);

  const uploader = self.FbPageVideoUploader || (typeof FbPageVideoUploader !== 'undefined' ? FbPageVideoUploader : null);
  const preferredKind = uploader && typeof uploader.resolvePreferredKind === 'function'
    ? uploader.resolvePreferredKind(attachmentOrManifest)
    : (Array.isArray(attachmentOrManifest)
        ? (attachmentOrManifest.some((i) => i?.media_type === 'video') ? 'video' : 'file')
        : (attachmentOrManifest?.media_type === 'video' ? 'video' : 'file'));

  const point = await findAttachButtonCenter(tabId, 6000, preferredKind);
  if (!point) {
    const error = new Error('Không tìm thấy icon đính kèm của Business Suite');
    error.code = 'ATTACHMENT_STAGE_FAILED';
    throw error;
  }

  try {
    await stageAttachmentViaFileChooser(tabId, point, attachmentOrManifest, {
      preferDirectInput: false
    });

    if (preferredKind === 'video' && uploader && typeof uploader.pollForBusinessSuiteVideoReadiness === 'function') {
      const items = Array.isArray(attachmentOrManifest) ? attachmentOrManifest : [attachmentOrManifest];
      const basenames = items.map((i) => (i?.local_path || '').split(/[\\/]/).pop()).filter(Boolean);
      await uploader.pollForBusinessSuiteVideoReadiness(tabId, basenames, chrome.scripting, 10000);
    }
  } catch (error) {
    const wrapped = new Error(error?.message || 'Business Suite không nhận attachment');
    wrapped.code = 'ATTACHMENT_STAGE_FAILED';
    throw wrapped;
  }
}

// Personal Messenger's exact composer/send-control DOM has not been verified
// live yet (unlike Business Suite's, which was confirmed via T025/T054 live
// testing) - this mirrors the same proven CDP file-chooser + DOM-click-send
// mechanism, but findAttachButtonCenter's personal-Messenger labels are best
// guesses. Do not enable RICH_MESSAGE_PERSONAL_IMAGE_ENABLED until a live
// send has actually been confirmed the same way Page's was.
async function expandMessengerMoreActionsIfNeeded(tabId, preferredKind = 'file') {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: (desiredKind) => {
        const visible = (el) => {
          const r = el?.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        const isDrawerOrNav = (el) => Boolean(
          el?.closest?.('[role="complementary"], [role="navigation"], nav, header, [aria-label*="Thông tin về đoạn chat" i], [aria-label*="Conversation information" i]')
        );
        const inputs = [...document.querySelectorAll('input[type="file"]')].filter((inp) => !isDrawerOrNav(inp));
        const hasCompatibleInput = inputs.some((inp) => {
          const acc = String(inp.getAttribute('accept') || '').toLowerCase();
          if (!acc) return true;
          if (desiredKind === 'video') return /video|mp4|mov|webm|avi|\*/.test(acc);
          if (desiredKind === 'image') return /image|photo|png|jpe?g|webp|\*/.test(acc);
          return true;
        });
        if (hasCompatibleInput) return { expanded: false, reason: 'input_already_present' };

        const moreRe = /^(?:open more actions|more actions|more|mở thêm hành động|xem thêm hành động|thêm hành động|hành động khác)$/i;
        const main = document.querySelector('div[role="main"]') || document;
        const moreBtn = [...main.querySelectorAll('button, [role="button"]')].find((el) => {
          if (!visible(el) || isDrawerOrNav(el)) return false;
          const lbl = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
          return moreRe.test(lbl) && el.getAttribute('aria-expanded') !== 'true';
        });
        if (!moreBtn) return { expanded: false, reason: 'no_more_button' };
        moreBtn.click();
        return { expanded: true, label: moreBtn.getAttribute('aria-label') || '' };
      },
      args: [preferredKind]
    });
    const out = res?.[0]?.result || { expanded: false };
    if (out.expanded) {
      await delay(280);
    }
    return out;
  } catch (_) {
    return { expanded: false };
  }
}

function arrayBufferToBase64Chunks(buffer, chunkBytes = 512 * 1024) {
  const bytes = new Uint8Array(buffer);
  const chunks = [];
  const subStep = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkBytes));
    let binary = '';
    for (let i = 0; i < slice.length; i += subStep) {
      binary += String.fromCharCode.apply(null, slice.subarray(i, i + subStep));
    }
    chunks.push(btoa(binary));
  }
  return chunks;
}

async function stageAttachmentViaClipboardOrDrop(tabId, attachmentOrManifest) {
  const items = Array.isArray(attachmentOrManifest) ? attachmentOrManifest : [attachmentOrManifest];
  if (!items.length || !items.every((item) => item?.local_url && item?.mime_type)) {
    return { ok: false, reason: 'no_local_url' };
  }
  const totalBytes = items.reduce((sum, item) => sum + Number(item?.byte_size || 0), 0);
  if (totalBytes <= 0 || totalBytes > 30 * 1024 * 1024) {
    return { ok: false, reason: 'size_out_of_range' };
  }

  const preparedFiles = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const resp = await fetch(item.local_url, { cache: 'no-store' });
    if (!resp.ok) {
      return { ok: false, reason: `fetch_status_${resp.status}` };
    }
    const buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength === 0) {
      return { ok: false, reason: 'empty_buffer' };
    }
    preparedFiles.push({
      key: `f_${Date.now()}_${idx}`,
      name: String(item.name || `attachment_${idx + 1}`),
      mimeType: String(item.mime_type || 'application/octet-stream'),
      chunks: arrayBufferToBase64Chunks(buf)
    });
  }

  // Stream base64 chunks into tab memory cleanly so multi-megabyte videos don't hit single-arg limits
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => { window.__crmStagedB64Map = {}; }
  });
  for (const pf of preparedFiles) {
    for (const chunk of pf.chunks) {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (k, c) => {
          if (!window.__crmStagedB64Map) window.__crmStagedB64Map = {};
          if (!window.__crmStagedB64Map[k]) window.__crmStagedB64Map[k] = [];
          window.__crmStagedB64Map[k].push(c);
        },
        args: [pf.key, chunk]
      });
    }
  }

  const probeComposerSignals = () => chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const visible = (el) => {
        const r = el?.getBoundingClientRect?.();
        return Boolean(r && r.width > 0 && r.height > 0);
      };
      const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
        .filter((el) => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''))
        .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
      const cr = composer?.getBoundingClientRect?.() || null;
      const mainEl = composer?.closest?.('[role="main"]') || document.querySelector('div[role="main"]');
      const mr = mainEl?.getBoundingClientRect?.() || null;
      const near = (el) => {
        if (!visible(el)) return false;
        if (!cr) return true;
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const minX = mr && mr.width > 0 ? mr.left - 40 : cr.left - 160;
        const maxX = mr && mr.width > 0 ? mr.right + 40 : window.innerWidth;
        return r.bottom >= cr.top - 650 && r.top <= cr.bottom + 140 && cx >= minX && cx <= maxX;
      };
      const getLbl = (el) => [
        el?.getAttribute?.('aria-label') || '',
        el?.getAttribute?.('title') || '',
        el?.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
        el?.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
        el?.querySelector?.('title')?.textContent || ''
      ].map((s) => String(s || '').trim()).filter(Boolean).join(' ').trim();
      const remRe = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo)|(?:file|tệp|ảnh|hình|video|attachment|photo).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
      const sendRe = /(?:nhấn|bấm)\s+(?:phím\s+)?enter\s+để\s+gửi|press\s+enter\s+to\s+send|gửi\s+tin\s+nhắn|send(?:\s+a)?\s+message|^(?:gửi|send)$/i;
      return {
        blobImgs: [...document.querySelectorAll('img[src^="blob:"]')].filter(near).length,
        videos: [...document.querySelectorAll('video')].filter(near).length,
        remChips: [...document.querySelectorAll('button, [role="button"]')].filter((el) => near(el) && remRe.test(getLbl(el))).length,
        sendBtns: [...document.querySelectorAll('button, [role="button"]')].filter((el) => near(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && sendRe.test(getLbl(el)) && !/thích|like|sticker|emoji|thumbs/i.test(getLbl(el))).length,
        progress: [...document.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].filter(near).length
      };
    }
  }).then((r) => r?.[0]?.result || { blobImgs: 0, videos: 0, remChips: 0, sendBtns: 0, progress: 0 }).catch(() => ({ blobImgs: 0, videos: 0, remChips: 0, sendBtns: 0, progress: 0 }));

  const baseline = await probeComposerSignals();
  const hasMounted = (cur) => (
    cur.blobImgs > baseline.blobImgs
    || cur.videos > baseline.videos
    || cur.remChips > baseline.remChips
    || cur.sendBtns > baseline.sendBtns
    || cur.progress > baseline.progress
  );

  const fileSpecs = preparedFiles.map(({ key, name, mimeType }) => ({ key, name, mimeType }));

  try {
    // 1. Dispatch synthetic ClipboardEvent('paste') directly onto active Messenger composer
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (specs) => {
        const visible = (el) => {
          const r = el?.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((el) => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''))
          .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
        if (!composer) return { ok: false, reason: 'no_composer' };
        composer.focus();
        const dt = new DataTransfer();
        for (const spec of specs) {
          const b64Parts = window.__crmStagedB64Map?.[spec.key] || [];
          const byteParts = b64Parts.map((b64) => {
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
            return arr;
          });
          const file = new File(byteParts, spec.name, { type: spec.mimeType, lastModified: Date.now() });
          dt.items.add(file);
        }
        const pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: dt
        });
        composer.dispatchEvent(pasteEvt);
        return { ok: true };
      },
      args: [fileSpecs]
    });

    const pasteDeadline = Date.now() + 3200;
    while (Date.now() < pasteDeadline) {
      await delay(200);
      const cur = await probeComposerSignals();
      if (hasMounted(cur)) {
        return { ok: true, method: 'clipboard_paste', signals: cur };
      }
    }

    // Before trying DragEvent('drop'), ensure paste did not mount an attachment
    // asynchronously and clear any partial tray items so we never stack 2 copies.
    const postPasteCheck = await probeComposerSignals();
    if (
      hasMounted(postPasteCheck)
      || postPasteCheck.blobImgs > 0
      || postPasteCheck.videos > 0
      || postPasteCheck.remChips > 0
      || postPasteCheck.progress > 0
    ) {
      return { ok: true, method: 'clipboard_paste_late', signals: postPasteCheck };
    }
    await clearComposerStagedAttachmentsOnly(tabId);

    // 2. Fallback: Dispatch DragEvent('drop') onto Messenger composer & main container
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (specs) => {
        const visible = (el) => {
          const r = el?.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((el) => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''))
          .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
        const dropTarget = composer?.closest('div[role="main"]') || composer;
        if (!dropTarget) return { ok: false };
        const dt = new DataTransfer();
        for (const spec of specs) {
          const b64Parts = window.__crmStagedB64Map?.[spec.key] || [];
          const byteParts = b64Parts.map((b64) => {
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
            return arr;
          });
          dt.items.add(new File(byteParts, spec.name, { type: spec.mimeType, lastModified: Date.now() }));
        }
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const evt = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt });
          (composer || dropTarget).dispatchEvent(evt);
        }
        return { ok: true };
      },
      args: [fileSpecs]
    });

    const dropDeadline = Date.now() + 2000;
    while (Date.now() < dropDeadline) {
      await delay(200);
      const cur = await probeComposerSignals();
      if (hasMounted(cur)) {
        return { ok: true, method: 'drag_drop', signals: cur };
      }
    }
    return { ok: false, reason: 'paste_and_drop_unverified' };
  } finally {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => { delete window.__crmStagedB64Map; }
    }).catch(() => null);
  }
}

async function clearComposerStagedAttachmentsOnly(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const visible = (el) => {
          const r = el?.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((el) => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''))
          .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
        const cr = composer?.getBoundingClientRect?.() || { top: window.innerHeight * 0.65, bottom: window.innerHeight, left: 260 };
        const mainEl = composer?.closest?.('[role="main"]') || document.querySelector('div[role="main"]');
        const mr = mainEl?.getBoundingClientRect?.() || null;
        const near = (el) => {
          if (!visible(el)) return false;
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const minX = mr && mr.width > 0 ? mr.left - 40 : (cr.left || 200) - 160;
          const maxX = mr && mr.width > 0 ? mr.right + 40 : window.innerWidth;
          return r.bottom >= cr.top - 650 && r.top <= (cr.bottom || window.innerHeight) + 140 && cx >= minX && cx <= maxX;
        };
        const getLbl = (el) => [
          el?.getAttribute?.('aria-label') || '',
          el?.getAttribute?.('title') || '',
          el?.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
          el?.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
          el?.querySelector?.('title')?.textContent || ''
        ].map((s) => String(s || '').trim()).filter(Boolean).join(' ').trim();
        const remRe = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo|media)|(?:file|tệp|ảnh|hình|video|attachment|photo|media).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
        const raw = [...document.querySelectorAll('button, [role="button"]')].filter((el) => near(el) && remRe.test(getLbl(el)));
        const distinct = raw.filter((el) => !raw.some((other) => other !== el && other.contains(el)));
        distinct.forEach((btn) => btn.click());
        document.querySelectorAll('input[type="file"]').forEach((inp) => {
          if (!inp.closest('[role="complementary"], nav, header')) {
            try { inp.value = ''; } catch (_) {}
          }
        });
        return { cleared: distinct.length };
      }
    });
    const cleared = res?.[0]?.result?.cleared || 0;
    if (cleared > 0) await delay(280);
    return { cleared };
  } catch (_) {
    return { cleared: 0 };
  }
}

async function dedupeExcessStagedAttachments(tabId, expectedCount = 1) {
  const targetCount = Math.max(1, Number(expectedCount) || 1);
  await delay(180);
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: (wantCount) => {
        const visible = (el) => {
          const r = el?.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
          .filter((el) => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''))
          .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
        if (!composer) return { distinctCount: 0, removedCount: 0 };
        const cr = composer.getBoundingClientRect();
        const mainEl = composer.closest('[role="main"]') || document.querySelector('div[role="main"]');
        const mr = mainEl?.getBoundingClientRect?.() || null;
        const near = (el) => {
          if (!visible(el)) return false;
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const minX = mr && mr.width > 0 ? mr.left - 40 : cr.left - 160;
          const maxX = mr && mr.width > 0 ? mr.right + 40 : window.innerWidth;
          return r.bottom >= cr.top - 650 && r.top <= cr.bottom + 140 && cx >= minX && cx <= maxX;
        };
        const getLbl = (el) => [
          el?.getAttribute?.('aria-label') || '',
          el?.getAttribute?.('title') || '',
          el?.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
          el?.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
          el?.querySelector?.('title')?.textContent || ''
        ].map((s) => String(s || '').trim()).filter(Boolean).join(' ').trim();
        const remRe = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo|media)|(?:file|tệp|ảnh|hình|video|attachment|photo|media).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
        const raw = [...document.querySelectorAll('button, [role="button"]')].filter((el) => near(el) && remRe.test(getLbl(el)));
        const nonNested = raw
          .filter((el) => !raw.some((other) => other !== el && other.contains(el)))
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { el, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          })
          .sort((a, b) => a.cx - b.cx || a.cy - b.cy);

        const distinct = [];
        for (const cand of nonNested) {
          const overlaps = distinct.some((kept) => Math.hypot(cand.cx - kept.cx, cand.cy - kept.cy) <= 18);
          if (!overlaps) distinct.push(cand);
        }

        if (distinct.length <= wantCount) {
          return { distinctCount: distinct.length, removedCount: 0 };
        }
        const excess = distinct.slice(wantCount);
        excess.forEach((item) => item.el.click());
        return { distinctCount: distinct.length, removedCount: excess.length };
      },
      args: [targetCount]
    });
    const out = res?.[0]?.result || { distinctCount: 0, removedCount: 0 };
    if (out.removedCount > 0) {
      sendToBackend('COMPOSER_DEBUG', {
        stage: 'deduped_excess_staged_attachments',
        expected: targetCount,
        found: out.distinctCount,
        removed: out.removedCount
      });
      await delay(280);
    }
    return out;
  } catch (_) {
    return { distinctCount: 0, removedCount: 0 };
  }
}

async function stagePersonalMessengerAttachment(tabId, attachmentOrManifest) {
  if (!attachmentOrManifest) return;
  assertValidAttachmentOrManifest(attachmentOrManifest);

  const items = Array.isArray(attachmentOrManifest) ? attachmentOrManifest : [attachmentOrManifest];
  const preferredKind = items.some((item) => item?.media_type === 'video' || String(item?.mime_type || '').startsWith('video/'))
    ? 'video'
    : items.some((item) => item?.media_type === 'image' || String(item?.mime_type || '').startsWith('image/'))
      ? 'image'
      : 'file';
  try {
    // Ensure composer attachment tray starts completely clean before staging
    await clearComposerStagedAttachmentsOnly(tabId);

    // Fast Path #1: Zero-click synthetic Clipboard paste / Drag-drop directly onto composer.
    // Works for images, videos, and files even when Messenger's toolbar is collapsed behind '+'
    // or running inside an off-screen background window.
    try {
      const pasted = await stageAttachmentViaClipboardOrDrop(tabId, attachmentOrManifest);
      if (pasted?.ok) {
        sendToBackend('COMPOSER_DEBUG', { stage: 'personal_attachment_staged', method: pasted.method, kind: preferredKind });
        return;
      }
      sendToBackend('COMPOSER_DEBUG', { stage: 'personal_attachment_paste_fallback', reason: pasted?.reason || 'unknown', kind: preferredKind });
    } catch (pasteErr) {
      sendToBackend('COMPOSER_DEBUG', { stage: 'personal_attachment_paste_error', error: pasteErr?.message || String(pasteErr), kind: preferredKind });
    }

    // Clean any partially-staged paste/drop draft before moving to CDP file input fallback
    await clearComposerStagedAttachmentsOnly(tabId);

    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expandMessengerMoreActionsIfNeeded(tabId, preferredKind);
      const point = await findAttachButtonCenter(tabId, 4500, preferredKind);
      try {
        await stageAttachmentViaFileChooser(tabId, point, attachmentOrManifest, {
          preferDirectInput: true
        });
        sendToBackend('COMPOSER_DEBUG', { stage: 'personal_attachment_staged', method: 'cdp_file_input', attempt, kind: preferredKind });
        return;
      } catch (error) {
        lastError = error;
        sendToBackend('COMPOSER_DEBUG', { stage: 'personal_attachment_attempt_failed', attempt, kind: preferredKind, error: error?.message || String(error) });
        if (attempt >= 2) break;
        console.warn(`[FB Engine] Attachment staging attempt ${attempt} failed (${error?.code || error?.message}); resetting composer draft and retrying once`);
        dirtyAttachmentDraftTabs.add(tabId);
        await isolateFailedMediaDraftBeforeSend(tabId).catch(() => null);
        await delay(500);
      }
    }
    throw lastError;
  } catch (error) {
    const wrapped = new Error(error?.message || 'Messenger không nhận attachment');
    wrapped.code = 'ATTACHMENT_STAGE_FAILED';
    throw wrapped;
  }
}

// Focus the composer, type the caption (if any), then submit. Proven pattern
// (already used by handleSendMessage's plain-text composer fallback below):
// a native DOM click on the real send control first - Facebook's actual
// aria-label is "Nhấn Enter để gửi", not "Gửi"/"Send" - falling back to CDP
// Enter only if that click can't be found/doesn't clear the composer. An
// earlier attempt here used a CDP-simulated pixel-coordinate click on the
// wrong label and was never actually confirmed working live; the "success"
// seen during that test turned out to be the operator manually clicking
// Send out of impatience, not the code.
// ── Mention thật (tag xanh Messenger) ──────────────────────────────────────
// Gõ "@Tên" vào composer bằng CDP → dropdown gốc "Gợi ý lượt nhắc" của FB hiện
// ra → click đúng li (id chứa userId) để FB tự thay text bằng chip mention.
// Không tìm thấy dropdown/li thì giữ "@Tên" như text thường (fallback an toàn).
const MENTION_EVERYONE_ID = '2211776809571916';
const MENTION_DROPDOWN_TIMEOUT_MS = 3000;
const EXT_BUILD = 'app22';

// Tách content thành segments text/mention theo các "@Tên" đã chọn trong CRM.
// mentions: [{ name, user_id }] — chỉ occurrence CÓ TRONG content mới được đổi.
function splitContentByMentions(content, mentions) {
  const text = String(content || '');
  const list = (Array.isArray(mentions) ? mentions : [])
    .map((m) => ({ name: String(m?.name || '').trim(), userId: String(m?.user_id || m?.userId || '').trim() }))
    .filter((m) => m.name);
  if (!list.length || !text.includes('@')) return [{ type: 'text', text }];
  const candidates = [];
  for (const m of list) {
    const needle = '@' + m.name;
    let from = 0;
    for (;;) {
      const idx = text.indexOf(needle, from);
      if (idx < 0) break;
      const after = text[idx + needle.length];
      if (after === undefined || /\s/.test(after)) candidates.push({ idx, len: needle.length, ...m });
      from = idx + 1;
    }
  }
  if (!candidates.length) return [{ type: 'text', text }];
  // Trùng chỗ nhau thì giữ mention dài hơn (tên bao gồm tên ngắn).
  candidates.sort((a, b) => (a.idx - b.idx) || (b.len - a.len));
  const picked = [];
  for (const c of candidates) {
    const last = picked[picked.length - 1];
    if (last && c.idx < last.idx + last.len) continue;
    picked.push(c);
  }
  const segments = [];
  let cursor = 0;
  for (const c of picked) {
    if (c.idx > cursor) segments.push({ type: 'text', text: text.slice(cursor, c.idx) });
    segments.push({ type: 'mention', name: c.name, userId: c.userId });
    cursor = c.idx + c.len;
  }
  if (cursor < text.length) segments.push({ type: 'text', text: text.slice(cursor) });
  return segments;
}

// Gõ "@Tên" xong: chờ dropdown mention gốc của FB mở (mục khớp đầu tiên đã
// được highlight sẵn) rồi bấm Enter thường — FB tự biến thành chip mention.
// KHÔNG bấm Enter khi dropdown chưa mở (sẽ gửi sớm làm vỡ tin thành nhiều bubble).
async function dispatchMentionSelect(tabId) {
  const deadline = Date.now() + MENTION_DROPDOWN_TIMEOUT_MS;
  let dropdownSeen = false;
  while (Date.now() < deadline) {
    const probe = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const labelled = document.querySelector('div[aria-label="Gợi ý lượt nhắc"]');
        const listbox = labelled || [...document.querySelectorAll('[role="listbox"]')].find((lb) => {
          const label = String(lb.getAttribute('aria-label') || '').toLowerCase();
          return label.includes('nhắc') || label.includes('mention');
        }) || null;
        return Boolean(listbox);
      }
    }).then((r) => r?.[0]?.result === true).catch(() => false);
    if (probe) { dropdownSeen = true; break; }
    await delay(150);
  }
  if (!dropdownSeen) return false;
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
    for (const type of ['keyDown', 'keyUp']) {
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
      });
    }
    return true;
  } catch (error) {
    console.error('[dispatchMentionSelect] Error:', error.message);
    return false;
  } finally {
    try { await chrome.debugger.detach(target); } catch (e) {}
  }
}

async function pickMentionOption(tabId, userId, name) {
  const deadline = Date.now() + MENTION_DROPDOWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const rows = await chrome.scripting.executeScript({
      target: { tabId },
      func: (everyoneId, wantUserId, wantName) => {
        const listbox = (function () {
          const labelled = document.querySelector('div[aria-label="Gợi ý lượt nhắc"]');
          if (labelled) return labelled;
          return [...document.querySelectorAll('[role="listbox"]')].find((lb) => {
            const label = String(lb.getAttribute('aria-label') || '').toLowerCase();
            return label.includes('nhắc') || label.includes('mention');
          }) || null;
        })();
        if (!listbox) return { found: false, clicked: false };
        const options = [...listbox.querySelectorAll('li[role="option"]')];
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const target = options.find((li) => {
          const id = String(li.getAttribute('id') || '');
          if (wantUserId && id.split(' ')[0] === String(wantUserId)) return true;
          if (everyoneId && id === everyoneId) return true;
          return false;
        }) || options.find((li) => {
          const first = norm((li.querySelector('span')?.textContent || ''));
          const idBase = String(li.getAttribute('id') || '').split(' ')[0];
          return wantName && norm(wantName) === first && idBase !== '0';
        });
        if (!target) return { found: true, clicked: false };
        for (const type of ['mousedown', 'mouseup', 'click']) {
          target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
        return { found: true, clicked: true, id: target.getAttribute('id') };
      },
      args: [MENTION_EVERYONE_ID, userId, name]
    }).then((r) => r?.[0]?.result || null).catch(() => null);
    if (rows?.clicked) return true;
    if (rows?.found && rows?.clicked === false) {
      // dropdown mở nhưng chưa có đúng li — chờ FB filter rồi thử lại
    }
    await delay(220);
  }
  return false;
}

// ===== Quét TOÀN BỘ thành viên nhóm từ panel "Thành viên trong đoạn chat" =====
// Dropdown @ gốc của FB chỉ trả về vài gợi ý; panel member mới có đủ list.
// Kết quả đẩy về server (SYNC_GROUP_MEMBERS_RESULT) -> group_members -> CRM.
const GROUP_MEMBER_SCAN_INTERVAL_MS = 10 * 60 * 1000;
const groupMemberScanState = {
  pendingThreadIds: new Set(),
  lastScanAt: new Map(),
  scanBusy: false,
  queued: null
};

function findGroupMemberScanTab(expectedThreadId = null) {
  return chrome.tabs.query({ url: ['*://*.messenger.com/*', '*://*.facebook.com/*'] })
    .then((tabs) => {
      const want = expectedThreadId ? '/t/' + encodeURIComponent(String(expectedThreadId)) : '';
      if (want) {
        const exact = tabs.find((t) => String(t.url || '').includes(want));
        if (exact) return exact;
      }
      const isMsgTab = (t) => /\/messages(?:\/|$|\?)|messenger\.com/i.test(String(t.url || ''));
      return tabs.find((t) => isMsgTab(t) && t.active && t.highlighted)
        || tabs.find((t) => isMsgTab(t))
        || tabs.find((t) => t.active && t.highlighted)
        || tabs[0]
        || null;
    })
    .catch(() => null);
}

// Tab đang mở thread khác: điều hướng tới đúng thread CRM vừa vào (giữ nguyên
// origin facebook/messenger của tab) và chờ URL khớp. Panel member của FB chỉ
// render khi tab hiển thị, nên phải active tab + focus window; window bị
// minimize thì focus không đủ — phải bật lại state normal trước.
async function navigateScanTabToThread(tab, threadId, destPath = null) {
  try {
    let origin = 'https://www.facebook.com';
    try { origin = new URL(tab.url || '').origin || origin; } catch (_) {}
    const dest = origin + (destPath || '/messages/t/' + encodeURIComponent(threadId) + '/');
    await chrome.tabs.update(tab.id, { url: dest, active: true });
    
    const marker = '/t/' + encodeURIComponent(threadId);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await delay(500);
      const fresh = await chrome.tabs.get(tab.id).catch(() => null);
      if (fresh?.url && String(fresh.url).includes(marker)) return true;
    }
  } catch (_) {}
  return false;
}

async function scanGroupMembersInTab(tabId, expectedThreadId) {
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (wantThreadId) => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      const routeMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
        location.href.match(/\/t\/([^\/?#]+)/);
      const threadId = routeMatch ? decodeURIComponent(routeMatch[1]) : null;
      if (wantThreadId && String(threadId || '') !== String(wantThreadId)) {
        return { ok: false, reason: 'thread_mismatch', thread_id: threadId, members: [] };
      }
      const MEMBER_HEADER_RE = /thành viên trong đoạn chat|thành viên nhóm|người trong đoạn chat|chat members|group members/i;
      const ROLE_LABELS = new Set([
        'do bạn thêm', 'người tạo nhóm', 'quản trị viên', 'quản trị viên nhóm', 'bạn',
        'admin', 'group creator', 'creator', 'added by you', 'you added', 'invited', 'admin khác'
      ]);
      const SKIP_NAME_RE = /^(thêm người|thêm|xem thêm|see more|see all|add people|add\b|mời thành viên)/i;
      const nameFromAria = (label) => {
        const text = norm(label);
        const m = text.match(/^(?:Nhắn tin cho|Message|Cài đặt thành viên cho|Chat settings for)\s+(.+)$/i);
        return m ? norm(m[1]) : '';
      };
      const members = new Map();
      let headerEl = null;
      let regionEl = null;

      const findHeader = () => {
        const buttons = [...document.querySelectorAll('[role="button"], button, div[tabindex="0"]')];
        const byAria = buttons.find((el) => MEMBER_HEADER_RE.test(String(el.getAttribute('aria-label') || '')));
        if (byAria) return byAria;
        return buttons.find((el) => {
          const text = norm(el.textContent || '');
          return text.length > 0 && text.length <= 80 && MEMBER_HEADER_RE.test(text);
        }) || null;
      };
      const expandHeader = () => {
        const header = findHeader();
        if (!header) return false;
        if (header.getAttribute('aria-expanded') === 'false') {
          for (const type of ['mousedown', 'mouseup', 'click']) {
            header.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
          }
          return true;
        }
        return false;
      };
      const findRegion = () => {
        const header = findHeader();
        if (!header) return null;
        const controls = header.getAttribute('aria-controls');
        if (controls) {
          const byId = document.getElementById(controls);
          if (byId) return byId;
        }
        let node = header;
        for (let up = 0; up < 6 && node; up++) {
          node = node.parentElement;
          const region = node?.querySelector?.('[role="region"]');
          if (region) return region;
        }
        node = header;
        for (let up = 0; up < 5 && node; up++) {
          node = node.parentElement;
          if (node && node.querySelector('[role="listitem"], [role="row"]')) return node;
        }
        return null;
      };
      const collectRows = () => {
        const scope = regionEl || document;
        const rows = [...scope.querySelectorAll('div[role="listitem"], [role="listitem"], [role="row"]')];
        for (const row of rows) {
          const labels = [];
          const svgLabel = row.querySelector('svg[aria-label]')?.getAttribute('aria-label') || '';
          if (svgLabel) labels.push(norm(svgLabel));
          for (const btn of row.querySelectorAll('[role="button"], button')) {
            const fromAria = nameFromAria(btn.getAttribute('aria-label') || '');
            if (fromAria) labels.push(fromAria);
          }
          let name = '';
          for (const cand of labels) {
            const lower = cand.toLowerCase();
            if (!cand || ROLE_LABELS.has(lower) || SKIP_NAME_RE.test(cand)) continue;
            name = cand;
            break;
          }
          if (!name) {
            for (const span of row.querySelectorAll('span')) {
              const s = norm(span.textContent);
              const lower = s.toLowerCase();
              if (!s || s.length > 80 || ROLE_LABELS.has(lower) || SKIP_NAME_RE.test(s)) continue;
              name = s;
              break;
            }
          }
          if (!name) continue;
          const key = name.toLowerCase();
          if (members.has(key)) continue;
          let avatar = null;
          const img = row.querySelector('svg image, img');
          if (img) avatar = img.getAttribute('xlink:href') || img.getAttribute('href') || img.getAttribute('src') || null;
          members.set(key, { name, avatar });
        }
        return rows.length;
      };
      const findScroller = () => {
        let node = regionEl;
        while (node && node !== document.body) {
          if (node.scrollHeight > node.clientHeight + 8) return node;
          node = node.parentElement;
        }
        return null;
      };

      let openedDrawerToggle = null;
      const clickDrawerToggle = (btn) => {
        if (!btn || !btn.isConnected) return;
        for (const type of ['mousedown', 'mouseup', 'click']) {
          btn.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
      };

      try {
        headerEl = findHeader();
        if (!headerEl) {
          // Nếu trang đã mở sẵn link Trang cá nhân 1-1 ("Trang cá nhân" / "Profile") thì đây là chat 1-1, không mở drawer vô ích
          const directOneToOne = [...document.querySelectorAll('a[href], [role="button"], button')].some((el) => {
            const lbl = String(el.getAttribute('aria-label') || el.textContent || '').trim().toLowerCase();
            return /^(?:trang cá nhân|xem trang cá nhân|profile|view profile)$/i.test(lbl);
          });
          if (directOneToOne) {
            return { ok: true, thread_id: threadId, members: [], is_one_to_one: true, reason: 'one_to_one_chat' };
          }
          // Panel chi tiết đang đóng — bấm nút mở (label chứa Chi tiết/Details/Thông tin)
          const toggle = [...document.querySelectorAll('[role="button"], button')]
            .find((el) => {
              const label = String(el.getAttribute('aria-label') || '').toLowerCase();
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0
                && (label.includes('chi tiết') || label.includes('details') || label.includes('thông tin'));
            });
          if (toggle) {
            openedDrawerToggle = toggle;
            clickDrawerToggle(toggle);
            await sleep(900);
          }
        }
        if (expandHeader()) await sleep(700);
        regionEl = findRegion();
        if (!regionEl) {
          const hasOneToOneDrawer = [...document.querySelectorAll('a[href], [role="button"], button, span')].some((el) => {
            const lbl = String(el.getAttribute('aria-label') || el.textContent || '').trim().toLowerCase();
            return /^(?:trang cá nhân|xem trang cá nhân|profile|view profile|tạo nhóm|create group)$/i.test(lbl);
          });
          return { ok: true, thread_id: threadId, members: [], is_one_to_one: hasOneToOneDrawer, reason: 'member_section_not_found' };
        }
        collectRows();
        let stableRounds = 0;
        for (let round = 0; round < 40; round++) {
          const beforeCount = members.size;
          const scroller = findScroller();
          if (!scroller) break;
          const beforeTop = scroller.scrollTop;
          scroller.scrollBy(0, Math.max(200, scroller.clientHeight * 0.8));
          await sleep(320);
          collectRows();
          if (members.size === beforeCount && scroller.scrollTop === beforeTop) {
            stableRounds += 1;
            if (stableRounds >= 2) break;
          } else {
            stableRounds = 0;
          }
        }
        return { ok: true, thread_id: threadId, members: [...members.values()] };
      } finally {
        if (openedDrawerToggle && openedDrawerToggle.isConnected) {
          clickDrawerToggle(openedDrawerToggle);
        }
      }
    },
    args: [expectedThreadId || null]
  }).then((r) => r?.[0]?.result || null).catch(() => null);
  return result;
}

async function runGroupMemberScan(expectedThreadId, source = 'auto', threadUrl = null) {
  if (!expectedThreadId || !user_id) return;
  // Tuyệt đối không mở drawer hay reload tab khi operator đang gửi tin / upload ảnh-video!
  const isSendBusyNow = () => isPersonalSyncBusy() || personalSendChains.size > 0 || personalSendPendingCount.size > 0 || personalOutboundSendActiveCount > 0 || Date.now() < personalOutboundSendLockUntil || dirtyAttachmentDraftTabs.size > 0;
  if (isSendBusyNow()) {
    if (source === 'request') {
      groupMemberScanState.queued = { threadId: String(expectedThreadId), threadUrl: String(threadUrl || '') };
      setTimeout(() => {
        if (!groupMemberScanState.scanBusy && groupMemberScanState.queued) {
          const q = groupMemberScanState.queued;
          groupMemberScanState.queued = null;
          runGroupMemberScan(q.threadId, 'request', q.threadUrl).catch(() => {});
        }
      }, 5000);
    }
    return;
  }
  if (groupMemberScanState.scanBusy) {
    // Đang quét thread khác: giữ lại request MỚI NHẤT chạy tiếp khi xong,
    // thay vì rơi im (user bấm nhanh qua nhiều hội thoại thì request giữa bị mất).
    if (source === 'request') {
      groupMemberScanState.queued = { threadId: String(expectedThreadId), threadUrl: String(threadUrl || '') };
      sendToBackend('CONTENT_DEBUG', { kind: 'group_members', stage: 'scan_queued', source, thread: String(expectedThreadId).slice(0, 30) });
    }
    return;
  }
  const tab = await findGroupMemberScanTab(expectedThreadId);
  if (!tab?.id) {
    sendToBackend('CONTENT_DEBUG', { kind: 'group_members', stage: 'scan_skip', source, thread: String(expectedThreadId).slice(0, 30), reason: 'no_tab' });
    return;
  }
  groupMemberScanState.scanBusy = true;
  try {
    // Thread E2EE sống ở /messages/e2ee/t/<id> — navigate theo đúng pathname
    // đã lưu (scanner ghi URL thật của row sidebar); dựng cứng /messages/t/
    // làm Messenger mở nhầm trang và panel member không bao giờ render.
    let destPath = '/messages/t/' + encodeURIComponent(expectedThreadId) + '/';
    if (threadUrl) {
      try {
        const u = new URL(threadUrl);
        if (u.pathname.startsWith('/messages/') && u.pathname.includes('/t/')) destPath = u.pathname;
      } catch (_) {}
    }
    let result = await scanGroupMembersInTab(tab.id, String(expectedThreadId));
    // CRM vừa vào hội thoại mà tab Messenger đang mở thread khác → điều hướng
    // tab tới đúng thread rồi quét lại, để list member luôn sẵn sàng khi @.
    if (!result?.ok && result?.reason === 'thread_mismatch' && source === 'request' && !isPersonalSyncBusy() && personalSendChains.size === 0) {
      const navigated = await navigateScanTabToThread(tab, String(expectedThreadId), destPath);
      sendToBackend('CONTENT_DEBUG', { kind: 'group_members', stage: 'navigate', source, thread: String(expectedThreadId).slice(0, 30), navigated, e2ee: destPath.includes('/e2ee/') });
      if (navigated) result = await scanGroupMembersInTab(tab.id, String(expectedThreadId));
    }
    // Trang Messenger vừa tải xong cần vài giây render panel member — quét thấy
    // 0 member thì chờ rồi thử lại (KHÔNG áp dụng cho hội thoại 1-1 đã xác nhận!).
    for (let attempt = 1; attempt <= 2 && source === 'request' && result?.ok && !result?.is_one_to_one && !(result?.members || []).length && !isPersonalSyncBusy() && personalSendChains.size === 0; attempt += 1) {
      await delay(2000);
      result = await scanGroupMembersInTab(tab.id, String(expectedThreadId));
      sendToBackend('CONTENT_DEBUG', { kind: 'group_members', stage: 'scan_retry', source, attempt, thread: String(expectedThreadId).slice(0, 30), members: (result?.members || []).length, reason: result?.reason || null });
    }
    const freshTabAfterScan = await chrome.tabs.get(tab.id).catch(() => tab);
    const tabAlreadyOnE2eeOrThread = String(freshTabAfterScan?.url || '').includes('/e2ee/t/' + encodeURIComponent(expectedThreadId));
    // Chỉ thử nhánh e2ee khi tab CHƯA ở /e2ee/, không phải hội thoại 1-1, và không bận gửi tin!
    if (source === 'request' && result?.ok && !result?.is_one_to_one && !(result?.members || []).length && !destPath.includes('/e2ee/') && !tabAlreadyOnE2eeOrThread && !threadUrl && !isPersonalSyncBusy() && personalSendChains.size === 0) {
      const nav2 = await navigateScanTabToThread(tab, String(expectedThreadId), '/messages/e2ee/t/' + encodeURIComponent(expectedThreadId) + '/');
      sendToBackend('CONTENT_DEBUG', { kind: 'group_members', stage: 'navigate_e2ee_fallback', source, thread: String(expectedThreadId).slice(0, 30), navigated: nav2 });
      if (nav2) {
        result = await scanGroupMembersInTab(tab.id, String(expectedThreadId));
      }
    }
    sendToBackend('CONTENT_DEBUG', {
      kind: 'group_members', stage: 'scan_result', source,
      thread: String(result?.thread_id || expectedThreadId || '').slice(0, 30),
      ok: !!result?.ok,
      members: Array.isArray(result?.members) ? result.members.length : 0,
      error: result?.error || result?.reason || null
    });
    if (!result?.ok) return;
    if (result.thread_id) groupMemberScanState.lastScanAt.set(String(result.thread_id), Date.now());
    groupMemberScanState.pendingThreadIds.delete(String(expectedThreadId));
    sendToBackend('SYNC_GROUP_MEMBERS_RESULT', {
      account_id: user_id,
      thread_id: String(result.thread_id || expectedThreadId),
      source,
      members: result.members || []
    });
  } finally {
    groupMemberScanState.scanBusy = false;
    if (groupMemberScanState.queued) {
      const queuedReq = groupMemberScanState.queued;
      groupMemberScanState.queued = null;
      setTimeout(() => { runGroupMemberScan(queuedReq.threadId, 'request', queuedReq.threadUrl).catch(() => {}); }, 400);
    }
  }
}

async function handleSyncGroupMembers(data = {}) {
  const threadId = String(data?.thread_id || '');
  if (!threadId) return;
  groupMemberScanState.pendingThreadIds.add(threadId);
  await runGroupMemberScan(threadId, 'request', String(data?.thread_url || ''));
}

async function handlePersonalProfileScrape(data = {}) {
  const threadId = String(data?.thread_id || '').trim();
  if (!threadId) return;
  const threadUrl = String(data?.thread_url || '').trim() || null;
  let tab = await findGroupMemberScanTab();
  if (!tab || !tab.id) {
    const targetUrl = threadUrl && threadUrl.startsWith('http')
      ? threadUrl
      : `https://www.facebook.com/messages/t/${encodeURIComponent(threadId)}`;
    tab = await new Promise((resolve) => chrome.tabs.create({ url: targetUrl, active: true }, resolve));
    if (tab?.id) {
      await Promise.race([waitForTabComplete(tab.id, 10000), delay(3000)]);
    }
  } else {
    const currentUrl = String(tab.url || '');
    const expectedBare = String(extractBareThreadId(threadId) || threadId);
    if (!currentUrl.includes(expectedBare)) {
      await navigateScanTabToThread(tab, expectedBare, threadUrl);
    }
  }
  if (!tab?.id) return;
  await delay(800);
  const res = await chrome.tabs.sendMessage(tab.id, {
    type: 'SCRAPE_PERSONAL_PROFILE_URL',
    data: { thread_id: threadId, self_uid: user_id || data?.account_id || null }
  }).catch(() => null);
  if (res?.ok && res.profile_url) {
    sendToBackend('THREAD_METADATA_UPDATED', {
      account_id: user_id || data?.account_id || null,
      thread_id: threadId,
      profile_url: res.profile_url,
      source_type: 'personal_messenger'
    });
  }
}

function handleChatThreadChangedForMembers(threadId) {
  const tid = String(threadId || '');
  if (!tid || !user_id) return;
  const last = groupMemberScanState.lastScanAt.get(tid) || 0;
  const forced = groupMemberScanState.pendingThreadIds.has(tid);
  if (!forced && Date.now() - last < GROUP_MEMBER_SCAN_INTERVAL_MS) return;
  runGroupMemberScan(tid, forced ? 'request' : 'thread_change').catch(() => {});
}

async function typeAndSubmitComposer(tabId, content, mentions = null, recheckRecipient = null) {
  const composerPrepResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      // Spec 040 T020: "last textbox in DOM order" was proven correct on a
      // bare composer, but with a file/manifest attachment staged, Business
      // Suite's generic-file preview chip adds its own [role="textbox"]-like
      // element (it shows/edits the filename) - "last" then no longer
      // reliably lands on the actual message composer. Confirmed live
      // 2026-08-17: a manual send through the real composer worked
      // perfectly, but the automated flow consistently typed/sent through
      // something else, dropping the staged files with zero error. Prefer a
      // true contenteditable node (Facebook's real composer) over a plain
      // role=textbox, and among those pick the largest by rendered area -
      // the real message input is reliably bigger than an inline filename
      // field or similar incidental control.
      const isEditable = (el) => {
        return el.isContentEditable ||
          el.getAttribute('contenteditable') === 'true' ||
          el.getAttribute('contenteditable') === '' ||
          el.getAttribute('contenteditable') === 'plaintext-only' ||
          el.getAttribute('role') === 'textbox';
      };
      const rawCandidates = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"], [contenteditable="plaintext-only"], [contenteditable=""]')];
      const candidates = rawCandidates.filter((el) => {
        const rect = el.getBoundingClientRect();
        const label = (el.getAttribute('aria-label') || '').toLowerCase();
        const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
        if (rect.width <= 0 || rect.height <= 0) return false;
        if (label.includes('search') || label.includes('tìm kiếm') || placeholder.includes('search') || placeholder.includes('tìm kiếm')) return false;
        if (rect.left < 250) return false;
        return isEditable(el);
      });
      if (!candidates.length) return { success: false, error: 'Không tìm thấy ô soạn tin nhắn' };
      const scored = candidates.map((el) => {
        const rect = el.getBoundingClientRect();
        return { el, area: rect.width * rect.height, isContentEditable: Boolean(el.isContentEditable || el.getAttribute('contenteditable') === 'true') };
      });
      const contentEditableOnly = scored.filter((c) => c.isContentEditable);
      const pool = contentEditableOnly.length ? contentEditableOnly : scored;
      pool.sort((a, b) => b.area - a.area);
      const box = pool[0].el;
      box.focus();
      return { success: true, candidateCount: candidates.length, chosenArea: pool[0].area };
    }
  });

  if (!composerPrepResult?.[0]?.result?.success) {
    throw new Error(composerPrepResult?.[0]?.result?.error || 'Lỗi chuẩn bị ô soạn tin nhắn');
  }
  // Diagnostic only (spec 040 T020) - relayed to the backend since the
  // service worker's own console isn't reachable during live debugging;
  // cheap enough to always send, not gated behind the file-transport path.
  sendToBackend('COMPOSER_DEBUG', { stage: 'prep', ...composerPrepResult[0].result });

  if (content) {
    const segments = mentions?.length ? splitContentByMentions(content, mentions) : [{ type: 'text', text: content }];
    sendToBackend('CONTENT_DEBUG', {
      kind: 'mention', stage: 'segments',
      mentionCount: mentions?.length || 0,
      segments: segments.map((s) => (s.type === 'mention'
        ? { type: 'mention', name: s.name }
        : { type: 'text', text: String(s.text || '').slice(0, 60) }))
    });
    for (const seg of segments) {
      if (seg.type === 'mention') {
        const insMention = await dispatchTrustedText(tabId, '@' + seg.name);
        if (!insMention.success) {
          throw new Error('CDP Insert Text failed: ' + insMention.error);
        }
        // Dùng keyboard thay vì click để chọn đúng mention trong dropdown
        // Gõ @Tên → enter → FB tự transform thành chip xanh
        const picked = await dispatchMentionSelect(tabId);
        sendToBackend('CONTENT_DEBUG', { kind: 'mention', stage: 'mention_pick', name: seg.name, method: 'keyboard', picked });
        // Không pick được thì "@Tên" đã gõ ở trên thành text thường — đúng fallback.
        continue;
      }
      if (!seg.text) continue;
      const insertResult = await dispatchTrustedText(tabId, seg.text);
      if (!insertResult.success) {
        throw new Error('CDP Insert Text failed: ' + insertResult.error);
      }
    }
  }

  await delay(100);

  await recheckRecipient?.();
  const clickResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      const SEND_ARIA_RE = /(?:nhấn|bấm)\s+(?:phím\s+)?enter\s+để\s+gửi|press\s+enter\s+to\s+send|gửi\s+tin\s+nhắn|send(?:\s+a)?\s+message|^(?:gửi|send)$/i;
      const getControlLabel = (el) => {
        if (!el) return '';
        return [
          el.getAttribute?.('aria-label') || '',
          el.getAttribute?.('title') || '',
          el.querySelector?.('svg[aria-label]')?.getAttribute('aria-label') || '',
          el.querySelector?.('[aria-label]')?.getAttribute('aria-label') || '',
          el.querySelector?.('title')?.textContent || ''
        ].map((s) => String(s || '').trim()).filter(Boolean).join(' ').trim();
      };
      const isNotLikeButton = (el) => {
        if (!el) return false;
        const combined = getControlLabel(el).toLowerCase();
        if (/thích|like|cảm xúc|sticker|emoji|thả tim|biểu tượng|nhãn dán|icon|thumbs/i.test(combined)) return false;
        return true;
      };
      const isTextSendButton = (el) => {
        if (!el.matches?.('button, [role="button"]')) return false;
        if (!isNotLikeButton(el)) return false;
        const text = (el.textContent || '').trim();
        return /^(Gửi|Send)$/i.test(text);
      };
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      };
      const isReadySendButton = (el) => el && visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && isNotLikeButton(el);
      const findInScope = (scope) => {
        const labelledCandidates = [...(scope.querySelectorAll?.('button, [role="button"]') || [])];
        const labelled = labelledCandidates.find((el) => {
          if (!isReadySendButton(el)) return false;
          const lbl = getControlLabel(el);
          return Boolean(lbl) && SEND_ARIA_RE.test(lbl);
        });
        if (labelled) return labelled;
        return labelledCandidates
          .find((el) => isTextSendButton(el) && isReadySendButton(el)) || null;
      };
      const findSendButton = () => {
        let scope = document.activeElement;
        for (let i = 0; scope && i < 10; i += 1) {
          const found = findInScope(scope);
          if (found) return found;
          scope = scope.parentElement;
        }
        const main = document.querySelector('div[role="main"]');
        if (main) {
          const mainFound = findInScope(main);
          if (mainFound) return mainFound;
        }
        return findInScope(document);
      };
      let sendButton = findSendButton();
      for (let i = 0; !sendButton && i < 12; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        sendButton = findSendButton();
      }
      if (!sendButton) return { success: false, error: 'Không tìm thấy nút Gửi' };
      const composerBefore = document.activeElement;
      const textBefore = (composerBefore?.innerText || composerBefore?.textContent || '').trim();
      const sendRect = sendButton.getBoundingClientRect();
      const hasValidRect = sendRect.width > 0 && sendRect.height > 0;
      const buttonCenter = hasValidRect
        ? { x: sendRect.left + sendRect.width / 2, y: sendRect.top + sendRect.height / 2 }
        : null;
      const btnLabel = getControlLabel(sendButton) || sendButton.getAttribute('aria-label');
      if (!textBefore) {
        return { success: false, error: 'Attachment-only message requires trusted CDP click', button_center: buttonCenter, aria_label: btnLabel };
      }
      sendButton.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const textAfter = (composerBefore?.innerText || composerBefore?.textContent || '').trim();
      if (textBefore && textAfter === textBefore) {
        return { success: false, error: 'Bấm nút Gửi không xóa được nội dung composer (có thể click không phải trusted event)', aria_label: btnLabel, button_center: buttonCenter };
      }
      return { success: true, aria_label: btnLabel };
    }
  });

  sendToBackend('COMPOSER_DEBUG', { stage: 'send_click', ...(clickResult?.[0]?.result || { success: false, error: 'no_result' }) });

  if (!clickResult?.[0]?.result?.success) {
    const clickDetails = clickResult?.[0]?.result || {};
    console.log('[FB Engine] DOM send did not dispatch; trying trusted CDP send:', clickDetails.error);
    let cdpResult = null;
    const hasValidCenter = clickDetails.button_center &&
      clickDetails.button_center.x > 0 &&
      clickDetails.button_center.y > 0;
    if (hasValidCenter) {
      await recheckRecipient?.();
      cdpResult = await dispatchTrustedPointerClick(tabId, clickDetails.button_center);
      sendToBackend('COMPOSER_DEBUG', { stage: 'trusted_send_click', ...cdpResult, button_center: clickDetails.button_center });
      await delay(450);
      const stillStagedAfterClick = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const r = el?.getBoundingClientRect?.();
            return Boolean(r && r.width > 0 && r.height > 0);
          };
          const composer = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')]
            .filter((el) => visible(el) && !/search|tìm kiếm/i.test(el.getAttribute('aria-label') || ''))
            .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height))[0] || null;
          if (!composer) return false;
          const cr = composer.getBoundingClientRect();
          const mainEl = composer.closest('[role="main"]') || document.querySelector('div[role="main"]');
          const mr = mainEl?.getBoundingClientRect?.() || null;
          const near = (el) => {
            if (!visible(el)) return false;
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const minX = mr && mr.width > 0 ? mr.left - 40 : cr.left - 160;
            const maxX = mr && mr.width > 0 ? mr.right + 40 : window.innerWidth;
            return r.bottom >= cr.top - 650 && r.top <= cr.bottom + 140 && cx >= minX && cx <= maxX;
          };
          const remRe = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo)|(?:file|tệp|ảnh|hình|video|attachment|photo).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;
          const hasRemoveBtn = [...document.querySelectorAll('button, [role="button"]')].some((el) => {
            if (!near(el)) return false;
            const lbl = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.querySelector('svg[aria-label]')?.getAttribute('aria-label') || ''}`;
            return remRe.test(lbl);
          });
          return hasRemoveBtn;
        }
      }).then((rows) => Boolean(rows?.[0]?.result)).catch(() => false);
      if (stillStagedAfterClick) {
        const focusResult = await refocusComposer(tabId);
        if (focusResult?.success) {
          await recheckRecipient?.();
          cdpResult = await dispatchTrustedEnter(tabId);
          sendToBackend('COMPOSER_DEBUG', { stage: 'trusted_send_enter_after_click_noop', ...cdpResult });
        }
      } else {
        sendToBackend('COMPOSER_DEBUG', { stage: 'trusted_send_single_dispatch', ...cdpResult });
      }
    } else {
      const focusResult = await refocusComposer(tabId);
      if (!focusResult?.success) {
        const focusError = new Error(focusResult?.error || 'Không thể focus đúng ô soạn tin trước khi gửi');
        focusError.code = 'COMPOSER_FOCUS_FAILED';
        throw focusError;
      }
      await recheckRecipient?.();
      cdpResult = await dispatchTrustedEnter(tabId);
      sendToBackend('COMPOSER_DEBUG', { stage: 'trusted_send_enter', ...cdpResult });
    }
    if (!cdpResult?.success) {
      const sendError = new Error('Trusted composer send failed: ' + (cdpResult?.error || 'unknown error'));
      sendError.code = cdpResult?.error_code || 'TRUSTED_COMPOSER_SEND_FAILED';
      throw sendError;
    }
    await delay(300);
  }
}

// Sau khi bấm Gửi, đọc DOM xác nhận bong bóng tin (nội dung khớp) đã xuất
// hiện. Nhận diện thông báo khách chặn Page. Quá hạn → chụp snapshot DOM gửi
// về server để chẩn đoán rồi ném FAILED_SEND_UNCONFIRMED.
async function confirmPageDomSend(tabId, content) {
  const needle = String(content || '').replace(/\s+/g, ' ').trim();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const probe = await chrome.scripting.executeScript({
      target: { tabId },
      func: (needle) => {
        const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
        // UI Business Suite mới KHÔNG có div[role="main"] (chỉ Messenger cũ có)
        // -> fallback quét toàn trang, nhưng chỉ đếm text nằm trong cột chat
        // giữa: loại ô soạn, sidebar/nav, thread list (left < 450) và panel
        // thông tin khách bên phải (left > innerWidth - 400). Không lọc vậy
        // thì tin ngắn kiểu "ok" sẽ khớp nhầm chữ "Faceb**ok**" ở khắp nơi.
        const main = document.querySelector('div[role="main"]');
        const useDocument = !main;
        const scope = main || document;
        const isInChatColumn = (el) => {
          if (useDocument && el.closest('[role="navigation"], [role="complementary"], aside')) return false;
          if (!useDocument) return true;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          if (rect.left < 450) return false;
          if (rect.left > window.innerWidth - 400) return false;
          return true;
        };
        let found = false;
        let blocked = false;
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const el = node.parentElement;
          if (!el) continue;
          // Bỏ qua ô soạn thảo — text còn nằm trong composer nghĩa là chưa bay
          if (el.closest('[contenteditable="true"], [role="textbox"]')) continue;
          if (!isInChatColumn(el)) continue;
          const text = clean(node.textContent);
          if (!text) continue;
          if (needle && text.includes(needle)) found = true;
          if (/không còn nhận tin nhắn|no longer receive messages|isn'?t available|unavailable to message/i.test(text)) blocked = true;
        }
        return { found, blocked, scope: useDocument ? 'document_chat_column' : 'main' };
      },
      args: [needle]
    }).then((rows) => rows?.[0]?.result || { found: false, blocked: false }).catch(() => ({ found: false, blocked: false }));

    if (probe.blocked) {
      const err = new Error('Khách đã chặn Page — Business Suite không cho gửi tin.');
      err.code = 'CUSTOMER_BLOCKED';
      throw err;
    }
    if (probe.found) return { confirmed: true, scope: probe.scope };
    await delay(500);
  }
  let snapshot = null;
  try {
    snapshot = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // Chụp ĐÚNG vùng mà bước xác nhận quét (fallback cột chat khi UI mới)
        const main = document.querySelector('div[role="main"]');
        const useDocument = !main;
        const scope = main || document;
        const parts = [];
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const el = node.parentElement;
          if (!el) continue;
          if (el.closest('[contenteditable="true"], [role="textbox"]')) continue;
          if (useDocument) {
            if (el.closest('[role="navigation"], [role="complementary"], aside')) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.left < 450) continue;
            if (rect.left > window.innerWidth - 400) continue;
          }
          const text = String(node.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) parts.push(text);
        }
        return { url: location.href, scope: useDocument ? 'document_chat_column' : 'main', text: parts.join(' | ').slice(0, 500) };
      }
    }).then((rows) => rows?.[0]?.result || null).catch(() => null);
  } catch (_) {}
  sendToBackend('COMPOSER_DEBUG', { stage: 'page_dom_unconfirmed', ...(snapshot || {}) });
  const err = new Error('Đã bấm Gửi nhưng không thấy bong bóng tin xuất hiện trong khung chat.');
  err.code = 'FAILED_SEND_UNCONFIRMED';
  throw err;
}

function logBsDom(stage, message, details = null) {
  const payload = { stage, message, details };
  console.log(`[BS_DOM_DEBUG][${stage}] ${message}`, details ? JSON.stringify(details) : '');
  try {
    sendToBackend('BS_DOM_DEBUG', payload);
  } catch (_) {}
}

// 2026-10-16 (phương án C): xác minh ô soạn THẬT nằm trong khung hội thoại
// trước khi gõ. pollForComposer cũ chỉ đếm số phần tử contenteditable/textbox
// nên từng báo true oan khi FB chưa mount hội thoại (ô tìm kiếm cũng được đếm),
// dẫn tới gõ vào chỗ sai rồi FAILED_SEND_UNCONFIRMED.
async function findRealBusinessSuiteComposer(tabId, contactName = null) {
  const rows = await chrome.scripting.executeScript({
    target: { tabId },
    func: (name) => {
      // 2026-10-16: Quét text trên toàn trang để bắt lỗi React Error Boundary (màn hình Kính thiên văn)
      const fullBodyText = (document.body.innerText || '').slice(0, 10000);
      // 2026-10-18: BỎ cụm "không thể xem thông tin" khỏi regex - cụm này nằm
      // trong Thẻ liên hệ rỗng ("Trang của bạn không thể xem thông tin trên
      // trang cá nhân của người này nữa") là trạng thái BÌNH THƯỜNG, khiến
      // composer_ready bị chặn oan dù thread đã mở đúng.
      const fbErrorState = /đã xảy ra lỗi|something went wrong|vui lòng thử lại sau/i.test(fullBodyText);

      const isEditable = (el) => {
        return el.isContentEditable ||
          el.getAttribute('contenteditable') === 'true' ||
          el.getAttribute('contenteditable') === '' ||
          el.getAttribute('contenteditable') === 'plaintext-only' ||
          el.getAttribute('role') === 'textbox';
      };

      // Loại trừ menu trái và search sidebar (rect.left < 250) để bắt trúng khung chat giữa
      const candidates = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"], [contenteditable="plaintext-only"], [contenteditable=""]')]
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          const label = (el.getAttribute('aria-label') || '').toLowerCase();
          const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
          if (rect.width <= 0 || rect.height <= 0) return false;
          if (label.includes('search') || label.includes('tìm kiếm') || placeholder.includes('search') || placeholder.includes('tìm kiếm')) return false;
          if (rect.left < 250) return false;
          return isEditable(el);
        });

      const looksComposerLabel = (el) => {
        const label = (el.getAttribute('aria-label') || '').toLowerCase();
        const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
        const combined = `${label} ${placeholder}`;
        return /viết|write|trả lời|reply|message|nhập|tin nhắn|gửi tin|send a message|\baa\b/i.test(combined);
      };

      // Ô soạn thật: contenteditable ở cột giữa có nhãn soạn thảo
      let real = candidates.find((el) => looksComposerLabel(el)) || null;

      // Dự phòng 1: contenteditable ở cột giữa, cùng vùng có nút gửi "Nhấn Enter để gửi" hoặc "Gửi"
      let fallback = null;
      if (!real) {
        fallback = candidates.find((el) => {
          const scope = el.closest('div[role="group"], form') || el.parentElement || document.body;
          return Boolean(scope.querySelector('button[aria-label*="gửi" i], [role="button"][aria-label*="gửi" i], button[aria-label*="send" i], [role="button"][aria-label*="send" i]'));
        }) || null;
      }

      // Dự phòng 2: contenteditable bất kỳ ở cột giữa nằm ở nửa dưới màn hình
      if (!real && !fallback) {
        fallback = candidates.find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.top > window.innerHeight * 0.35;
        }) || null;
      }

      // 2026-10-18: Tên khách ở header khung chat = bằng chứng hội thoại ĐÃ
      // render. Khi click nhầm link nav, URL có thread id nhưng header trống —
      // ô soạn "tìm thấy" chỉ là DIV rác, gõ vào không ra bong bóng.
      // 19/10: UI mới không dùng h1/h2 cho tên — thêm [role="heading"] và
      // fallback nút lá text == tên khách ở cột giữa (left >= 350 loại row
      // sidebar bên trái; thẻ liên hệ bên phải hiện tên cũng là bằng chứng
      // thread đã mở vì khi chưa mở nó chỉ hiện "Không có Thể liên hệ").
      const normText = (s) => String(s || '').toLowerCase().trim();
      const cleanName = name ? normText(name) : '';
      const headingCandidates = [];
      const headerEls = Array.from(document.querySelectorAll('header h1, header h2, h1, h2, span[aria-level="1"], span[aria-level="2"], [data-surface*="contact_name"], [role="heading"]'));
      for (const el of headerEls) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        headingCandidates.push({
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50),
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          tag: el.tagName
        });
        if (headingCandidates.length >= 8) break;
      }
      const headingEl = headerEls.find((el) => el.getBoundingClientRect().left >= 200) || headerEls[0];
      let headingName = (headingEl?.textContent || '').replace(/\s+/g, ' ').trim() || null;

      if (!headingName && cleanName) {
        const leaves = Array.from(document.querySelectorAll('div, span, h1, h2, h3, h4, a, strong, b'));
        const nameLeaf = leaves.find((el) => {
          if (el.children.length !== 0) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          if (rect.left < 350) return false;
          const t = normText(el.textContent);
          if (t !== cleanName) return false;
          if (el.closest('[role="complementary"], aside')) return false;
          headingCandidates.push({
            text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50),
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            tag: el.tagName,
            via: 'leaf'
          });
          return true;
        });
        if (nameLeaf) headingName = (nameLeaf.textContent || '').replace(/\s+/g, ' ').trim();
      }

      return {
        ok: Boolean(real || fallback),
        fb_error_state: fbErrorState,
        candidate_count: candidates.length,
        labels: candidates.map((el) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName).slice(0, 80)),
        main_text_snippet: fullBodyText.slice(0, 300),
        heading_name: headingName,
        heading_candidates: headingCandidates
      };
    },
    args: [contactName]
  }).catch(() => null);
  return rows?.[0]?.result || { ok: false, fb_error_state: false, candidate_count: 0, labels: [], main_text_snippet: '', heading_name: null, heading_candidates: [] };
}

// 2026-10-18: FB Business Suite KHÔNG render khung chat khi load thẳng URL có
// selected_item_id (màn hình Kính thiên văn "Đã xảy ra lỗi") và BỎ QUA click giả
// dispatchEvent. Thread chỉ mở khi nhận CLICK THẬT (CDP Input.dispatchMouseEvent).
// probeBizSidebarRow: tìm row sidebar mục tiêu (theo ID rồi tới tên), trả tọa độ
// tâm cho dispatchTrustedPointerClick; không tự click.
async function probeBizSidebarRow(tabId, ids, contactName) {
  const rows = await chrome.scripting.executeScript({
    target: { tabId },
    func: (targetIds, name) => {
      const normalize = (s) => (s || '').toLowerCase().trim();
      const cleanName = name ? normalize(name) : '';
      const ids = Array.isArray(targetIds) ? targetIds : [targetIds];

      // 1. Thread đã mở sẵn: header khớp tên khách (2026-10-18: thêm
      // [role="heading"] + fallback leaf-node cho UI mới, giống vòng poll)
      const headerElems = Array.from(document.querySelectorAll('header h1, header h2, h1, h2, span[aria-level="1"], span[aria-level="2"], [data-surface*="contact_name"], [role="heading"]'));
      const heading = headerElems.find((el) => el.getBoundingClientRect().left >= 200) || headerElems[0];
      let headingName = (heading?.textContent || '').replace(/\s+/g, ' ').trim();
      if (!headingName && cleanName) {
        const leaves = Array.from(document.querySelectorAll('div, span, h1, h2, h3, h4, a, strong, b'));
        const nameLeaf = leaves.find((el) => {
          if (el.children.length !== 0) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          if (rect.left < 350) return false;
          if (normalize(el.textContent) !== cleanName) return false;
          if (el.closest('[role="complementary"], aside')) return false;
          return true;
        });
        if (nameLeaf) headingName = (nameLeaf.textContent || '').replace(/\s+/g, ' ').trim();
      }
      // 2026-10-23: header CÓ THỂ hiện đúng tên khách trên cả màn lỗi ống kính
      // "Something went wrong" — đã lừa luồng cào profile kết luận "chat mở sẵn"
      // rồi bỏ click (reproduce thread 29588818700719007). Nhận diện màn lỗi:
      // leaf trùng khít câu lỗi; không dính lỗi mới được tính already_open.
      const fb_error_state = Array.from(document.querySelectorAll('span, div, h1, h2, h3, h4, p')).some((el) => {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/\.+$/, '');
        if (t !== 'something went wrong' && t !== 'đã xảy ra lỗi') return false;
        return el.children.length === 0 || el.querySelectorAll('*').length <= 2;
      });
      if (cleanName && headingName && normalize(headingName).includes(cleanName)) {
        return { found: false, alreadyOpen: true, headingName, fb_error_state };
      }

      // 2. Màn hình Landing "Hộp thư - Trả lời tin nhắn..." -> lấy tọa độ tab Messenger để thoát
      const fullText = (document.body.innerText || '').slice(0, 5000);
      const isLanding = /trả lời tin nhắn, thiết lập tin trả lời tự động|hộp thư\s+trả lời tin nhắn/i.test(fullText);
      let mTab = null;
      if (isLanding) {
        const messengerTabs = Array.from(document.querySelectorAll('a, button, [role="tab"], [role="button"], div[tabindex]'));
        mTab = messengerTabs.find((el) => {
          const t = normalize(el.textContent);
          const aria = normalize(el.getAttribute('aria-label'));
          const rect = el.getBoundingClientRect();
          return (t.startsWith('messenger') || aria.startsWith('messenger')) && rect.left < 300 && rect.width > 0;
        }) || null;
      }

      // 3. TÌM THEO TÊN KHÁCH TRƯỚC — món nghề của ensureTabOnThread cũ (đang
      // chạy ổn cho luồng page): khoanh vùng sidebar, tìm nút lá (không có
      // con) có text == tên khách rồi closest lên row clickable. Lý do đưa lên
      // trước: FB chèn selected_item_id của thread đang chọn vào cả href của
      // tab lọc trên đầu trang ("Tất cả tin nhắn" x=156 y=96) nên tìm theo
      // link ID dễ click nhầm tab nav thay vì row hội thoại.
      const NAV_LABEL_LIST = ['tất cả tin nhắn', 'tin trả lời quảng cáo', 'bình luận trên facebook', 'bình luận trên instagram', 'tạo quảng cáo nhắn tin', 'quy trình tự động hóa', 'khách hàng tiềm năng', 'cài đặt tin nhắn', 'chưa đọc', 'ưu tiên', 'messenger', 'instagram', 'whatsapp', 'tìm kiếm', 'hộp thư', 'tin nhắn', 'mới'];
      const stripSpaces = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
      // Bóc từng nhãn nav khỏi chuỗi: bóc hết mà rỗng -> nav. Ăn cả chuỗi nối
      // liền "tất cả tin nhắntất cả tin nhắntất cả tin" mà regex khớp chính
      // xác trước đây trượt.
      const isNavLabel = (el) => {
        const t = normalize((el.textContent || '').replace(/\s+/g, ' '));
        if (cleanName && t.includes(cleanName)) return false;
        let stripped = stripSpaces(t);
        for (const lbl of NAV_LABEL_LIST) stripped = stripped.split(stripSpaces(lbl)).join('');
        return stripped === '';
      };
      const inThreadColumn = (el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= 90 && rect.left <= 450 && rect.top >= 110;
      };

      const nameCandidates = [];
      let link = null;
      let nameNode = null;
      if (cleanName) {
        const sidebar = document.querySelector('[role="navigation"]') ||
          document.querySelector('[data-surface*="thread_list"]') ||
          document.querySelector('div[role="grid"]') ||
          document.body;
        const nodes = Array.from(sidebar.querySelectorAll('span, div'));
        for (const el of nodes) {
          if (el.children.length !== 0) continue;
          const t = normalize(el.textContent);
          if (!t.includes(cleanName)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          nameCandidates.push({
            text: t.slice(0, 40),
            exact: t === cleanName,
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            left: Math.round(rect.left),
            top: Math.round(rect.top)
          });
          if (nameCandidates.length >= 8) break;
        }
        // Nhiều row trùng tên (twin "Lê Văn Khang", 2026-10-23): ưu tiên node có
        // row tổ tiên mang selected_item_id đúng đích, tránh click nhầm twin.
        const exactNodes = nodes.filter((el) => {
          if (el.children.length !== 0) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && normalize(el.textContent) === cleanName;
        });
        const matchesTargetId = (el) => {
          const holder = el.closest('a[href], [role="row"], [role="listitem"], div[tabindex]');
          const href = holder?.getAttribute?.('href') || '';
          return ids.some((id) => id && href.includes(`selected_item_id=${id}`));
        };
        const exactNode = exactNodes.find(matchesTargetId) || exactNodes[0] || null;
        if (exactNode) {
          nameNode = exactNode;
          link = exactNode.closest('a[href]') || exactNode.closest('[role="row"]') || exactNode.closest('[role="listitem"]') || exactNode.closest('div[tabindex]') || exactNode;
        }
      }

      // 4. Fallback: link theo ID — chỉ nhận link trong cột thread list
      // (top >= 110 loại thanh tab trên đầu trang) và không phải nhãn nav.
      // Bỏ hẳn fallback lỏng không kiểm tra vị trí: không tìm thấy -> NO_ROW
      // thay vì click bừa vào tab nav.
      const allLinks = Array.from(document.querySelectorAll('a[href*="selected_item_id="], a[href*="thread_id="]'));
      const idMatchedLinks = allLinks.filter((a) => {
        const href = a.getAttribute('href') || a.href || '';
        return ids.some((id) => id && href.includes(`selected_item_id=${id}`));
      });
      const linkCandidates = idMatchedLinks.slice(0, 8).map((a) => {
        const r = a.getBoundingClientRect();
        const t = normalize((a.textContent || '').replace(/\s+/g, ' ')).slice(0, 40);
        return { text: t, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), left: Math.round(r.left), top: Math.round(r.top), isNav: isNavLabel(a) };
      });
      if (!link && idMatchedLinks.length) {
        if (cleanName) {
          link = idMatchedLinks.find((a) => normalize(a.textContent).includes(cleanName) && inThreadColumn(a)) || null;
        }
        if (!link) link = idMatchedLinks.find((a) => !isNavLabel(a) && inThreadColumn(a)) || null;
      }

      if (!link) {
        return {
          found: false,
          availableLinksCount: allLinks.length,
          idMatchedLinksCount: idMatchedLinks.length,
          linkCandidates,
          nameCandidates,
          reason: idMatchedLinks.length ? 'ONLY_NAV_OR_OUTSIDE_LINKS' : (nameCandidates.length ? 'NAME_FOUND_BUT_NO_CLICKABLE' : null),
          fb_error_state,
          isLanding,
          mTab: null,
          alreadyOpen: false
        };
      }

      const target = link.querySelector('div[role="row"], div[role="button"], [role="gridcell"], div') || link;
      try { target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
      let rect = target.getBoundingClientRect();
      // Tìm thấy theo tên: nút tên là chỗ chắc chắn nằm trong row hội thoại —
      // dùng tọa độ của nó thay vì div con đầu tiên của row (có thể là avatar).
      if (nameNode) {
        const nameRect = nameNode.getBoundingClientRect();
        if (nameRect.width > 0 && nameRect.height > 0) rect = nameRect;
      }
      if (rect.width <= 0 || rect.height <= 0) return { found: false, reason: 'ZERO_RECT', fb_error_state, isLanding, mTab: null, alreadyOpen: false };

      const mTabRect = mTab ? mTab.getBoundingClientRect() : null;
      return {
        found: true,
        alreadyOpen: false,
        fb_error_state,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        href: link.href || null,
        text: (link.textContent || '').slice(0, 50),
        isLanding,
        linkCandidates,
        nameCandidates,
        mTabX: mTabRect && mTabRect.width > 0 ? Math.round(mTabRect.left + mTabRect.width / 2) : null,
        mTabY: mTabRect && mTabRect.height > 0 ? Math.round(mTabRect.top + mTabRect.height / 2) : null
      };
    },
    args: [ids, contactName]
  }).catch(() => null);
  return rows?.[0]?.result || null;
}

// Dự phòng khi CDP attach thất bại (debugger đang bị giữ bởi DevTools khác):
// click giả theo hành vi cũ. FB thường bỏ qua click giả, chỉ dùng làm phao.
async function syntheticClickBizSidebarRow(tabId, ids, contactName) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (targetIds, name) => {
      const normalize = (s) => (s || '').toLowerCase().trim();
      const cleanName = name ? normalize(name) : '';
      const ids = Array.isArray(targetIds) ? targetIds : [targetIds];
      const NAV_LABEL_LIST = ['tất cả tin nhắn', 'tin trả lời quảng cáo', 'bình luận trên facebook', 'bình luận trên instagram', 'tạo quảng cáo nhắn tin', 'quy trình tự động hóa', 'khách hàng tiềm năng', 'cài đặt tin nhắn', 'chưa đọc', 'ưu tiên', 'messenger', 'instagram', 'whatsapp', 'tìm kiếm', 'hộp thư', 'tin nhắn', 'mới'];
      const stripSpaces = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
      const isNavLabel = (el) => {
        const t = normalize((el.textContent || '').replace(/\s+/g, ' '));
        if (cleanName && t.includes(cleanName)) return false;
        let stripped = stripSpaces(t);
        for (const lbl of NAV_LABEL_LIST) stripped = stripped.split(stripSpaces(lbl)).join('');
        return stripped === '';
      };
      const inThreadColumn = (el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= 90 && rect.left <= 450 && rect.top >= 110;
      };
      let link = null;
      // Tìm theo tên khách TRƯỚC (nút lá text == tên trong vùng sidebar)
      if (cleanName) {
        const sidebar = document.querySelector('[role="navigation"]') ||
          document.querySelector('[data-surface*="thread_list"]') ||
          document.querySelector('div[role="grid"]') ||
          document.body;
        const nodes = Array.from(sidebar.querySelectorAll('span, div'));
        const exactNode = nodes.find((el) => {
          if (el.children.length !== 0) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && normalize(el.textContent) === cleanName;
        });
        if (exactNode) {
          link = exactNode.closest('a[href]') || exactNode.closest('[role="row"]') || exactNode.closest('[role="listitem"]') || exactNode.closest('div[tabindex]') || exactNode;
        }
      }
      // Fallback: link theo ID trong cột thread list (top >= 110 loại thanh tab)
      const allLinks = Array.from(document.querySelectorAll('a[href*="selected_item_id="], a[href*="thread_id="]'));
      const idMatchedLinks = allLinks.filter((a) => {
        const href = a.getAttribute('href') || a.href || '';
        return ids.some((id) => id && href.includes(`selected_item_id=${id}`));
      });
      if (!link && idMatchedLinks.length) {
        if (cleanName) link = idMatchedLinks.find((a) => normalize(a.textContent).includes(cleanName) && inThreadColumn(a)) || null;
        if (!link) link = idMatchedLinks.find((a) => !isNavLabel(a) && inThreadColumn(a)) || null;
      }
      if (!link) return { clicked: false };
      const target = link.querySelector('div[role="row"], div[role="button"], [role="gridcell"], div') || link;
      const rect = target.getBoundingClientRect();
      const mouseOpts = {
        bubbles: true,
        cancelable: true,
        view: window,
        buttons: 1,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      };
      try { target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
      ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup', 'click'].forEach((type) => {
        if (type === 'focus') { target.focus?.(); return; }
        const Evt = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        target.dispatchEvent(new Evt(type, mouseOpts));
      });
      if (typeof target.click === 'function') target.click();
      if (target !== link) {
        link.dispatchEvent(new MouseEvent('click', mouseOpts));
        if (typeof link.click === 'function') link.click();
      }
      return { clicked: true };
    },
    args: [ids, contactName]
  }).catch(() => null);
}

// Mở thread Business Suite bằng CDP click thật vào row sidebar:
// 1) thoát Landing (nếu có) bằng CDP click tab Messenger, 2) CDP click row mục
// tiêu. opened=true = đã thực hiện click (FB render xong hay chưa do vòng poll
// composer xác nhận). CDP lỗi -> fallback click giả.
async function clickBizSidebarRowViaCdp(tabId, ids, contactName) {
  let probe = await probeBizSidebarRow(tabId, ids, contactName);
  if (!probe) {
    logBsDom('CDP_PROBE_FAIL', 'probeBizSidebarRow trả về null (executeScript lỗi)', { tabId, ids, contactName });
    return { opened: false, via: null, probe };
  }
  if (probe.alreadyOpen && !probe.fb_error_state) return { opened: true, via: 'already_open', probe };
  if (probe.isLanding && Number.isFinite(probe.mTabX) && Number.isFinite(probe.mTabY)) {
    const landingClick = await dispatchTrustedPointerClick(tabId, { x: probe.mTabX, y: probe.mTabY });
    logBsDom('LANDING_EXIT', 'CDP click thoát Landing (tab Messenger)', {
      mTabX: probe.mTabX,
      mTabY: probe.mTabY,
      success: landingClick.success,
      error: landingClick.error || null,
      error_code: landingClick.error_code || null
    });
    await delay(900);
    const beforeLandingProbe = probe;
    probe = (await probeBizSidebarRow(tabId, ids, contactName)) || probe;
    logBsDom('LANDING_EXIT_REPROBE', 'Trạng thái sau khi click thoát Landing', {
      wasLanding: Boolean(beforeLandingProbe.isLanding),
      stillLanding: Boolean(probe.isLanding),
      found: probe.found,
      alreadyOpen: probe.alreadyOpen,
      x: probe.x,
      y: probe.y
    });
  }
  if (!probe.found || !Number.isFinite(probe.x) || !Number.isFinite(probe.y)) {
    logBsDom('CDP_PROBE_NO_ROW', 'Không có row sidebar hợp lệ để click sau probe', {
      found: probe.found,
      x: probe.x,
      y: probe.y,
      isLanding: probe.isLanding,
      availableLinksCount: probe.availableLinksCount,
      reason: probe.reason || null
    });
    return { opened: false, via: null, probe };
  }
  const trusted = await dispatchTrustedPointerClick(tabId, { x: probe.x, y: probe.y });
  logBsDom('CDP_CLICK_RESULT', 'Kết quả CDP click thật vào row sidebar', {
    x: probe.x,
    y: probe.y,
    href: probe.href || null,
    text: probe.text || null,
    success: trusted.success,
    error: trusted.error || null,
    error_code: trusted.error_code || null
  });
  if (trusted.success) return { opened: true, via: 'cdp', probe };
  logBsDom('CDP_FALLBACK_SYNTHETIC', 'CDP click thất bại, fallback click giả', {
    trustedError: trusted.error || trusted.error_code
  });
  await syntheticClickBizSidebarRow(tabId, ids, contactName);
  return { opened: true, via: 'synthetic', probe, trustedError: trusted.error || trusted.error_code };
}

// ── A2: Scrape link profile khách Page (on-demand, Hướng A 2026-10-20) ──
// Server yêu cầu khi user mở thread page chưa có link. Mượn tab Biz có sẵn,
// không có thì mở rồi ĐÓNG SAU khi xong (chính sách chốt: chỉ đóng khi có
// link / hết 2 lần thử / timeout — tab của queue gửi tin thì mượn, không đóng).
const pendingProfileScrapes = new Map(); // thread_id -> { resolve, timer }
const activeProfileScrapes = new Set(); // thread_id đang chạy — bấm liên tiếp gộp 1 phiên

// Mở đoạn chat Business Suite đúng nghệ luồng gửi tin DOM: 2026-10-18 BS
// KHÔNG render khung chat khi nạp thẳng URL có selected_item_id (màn ống kính
// "Đã xảy ra lỗi") và BỎ QUA click giả dispatchEvent — thread chỉ mở bằng
// click THẬT CDP vào row sidebar. Xác nhận mở = header khớp tên khách; không
// có tên thì coi URL ghi selected_item_id=<convId> là bằng chứng.
async function searchBizSidebarByName(tabId, contactName) {
  const query = String(contactName || '').trim();
  if (!query || query.length < 2 || query.toLowerCase() === 'khách hàng') return false;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      args: [query],
      func: (q) => {
        const candidates = Array.from(document.querySelectorAll(
          'input[type="search"], input[placeholder*="Tìm"], input[placeholder*="Search"], input[aria-label*="Tìm"], input[aria-label*="Search"]'
        ));
        const input = candidates.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 40 && r.height > 15 && r.left < 450;
        });
        if (!input) return false;
        input.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(input, q);
        else input.value = q;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
        return true;
      }
    });
    return Boolean(res?.[0]?.result);
  } catch (_) {
    return false;
  }
}

async function openBizThreadForScrape(tab, convId, pageId, contactName) {
  const ids = [String(convId)].filter(Boolean);
  const name = (contactName && String(contactName).trim()) || null;
  try { await chrome.tabs.update(tab.id, { active: true }); } catch (_) {}
  await delay(300);

  const urlMatches = async () => {
    try {
      const fresh = await chrome.tabs.get(tab.id);
      return String(fresh?.url || '').includes(`selected_item_id=${convId}`);
    } catch (_) { return false; }
  };
  const chatConfirmed = async () => {
    const probe = await probeBizSidebarRow(tab.id, ids, name).catch(() => null);
    if (probe?.fb_error_state) return false; // màn ống kính "Something went wrong"
    if (name) return Boolean(probe?.alreadyOpen);
    return urlMatches();
  };

  for (let round = 0; round < 2; round += 1) {
    if (await chatConfirmed()) return true;
    const clickRes = await clickBizSidebarRowViaCdp(tab.id, ids, name).catch(() => null);
    logBsDom('SCRAPE_OPEN_CLICK', 'Click mở hội thoại cho luồng cào profile', {
      round,
      convId,
      pageId,
      contactName: name,
      via: clickRes?.via || null,
      opened: Boolean(clickRes?.opened),
      probe_found: clickRes?.probe?.found ?? null,
      probe_reason: clickRes?.probe?.reason || null,
      probe_fb_error: clickRes?.probe?.fb_error_state ?? null
    });
    if (clickRes?.opened && clickRes.via === 'already_open') return true;
    if (clickRes?.opened) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (await chatConfirmed()) return true;
        await delay(500);
      }
    }
    if (round === 0) {
      // Nếu hội thoại cũ không nằm trong ~20 dòng đầu sidebar BS, thử gõ tên khách
      // vào ô tìm kiếm của Business Suite trước khi dùng fallback URL selected_item_id.
      if (name && name.toLowerCase() !== 'khách hàng') {
        const searched = await searchBizSidebarByName(tab.id, name);
        if (searched) {
          logBsDom('SCRAPE_SEARCH_BY_NAME', 'Đã nhập tên khách vào ô tìm kiếm Business Suite', { convId, pageId, contactName: name });
          await delay(1800);
          const searchClick = await clickBizSidebarRowViaCdp(tab.id, ids, name).catch(() => null);
          if (searchClick?.opened) {
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline) {
              if (await chatConfirmed()) return true;
              await delay(500);
            }
          }
        }
      }
      // Hội thoại cũ có thể chưa nằm trong phần sidebar đã render — nạp lại
      // mailbox kèm selected_item_id để BS chọn hội thoại trong list rồi click
      // lại (URL vẫn không tự mở khung chat, chỉ giúp row xuất hiện).
      const targetUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(pageId)}&mailbox_id=${encodeURIComponent(pageId)}&selected_item_id=${encodeURIComponent(convId)}&thread_type=FB_MESSAGE`;
      try {
        logBsDom('SCRAPE_OPEN_URL_FALLBACK', 'Row chưa thấy trong sidebar — nạp lại mailbox kèm selected_item_id rồi click lại', { convId, pageId });
        const loadPromise = waitForTabComplete(tab.id, 10000);
        await chrome.tabs.update(tab.id, { url: targetUrl });
        await Promise.race([loadPromise, delay(5000)]);
        await delay(1500);
      } catch (_) {}
    }
  }
  return await chatConfirmed();
}

async function handlePageProfileScrape(data) {
  const threadId = String(data?.thread_id || '');
  const pageId = String(data?.page_id || '');
  const convId = String(data?.conv_id || extractBareThreadId(threadId) || '');
  const accountId = data?.account_id || user_id || null;
  if (!threadId || !pageId || !convId) {
    if (threadId) sendToBackend('PAGE_PROFILE_SCRAPE_RESULT', { account_id: accountId, thread_id: threadId, page_id: pageId || null, conv_id: convId || null, profile_url: null, reason: !convId ? 'no_conv_id' : 'bad_request' });
    return;
  }
  if (activeProfileScrapes.has(threadId)) {
    console.log(`[FB Engine] 🔗 [PROFILE_SCRAPE] Gộp — thread ${threadId.substring(0, 24)} đang có phiên cào.`);
    return;
  }
  activeProfileScrapes.add(threadId);
  const startedAt = Date.now();
  const ownerKey = convId || threadId;
  let openedHere = false;
  let tab = null;
  const report = (profileUrl, reason, attempts) => sendToBackend('PAGE_PROFILE_SCRAPE_RESULT', {
    account_id: accountId, thread_id: threadId, page_id: pageId, conv_id: convId,
    profile_url: profileUrl || null, reason: reason || null, attempts: attempts || null,
    took_ms: Date.now() - startedAt
  });
  try {
    // Page đang bị user/queue khóa sang thread khác (cửa sổ 30-45s) — nhường,
    // lần mở sau user bấm lại sẽ cào tiếp.
    const lockedUntil = pageNavigationLockUntil.get(pageId) || 0;
    const lockedThread = pageNavigationLockThreadId.get(pageId);
    if (Date.now() < lockedUntil && lockedThread && lockedThread !== ownerKey) {
      console.log(`[FB Engine] [PROFILE_SCRAPE] Nhường page ${pageId} — đang khóa cho ${String(lockedThread).substring(0, 24)}`);
      report(null, 'page_busy');
      return;
    }

    tab = await getBusinessSuiteTab(pageId);
    if (!tab) {
      // Mở mailbox KHÔNG kèm selected_item_id (nạp thẳng URL thread -> màn ống
      // kính, khung chat không render) và active:true (tab nền bị Chrome bóp
      // render — cùng nghệ luồng gửi tin DOM).
      const inboxUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(pageId)}&mailbox_id=${encodeURIComponent(pageId)}&thread_type=FB_MESSAGE`;
      tab = await new Promise((resolve) => chrome.tabs.create({ url: inboxUrl, active: true }, resolve));
      openedHere = Boolean(tab?.id);
      if (tab?.id) {
        await chrome.tabs.update(tab.id, { pinned: true }).catch(() => {});
        await Promise.race([waitForTabComplete(tab.id, 12000), delay(3500)]);
      }
    }
    if (!tab?.id) {
      report(null, 'no_biz_tab');
      return;
    }

    // Khóa điều hướng page trong lúc cào để sync nền không giật tab
    pageNavigationLockThreadId.set(pageId, ownerKey);
    pageNavigationLockUntil.set(pageId, Date.now() + 45000);

    // Mở chat bằng click thật CDP như luồng gửi tin DOM — hết tin URL
    // selected_item_id (nguyên nhân "thành công ảo" -> identity_mismatch).
    const openOk = await openBizThreadForScrape(tab, convId, pageId, data.contact_name || null);
    if (!openOk) {
      report(null, 'nav_failed');
      return;
    }

    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['pageProfileUrlExtractor.js', 'pageProfileScraper.js']
      });
    } catch (injectErr) {
      console.warn('[FB Engine] [PROFILE_SCRAPE] Inject thất bại:', injectErr.message);
      report(null, 'inject_failed');
      return;
    }

    const pending = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingProfileScrapes.delete(threadId);
        resolve({ profile_url: null, reason: 'timeout', attempts: null });
      }, 45000);
      pendingProfileScrapes.set(threadId, { resolve, timer });
    });
    const ack = await chrome.tabs.sendMessage(tab.id, {
      type: 'REQUEST_PAGE_PROFILE_SCRAPE',
      data: { thread_id: threadId, page_id: pageId, conv_id: convId, contact_name: data.contact_name || null }
    }).catch(() => null);
    if (!ack || ack.ok !== true) {
      const entry = pendingProfileScrapes.get(threadId);
      if (entry) { clearTimeout(entry.timer); pendingProfileScrapes.delete(threadId); }
      report(null, (ack && ack.reason) || 'content_unavailable');
      return;
    }

    const result = await pending;
    report(result.profile_url || null, result.reason || null, result.attempts);
  } finally {
    activeProfileScrapes.delete(threadId);
    const leftover = pendingProfileScrapes.get(threadId);
    if (leftover) { clearTimeout(leftover.timer); pendingProfileScrapes.delete(threadId); }
    if (pageNavigationLockThreadId.get(pageId) === ownerKey) {
      pageNavigationLockUntil.set(pageId, 0);
      pageNavigationLockThreadId.delete(pageId);
    }
    if (openedHere && tab?.id) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      console.log(`[FB Engine] 🔗 [PROFILE_SCRAPE] Đã đóng tab Biz tự mở #${tab.id} (giải phóng RAM).`);
    }
  }
}

async function handleSendPageMessage({ thread_id, content, page_id, client_message_id, attachment = null, attachmentManifest = null, expected_contact_name = null, dispatchMode = null, thread_url = null, customer_uid = null }) {
  console.log(`[FB Engine] 📤 Bắt đầu gửi qua Business Suite: page_id=${page_id} thread=${thread_id} expected_name=${expected_contact_name || 'none'}`);

  if (page_id) {
    const pid = String(page_id);
    const tid = String(thread_id || '');
    pageNavigationLockThreadId.set(pid, tid);
    pageNavigationLockUntil.set(pid, Date.now() + 30000);
    console.log(`[FB Engine] [PAGE_NAV_LOCK] Send action locked page=${pid} to thread=${tid}`);
  }

  // Extract recipient PSID from thread_id (format is "page:pageId:recipientPsid" or "sourceId:recipientPsid" or just "recipientPsid")
  const recipientPsid = extractBareThreadId(thread_id);
  // Trích xuất ID nội bộ nếu có trong thread_url (ví dụ /inbox/1415457738309395/?section=messages)
  const internalThreadId = thread_url ? (String(thread_url).match(/\/inbox\/(\d+)/)?.[1] || String(thread_url).match(/[?&](?:selected_item_id|thread_id)=(\d+)/)?.[1] || null) : null;
  // Ưu tiên dùng ID nội bộ nếu có, fallback sang customer_uid hoặc PSID
  const primaryTargetId = internalThreadId || customer_uid || recipientPsid;
  const validTargetIds = [primaryTargetId, recipientPsid, customer_uid, internalThreadId].filter(Boolean).map(String);
  // 2026-10-18: Chế độ DOM campaign mở tab bằng inboxUrl KHÔNG có
  // selected_item_id (load thẳng URL thread khiến FB không render khung chat -
  // màn hình Kính thiên văn "Đã xảy ra lỗi"). Thread được mở bằng CDP click
  // thật vào row sidebar. Luồng cũ giữ targetUrl đầy đủ như trước.
  const inboxUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(page_id)}&mailbox_id=${encodeURIComponent(page_id)}&thread_type=FB_MESSAGE`;
  const targetUrl = `${inboxUrl}&selected_item_id=${encodeURIComponent(primaryTargetId)}`;

  logBsDom('START', 'Bắt đầu gửi tin Page qua DOM Business Suite', {
    page_id,
    thread_id,
    recipientPsid,
    internalThreadId,
    primaryTargetId,
    customer_uid,
    validTargetIds,
    expected_contact_name,
    thread_url,
    targetUrl,
    dispatchMode
  });

  const role = `page:${page_id}`;
  // Chế độ chiến dịch quá 24h: mở tab ngầm → gõ → XÁC NHẬN bong bóng tin →
  // đóng tab ngay trong finally. Các luồng cũ giữ nguyên hành vi (tái dùng tab).
  const isCampaignDom = dispatchMode === 'business_suite_single_tab';
  logBsDom('CAMPAIGN_MODE', 'Xác nhận chế độ gửi', {
    is_campaign_dom: isCampaignDom,
    dispatch_mode: dispatchMode || null,
    page_id,
    thread_id,
    client_message_id,
    primaryTargetId,
    validTargetIds,
    inboxUrl,
    targetUrl
  });
  let tab = null;
  const runSend = async () => {
  tab = await getBusinessSuiteTab(page_id);

  if (!tab) {
    logBsDom('TAB_NONE', 'Không tìm thấy tab Business Suite hiện có — sẽ tạo tab mới', { page_id });
    if (await isTabCreationOnCooldown(role)) {
      logBsDom('COOLDOWN_BLOCKED', 'Tab Business Suite đang trong cooldown', { page_id });
      throw new Error(`Tab Business Suite cho page_id=${page_id} đang trong cooldown (vừa bị lật identity), bỏ qua lần gửi này.`);
    }
    logBsDom('CREATE_TAB', 'Không tìm thấy tab Business Suite, tiến hành tạo tab mới', { targetUrl, tabCreateUrl: isCampaignDom ? inboxUrl : targetUrl });
    tab = await tabCreationCoordinator.run(
      role,
      () => getBusinessSuiteTab(page_id),
      async () => {
        logBsDom('TAB_CREATE_URL', 'URL dùng để mở tab mới', { url: isCampaignDom ? inboxUrl : targetUrl, isCampaignDom });
        const created = await new Promise(resolve => {
          chrome.tabs.query({ url: ['*://www.facebook.com/messages/*', '*://web.facebook.com/messages/*'] }, (msgTabs) => {
            const personalWindowId = msgTabs && msgTabs.length ? msgTabs[0].windowId : undefined;
            // Cho active: true để tránh Chrome background throttling làm chậm SPA render
            chrome.tabs.create({ url: isCampaignDom ? inboxUrl : targetUrl, active: true, pinned: true, windowId: personalWindowId }, (createdTab) => {
              resolve(createdTab);
            });
          });
        });
        if (created?.id) {
          await registerTab(role, created.id);
          await Promise.race([waitForTabComplete(created.id, 10000), delay(4000)]);
          const settled = await chrome.tabs.get(created.id).catch(() => null);
          logBsDom('TAB_CREATED', 'Tab Business Suite đã nạp xong ban đầu', {
            id: created.id,
            url: settled?.url,
            status: settled?.status,
            title: settled?.title
          });
          if (settled && /\/login(?:\.php)?(?:[/?#]|$)/i.test(String(settled.url || ''))) {
            logBsDom('LOGIN_REQUIRED', 'Chrome admin chưa đăng nhập Business Suite', { url: settled.url });
            const loginErr = new Error('Chrome admin chưa đăng nhập Business Suite (tab hiện trang đăng nhập).');
            loginErr.code = 'FAILED_BS_NOT_LOGGED_IN';
            throw loginErr;
          }
          if (!settled || !isBusinessSuiteUrl(settled.url) || !String(settled.url || '').includes(`asset_id=${page_id}`)) {
            logBsDom('TAB_UNSTABLE', 'Tab không ổn định vào đúng page sau khi mở', { url: settled?.url });
            await unregisterTab(role);
            await startTabCreationCooldown(role);
            throw new Error(`Tab Business Suite cho page_id=${page_id} không ổn định vào đúng trang sau khi mở (identity dùng chung).`);
          }
          return settled;
        }
        return created || null;
      }
    );
  }

  if (!tab) {
    logBsDom('TAB_NOT_FOUND', 'Không tìm thấy hoặc không thể mở Tab Business Suite');
    sendToBackend('SEND_MESSAGE_RESULT', { thread_id, client_message_id, success: false, error: 'Không tìm thấy hoặc không thể mở Tab Business Suite', error_code: 'FACEBOOK_TAB_NOT_FOUND' });
    const tabErr = new Error('Không tìm thấy Tab Business Suite');
    tabErr.code = 'FACEBOOK_TAB_NOT_FOUND';
    throw tabErr;
  }

  // Đảm bảo tab được active để không bị Chrome bóp CPU render
  if (tab.id) {
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    logBsDom('TAB_ACTIVE', 'Tab Business Suite đã sẵn sàng (đã kích hoạt active)', {
      tabId: tab.id,
      url: tab.url,
      title: tab.title
    });
  }

  if (/\/login(?:\.php)?(?:[/?#]|$)/i.test(String(tab.url || ''))) {
    logBsDom('LOGIN_REQUIRED', 'Chrome admin chưa đăng nhập Business Suite', { url: tab.url });
    const loginErr = new Error('Chrome admin chưa đăng nhập Business Suite (tab hiện trang đăng nhập).');
    loginErr.code = 'FAILED_BS_NOT_LOGGED_IN';
    throw loginErr;
  }

  // Bảo vệ tab đang gửi chiến dịch khỏi runTabAudit + dọn tab lúc register.
  if (isCampaignDom && tab.id) domSendProtectedTabIds.add(tab.id);

  // Đảm bảo tab đã ở đúng hội thoại (dù tab vừa mở hay đã mở sẵn từ trước)
  logBsDom('ENSURE_THREAD_START', 'Bắt đầu kiểm tra và định tuyến hội thoại trong tab', {
    primaryTargetId,
    recipientPsid,
    internalThreadId,
    expected_contact_name,
    tabUrl: tab.url
  });
  // 2026-10-18: Chế độ DOM campaign KHÔNG điều hướng bằng URL (tự ghi
  // selected_item_id khiến FB hiện màn hình Kính thiên văn). Thread được mở
  // bằng CDP click thật vào row sidebar ở vòng lặp phía dưới.
  if (isCampaignDom) {
    logBsDom('ENSURE_THREAD_SKIP_URL', 'Chế độ DOM campaign: bỏ điều hướng URL — mở thread bằng CDP click sidebar', { targetUrl, inboxUrl });
  } else {
    const onCorrectThread = await ensureTabOnThread(tab, primaryTargetId, targetUrl, page_id, null, expected_contact_name, { customer_uid, recipientPsid });
    logBsDom('ENSURE_THREAD_RESULT', 'Kết quả định tuyến hội thoại ban đầu', { onCorrectThread });
    if (!onCorrectThread) {
      logBsDom('NAVIGATE_TARGET_URL', 'Cập nhật URL tab sang targetUrl', { targetUrl });
      await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
      await Promise.race([waitForTabComplete(tab.id, 8000), delay(3000)]);
      await delay(1200);
    }
  }

  // Dọn dẹp bản nháp hoặc gợi ý cũ nếu có trước khi soạn thảo
  await resetFailedBusinessSuiteComposerDraft(tab.id).catch(() => null);

  // 2026-10-18: Mở thread bằng CDP CLICK THẬT vào row sidebar (click giả
  // dispatchEvent bị FB bỏ qua). Vòng lặp chờ sidebar mount (tối đa 15s), mỗi
  // vòng: thoát Landing nếu có + CDP-click row mục tiêu theo ID hoặc tên.
  {
    const clickDeadline = Date.now() + 15000;
    let rowClicked = false;
    let lastRowProbe = null;
    while (Date.now() < clickDeadline) {
      const clickRes = await clickBizSidebarRowViaCdp(tab.id, validTargetIds, expected_contact_name);
      lastRowProbe = clickRes.probe;
      logBsDom('PRIMARY_PROBE', 'Trạng thái row sidebar trong vòng click 15s', {
        found: lastRowProbe?.found,
        alreadyOpen: lastRowProbe?.alreadyOpen,
        isLanding: lastRowProbe?.isLanding,
        x: lastRowProbe?.x,
        y: lastRowProbe?.y,
        mTabX: lastRowProbe?.mTabX,
        mTabY: lastRowProbe?.mTabY,
        availableLinksCount: lastRowProbe?.availableLinksCount,
        reason: lastRowProbe?.reason || null,
        opened: clickRes.opened,
        via: clickRes.via
      });
      if (clickRes.opened) {
        rowClicked = true;
        const viaLabel = clickRes.via === 'cdp' ? 'CDP-click thật' : clickRes.via === 'already_open' ? 'thread đã mở sẵn' : 'click giả dự phòng';
        logBsDom('PRIMARY_SIDEBAR_CLICK', `Đã ${viaLabel} row sidebar thread mục tiêu`, { probe: lastRowProbe, via: clickRes.via, trustedError: clickRes.trustedError || null });
        await delay(2000);
        break;
      }
      await delay(1200);
    }
    if (!rowClicked) {
      logBsDom('PRIMARY_CLICK_NO_ROW', `Chưa tìm thấy row sidebar mục tiêu — tiếp tục vào vòng lặp chờ và cứu hộ`, lastRowProbe);
    }
  }

  // Vòng lặp chờ ô soạn thảo và so khớp danh tính thực tế trên DOM.
  // Tab Business Suite vừa mở (hoặc vừa bị điều hướng lại vì chưa vào đúng
  // thread) có thể mất hàng chục giây mới render xong inbox; khi inbox vẫn
  // trống thì ô soạn chắc chắn chưa xuất hiện — gia hạn deadline thay vì
  // bỏ cuộc sớm rồi báo COMPOSER_NOT_FOUND oan.
  const basePollMs = 15000;
  const hardDeadline = Date.now() + 60000;
  const loopStartAt = Date.now();
  let interactionDeadline = Date.now() + basePollMs;
  let interactionState = null;
  let pollIteration = 0;
  let loadingExtendsGranted = 0;
  let rescueClicks = 0;
  let lastRescueAt = 0;
  while (Date.now() < hardDeadline) {
    pollIteration += 1;
    interactionState = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (validIds, contactName, requireIdentity) => {
        // 2026-10-16: Quét text toàn trang để bắt lỗi React Error Boundary (màn hình Kính thiên văn "Đã xảy ra lỗi")
        const bodyText = (document.body.innerText || '').slice(0, 10000);
        // 2026-10-18: BỎ cụm "không thể xem thông tin" (Thẻ liên hệ rỗng là
        // trạng thái bình thường, không phải Error Boundary).
        const fbErrorState = /đã xảy ra lỗi|something went wrong|vui lòng thử lại sau/i.test(bodyText);

        const isEditable = (el) => {
          return el.isContentEditable ||
            el.getAttribute('contenteditable') === 'true' ||
            el.getAttribute('contenteditable') === '' ||
            el.getAttribute('contenteditable') === 'plaintext-only' ||
            el.getAttribute('role') === 'textbox';
        };

        // Khung chat giữa luôn có rect.left >= 250, loại trừ triệt để ô tìm kiếm ở sidebar (rect.left < 250)
        const allCandidates = [...document.querySelectorAll('[contenteditable="true"], [role="textbox"], [contenteditable="plaintext-only"], [contenteditable=""]')];
        const candidates = allCandidates.filter((el) => {
          const rect = el.getBoundingClientRect();
          const label = (el.getAttribute('aria-label') || '').toLowerCase();
          const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
          if (rect.width <= 0 || rect.height <= 0) return false;
          if (label.includes('search') || label.includes('tìm kiếm') || placeholder.includes('search') || placeholder.includes('tìm kiếm')) return false;
          if (rect.left < 250) return false;
          return isEditable(el);
        });

        const composer = candidates.find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });

        const landingState = /trả lời tin nhắn, thiết lập tin trả lời tự động/i.test(bodyText);

        // Header name: Tìm trong header của vùng chat giữa (rect.left >= 200).
        // 2026-10-18: UI mới không còn khớp selector cũ — thêm [role="heading"]
        // + fallback quét leaf-node (left >= 350, loại aside/complementary) để
        // đọc được tên khách cho cổng identity của campaign DOM.
        const normText = (s) => String(s || '').toLowerCase().trim();
        const cleanName = contactName ? normText(contactName) : '';
        const headingCandidates = [];
        const headerEls = Array.from(document.querySelectorAll('header h1, header h2, h1, h2, span[aria-level="1"], span[aria-level="2"], [data-surface*="contact_name"], [role="heading"]'));
        const heading = headerEls.find((el) => el.getBoundingClientRect().left >= 200) || headerEls[0];
        let headingName = (heading?.textContent || '').replace(/\s+/g, ' ').trim() || null;
        if (!headingName && cleanName) {
          const leaves = Array.from(document.querySelectorAll('div, span, h1, h2, h3, h4, a, strong, b'));
          const nameLeaf = leaves.find((el) => {
            if (el.children.length !== 0) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (rect.left < 350) return false;
            const t = normText(el.textContent);
            if (t !== cleanName) return false;
            if (el.closest('[role="complementary"], aside')) return false;
            if (headingCandidates.length < 8) headingCandidates.push({ text: t, left: Math.round(rect.left), top: Math.round(rect.top), tag: el.tagName, via: 'leaf' });
            return true;
          });
          if (nameLeaf) headingName = (nameLeaf.textContent || '').replace(/\s+/g, ' ').trim();
        }
        const composerLabel = (composer?.getAttribute('aria-label') || '').trim();
        const visibleContactName = headingName || composerLabel.replace(/^(?:Viết cho|Write to)\s+/i, '').trim() || null;

        const selected = document.querySelector('[role="navigation"] [aria-selected="true"], [role="gridcell"] [aria-selected="true"], [data-surface*="thread_list"] [aria-selected="true"], [aria-selected="true"]');
        let selectedThreadId = null;
        if (selected) {
          const links = selected.tagName === 'A' ? [selected] : Array.from(selected.querySelectorAll('a[href]'));
          for (const l of links) {
            const m = l.href?.match(/(?:selected_item_id|thread_id)=(\d+)/);
            if (m) { selectedThreadId = m[1]; break; }
          }
        }
        const routeMatch = location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
        const currentThreadId = selectedThreadId || (routeMatch ? decodeURIComponent(routeMatch[1]) : null);

        const inboxRows = Array.from(document.querySelectorAll('a[href*="selected_item_id="], [role="row"], [role="listitem"]')).length;

        // So khớp ID hoặc Tên
        const targetIds = Array.isArray(validIds) ? validIds : [validIds];
        const idMatched = Boolean(currentThreadId && targetIds.some(id => id && String(id) === String(currentThreadId)));
        const normalize = (s) => (s || '').toLowerCase().trim();
        const nameMatched = Boolean(contactName && visibleContactName && normalize(visibleContactName).includes(normalize(contactName)));
        const routeReady = idMatched || nameMatched;
        // 2026-10-18: chế độ campaign DOM bắt buộc phải thấy TÊN KHÁCH ở
        // header/ô soạn mới tính composer_ready — URL có thread id (do click
        // nhầm link nav tạo ra) không phải bằng chứng khung chat đã render.
        const identityConfirmed = nameMatched || Boolean(visibleContactName);

        return {
          current_thread_id: currentThreadId,
          inbox_rows: inboxRows,
          composer_ready: Boolean(composer) && !landingState && !fbErrorState && (!requireIdentity || identityConfirmed),
          landing_state: landingState,
          candidate_count: candidates.length,
          visible_contact_name: visibleContactName,
          heading_candidates: headingCandidates,
          route_ready: routeReady,
          id_matched: idMatched,
          name_matched: nameMatched,
          identity_confirmed: identityConfirmed,
          fb_error_state: fbErrorState,
          location_href: location.href,
          title: document.title
        };
      },
      args: [validTargetIds, expected_contact_name, isCampaignDom]
    }).then((rows) => rows?.[0]?.result || null).catch((err) => ({ error: err?.message }));

    if (pollIteration <= 5 || pollIteration % 5 === 0) {
      logBsDom('COMPOSER_POLL', `Kiểm tra ô soạn thảo (lần ${pollIteration})`, interactionState);
    }

    // UID khớp hoặc tên khớp + có ô soạn là đủ
    if (interactionState?.route_ready && interactionState?.composer_ready) break;

    // Giải cứu React Error Boundary hoặc mở hội thoại nếu bị kẹt
    const isErrorBoundary = interactionState?.fb_error_state === true;
    const composerMissing = interactionState?.route_ready && !interactionState?.composer_ready;
    const routeMissing = !interactionState?.route_ready;
    const isLanding = interactionState?.landing_state === true;
    const rescueNeeded = isErrorBoundary || composerMissing || isLanding || (routeMissing && Date.now() - loopStartAt >= 3000);

    if (rescueNeeded && rescueClicks < 4 && Date.now() - loopStartAt >= 2500 && Date.now() - lastRescueAt >= 4000) {
      lastRescueAt = Date.now();
      rescueClicks += 1;

      if (isErrorBoundary) {
        logBsDom('RESCUE_PIVOT_RETURN', `Cứu hộ lần ${rescueClicks}: Phát hiện màn hình Kính thiên văn ("Đã xảy ra lỗi") ➔ Kích hoạt đảo thread chớp nhoáng (Pivot & Return) để reset Error Boundary`, interactionState);
        const pivotProbe = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (ids) => {
            const links = Array.from(document.querySelectorAll('a[href*="selected_item_id="]'));
            const otherLink = links.find((a) => {
              const href = a.getAttribute('href') || a.href || '';
              return !ids.some(id => id && href.includes(`selected_item_id=${id}`));
            });
            if (!otherLink) return { ok: false, reason: 'NO_OTHER_THREAD' };
            const target = otherLink.querySelector('div[role="row"], div[role="button"], [role="gridcell"], div') || otherLink;
            try { target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
            const rect = target.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'ZERO_RECT' };
            return { ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), pivotHref: otherLink.href };
          },
          args: [validTargetIds]
        }).then((rows) => rows?.[0]?.result || null).catch((e) => ({ ok: false, error: e.message }));

        logBsDom('PIVOT_PROBE_RESULT', `Tọa độ thread tạm cho Pivot & Return:`, pivotProbe);
        if (pivotProbe?.ok && Number.isFinite(pivotProbe.x) && Number.isFinite(pivotProbe.y)) {
          const pivotClick = await dispatchTrustedPointerClick(tab.id, { x: pivotProbe.x, y: pivotProbe.y });
          logBsDom('PIVOT_CLICK_RESULT', `Kết quả CDP click thread tạm (Pivot & Return) lần ${rescueClicks}`, {
            x: pivotProbe.x,
            y: pivotProbe.y,
            pivotHref: pivotProbe.pivotHref || null,
            success: pivotClick.success,
            error: pivotClick.error || null,
            error_code: pivotClick.error_code || null
          });
          await delay(1200);
        }
      }

      // CDP-click thật lại row mục tiêu (kèm thoát Landing nếu có)
      logBsDom('RESCUE_SIDEBAR_CLICK', `Cứu hộ lần ${rescueClicks}: CDP-click lại row sidebar thread mục tiêu (mô phỏng click tay)`, interactionState);
      const rescue = await clickBizSidebarRowViaCdp(tab.id, validTargetIds, expected_contact_name);
      logBsDom('RESCUE_CLICK_RESULT', `Kết quả click cứu hộ lần ${rescueClicks}`, rescue);
      await delay(2000);
      continue;
    }

    // Gia hạn chờ tối đa tới 35-40s khi trang đang tải / phục hồi
    const threadStillLoading = !interactionState?.inbox_rows ||
      (interactionState?.route_ready && !interactionState?.composer_ready) ||
      interactionState?.landing_state ||
      interactionState?.fb_error_state;

    if (Date.now() >= interactionDeadline) {
      if (!threadStillLoading || loadingExtendsGranted >= 3) break;
      loadingExtendsGranted += 1;
      interactionDeadline = Math.min(Date.now() + 10000, hardDeadline);
      logBsDom('PAGE_STILL_LOADING', `Khung chat Business Suite đang tải/phục hồi — gia hạn chờ lần ${loadingExtendsGranted} (+10s)`, interactionState);
    }
    await delay(300);
  }

  // Xác minh ô soạn THẬT trước khi gõ
  let composerCheck = await findRealBusinessSuiteComposer(tab.id, expected_contact_name);
  // 2026-10-18: chế độ campaign DOM coi ô soạn là hợp lệ CHỈ KHI header khung
  // chat hiển thị tên khách (bằng chứng hội thoại đã render). Thiếu tên =
  // vẫn chưa mở đúng thread -> chạy vòng cứu hộ click row thật.
  if (isCampaignDom && composerCheck.ok) {
    const headingName = composerCheck.heading_name;
    const headingMatches = Boolean(headingName) && (!expected_contact_name || String(headingName).toLocaleLowerCase('vi-VN').includes(String(expected_contact_name).toLocaleLowerCase('vi-VN')));
    if (!headingMatches) {
      logBsDom('COMPOSER_VERIFY_NO_IDENTITY', 'Ô soạn có nhưng header chưa hiển thị đúng tên khách — coi như chưa mở thread', { heading_name: headingName, expected_contact_name, ok: composerCheck.ok });
      composerCheck = { ...composerCheck, ok: false, identity_blocked: true };
    }
  }
  logBsDom('COMPOSER_VERIFY', 'Xác minh ô soạn thật trước khi gõ', composerCheck);
  if (!composerCheck.ok) {
    const rescueRounds = [
      { waitMs: 3000, stage: 'VERIFY_RESCUE', retryStage: 'COMPOSER_VERIFY_RETRY' },
      { waitMs: 5000, stage: 'VERIFY_RESCUE_RETRY', retryStage: 'COMPOSER_VERIFY_RETRY2' }
    ];
    for (let round = 0; round < rescueRounds.length && !composerCheck.ok && rescueClicks < 5; round += 1) {
      const cfg = rescueRounds[round];
      logBsDom(cfg.stage, `Ô soạn chưa phải thật — click cứu hộ sidebar vòng ${round + 1} rồi xác minh lại`, composerCheck);

      let clicked = false;
      try {
        const res = await clickBizSidebarRowViaCdp(tab.id, validTargetIds, expected_contact_name);
        clicked = Boolean(res?.opened);
      } catch (_) {}
      rescueClicks += 1;
      if (!clicked) {
        logBsDom(`${cfg.stage}_NO_ROW`, `Không tìm thấy row sidebar để click cứu hộ (vòng ${round + 1})`, composerCheck);
        break;
      }
      await delay(cfg.waitMs);
      composerCheck = await findRealBusinessSuiteComposer(tab.id, expected_contact_name);
      if (isCampaignDom && composerCheck.ok) {
        const hn = composerCheck.heading_name;
        const hm = Boolean(hn) && (!expected_contact_name || String(hn).toLocaleLowerCase('vi-VN').includes(String(expected_contact_name).toLocaleLowerCase('vi-VN')));
        if (!hm) {
          logBsDom(`${cfg.stage}_NO_IDENTITY`, 'Xác minh lại: ô soạn có nhưng header vẫn chưa hiển thị đúng tên khách', { heading_name: hn, expected_contact_name });
          composerCheck = { ...composerCheck, ok: false, identity_blocked: true };
        }
      }
      logBsDom(cfg.retryStage, `Xác minh lại ô soạn sau click cứu hộ vòng ${round + 1}`, composerCheck);
    }
  }
  if (!composerCheck.ok) {
    logBsDom('COMPOSER_NOT_FOUND', 'Không tìm thấy ô soạn tin nhắn Business Suite', composerCheck);
    const composerErr = new Error('Không tìm thấy ô soạn tin nhắn Business Suite');
    composerErr.code = 'COMPOSER_NOT_FOUND';
    throw composerErr;
  }
  logBsDom('COMPOSER_FOUND', 'Đã xác minh ô soạn thảo Business Suite thật', {
    visible_contact_name: interactionState?.visible_contact_name,
    current_thread_id: interactionState?.current_thread_id,
    heading_name: composerCheck?.heading_name
  });

  // Chốt chặn 1: Thread ID hoặc Tên liên hệ trên DOM
  const verifiedThreadId = interactionState?.current_thread_id || await getCurrentThreadIdInTab(tab.id);
  const isMatchingThreadId = verifiedThreadId && validTargetIds.includes(String(verifiedThreadId));
  const visibleContactName = interactionState?.visible_contact_name;
  const normalizeIdentity = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
  const isMatchingContactName = Boolean(expected_contact_name && visibleContactName && normalizeIdentity(visibleContactName).includes(normalizeIdentity(expected_contact_name)));

  if (verifiedThreadId && !isMatchingThreadId && !isMatchingContactName) {
    logBsDom('THREAD_ROUTE_MISMATCH', `Tab đang mở thread ${verifiedThreadId}, khác đích ${primaryTargetId}/${recipientPsid}`, { verifiedThreadId, primaryTargetId, recipientPsid, customer_uid, validTargetIds });
    console.error(`[FB Engine] 🛑 Chặn gửi nhầm: Tab Business Suite đang mở thread ${verifiedThreadId}, nhưng đích là ${primaryTargetId}/${recipientPsid}`);
    sendToBackend('SEND_MESSAGE_RESULT', {
      thread_id,
      client_message_id,
      success: false,
      error: `Tab Business Suite chưa ở đúng thread mục tiêu (đang mở ${verifiedThreadId} thay vì ${primaryTargetId})`,
      error_code: 'THREAD_ROUTE_MISMATCH'
    });
    const routeErr = new Error(`Tab Business Suite chưa ở đúng thread mục tiêu (đang mở ${verifiedThreadId} thay vì ${primaryTargetId})`);
    routeErr.code = 'THREAD_ROUTE_MISMATCH';
    throw routeErr;
  }

  // 2026-10-16: Ghi cảnh báo nếu tên header khác CRM nhưng UID/ID đã khớp
  if (expected_contact_name && visibleContactName && normalizeIdentity(visibleContactName) !== normalizeIdentity(expected_contact_name)) {
    logBsDom('CONTACT_IDENTITY_WARN', `Tên header "${visibleContactName}" khác CRM "${expected_contact_name}" — bỏ qua vì UID đã khớp`, { visibleContactName, expected_contact_name });
    console.warn(`[FB Engine] ⚠️ Tên header "${visibleContactName}" khác CRM "${expected_contact_name}" — vẫn gửi vì UID thread đã khớp.`);
  }

  try {
    const attachmentPayload = attachmentManifest || attachment;
    if (attachmentPayload) {
      logBsDom('ATTACHMENT_STAGE', 'Đang đính kèm file...');
      await stageBusinessSuiteAttachment(tab.id, attachmentPayload);
      await waitForBusinessSuiteAttachmentReady(tab.id, attachmentPayload);
      logBsDom('ATTACHMENT_READY', 'Đính kèm file sẵn sàng');
    }

    logBsDom('TYPE_AND_SUBMIT', 'Tiến hành gõ nội dung và gửi qua DOM', { contentLength: content?.length });
    await typeAndSubmitComposer(tab.id, content);
    if (isCampaignDom) {
      logBsDom('CONFIRMING_DOM_SEND', 'Chờ xác nhận bong bóng tin gửi...');
      const confirmRes = await confirmPageDomSend(tab.id, content);
      logBsDom('CONFIRMED_DOM_SEND', 'Đã xác nhận bong bóng tin gửi thành công!');
      logBsDom('CONFIRM_DETAIL', 'Chi tiết kết quả xác nhận bong bóng tin', { ...(confirmRes || {}), contentLength: content?.length });
    }
  } catch (error) {
    logBsDom('SEND_ERROR', 'Lỗi trong quá trình gõ/gửi tin nhắn:', { error: error.message, code: error.code });
    await resetFailedBusinessSuiteComposerDraft(tab.id).catch(() => null);
    throw error;
  }

  if (isCampaignDom) {
    console.log('[FB Engine] ✅ DOM Business Suite: đã xác nhận bong bóng tin, gửi thành công.');
    logBsDom('SUCCESS', 'Gửi thành công tin nhắn qua Business Suite DOM', { client_message_id });
    return { delivered: true };
  }

  console.log('[FB Engine] ✅ Đã dispatch tin nhắn qua Business Suite');
  sendToBackend('SEND_MESSAGE_RESULT', {
    thread_id,
    client_message_id,
    success: false,
    error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION',
    stage: 'BUSINESS_SUITE_CDP',
    error_code: 'COMPOSER_DISPATCHED'
  });
  };
  try {
    return await runSend();
  } finally {
    // BẤT KỂ thành công hay lỗi: đóng tab ngay để không tích tụ tab gây tràn RAM.
    if (isCampaignDom && tab?.id) {
      domSendProtectedTabIds.delete(tab.id);
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
      await unregisterTab(role).catch(() => {});
      console.log('[FB Engine] [PAGE_DOM] Đã đóng tab Business Suite sau khi gửi:', tab.id);
      logBsDom('TAB_CLOSED', 'Đã đóng tab Business Suite sau khi gửi (chế độ DOM campaign)', { tabId: tab.id, role });
    }
  }
}

async function handleSendQueuedMessage(data) {
  const dispatchKey = String(data?.outbound_attempt_id || `queue_${data?.queue_id || ''}`);
  const now = Date.now();
  for (const [key, seenAt] of recentQueuedDispatchAttempts) {
    if (now - seenAt > QUEUED_DISPATCH_IDEMPOTENCY_MS) recentQueuedDispatchAttempts.delete(key);
  }
  if (dispatchKey && recentQueuedDispatchAttempts.has(dispatchKey)) {
    console.warn(`[FB Engine] Ignored duplicate SEND_QUEUED_MESSAGE dispatch: ${dispatchKey}`);
    return;
  }
  if (dispatchKey) recentQueuedDispatchAttempts.set(dispatchKey, now);
  const client_message_id = `queue_${data.queue_id}`;
  console.log(`[FB Engine] 📥 Nhận SEND_QUEUED_MESSAGE: queue_id=${data.queue_id} source_type=${data.source_type} thread_id=${data.thread_id}`);
  logBsDom('QUEUE_RECEIVED', 'Nhận lệnh gửi tin Page từ server', {
    queue_id: data.queue_id,
    client_message_id,
    dispatch_mode: data.dispatch_mode || null,
    is_dom_mode: data.dispatch_mode === 'business_suite_single_tab',
    page_id: data.page_id || null,
    source_type: data.source_type || null,
    thread_id: data.thread_id,
    recipient_thread_id: data.recipient_thread_id || null,
    customer_uid: data.customer_uid || null,
    expected_contact_name: data.expected_contact_name || null,
    has_attachment: Boolean(data.attachment || data.attachment_manifest),
    thread_url: data.thread_url || null
  });

  // 1. Envelope validation
  try {
    if (typeof self !== 'undefined' && self.FbCrmQueueEnvelopeValidation?.validateQueuedEnvelope) {
      self.FbCrmQueueEnvelopeValidation.validateQueuedEnvelope(data, { expectedAccountId: user_id });
    }
  } catch (err) {
    console.error('[FB Engine] Lỗi validate envelope SEND_QUEUED_MESSAGE:', err);
    sendToBackend('QUEUED_MESSAGE_RESULT', {
      contract_version: data.contract_version || 1,
      queue_id: data.queue_id,
      outbound_attempt_id: data.outbound_attempt_id || null,
      thread_id: data.thread_id,
      client_message_id,
      outcome: 'invalid_contract',
      stage: 'ENVELOPE_VALIDATION',
      adapter_version: 'rich-message-v1',
      error_code: err.code || 'CONTRACT_VALIDATION_FAILED',
      error: err.message,
      success: false
    });
    return;
  }

  // 2. Dispatch according to source_type
  if (data.source_type === 'page_messenger' || data.page_id) {
    const isDomMode = data.dispatch_mode === 'business_suite_single_tab';
    try {
      const sendOp = () => handleSendPageMessage({
        thread_id: data.thread_id,
        content: data.content,
        page_id: data.page_id,
        client_message_id,
        attachment: data.attachment || null,
        attachmentManifest: Array.isArray(data.attachment_manifest) ? data.attachment_manifest : null,
        expected_contact_name: data.expected_contact_name || null,
        dispatchMode: data.dispatch_mode || null,
        thread_url: data.thread_url || null,
        customer_uid: data.customer_uid || null
      });
      const pageKey = data.page_id || `page_${data.source_id}`;
      const result = isDomMode
        // 90s: mở tab + chờ inbox render (gia hạn tới 60s trong
        // handleSendPageMessage) + gõ + xác nhận bubble, không cắt ngang giữa
        // chừng khi trang Business Suite load chậm.
        ? await runPageDomSendSerialized(pageKey, () => withTimeout(sendOp(), 90000, 'FAILED_BS_TIMEOUT'))
        : await sendOp();

      if (isDomMode && result?.delivered) {
        sendToBackend('QUEUED_MESSAGE_RESULT', {
          contract_version: data.contract_version || 1,
          queue_id: data.queue_id,
          outbound_attempt_id: data.outbound_attempt_id || null,
          thread_id: data.thread_id,
          client_message_id,
          outcome: 'delivered',
          stage: 'BUSINESS_SUITE_DOM',
          adapter_version: 'business-suite-dom-v1',
          error_code: null,
          error: null,
          success: true
        });
        return;
      }
      if (!isDomMode) {
        sendToBackend('QUEUED_MESSAGE_RESULT', {
          contract_version: data.contract_version || 1,
          queue_id: data.queue_id,
          outbound_attempt_id: data.outbound_attempt_id || null,
          thread_id: data.thread_id,
          client_message_id,
          outcome: 'dispatched',
          stage: 'BUSINESS_SUITE_CDP',
          adapter_version: 'rich-message-v1',
          error_code: null,
          error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION',
          success: true
        });
      }
    } catch (err) {
      console.error('[FB Engine] Lỗi gửi Page Message từ Queue:', err);
      sendToBackend('QUEUED_MESSAGE_RESULT', {
        contract_version: data.contract_version || 1,
        queue_id: data.queue_id,
        outbound_attempt_id: data.outbound_attempt_id || null,
        thread_id: data.thread_id,
        client_message_id,
        outcome: 'rejected',
        stage: isDomMode ? 'BUSINESS_SUITE_DOM' : 'BUSINESS_SUITE_CDP',
        adapter_version: isDomMode ? 'business-suite-dom-v1' : 'rich-message-v1',
        error_code: err.code || 'PAGE_SEND_FAILED',
        error: err.message,
        success: false
      });
    }
  } else if (data.source_type === 'personal_messenger' || (!data.source_type && !data.page_id)) {
    try {
      // Operator media belongs on the dedicated chat tab. Only an actual
      // campaign job may use the campaign tab; routing every queued upload to
      // campaign left manual videos stuck before the composer on a stale tab.
      // Cold outreach dùng lane 'campaign' (tab riêng) — serialize cùng key
      // với chiến dịch thật để hai luồng không giành cùng một tab.
      const personalRole = (data.campaign_id || data.send_via_profile) ? 'campaign' : 'interaction';
      await runPersonalSendSerialized(`${data.account_id || user_id}:${personalRole}`, () => handleSendMessage({
        thread_id: data.thread_id,
        recipient_thread_id: data.recipient_thread_id || null,
        thread_url: data.thread_url || null,
        expected_contact_name: data.expected_contact_name || null,
        known_message_ids: data.known_message_ids || [],
        strict_recipient_identity: Boolean(data.campaign_id),
        content: data.content,
        text: data.content,
        attachment: data.attachment || null,
        attachmentManifest: Array.isArray(data.attachment_manifest) ? data.attachment_manifest : null,
        client_message_id,
        account_id: data.account_id || user_id,
        tab_role: personalRole,
        send_via_profile: Boolean(data.send_via_profile),
        profile_uid: data.profile_uid || null
      }));
      sendToBackend('QUEUED_MESSAGE_RESULT', {
        contract_version: data.contract_version || 1,
        queue_id: data.queue_id,
        outbound_attempt_id: data.outbound_attempt_id || null,
        thread_id: data.thread_id,
        client_message_id,
        outcome: 'dispatched',
        stage: 'PERSONAL_MESSENGER_CDP',
        adapter_version: 'rich-message-v1',
        error_code: null,
        error: 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION',
        success: true
      });
    } catch (err) {
      console.error('[FB Engine] Lỗi gửi Personal Message từ Queue:', err);
      sendToBackend('QUEUED_MESSAGE_RESULT', {
        contract_version: data.contract_version || 1,
        queue_id: data.queue_id,
        outbound_attempt_id: data.outbound_attempt_id || null,
        thread_id: data.thread_id,
        client_message_id,
        outcome: 'rejected',
        stage: 'PERSONAL_MESSENGER_CDP',
        adapter_version: 'rich-message-v1',
        error_code: err.code || 'PERSONAL_SEND_FAILED',
        error: err.message,
        success: false
      });
    }
  } else {
    sendToBackend('QUEUED_MESSAGE_RESULT', {
      contract_version: data.contract_version || 1,
      queue_id: data.queue_id,
      outbound_attempt_id: data.outbound_attempt_id || null,
      thread_id: data.thread_id,
      client_message_id,
      outcome: 'rejected',
      stage: 'EXTENSION_DISPATCH',
      adapter_version: 'rich-message-v1',
      error_code: 'UNSUPPORTED_SOURCE_TYPE',
      error: `Loại nguồn không được hỗ trợ: ${data.source_type}`,
      success: false
    });
  }
}

async function getBusinessSuiteTab(pageId) {
  const role = `page:${pageId}`;
  const registered = await getRegisteredTab(role);
  const matchesPage = (url) => {
    const u = String(url || '');
    return u.includes(`asset_id=${pageId}`) || u.includes(`mailbox_id=${pageId}`);
  };
  if (registered && isBusinessSuiteUrl(registered.url) && matchesPage(registered.url)) {
    return registered;
  }
  if (registered) await unregisterTab(role);

  const tabs = await chrome.tabs.query({ url: ['*://business.facebook.com/*'] });
  if (!tabs || tabs.length === 0) return null;

  // 1) Tab BS đã trỏ đúng page (registry stale) -> nhận lại, không tạo mới.
  const exact = tabs.find((t) => t.url && matchesPage(t.url)) || null;
  if (exact) {
    if (exact.id) await registerTab(role, exact.id);
    return exact;
  }

  // 2) Tab BS chưa thuộc page nào khác -> điều hướng sang inbox page này
  // thay vì tạo tab mới. Registry stale trước đây khiến mỗi chu kỳ sync
  // spawn thêm 1 tab BS, Chrome phình ra nhiều tab và tab tin nhắn không
  // cố định (reproduce 2026-09-30).
  await loadTabRegistry();
  const pageOwnedTabIds = new Set();
  for (const [key, tabId] of tabRegistry.entries()) {
    if (String(key).startsWith('page:') && String(key) !== role) pageOwnedTabIds.add(String(tabId));
  }
  const adoptable = tabs.find((t) => !pageOwnedTabIds.has(String(t.id)) && !t.active) || null;
  if (adoptable?.id) {
    const targetUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(pageId)}&mailbox_id=${encodeURIComponent(pageId)}`;
    try {
      const loadPromise = waitForTabComplete(adoptable.id, 10000);
      await chrome.tabs.update(adoptable.id, { url: targetUrl });
      await Promise.race([loadPromise, delay(3500)]);
    } catch (e) {
      console.warn(`[FB Engine] [PAGE_TAB] Không điều hướng được BS tab ${adoptable.id} sang page ${pageId}: ${e.message}`);
    }
    await registerTab(role, adoptable.id);
    console.log(`[FB Engine] [PAGE_TAB] Tái sử dụng BS tab ${adoptable.id} cho page=${pageId} (không tạo tab mới).`);
    return chrome.tabs.get(adoptable.id).catch(() => adoptable);
  }
  return null;
}

// ── Đồng bộ danh sách threads từ sidebar Facebook ──────────────────────────
// Yêu cầu content.js scrape DOM sidebar của facebook.com/messages
let discoverySyncInFlight = false;
let activeDiscoveryAccountKey = null;
// A normal Inbox hint may supersede another Inbox/full pass, but it must not
// abort the dedicated Message Requests pass before that surface mounts.
let activeDiscoveryScanMode = null;
const pendingDiscoveryScans = new Map();
let recoverySyncRetryTimer = null;
const discoverySyncCheckpoints = new Map();
const discoverySyncCancelledAccounts = new Set();
// A virtualized Messenger sidebar can report its current lazy chunk as the
// bottom before React appends the next chunk. Confirm that the tail is stable
// across lightweight ticks before cycling the list back to its saved top.
const discoveryRealtimeTailStates = new Map();

function moveMessengerDiscoverySidebar(action = 'step') {
  // Strategy 1: Find container by navigation grid/gridcell/role or sidebar aria labels
  let scroller = null;
  const linkSelector = 'a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="/messages/requests/t/"], a[href*="/messages/e2ee/requests/t/"], a[href*="/messages/requests/spam/t/"], a[href*="/messages/e2ee/requests/spam/t/"], a[href*="/messages/spam/t/"]';
  const isRequestsPage = /\/messages\/(?:e2ee\/)?(?:requests|spam)/i.test(String(location.pathname || ''));
  const maxLeftBound = isRequestsPage ? Math.min(860, window.innerWidth * 0.78) : Math.min(680, window.innerWidth * 0.55);
  const visibleConversationLinks = [...document.querySelectorAll(linkSelector)].filter((link) => {
    const rect = link.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.left < maxLeftBound;
  });
  const navContainer = [
    ...document.querySelectorAll(
      '[role="navigation"], nav, [role="grid"], [aria-label*="Đoạn chat" i], [aria-label*="Chats" i], [aria-label*="Hội thoại" i], [aria-label*="Conversations" i], [aria-label*="Tin nhắn chờ" i], [aria-label*="Tin nhắn đang chờ" i], [aria-label*="Message requests" i], [aria-label*="Yêu cầu tin nhắn" i], [aria-label*="Spam" i], [aria-label*="Thư rác" i]'
    )
  ].filter((container) => {
    const rect = container.getBoundingClientRect();
    return rect.width > 180 && rect.height > 180
      && rect.left < maxLeftBound
      && Boolean(container.querySelector(linkSelector));
  }).sort((left, right) => (
    right.querySelectorAll(linkSelector).length - left.querySelectorAll(linkSelector).length
  ))[0] || null;
  if (navContainer) {
    const scrollables = [navContainer, ...navContainer.querySelectorAll('div')].filter(d => {
      const style = window.getComputedStyle(d);
      const rect = d.getBoundingClientRect();
      return (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay' || d.scrollHeight > d.clientHeight + 10)
        && d.clientHeight > 150
        && rect.width > 180
        && rect.left < maxLeftBound
        && Boolean(d.querySelector(linkSelector));
    });
    // Prefer the narrow left-side element that actually owns the greatest
    // remaining scroll range and contains the visible conversation anchors.
    if (scrollables.length > 0) {
      scrollables.sort((a, b) => {
        const score = (node) => {
          const rect = node.getBoundingClientRect();
          const linkCount = node.querySelectorAll(linkSelector).length;
          const range = Math.max(0, node.scrollHeight - node.clientHeight);
          const overflow = getComputedStyle(node).overflowY;
          return linkCount * 100000 + range
            + (['auto', 'scroll', 'overlay'].includes(overflow) ? 50000 : 0)
            - Math.max(0, rect.width - 520) * 1000;
        };
        return score(b) - score(a);
      });
      scroller = scrollables[0];
    }
  }

  // Strategy 2: Ancestors of conversation link anchors
  if (!scroller) {
    const candidates = new Map();
    for (const link of visibleConversationLinks) {
      let node = link.parentElement;
      while (node && node !== document.body) {
        const rect = node.getBoundingClientRect();
        if (node.clientHeight > 150 && node.scrollHeight > node.clientHeight + 8
          && rect.width > 180 && rect.left < maxLeftBound) {
          candidates.set(node, (candidates.get(node) || 0) + 1);
        }
        node = node.parentElement;
      }
    }
    scroller = [...candidates.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const aRange = a[0].scrollHeight - a[0].clientHeight;
      const bRange = b[0].scrollHeight - b[0].clientHeight;
      if (bRange !== aRange) return bRange - aRange;
      return a[0].clientWidth - b[0].clientWidth;
    })[0]?.[0] || null;
  }

  if (!scroller) {
    const fallbackRect = visibleConversationLinks[0]?.getBoundingClientRect?.();
    return {
      found: false,
      moved: false,
      atEnd: false,
      scrollHeight: 0,
      clientHeight: 0,
      point: fallbackRect ? {
        x: fallbackRect.left + fallbackRect.width / 2,
        y: fallbackRect.top + fallbackRect.height / 2
      } : null
    };
  }
  document.querySelectorAll('[data-crm-discovery-scroller="true"]').forEach((node) => {
    if (node !== scroller) delete node.dataset.crmDiscoveryScroller;
  });
  scroller.dataset.crmDiscoveryScroller = 'true';
  if (!scroller.dataset.crmDiscoveryOriginalTop) scroller.dataset.crmDiscoveryOriginalTop = String(scroller.scrollTop || 0);
  if (action === 'restore') {
    const beforeRestore = scroller.scrollTop;
    scroller.scrollTop = Number(scroller.dataset.crmDiscoveryOriginalTop || 0);
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    delete scroller.dataset.crmDiscoveryOriginalTop;
    return { found: true, restored: true, moved: beforeRestore !== scroller.scrollTop, after: scroller.scrollTop };
  }
  const before = scroller.scrollTop;
  const stepAmount = Math.max(300, Math.floor(scroller.clientHeight * 0.75));
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const targetTop = Math.min(maxTop, before + stepAmount);
  scroller.scrollTop = targetTop;
  scroller.scrollTo?.({ top: targetTop, behavior: 'auto' });
  scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: stepAmount, deltaMode: 0, bubbles: true, cancelable: true }));
  scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
  const after = scroller.scrollTop;
  const rect = scroller.getBoundingClientRect();
  const tailSignature = visibleConversationLinks.slice(-5)
    .map((link) => String(link.getAttribute('href') || ''))
    .join('|');
  // maxTop=0 can mean Messenger has mounted only its first lazy chunk. It is
  // not proof of the real end; let the trusted wheel fallback request more.
  const atEnd = maxTop > 0 && after >= maxTop - 20;
  return {
    found: true,
    moved: after !== before,
    before,
    after,
    targetTop,
    maxTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    tailSignature,
    atEnd,
    point: {
      x: rect.left + Math.min(rect.width - 24, Math.max(24, rect.width / 2)),
      y: rect.top + Math.min(rect.height - 24, Math.max(24, rect.height / 2))
    }
  };
}

// Nhớ chữ ký preview của từng thread đã gửi ở nhịp realtime gần nhất.
// Nhịp 2s chỉ gửi hàng có thay đổi (tin mới, cờ chưa đọc, nhãn giờ) -
// tránh server query + emit lại toàn bộ danh sách mỗi 2s (nguồn lag UI).
const realtimePreviewSeen = new Map();

async function handleSync100Threads({ account_id, resume = false, scan_mode = 'full', time_budget_ms = 120000, reason = null }) {
  const requestedScan = { account_id, resume, scan_mode, time_budget_ms, reason };
  const requestedAccountKey = String(account_id || '');
  if (discoverySyncInFlight) {
    if (pendingDiscoveryScans.get(requestedAccountKey)?.scan_mode !== 'full' || scan_mode === 'full') pendingDiscoveryScans.set(requestedAccountKey, requestedScan);
    if ((scan_mode === 'realtime' || scan_mode === 'full') && activeDiscoveryAccountKey
      && (activeDiscoveryScanMode === 'realtime_requests' || (scan_mode === 'full' && activeDiscoveryScanMode === 'realtime'))) {
      // Realtime replies and explicit operator full scans outrank background crawls.
      discoverySyncCancelledAccounts.add(activeDiscoveryAccountKey);
      console.log('[FB Engine] [DISCOVERY] ' + scan_mode + ' queued; cancelling superseded scan account=' + activeDiscoveryAccountKey + ' mode=' + activeDiscoveryScanMode);
    }
    return;
  }
  discoverySyncInFlight = true;
  const accountKey = requestedAccountKey;
  activeDiscoveryAccountKey = accountKey;
  activeDiscoveryScanMode = scan_mode;
  try {
  const isRealtimeInboxScan = scan_mode === 'realtime';
  const isRealtimeRequestScan = scan_mode === 'realtime_requests';
  const isRealtimeScan = isRealtimeInboxScan || isRealtimeRequestScan;
  const deadline = Date.now() + Math.max(10000, Math.min(Number(time_budget_ms) || 120000, 120000));
  if (!resume) discoverySyncCheckpoints.delete(accountKey);
  discoverySyncCancelledAccounts.delete(accountKey);
  const checkpoint = discoverySyncCheckpoints.get(accountKey) || { sections: new Map(), updated_at: Date.now() };
  discoverySyncCheckpoints.set(accountKey, checkpoint);
  let budgetExpired = false;
  let cancelled = false;
  console.log('[FB Engine] 🔄 Đang sync threads sidebar cho account:', account_id);

  // Keep the existing Personal Messenger flow, but scrape open Business Suite
  // tabs independently as well. A Page thread must carry the asset_id of the
  // exact tab it came from even when a Personal Messenger tab is also open.
  // Discovery must never scroll the operator's interaction/chat tab.
  let personalTab = null;
  if (isRealtimeInboxScan) {
    // Quét nhẹ 2s đọc sidebar NGAY trên tab chat cá nhân (tab nhà do
    // recoverRealtimeReceiver giữ sống) - KHÔNG mở/giữ tab discovery riêng
    // (2026-10-01: user không muốn tab "Đồng bộ hội thoại" tồn tại khi chưa
    // bấm icon). Tab discovery chỉ phục vụ quét sâu 'full' trong cửa sổ icon.
    personalTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(account_id, 'chat'))
      || await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(account_id, 'interaction'))
      || await getFacebookTab(account_id)
      || await ensureRoleMessengerTab(account_id, 'chat');
  } else if (!isRealtimeRequestScan) {
    personalTab = await ensureRoleMessengerTab(account_id, 'discovery')
      || await getFacebookTab(account_id);
  }
  const recoveryDialogOpen = personalTab?.id ? await chrome.scripting.executeScript({
    target: { tabId: personalTab.id },
    func: () => {
      const pattern = /kh\u00f4i ph\u1ee5c|restore (?:chat|message)|m\u00e3 pin|\bpin\b|secure storage/i;
      return [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].some((dialog) => {
        const rect = dialog.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const text = `${dialog.innerText || ''} ${dialog.getAttribute('aria-label') || ''}`;
        return pattern.test(text) || Boolean(dialog.querySelector('input[type="password"], input[inputmode="numeric"], input[autocomplete="one-time-code"]'));
      });
    }
  }).then((rows) => rows?.[0]?.result === true).catch(() => false) : false;

  if (recoveryDialogOpen) {
    console.log(`[FB Engine] [DISCOVERY] Pause account=${account_id}: Messenger PIN recovery is open`);
    sendToBackend('SYNC_THREADS_RESULT', { account_id, threads: [], sync_paused: true, reason: 'recovery_dialog_open' });
    if (!recoverySyncRetryTimer) {
      recoverySyncRetryTimer = setTimeout(() => {
        recoverySyncRetryTimer = null;
        handleSync100Threads({ account_id }).catch(() => {});
      }, 5000);
    }
    return;
  }
  // Tab Business Suite chỉ được quét trong quét sâu 'full' (cửa sổ icon).
  // Nhét BS vào vòng quét 2s nghĩa là force-active mọi tab Page mỗi 2 giây -
  // chính là hiện tượng tab Page chiếm quyền Chrome (2026-10-01).
  const bizTabs = isRealtimeScan ? [] : await new Promise((resolve) => {
    chrome.tabs.query({ url: ['*://business.facebook.com/*'] }, (tabs) => resolve(tabs || []));
  });
  const scrapeTargets = [];
  let inboxTarget = null;
  if (personalTab?.id) {
    const inboxUrl = isRealtimeInboxScan
      ? 'https://www.facebook.com/messages'
      : 'https://www.facebook.com/messages?crm_tab_role=discovery';
    const currentUrl = String(personalTab.url || '');
    // Facebook Messenger luôn tự chuyển hướng /messages vào hội thoại gần nhất
    // (/messages/t/<id> hoặc /messages/e2ee/t/<id>) và cột danh sách hội thoại
    // bên trái vẫn hiển thị đầy đủ tại đó. Chỉ điều hướng lại khi tab chưa ở
    // trang messages hoặc đang nằm ở mục requests/spam/filtered (chuẩn CRM_FB_V1).
    const isOnPersonalInboxSurface = /(?:facebook|messenger)\.com\/messages/i.test(currentUrl)
      && !/\/messages\/(?:requests|spam|filtered)/i.test(currentUrl);
    if (!isOnPersonalInboxSurface) {
      const load = waitForTabComplete(personalTab.id, 12000);
      await chrome.tabs.update(personalTab.id, { url: inboxUrl });
      await Promise.race([load, delay(4500)]);
      await delay(1000);
    }
    inboxTarget = { tab: await chrome.tabs.get(personalTab.id).catch(() => personalTab), isBizTab: false, pageId: null, inboxFolder: 'INBOX' };
    // Đưa INBOX lên đầu danh sách quét để danh sách Hội thoại cá nhân đổ về
    // giao diện CRM ngay lập tức (~1-2s), không phải chờ quét xong Tin nhắn chờ/Spam.
    scrapeTargets.push(inboxTarget);
  }

  // Message requests use their own background tab, so scanning them cannot
  // navigate or scroll the tab used for normal CRM chat/send/call actions.
  // The normal Inbox tick stays lightweight. A separate lightweight mode
  // visits both Requests buttons without waiting for the periodic full crawl.
  // 2026-10-16: tin nhan cho quet nen LIEN TUC (scheduler 30s, luon-on) giong
  // inbox - tab requests thanh be mat thuong truc, tu tao mot lan va tai su
  // dung cho moi quet thay vi chi tao khi operator bam icon (2026-10-03).
  let requestsTab = null;
  if (!isRealtimeInboxScan) {
    requestsTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(account_id, 'requests')).catch(() => null);
    if (!requestsTab) {
      requestsTab = await ensureRoleMessengerTab(account_id, 'requests', { freshOnly: true }).catch(() => null);
    }
  }
  let liveRequestsTab = requestsTab;
  if (liveRequestsTab?.id) {
    // Tab 'requests' co the da chet tu phien truoc (id khon con ton tai).
    // Neu khong kiem tra, chrome.tabs.update tren tab chet nem loi ra ngoai
    // toan bo scan va mat luon phan spam/tin nhan cho (reproduced 2026-09-18:
    // "No tab with id" giets scan, spam khong bao gio duoc scrape).
    const alive = await chrome.tabs.get(liveRequestsTab.id).then(() => true).catch(() => false);
    if (!alive) {
      await unregisterTab(FbCrmMessengerTabRoles.roleKey(account_id, 'requests')).catch(() => {});
      liveRequestsTab = await ensureRoleMessengerTab(account_id, 'requests', { freshOnly: true }).catch(() => null);
    }
  }
  if (liveRequestsTab?.id) {
    const requestsTab = liveRequestsTab;
    const requestsUrl = 'https://www.facebook.com/messages/requests?crm_tab_role=requests';
    const spamRequestsUrl = 'https://www.facebook.com/messages/requests/spam?crm_tab_role=requests';
    if (!/\/messages\/requests(?:\/|$|\?)/i.test(String(requestsTab.url || ''))) {
      const load = waitForTabComplete(requestsTab.id, 15000).catch(() => null);
      await chrome.tabs.update(requestsTab.id, { url: requestsUrl }).catch(() => {});
      await Promise.race([load, delay(6000)]);
      await delay(1400);
    }
    const settledRequestsTab = await chrome.tabs.get(requestsTab.id).catch(() => requestsTab);
    scrapeTargets.push({ tab: settledRequestsTab, isBizTab: false, pageId: null, inboxFolder: 'MESSAGE_REQUEST_POSSIBLE', desiredUrl: requestsUrl, requestSection: 'possible' });
    scrapeTargets.push({ tab: settledRequestsTab, isBizTab: false, pageId: null, inboxFolder: 'MESSAGE_REQUEST_SPAM', desiredUrl: spamRequestsUrl, requestSection: 'spam' });
  }
  for (const bizTab of bizTabs) {
    if (!bizTab?.id) continue;
    const pageId = bizTab.url?.match(/[?&](?:asset_id|mailbox_id)=(\d+)/)?.[1] || null;
    if (!pageId) continue;
    scrapeTargets.push({ tab: bizTab, isBizTab: true, pageId });
  }

  if (scrapeTargets.length === 0) {
    console.warn('[FB Engine] Không tìm thấy tab Facebook nào để sync sidebar.');
    sendToBackend('SYNC_THREADS_RESULT', { account_id, threads: [] });
    return;
  }

    const collectedThreads = [];
    for (const target of scrapeTargets) {
      if (Date.now() >= deadline || discoverySyncCancelledAccounts.has(accountKey)) {
        budgetExpired = Date.now() >= deadline;
        cancelled = discoverySyncCancelledAccounts.has(accountKey);
        break;
      }
      try {
        // Facebook does not fully mount virtualized rows in a never-active
        // background tab. Make the target active inside the managed (already
        // hidden/off-screen) Chrome window before selecting Requests/Spam.
        // This does not foreground Chrome on the user's desktop.
        // Quét sâu/Requests vẫn cần active để Facebook mount row ảo trong tab
        // nền. Riêng quét nhẹ 2s đọc tab chat không được force active - nó
        // đang là nguyên nhân tab khác bị giật khỏi vị trí mỗi 2 giây.
        if (!isRealtimeInboxScan) {
          if (target.requestSection) {
            // Tab requests quét nền 30s: KHÔNG lật tab khi Chrome đang được
            // focus (user đang nhìn) - chỉ activate khi window ẩn/nền. DOM
            // sidebar đã mount từ lần quét trước vẫn đọc được khi tab nền.
            const requestsWin = await chrome.windows.get(target.tab.windowId).catch(() => null);
            if (!requestsWin?.focused) {
              await chrome.tabs.update(target.tab.id, { active: true }).catch(() => null);
            }
          } else {
            await chrome.tabs.update(target.tab.id, { active: true }).catch(() => null);
          }
        }
        await delay(target.requestSection ? 1200 : (isRealtimeScan ? 50 : 500));
        let scraped = [];
        if (target.isBizTab) {
          let results = null;
          try {
            results = await chrome.scripting.executeScript({
              target: { tabId: target.tab.id, allFrames: true },
              world: 'MAIN',
              func: scrapeBusinessSuiteSidebar
            });
          } catch (e) {
            console.warn('[FB Engine] executeScript world:MAIN failed, fallback to default:', e.message);
            results = await chrome.scripting.executeScript({
              target: { tabId: target.tab.id, allFrames: true },
              func: scrapeBusinessSuiteSidebar
            });
          }
          const allScraped = [];
          for (const res of (results || [])) {
            if (Array.isArray(res?.result)) {
              allScraped.push(...res.result);
            }
          }
          scraped = allScraped.map((t) => ({ ...t, inbox_folder: 'INBOX' }));
          console.log(`[FB Engine] [BIZ_SIDEBAR] Scraped ${scraped.length} threads from Business Suite tab ${target.tab.id}:`, scraped.map(s => `${s.name} (${s.thread_id})`));
        } else {
          if (target.desiredUrl) {
            const current = await chrome.tabs.get(target.tab.id).catch(() => target.tab);
            const desiredPath = new URL(target.desiredUrl).pathname.replace(/\/$/, '');
            let currentPath = '';
            try { currentPath = new URL(String(current?.url || '')).pathname.replace(/\/$/, ''); } catch (_) {}
            let needsNav = currentPath !== desiredPath;
            // 2026-10-16: FB trả trang lỗi "Trang này không hiển thị" khi LOAD
            // TRỰC TIẾP /messages/requests/spam (reproduce screenshot user) -
            // chỉ bấm tab Spam từ mặt /messages/requests mới mount được. Tab
            // đang đứng ở base là đủ, không reload lại tốn 6s mỗi vòng quét.
            if (target.requestSection === 'spam' && currentPath === '/messages/requests') {
              needsNav = false;
            }
            // Path khớp vẫn có thể là TRANG LỖI FB giữ nguyên URL (bẫy tái
            // diễn: một vòng dính 404 thì các vòng sau thấy path "đúng" và
            // scrape phải trang lỗi mãi) - dò text lỗi rồi mới tin path.
            if (!needsNav) {
              needsNav = await chrome.scripting.executeScript({
                target: { tabId: target.tab.id },
                func: () => /trang n(?:à|a)y kh(?:ô|o)ng hi(?:e|ê)n th(?:i|ị)|this page isn'?t available/i
                  .test(String(document.body?.innerText || '').slice(0, 4000))
              }).then((rows) => rows?.[0]?.result === true).catch(() => true);
            }
            if (needsNav) {
              const navUrl = target.requestSection === 'spam'
                ? 'https://www.facebook.com/messages/requests?crm_tab_role=requests'
                : target.desiredUrl;
              const load = waitForTabComplete(target.tab.id, 15000);
              await chrome.tabs.update(target.tab.id, { url: navUrl });
              await Promise.race([load, delay(6000)]);
            }
            const sectionSelected = await chrome.scripting.executeScript({
              target: { tabId: target.tab.id },
              func: (section) => {
                const normalizeTabText = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
                const currentPath = location.pathname.replace(/\/$/, '');
                const semanticNames = section === 'spam'
                  ? new Set(['spam', 'thư rác'])
                  : new Set(['có thể bạn biết', 'bạn có thể biết', 'những người bạn có thể biết', 'you may know', 'people you may know']);
                const semanticTab = [...document.querySelectorAll('[role="tab"]')].find((tab) => {
                  const rect = tab.getBoundingClientRect();
                  return rect.width > 0 && rect.height > 0 && semanticNames.has(normalizeTabText(tab.textContent));
                });
                if (semanticTab) {
                  semanticTab.dataset.crmRequestSection = section;
                  if (semanticTab.getAttribute('aria-selected') !== 'true') semanticTab.click();
                  return true;
                }
                const labels = section === 'spam'
                  ? /^(?:Spam|Thư rác)$/i
                  : /^(?:Có thể bạn biết|Bạn có thể biết|Những người bạn có thể biết|You may know|People you may know)$/i;
                const candidates = [...document.querySelectorAll('[role="tab"], [role="button"], button, [tabindex], span, div')]
                  .filter((el) => labels.test(String(el.textContent || '').trim()))
                  .filter((el) => {
                    const rect = el.getBoundingClientRect();
                    return rect.width > 0 && rect.height > 0 && rect.left < 460 && rect.top < 420;
                  })
                  .sort((a, b) => {
                    const ar = a.getBoundingClientRect();
                    const br = b.getBoundingClientRect();
                    return (ar.width * ar.height) - (br.width * br.height);
                  });
                const label = candidates[0];
                if (label) {
                  const control = label.closest('[role="tab"], [role="button"], button, [tabindex]') || label;
                  control.dataset.crmRequestSection = section;
                  if (control.getAttribute('aria-selected') !== 'true') control.click();
                  return true;
                }
                return section === 'spam'
                  ? /\/messages\/(?:requests\/spam|spam)$/.test(currentPath)
                  : currentPath === '/messages/requests';
              },
              args: [target.requestSection]
            }).then((rows) => rows?.[0]?.result === true).catch(() => false);
            if (!sectionSelected) {
              console.warn(`[FB Engine] [REQUESTS] Cannot select section=${target.requestSection}`);
              continue;
            }
            await delay(1200);
            let selectedSectionReady = false;
            for (let selectionAttempt = 0; selectionAttempt < 20; selectionAttempt += 1) {
              if (Date.now() >= deadline || discoverySyncCancelledAccounts.has(accountKey)) break;
              selectedSectionReady = await chrome.scripting.executeScript({
                target: { tabId: target.tab.id },
                func: (section) => {
                  const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
                  const currentPath = location.pathname.replace(/\/$/, '');
                  const names = section === 'spam'
                    ? new Set(['spam', 'thư rác'])
                    : new Set(['có thể bạn biết', 'bạn có thể biết', 'những người bạn có thể biết', 'you may know', 'people you may know']);
                  const ariaTabs = [...document.querySelectorAll('[role="tab"]')].filter((tab) => {
                    const rect = tab.getBoundingClientRect();
                    return rect.width > 0 && rect.height > 0 && names.has(normalize(tab.textContent));
                  });
                  if (ariaTabs.length > 0) {
                    return ariaTabs.some((tab) => tab.getAttribute('aria-selected') === 'true');
                  }
                  const matchingControls = [...document.querySelectorAll('[role="button"], button, [tabindex]')]
                    .filter((control) => names.has(normalize(control.textContent)) && control.getBoundingClientRect().width > 0);
                  if (matchingControls.length > 0) {
                    return matchingControls.some((control) =>
                      control.getAttribute('aria-selected') === 'true'
                      || control.getAttribute('aria-pressed') === 'true'
                      || /^(?:active|selected|checked)$/i.test(String(control.getAttribute('data-state') || ''))
                      || control.dataset.crmRequestSection === section
                    );
                  }
                  return section === 'spam'
                    ? /\/messages\/(?:requests\/spam|spam)$/.test(currentPath)
                    : currentPath === '/messages/requests';
                },
                args: [target.requestSection]
              }).then((rows) => rows?.[0]?.result === true).catch(() => false);
              if (selectedSectionReady) break;
              await delay(250);
            }
            if (!selectedSectionReady) {
              console.warn(`[FB Engine] [REQUESTS] Section did not become selected=${target.requestSection}`);
              continue;
            }
            // Wait for both the request URL and its React surface. Merely
            // waiting for navigation lets the previous Inbox DOM be scraped
            // during the transition and labels normal chats as requests.
            let requestSurfaceReady = false;
            for (let readinessAttempt = 0; readinessAttempt < 60; readinessAttempt += 1) {
              if (Date.now() >= deadline || discoverySyncCancelledAccounts.has(accountKey)) break;
              requestSurfaceReady = await chrome.scripting.executeScript({
                target: { tabId: target.tab.id },
                func: () => {
                  const path = location.pathname.replace(/\/$/, '');
                  const hasRequestTabs = [...document.querySelectorAll('[role="tab"], [role="button"], button')].some((tab) =>
                    /^(?:Có thể bạn biết|Bạn có thể biết|Những người bạn có thể biết|You may know|People you may know|Spam|Thư rác)$/i.test(String(tab.textContent || '').replace(/\s+/g, ' ').trim())
                  );
                  const isDirectRequestSurface = /^\/messages\/(?:requests(?:\/spam)?|spam)$/.test(path);
                  return isDirectRequestSurface && hasRequestTabs;
                }
              }).then((rows) => rows?.[0]?.result === true).catch(() => false);
              if (requestSurfaceReady) break;
              await delay(750);
            }
            if (!requestSurfaceReady) {
              console.warn(`[FB Engine] [REQUESTS] Skip tab=${target.tab.id}: request surface not ready`);
              continue;
            }
          }
          const sectionKey = target.isBizTab
            ? `page:${target.pageId}`
            : (target.requestSection || 'inbox');
          const sectionCheckpoint = checkpoint.sections.get(sectionKey) || { threads: new Map(), completed: false };
          // Realtime discovery intentionally leaves this dedicated tab at its
          // current sidebar page so the next tick can continue downward. A
          // full scan must always begin from the saved top before doing its
          // existing exhaustive crawl.
          if (!isRealtimeScan && !target.requestSection) {
            await chrome.scripting.executeScript({
              target: { tabId: target.tab.id },
              func: moveMessengerDiscoverySidebar,
              args: ['restore']
            }).catch(() => {});
            await delay(300);
          }
          if (resume && sectionCheckpoint.completed) {
            scraped = [...sectionCheckpoint.threads.values()];
            for (const thread of scraped) collectedThreads.push({ ...thread, page_id: target.isBizTab ? (thread.page_id || target.pageId) : null, source_type: target.isBizTab ? 'page_messenger' : 'personal_messenger' });
            continue;
          }
          const discovered = resume ? new Map(sectionCheckpoint.threads) : new Map();
          let roundsWithoutNew = 0;
          let lastProgressAt = Date.now();
          let lastScrollAfter = null;
          const STUCK_DONE_MS = 60000;
          const maxDiscoveryRounds = isRealtimeScan ? 1 : (target.requestSection ? (isRealtimeRequestScan ? 8 : 120) : 1000);
          if (isRealtimeInboxScan && !target.requestSection) {
            await chrome.scripting.executeScript({
              target: { tabId: target.tab.id },
              func: moveMessengerDiscoverySidebar,
              args: ['restore']
            }).catch(() => {});
          }
          for (let round = 0; round < maxDiscoveryRounds && discovered.size < 5000; round += 1) {
            if (Date.now() >= deadline || discoverySyncCancelledAccounts.has(accountKey)) {
              budgetExpired = Date.now() >= deadline;
              cancelled = discoverySyncCancelledAccounts.has(accountKey);
              break;
            }
            const results = await chrome.scripting.executeScript({ target: { tabId: target.tab.id }, func: scrapeFacebookSidebar }).catch((err) => {
              console.warn(`[FB Engine] [DISCOVERY] Tab ${target.tab.id} không còn truy cập được:`, err.message);
              return null;
            });
            if (!results) break;
            const primaryVisible = results?.[0]?.result || [];
            const isExplicitRequestUrl = (urlStr) =>
              /\/messages\/(?:(?:e2ee\/)?(?:requests|spam)|(?:requests|spam)\/e2ee)(?:\/|\?)/i.test(String(urlStr || ''));
            let visible = target.requestSection
              ? primaryVisible
              : primaryVisible.filter((thread) =>
                  !isExplicitRequestUrl(thread?.thread_url)
                  && !isInlineRequestBadgePreview(thread?.last_message)
                );
            if (!target.requestSection && !target.isBizTab && visible.length > 0) {
              recordKnownMainInboxThreads(account_id, visible);
            }
            if (target.requestSection) {
              const fallbackResults = await chrome.scripting.executeScript({
                target: { tabId: target.tab.id },
                func: scrapeMessageRequestsSidebar
              }).catch(() => []);
              const knownMainInboxSet = knownMainInboxThreadsByAccount.get(String(account_id || '')) || new Set();
              const cleanRequestPreview = (rawText, rawName) => {
                let cleaned = String(rawText || '').replace(/\s+/g, ' ').trim();
                cleaned = cleaned.replace(/^(?:(?:\d+\s+)?(?:new\s+)?message\s+requests?|tin\s+nhắn\s+(?:đang\s+)?chờ(?:\s+mới)?|yêu\s+cầu\s+tin\s+nhắn(?:\s+mới)?)\s*[·•:\-]?\s*/iu, '').trim();
                const cleanName = String(rawName || '').replace(/\s+/g, ' ').trim();
                if (cleanName && cleaned.startsWith(cleanName) && cleaned.length > cleanName.length) {
                  cleaned = cleaned.slice(cleanName.length).replace(/^[\s·•:\-]+/, '').trim();
                }
                return cleaned;
              };
              const isOutgoingPreview = (text, threadObj = null) => {
                const t = String(text || '').trim();
                if (threadObj?.preview_is_outgoing === true) return true;
                return /(?:^|[^\p{L}])(?:Bạn|Tôi|You)\s*:/iu.test(t)
                  || /(?:^|[^\p{L}])(?:Bạn đã (?:gửi|chia sẻ|thu hồi|trả lời|gọi)|You (?:sent|shared|unsent|replied|called))/iu.test(t)
                  || /(?:to your message|về tin nhắn của bạn|tin nhắn của bạn|replied to you|đã trả lời bạn)/iu.test(t)
                  || /^(?:Draft|Bản nháp)\s*:/iu.test(t);
              };
              const isNonRequestSystemPreview = (text) => {
                const t = String(text || '').replace(/\s+/g, ' ').trim();
                if (!t || /^chưa có tin nhắn$/iu.test(t)) return true;
                return /^(?:you(?:'re| are) now friends with|các bạn hiện là bạn bè|bạn và .+ đã trở thành bạn bè|.+ đã kết nối trên messenger|.+ connected on messenger)/iu.test(t)
                  || /(?:missed a (?:video |audio |voice )?call|missed call|bỏ lỡ cuộc gọi|cuộc gọi nhỡ|cuộc gọi (?:thoại|video|đi|đến)|called you|đã gọi cho bạn|audio call|video call|video chat)/iu.test(t)
                  || /^(?:message unavailable|tin nhắn không khả dụng|this message is unavailable|end-to-end encrypted|được mã hóa đầu cuối)/iu.test(t)
                  || /^this is the official chat with meta\b/iu.test(t);
              };
              const isBogusRequestName = (nameStr) => {
                const n = String(nameStr || '').replace(/\s+/g, ' ').trim();
                return !n
                  || /^(?:Facebook user|Người dùng Facebook|Meta Business Support|Meta AI|Meta Business Agent|Facebook|Messenger)$/i.test(n)
                  || /^Khách hàng\s*\(/i.test(n)
                  || /^(?:\d+\s+)?(?:new\s+)?message\s+requests?$/iu.test(n)
                  || /^(?:yêu cầu tin nhắn(?:\s+mới)?|tin nhắn (?:đang )?chờ(?:\s+mới)?|chats?|đoạn chat)$/iu.test(n);
              };
              const sanitizeRequestCandidate = (thread) => {
                const rawPreview = String(thread?.last_message || '');
                const cleanedPreview = cleanRequestPreview(rawPreview, thread?.name);
                return {
                  ...thread,
                  last_message: cleanedPreview || rawPreview
                };
              };
              const isValidRequestRow = (thread) => {
                const tid = String(thread?.thread_id || '').trim();
                if (!tid || knownMainInboxSet.has(tid)) return false;
                const rawPreview = String(thread?.last_message || '');
                const cleanedPreview = cleanRequestPreview(rawPreview, thread?.name);
                return isExplicitRequestUrl(thread?.thread_url)
                  && !isOutgoingPreview(rawPreview, thread)
                  && !isOutgoingPreview(cleanedPreview, thread)
                  && !isNonRequestSystemPreview(cleanedPreview)
                  && !isBogusRequestName(thread?.name);
              };
              const scopedFallback = (fallbackResults?.[0]?.result || [])
                .filter(isValidRequestRow)
                .map(sanitizeRequestCandidate);
              const scopedRequestIds = new Set(scopedFallback.map((thread) => String(thread?.thread_id || '')).filter(Boolean));
              const verifiedPrimary = primaryVisible.filter((thread) =>
                scopedRequestIds.has(String(thread?.thread_id || ''))
                && isExplicitRequestUrl(thread?.thread_url)
                && isValidRequestRow(thread)
              ).map(sanitizeRequestCandidate);
              const combined = new Map();
              for (const thread of [...scopedFallback, ...verifiedPrimary]) {
                if (thread?.thread_id) combined.set(String(thread.thread_id), thread);
              }
              visible = [...combined.values()];
              if (round === 0) {
                console.log(`[FB Engine] [REQUESTS] section=${target.requestSection} primary=${primaryVisible.length} verified_primary=${verifiedPrimary.length} fallback=${scopedFallback.length}`);
              }
            }
            if (target.requestSection && visible.length === 0 && round < 10) {
              if (Date.now() >= deadline || discoverySyncCancelledAccounts.has(accountKey)) break;
              // The selected ARIA tab becomes active before React mounts its
              // virtualized conversation rows. An immediate empty result is
              // therefore "not loaded yet", not proof that Requests is empty.
              console.log(`[FB Engine] [REQUESTS] section=${target.requestSection} waiting_for_rows attempt=${round + 1}/10`);
              await delay(600);
              continue;
            }
            if (target.requestSection && visible.length === 0 && round === 10) {
              console.log(`[FB Engine] [REQUESTS] section=${target.requestSection} confirmed_empty_after_wait`);
              break;
            }
            const beforeCount = discovered.size;
            const newBatch = [];
            for (const thread of visible) {
              const key = String(thread.thread_id);
              if (!discovered.has(key)) {
                const item = {
                  ...thread,
                  inbox_folder: target.inboxFolder || 'INBOX',
                  // Only rows scraped after the Requests surface and its
                  // Possible/Spam control were verified may reclassify a
                  // legacy thread that was previously stored as Inbox.
                  inbox_folder_verified: Boolean(target.requestSection)
                };
                discovered.set(key, item);
                newBatch.push(item);
              }
            }
            // Send new threads immediately to backend so CRM UI updates live
            // Stream Inbox for fast UI feedback during multi-round full scans.
            // Single-round realtime Inbox scans emit once at the end of the round
            // so the partial frame cannot consume previousThread.last_message /
            // hintUnreadTracker before the final frame arrives.
            const shouldStreamBatch = (!isRealtimeInboxScan && ((target.inboxFolder || 'INBOX') === 'INBOX' || Boolean(target.requestSection)))
              || (isRealtimeRequestScan && Boolean(target.requestSection));
            if (newBatch.length > 0 && shouldStreamBatch) {
              sendToBackend('SYNC_THREADS_RESULT', {
                account_id,
                partial: true,
                sync_status: isRealtimeRequestScan ? 'realtime_requests' : 'realtime_hint',
                threads: newBatch.map((t, idx) => ({
                  id: t.thread_id,
                  thread_id: t.thread_id,
                  sidebar_rank: Number.isFinite(Number(t.sidebar_rank)) ? Number(t.sidebar_rank) : idx,
                  contact_name: t.name || t.contact_name,
                  last_message: t.last_message,
                  is_unread: t.is_unread,
                  user_read_on_fb: t.user_read_on_fb === true,
                  is_like: t.is_like === true,
                  preview_is_outgoing: t.preview_is_outgoing === true,
                  row_time_text: t.row_time_text || '',
                  avatar_url: t.avatar_url || null,
                  avatar_base64: t.avatar_base64 || null,
                  thread_url: t.thread_url || null,
                  is_e2ee: !!t.is_e2ee,
                  page_id: null,
                  source_type: 'personal_messenger',
                  inbox_folder: target.inboxFolder || 'INBOX',
                  inbox_folder_verified: t.inbox_folder_verified === true
                }))
              });
            }
            roundsWithoutNew = discovered.size === beforeCount ? roundsWithoutNew + 1 : 0;
            if (discovered.size > beforeCount) {
              lastProgressAt = Date.now();
            }
            sectionCheckpoint.threads = new Map(discovered);
            sectionCheckpoint.completed = false;
            sectionCheckpoint.updated_at = Date.now();
            checkpoint.sections.set(sectionKey, sectionCheckpoint);
            checkpoint.updated_at = Date.now();
            console.log('[FB Engine] [DISCOVERY] account=' + account_id + ' round=' + (round + 1) + ' total=' + discovered.size + ' visible=' + visible.length);
            if (isRealtimeInboxScan && !target.requestSection) {
              // Giữ thanh cuộn sidebar luôn ở đầu danh sách (scrollTop = 0) trong
              // chế độ quét realtime để toàn bộ tin nhắn mới của nhiều khách hàng
              // nhảy lên đầu đều nằm trong vùng DOM đang mount và được bắt tức thì.
              break;
            }
            if (isRealtimeScan && roundsWithoutNew >= 8) break;
            const move = await chrome.scripting.executeScript({ target: { tabId: target.tab.id }, func: moveMessengerDiscoverySidebar, args: ['step'] }).catch((err) => {
              console.warn(`[FB Engine] [DISCOVERY] Move sidebar tab ${target.tab.id} error:`, err.message);
              return null;
            });
            if (!move) break;
            const moveState = move?.[0]?.result || {};
            const scrollAdvanced = moveState.moved || (moveState.after !== undefined && moveState.after !== lastScrollAfter);
            if (scrollAdvanced) {
              lastProgressAt = Date.now();
              lastScrollAfter = moveState.after;
            }
            if (!isRealtimeScan && (Date.now() - lastProgressAt >= STUCK_DONE_MS)) {
              console.log(`[FB Engine] [DISCOVERY] Không có tiến triển/hội thoại mới sau 60s ở ${sectionKey} -> coi như đã đồng bộ xong.`);
              break;
            }
            // 2026-10-16: quét requests nền - list cạn (đụng đáy thật, hoặc
            // list ngắn không có vùng cuộn) sau 3 lượt không có row mới thì
            // TRẢ SCROLLER VỀ ĐẦU LIST trước khi break. Tin chờ mới luôn chèn
            // ở đầu; không trả về đầu thì các chu kỳ sau chỉ đọc đuôi list và
            // tin mới lọt vĩnh viễn. Quét full giữ nguyên hành vi cũ (nó có
            // restore riêng ở cuối vòng).
            if (target.requestSection && isRealtimeRequestScan && roundsWithoutNew >= 3
              && (moveState.atEnd
                || (moveState.found && !moveState.moved && Number(moveState.maxTop || 0) === 0))) {
              await chrome.scripting.executeScript({
                target: { tabId: target.tab.id },
                func: moveMessengerDiscoverySidebar,
                args: ['restore']
              }).catch(() => {});
              break;
            }
            // Only break on short 3-round bottom wait during lightweight realtime scans;
            // full sync relies on STUCK_DONE_MS (60s with no scroll/thread progress).
            if (isRealtimeScan && moveState.atEnd && roundsWithoutNew >= 3) break;
            await delay(moveState.atEnd ? 2000 : 850);
          }
          scraped = [...discovered.values()];
          sectionCheckpoint.threads = new Map(discovered);
          sectionCheckpoint.completed = !budgetExpired && !cancelled;
          checkpoint.sections.set(sectionKey, sectionCheckpoint);
          if (!isRealtimeScan && !budgetExpired && !cancelled) {
            await chrome.scripting.executeScript({ target: { tabId: target.tab.id }, func: moveMessengerDiscoverySidebar, args: ['restore'] }).catch(() => {});
          }
        }
        console.log(`[FB Engine] ✅ Đã scrape được ${scraped.length} threads từ ${target.isBizTab ? `Business Suite Page ${target.pageId}` : 'Messenger cá nhân'} sidebar`);
        for (const thread of scraped) {
          collectedThreads.push({
            ...thread,
            page_id: target.isBizTab ? (thread.page_id || target.pageId) : null,
            source_type: target.isBizTab ? 'page_messenger' : 'personal_messenger'
          });
        }
      } catch (targetErr) {
        console.warn(`[FB Engine] Không scrape được tab ${target.tab.id}:`, targetErr.message);
      } finally {
        if (target.requestSection) {
          try {
            const homeChatTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(account_id, 'chat')).catch(() => null);
            if (homeChatTab?.id && homeChatTab.id !== target.tab?.id) {
              const win = await chrome.windows.get(homeChatTab.windowId).catch(() => null);
              if (!win?.focused) {
                await chrome.tabs.update(homeChatTab.id, { active: true }).catch(() => null);
              }
            }
          } catch (_) {}
        }
      }
    }

    // Process avatar downloads in fast parallel batches with timeout
    const fetchAvatarBase64 = async (url) => {
      if (!url || !url.startsWith('http')) return null;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1200);
        const res = await fetch(url, { credentials: 'include', signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) return null;
        const buffer = await res.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const contentType = res.headers.get('content-type') || 'image/jpeg';
        return `data:${contentType};base64,${btoa(binary)}`;
      } catch (e) {
        return null;
      }
    };

    // A transient/stale Requests DOM can expose rows from the previous Inbox
    // surface. If the same thread was positively observed in Inbox during this
    // job, Inbox is authoritative and must never be overwritten by Requests.
    const threadsByIdentity = new Map();
    for (const thread of collectedThreads) {
      const identity = `${thread.source_type || 'personal_messenger'}:${thread.page_id || ''}:${String(thread.thread_id)}`;
      const existing = threadsByIdentity.get(identity);
      if (!existing || (existing.inbox_folder !== 'INBOX' && thread.inbox_folder === 'INBOX')) {
        threadsByIdentity.set(identity, thread);
      }
    }

    const processedThreads = await Promise.all([...threadsByIdentity.values()].map(async (t) => {
      // Realtime polling only needs identity + preview. Avatar downloads can
      // take 1.2s each and compete with message observation during campaigns.
      const avatarBase64 = t.avatar_base64 || (isRealtimeScan ? null : await fetchAvatarBase64(t.avatar_url));
      return {
        id: t.thread_id,
        thread_id: t.thread_id,
        contact_name: t.name || t.contact_name,
        last_message: t.last_message,
        is_unread: t.is_unread,
        is_like: t.is_like === true,
        preview_is_outgoing: t.preview_is_outgoing === true,
        avatar_url: t.avatar_url,
        avatar_base64: avatarBase64,
        thread_url: t.thread_url || null,
        is_e2ee: !!t.is_e2ee,
        page_id: t.page_id || null,
        source_type: t.source_type,
        inbox_folder: t.inbox_folder || 'INBOX',
        inbox_folder_verified: t.inbox_folder_verified === true,
        row_time_text: t.row_time_text || ''
      };
    }));

    let outboundThreads = processedThreads;
    let finalSyncStatus = cancelled
      ? 'cancelled'
      : (budgetExpired ? 'paused' : (isRealtimeRequestScan ? 'realtime_requests' : 'completed'));
    // Nhịp realtime inbox: chỉ gửi hàng có chữ ký preview thay đổi so với
    // nhịp trước. Server đi đường realtime_hint nhẹ (không query lại toàn
    // bộ thread, không emit THREADS_SYNCED nếu rỗng).
    if (isRealtimeInboxScan && !budgetExpired && !cancelled) {
      const changedThreads = [];
      for (const t of processedThreads) {
        const key = `${String(account_id || '')}:${t.source_type || 'personal_messenger'}:${t.page_id || ''}:${String(t.thread_id)}`;
        const sig = [
          String(t.last_message ?? ''),
          t.is_unread === true || Number(t.is_unread) === 1 ? '1' : '0',
          t.preview_is_outgoing === true ? '1' : '0',
          t.is_like === true ? '1' : '0',
          String(t.inbox_folder || 'INBOX'),
          String(t.row_time_text || '')
        ].join('\u0001');
        if (realtimePreviewSeen.get(key) !== sig) changedThreads.push(t);
        realtimePreviewSeen.set(key, sig);
      }
      if (realtimePreviewSeen.size > 5000) realtimePreviewSeen.clear();
      outboundThreads = changedThreads;
      finalSyncStatus = 'realtime_hint';
    }

    sendToBackend('SYNC_THREADS_RESULT', {
      account_id,
      threads: outboundThreads,
      partial: budgetExpired || cancelled,
      sync_status: finalSyncStatus,
      checkpoint: [...checkpoint.sections.entries()].map(([section, state]) => ({ section, count: state.threads.size, completed: state.completed }))
    });
  } catch (err) {
    console.error('[FB Engine] Lỗi executeScript scrape sidebar:', err.message);
    sendToBackend('SYNC_THREADS_RESULT', { account_id, threads: [] });
  } finally {
    discoverySyncInFlight = false;
    activeDiscoveryAccountKey = null;
    activeDiscoveryScanMode = null;
    const nextEntry = pendingDiscoveryScans.entries().next();
    if (!nextEntry.done) {
      const [nextAccountKey, nextScan] = nextEntry.value;
      pendingDiscoveryScans.delete(nextAccountKey);
      setTimeout(() => handleSync100Threads(nextScan).catch(() => {}), 0);
    } else if (account_id) {
      // Đóng tab discovery và tab requests tạm sau khi quét xong để tránh dư thừa nhiều tab Messenger
      const rolesToClose = isRealtimeScan
        ? [FbCrmMessengerTabRoles.roleKey(account_id, 'requests')]
        : [
            FbCrmMessengerTabRoles.roleKey(account_id, 'discovery'),
            FbCrmMessengerTabRoles.roleKey(account_id, 'requests')
          ];
      getRegisteredTab(FbCrmMessengerTabRoles.roleKey(account_id, 'chat')).then(async (chatTab) => {
        for (const tempRole of rolesToClose) {
          const tempTab = await getRegisteredTab(tempRole).catch(() => null);
          await unregisterTab(tempRole).catch(() => {});
          if (tempTab?.id && tempTab.id !== chatTab?.id) {
            await chrome.tabs.remove(tempTab.id).catch(() => {});
          }
        }
      }).catch(() => {});
    }
  }
}


// ── Hàm scrape sidebar Business Suite (chạy trong context trang) ─────────────
function scrapeBusinessSuiteSidebar() {
  const threads = [];
  const seen = new Set();

  const isSystemText = (t) => {
    if (!t || typeof t !== 'string') return true;
    const str = t.trim();
    if (str.length < 2) return true;
    const pat = /^(?:Tất cả tin nhắn|Tất cả|All messages|All|Tin nhắn trực tiếp|Direct messages|Tin nhắn|Messages|Chats?|Đoạn chat|Trò chuyện|Requests|Tin nhắn chờ|Tin nhắn đang chờ|Yêu cầu tin nhắn|(?:\d+\s+)?(?:new\s+)?message\s+requests?|Marketplace|Hộp thư đến|Hộp thư|Inbox|Chưa đọc|Unread|Đã xong|Done|Gắn dấu sao|Đã gắn dấu sao|Starred|Spam|Thư rác|Bình luận.*|Comments.*|Thông báo|Notifications|Đang hoạt động.*|Hoạt động.*|Active now|Active recently|Online|Offline|Đang|Facebook|Messenger|Meta)$/i;
    return pat.test(str);
  };

  // 1. Kiểm tra phần tử có nằm trong khung chat, bong bóng tin nhắn, hay form soạn thảo không
  // TUYỆT ĐỐI KHÔNG dùng role="region" hoặc thread_detail (vì Meta dùng cho toàn bộ layout/trang)
  function isInsideChatOrDetailPane(el) {
    if (!el) return false;
    if (el.closest('[data-message-id], [data-testid*="message"], [data-surface*="message_list"], [data-surface*="composer"], [data-scope="messages_table"], form')) {
      return true;
    }
    if (el.querySelector && el.querySelector('[role="textbox"], textarea')) {
      return true;
    }
    return false;
  }

  // 2. Tìm container gốc của sidebar danh sách hội thoại bên trái
  // Business Suite 2026+: span dòng hội thoại cũng chứa "thread_list" trong
  // data-surface (.../thread_list/thread_row/...) — phải chọn phần tử KHÔNG
  // phải dòng và thực sự chứa các dòng bên trong, nếu không scope quét sẽ sai.
  let sidebarContainer = Array.from(document.querySelectorAll('[data-surface*="thread_list"], [data-surface*="bizweb_inbox:thread_list"]'))
    .find(el => !/thread_row/.test(el.getAttribute('data-surface') || '') && el.querySelector('[data-surface*="thread_row"], a[href*="selected_item_id="], [role="row"], [role="listitem"]'))
    || document.querySelector('[data-surface*="thread_list"], [data-surface*="bizweb_inbox:thread_list"]');
  if (!sidebarContainer) {
    const searchInput = document.querySelector('input[placeholder*="Tìm kiếm" i], input[placeholder*="Search" i], input[type="search"]');
    if (searchInput) {
      let curr = searchInput.parentElement;
      while (curr && curr !== document.body) {
        if (curr.querySelector('a[href*="selected_item_id="], [role="row"], [role="listitem"], [role="gridcell"]')) {
          sidebarContainer = curr;
          break;
        }
        curr = curr.parentElement;
      }
    }
  }

  function isInsideSidebar(el) {
    if (!el || isInsideChatOrDetailPane(el)) return false;
    if (sidebarContainer && sidebarContainer.contains(el)) return true;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.left > 550) return false;
    } catch (_) {}
    return true;
  }

  // Lấy page_id & selected_item_id từ URL hiện tại (asset_id)
  const urlParams = new URLSearchParams(window.location.search);
  const pageId = urlParams.get('asset_id') || null;
  const currentSelectedItemId = urlParams.get('selected_item_id') || urlParams.get('thread_id') || null;

  // Helper trích xuất ID từ React Fiber / Props của DOM element
  function extractIdFromReact(node) {
    if (!node) return null;
    try {
      const visited = new Set();
      const candidateNodes = [node, ...Array.from(node.querySelectorAll('*')).slice(0, 20)];
      for (const el of candidateNodes) {
        const keys = Object.keys(el);
        const reactKey = keys.find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$') || k.startsWith('__reactProps$'));
        if (!reactKey) continue;

        const queue = [el[reactKey]];
        let iterations = 0;
        while (queue.length > 0 && iterations < 80) {
          iterations++;
          const curr = queue.shift();
          if (!curr || typeof curr !== 'object' || visited.has(curr)) continue;
          visited.add(curr);

          // "threadID" (D hoa) là tên prop thật trong Business Suite 2026+.
          // Bỏ prop generic "id" — nó bắt nhầm ID trang/phantử khác khiến các
          // dòng khác nhau resolve cùng một ID và bị lọc trùng còn 1 thread.
          const directProps = ['threadID', 'threadKey', 'thread_key', 'thread_id', 'threadId', 'selected_item_id', 'selectedItemId', 'recipientId', 'recipient_id', 'contactId', 'contact_id', 'psid', 'participantId', 'participant_id', 'otherUserFbId', 'threadFbid', 'thread_fbid', 'userId', 'user_id'];
          for (const p of directProps) {
            const val = curr[p];
            if (val && (typeof val === 'string' || typeof val === 'number')) {
              const strVal = String(val);
              const m = strVal.match(/(\d{12,})/);
              if (m && m[1] !== pageId) {
                return m[1];
              }
            }
          }

          if (curr.memoizedProps) queue.push(curr.memoizedProps);
          if (curr.props) queue.push(curr.props);
          if (curr.return) queue.push(curr.return);
          if (curr.child) queue.push(curr.child);
          if (curr.stateNode && typeof curr.stateNode === 'object') queue.push(curr.stateNode);
        }
      }
    } catch (e) {}
    return null;
  }

  // 1. Quét tất cả các thread container NẰM TRONG SIDEBAR DANH SÁCH HỘI THOẠI
  const candidateRows = [];
  const scope = sidebarContainer || document;

  // A. Thẻ theo link hội thoại nằm trong sidebar
  scope.querySelectorAll('a[href*="selected_item_id="], a[href*="thread_id="], a[href*="/messages/t/"]').forEach(link => {
    if (isInsideSidebar(link)) {
      const row = link.closest('[data-surface*="thread_row"], [role="row"], [role="listitem"], [role="gridcell"]') || link;
      if (!candidateRows.includes(row) && isInsideSidebar(row)) {
        candidateRows.push(row);
      }
    }
  });

  // B. Thẻ theo role hoặc data-surface nằm trong sidebar
  scope.querySelectorAll('[data-surface*="thread_row"], [data-surface*="thread_list"] > div, [data-surface*="bizweb_inbox:thread_list"] > div, [role="row"], [role="listitem"], [role="gridcell"]').forEach(el => {
    if (isInsideSidebar(el) && !candidateRows.includes(el)) {
      const h = el.clientHeight || el.offsetHeight || 0;
      const w = el.clientWidth || el.offsetWidth || 0;
      if ((h >= 36 && h <= 180 && w >= 120) || el.getAttribute('data-surface')) {
        // Span thread_row của Business Suite 2026+ là inline 0x0 — dùng ancestor
        // gần nhất có hộp hiển thị thật làm dòng để querySelector/innerText hoạt động.
        let row = el;
        if ((el.clientHeight || el.offsetHeight || 0) === 0) {
          let node = el;
          while (node && node !== document.body) {
            const nh = node.clientHeight || node.offsetHeight || 0;
            const nw = node.clientWidth || node.offsetWidth || 0;
            if (nh >= 36 && nh <= 180 && nw >= 120) { row = node; break; }
            node = node.parentElement;
          }
        }
        if (!candidateRows.includes(row) && isInsideSidebar(row)) candidateRows.push(row);
      }
    }
  });

  // C. Fallback: Quét các container cha của avatar img CHỈ NẰM TRONG SIDEBAR
  const sidebarAvatars = scope.querySelectorAll('img[src*="fbcdn.net"], img[src*="scontent"]');
  for (const img of sidebarAvatars) {
    if (!isInsideSidebar(img)) continue;
    let p = img.parentElement;
    let depth = 0;
    while (p && p !== document.body && depth < 8) {
      depth++;
      if (isInsideChatOrDetailPane(p)) break;
      const h = p.clientHeight || p.offsetHeight || 0;
      const w = p.clientWidth || p.offsetWidth || 0;
      // Phải bao trọn cả avatar lẫn text tên khách
      if (h >= 36 && h <= 180 && w >= 120 && w <= 550) {
        if (!candidateRows.includes(p) && isInsideSidebar(p)) candidateRows.push(p);
        break;
      }
      p = p.parentElement;
    }
  }

  for (const row of candidateRows) {
    try {
      if (!isInsideSidebar(row)) continue;
      let thread_id = null;

      // 1. Tìm thread_id từ các thẻ link bên trong
      const links = row.tagName === 'A' ? [row] : Array.from(row.querySelectorAll('a[href]'));
      for (const link of links) {
        const href = link.getAttribute('href') || link.href || '';
        const m1 = href.match(/selected_item_id=(\d+)/);
        if (m1 && m1[1] !== pageId) { thread_id = m1[1]; break; }
        const m2 = href.match(/[?&]thread_id=(\d+)/);
        if (m2 && m2[1] !== pageId) { thread_id = m2[1]; break; }
        const m3 = href.match(/\/messages\/(?:e2ee\/)?t\/(\d+)/);
        if (m3 && m3[1] !== pageId) { thread_id = m3[1]; break; }
      }

      // 2. Fallback: chỉ khi row thực sự là active row được chọn
      if (!thread_id && currentSelectedItemId && (
        row.getAttribute('aria-selected') === 'true' ||
        row.getAttribute('aria-current') === 'true'
      )) {
        thread_id = currentSelectedItemId;
      }

      // 3. Fallback: trích xuất từ React Fiber Props
      if (!thread_id) {
        thread_id = extractIdFromReact(row);
      }

      // 4. Fallback: quét attribute ID/data-id/data-hovercard
      if (!thread_id) {
        const hoverEls = row.querySelectorAll('[data-hovercard*="id="], [href*="id="], [href*="selected_item_id="]');
        for (const el of hoverEls) {
          const s = (el.getAttribute('data-hovercard') || '') + ' ' + (el.getAttribute('href') || '');
          const m = s.match(/(?:id=|profile\/|selected_item_id=)(\d{12,})/);
          if (m && m[1] !== pageId) {
            thread_id = m[1];
            break;
          }
        }
      }

      if (!thread_id || thread_id === pageId || seen.has(thread_id)) continue;
      seen.add(thread_id);

      // Trích xuất Tên (Name)
      let name = '';
      const titleWrapper = row.querySelector('[data-surface*="thread_title"]');
      if (titleWrapper) {
        const txt = (titleWrapper.textContent || '').trim().split('\n')[0].trim();
        if (txt && !isSystemText(txt)) name = txt;
      }
      if (!name) {
        const candidateNameEls = Array.from(row.querySelectorAll('h2, h3, h4, [role="heading"], [dir="auto"], span[style*="font-weight"], .xeuugli, strong, b'));
        for (const el of candidateNameEls) {
          let txt = (el.textContent || '').trim().split('\n')[0].trim();
          txt = txt.replace(/\s*\d+\s*(?:ngày|giờ|phút|năm|tháng|s|m|h|d|y)\s*$/i, '').trim();
          txt = txt.replace(/^(?:Bạn|You):\s*/i, '').trim();
          if (txt && !isSystemText(txt) && txt.length >= 2 && txt.length <= 80 && !/^\d+$/.test(txt)) {
            name = txt;
            break;
          }
        }
      }
      if (!name) {
        const lines = String(row.innerText || '').split(/\n+/).map(l => l.trim()).filter(Boolean);
        for (const line of lines) {
          if (!isSystemText(line) && line.length >= 2 && line.length <= 80 && !/^\d+$/.test(line) && !/^\d{1,2}:\d{2}$/.test(line)) {
            name = line;
            break;
          }
        }
      }
      if (!name || isSystemText(name)) {
        name = 'Khách hàng (' + thread_id.substring(0, 8) + ')';
      }

      // Trích xuất avatar URL
      let avatar_url = null;
      let avatar_base64 = null;
      const imgEl = row.querySelector('img[src*="fbcdn.net"], img[src*="scontent"], img.img, img');
      if (imgEl && imgEl.src && !/^data:/.test(imgEl.src) && !imgEl.src.includes('static.xx.fbcdn.net/rsrc.php')) {
        avatar_url = imgEl.src;
        if (imgEl.complete && imgEl.naturalWidth > 10) {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = imgEl.naturalWidth || 56;
            canvas.height = imgEl.naturalHeight || 56;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(imgEl, 0, 0);
            avatar_base64 = canvas.toDataURL('image/jpeg', 0.85);
          } catch (e) {}
        }
      }

      // Trích xuất last_message (tin nhắn xem trước)
      let last_message = '';
      row.querySelectorAll('span, div, p').forEach(el => {
        const txt = el.textContent.trim();
        const isSeparatorJunk = /^[\s\u00b7\u2022.\-|•·]+$/.test(txt);
        if (txt && !isSeparatorJunk && txt !== name && !txt.includes(name) && !isSystemText(txt) && txt.length > 2 && txt.length < 200 && !/^\d+\s*(?:ngày|giờ|phút|năm|s|m|h|d|y)$/i.test(txt) && !/^\d{1,2}:\d{2}$/.test(txt)) {
          if (!last_message || txt.length < last_message.length) last_message = txt;
        }
      });

      threads.push({
        thread_id,
        name,
        last_message: (last_message || '').substring(0, 200),
        is_unread: false,
        avatar_url,
        avatar_base64,
        thread_url: window.location.href,
        page_id: pageId,
        source_type: 'page_messenger'
      });
    } catch (e) {}
  }

  return threads;
}

// ── Hàm scrape sidebar Facebook (chạy trong context trang) ──────────────────
// Hàm này được inject vào tab Facebook qua chrome.scripting.executeScript
function scrapeFacebookSidebar() {
  const threads = [];
  const seen = new Set();

  const isSystemText = (t) => {
    if (!t || typeof t !== 'string') return true;
    const str = t.trim();
    if (str.length < 2) return true;
    const pat = /^(?:Tất cả tin nhắn|Tất cả|All messages|All|Tin nhắn trực tiếp|Direct messages|Tin nhắn|Messages|Chats?|Đoạn chat|Trò chuyện|Requests|Tin nhắn chờ|Tin nhắn đang chờ|Yêu cầu tin nhắn|(?:\d+\s+)?(?:new\s+)?message\s+requests?|Marketplace|Hộp thư đến|Hộp thư|Inbox|Chưa đọc|Unread|Đã xong|Done|Gắn dấu sao|Đã gắn dấu sao|Starred|Spam|Thư rác|Bình luận.*|Comments.*|Thông báo|Notifications|Đang hoạt động.*|Hoạt động.*|Active now|Active recently|Online|Offline|Đang|Facebook|Messenger|Meta)$/i;
    return pat.test(str);
  };

  // Tìm các thread item trong sidebar Messenger (bao gồm cả E2EE /messages/e2ee/t/ và chuẩn /messages/t/)
  const links = document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="/messages/requests/t/"], a[href*="/messages/requests/spam/t/"], a[href*="/messages/spam/t/"], a[href*="/messages/"], div[role="row"] a, div[role="listitem"] a');

    for (const link of links) {
    try {
      if (link.hasAttribute('data-crm-href-spoof')) continue;
      if (link.closest('[role="main"], [role="complementary"], [role="dialog"], [role="log"], [role="banner"], [data-pagelet*="ChatTab"]')) continue;
      const href = link.getAttribute('href') || '';
      const threadIdMatch = href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/);
      if (!threadIdMatch) continue;

      const thread_id = decodeURIComponent(threadIdMatch[1]);
      let thread_url = href;
      try {
        thread_url = new URL(href, window.location.origin).toString();
      } catch (e) {}
      if (!thread_id || thread_id === 't' || thread_id === 'e2ee' || thread_id === 'requests' || thread_id === 'archived') continue;
      if (seen.has(thread_id)) continue;

      // Tìm container row ở đúng phạm vi item (role="row", role="listitem" hoặc link)
      const rowContainer = link.closest('div[role="row"], div[role="listitem"]') || link;
      if (!String(rowContainer.innerText || rowContainer.textContent || '').trim()) continue;
      seen.add(thread_id);

      // 2. Trích xuất Tên (Name) thông minh — ưu tiên phần tử lá riêng biệt thay vì
      // rowContainer.innerText (khi cửa sổ Chrome chạy ẩn/thu nhỏ, innerText mất ký tự
      // xuống dòng và dán liền "Active now" + "Nguyễn Bảo Long" + "test 2").
      const PRESENCE_EXACT = /^(?:Đang|Đang hoạt động.*|Hoạt động(?:\s+\d+.*)?|Đã hoạt động.*|Active now|Active recently|Active \d+.*|Online|Offline|Unread|Chưa đọc)$/i;
      const GLUED_PRESENCE_PREFIX = /^(?:Unread(?=\p{Lu}|\s|:)\s*:?\s*|Chưa\s+đọc(?=\p{Lu}|\s|:)\s*:?\s*|Active\s+now|Active\s+recently|Active\s+\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w)(?:\s+ago)?|Đang\s+hoạt\s+động|Đã\s+hoạt\s+động(?:\s+\d+\s*(?:giây|phút|giờ|ngày|tuần)(?:\s+trước)?)?|Hoạt\s+động\s+\d+\s*(?:giây|phút|giờ|ngày|tuần)(?:\s+trước)?)\s*(?=[\p{L}])/iu;
      const SIDEBAR_SNIPPET_JUNK_RE = /^(?:trả\s*lời\s*\??|reply\s*\??|trao\s+đổi\s+thêm\s*\??|follow\s*-?\s*up\s*\??|(?:one|an?|\d+)\s+(?:rich\s+content\s+)?attachments?\s+attached\.?|(?:unread\s*|chưa\s+đọc\s*)?[^\n]{1,80}\s+(?:sent\s+you\s+a\s+message|sent\s+a\s+message|đã\s+gửi\s+(?:một\s+)?tin\s+nhắn(?:\s+cho\s+bạn)?)(?:\s*:\s*["“][\s\S]*["”])?\.?(?:\s*\d+\s*[smhdwy])?|đang gõ(?: tin nhắn)?|typing[.…]*|đã xem(?: tin nhắn)?|seen|đã nhìn(?: tin nhắn)?|xem tin nhắn|tin nhắn mới|gửi tin nhắn|hủy bỏ|đang gọi\W*|tin nhắn chưa đọc\s*:?|unread(?:\s+messages?)?\s*:?|chưa\s+đọc\s*:?)$/iu;
      const SIDEBAR_TIME_LINE_RE = /^(?:bây giờ|just now|vừa xong|vài giây|a few seconds ago|hôm qua|yesterday|thứ\s+[a-zà-ỹ]+|chủ\s+nhật|(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:,?\s+\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?)?|\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?|\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|sec|secs|m|min|mins|h|hr|hrs|d|w|y|wk|yr)(?:\s*(?:trước|ago))?)$/iu;
      const GROUP_SYSTEM_EVENT_NAME_RE = /^.{1,80}\s+(?:đã rời khỏi nhóm|left the group|đã thêm\s+.{1,80}\s+vào nhóm|added\s+.{1,80}\s+to the group|đã xóa\s+.{1,80}\s+khỏi nhóm|removed\s+.{1,80}\s+from the group|đã đặt tên nhóm|đã đổi tên nhóm|changed the group(?:\s+name)?|named the group)\.?$/iu;

      const dedupeDoubledTitle = (s) => {
        const str = String(s || '').trim();
        if (str.length >= 6 && str.length % 2 === 0 && str.slice(0, str.length / 2) === str.slice(str.length / 2)) {
          return str.slice(0, str.length / 2);
        }
        return str;
      };
      const sanitizeCandidateName = (val) => dedupeDoubledTitle(String(val || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[\u00A0\u202F\u2007]/g, ' ')
        .replace(/(?:Tin nhắn chưa đọc|Unread messages?)\s*:[\s\S]*$/iu, '')
        .split(/\n+/)[0]
        .replace(GLUED_PRESENCE_PREFIX, '')
        .replace(GLUED_PRESENCE_PREFIX, '')
        .replace(/\s+(?:sent\s+(?:you\s+)?(?:a\s+|an\s+|\d+\s+)?(?:messages?|photos?|images?|videos?|attachments?|stickers?|gifs?|voice\s+messages?|audio|files?|links?)|shared\s+(?:a\s+|an\s+)?(?:post|reel|link|photo|video|attachment)|reacted\s+[\s\S]*|called\s+you|missed\s+(?:your\s+|a\s+)?call|đã\s+gửi(?:\s+cho\s+bạn)?\s+[\s\S]*)[\s\S]*$/iu, '')
        .replace(/(?:Tin nhắn và cuộc gọi|Em chào chị|Bạn và|Các bạn|được bảo mật|hoạt động|vừa xong).*$/i, '')
        .replace(/\.\d{1,3}\s*(?:s|m|h|d|w|y|min|mins|hr|hrs|wk|yr)\s*$/iu, '')
        .replace(/\s*[·•]?\s*\d+\s*(?:ngày|giờ|phút|năm|s|sec|secs|m|min|mins|h|hr|hrs|d|w|y)(?:\s*(?:trước|ago))?.*$/i, '')
        .trim());

      const isValidCandidateName = (cand) => Boolean(
        cand
        && cand.length >= 2
        && cand.length <= 60
        && cand !== 'Đang'
        && !PRESENCE_EXACT.test(cand)
        && !SIDEBAR_SNIPPET_JUNK_LOCAL_CHECK(cand)
        && !isSystemText(cand)
        && !/^(?:Bạn|Tôi|You)\s*:/iu.test(cand)
      );
      function SIDEBAR_SNIPPET_JUNK_LOCAL_CHECK(cand) {
        return SIDEBAR_SNIPPET_JUNK_RE.test(cand) || SIDEBAR_TIME_LINE_RE.test(cand) || GROUP_SYSTEM_EVENT_NAME_RE.test(cand);
      }

      let name = '';
      const headingEls = rowContainer.querySelectorAll('h2, h3, [role="heading"]');
      for (const hEl of headingEls) {
        const cand = sanitizeCandidateName(hEl.textContent || hEl.innerText || '');
        if (isValidCandidateName(cand)) { name = cand; break; }
      }
      if (!name) {
        const leafNameEls = rowContainer.querySelectorAll('[dir="auto"], span[style*="font-weight"], span');
        for (const lEl of leafNameEls) {
          if (lEl.querySelector('div[dir="auto"], span[dir="auto"]')) continue;
          const cand = sanitizeCandidateName(lEl.textContent || '');
          if (isValidCandidateName(cand)) { name = cand; break; }
        }
      }
      if (!name) {
        const lines = String(rowContainer.innerText || '').split(/\n+/);
        for (const l of lines) {
          const cand = sanitizeCandidateName(l);
          if (isValidCandidateName(cand)) { name = cand; break; }
        }
      }
      if (!name || isSystemText(name)) {
        const rawRowTxt = String(rowContainer.innerText || rowContainer.textContent || '');
        const looksLikeGroupRow = /(?:đã rời khỏi nhóm|left the group|vào nhóm|to the group|khỏi nhóm|from the group)/iu.test(rawRowTxt);
        name = looksLikeGroupRow ? 'Nhóm chat' : ('Khách hàng (' + thread_id.substring(0, 8) + ')');
      }

      // 3. Kiểm tra trạng thái unread
      // 2026-10-03: selector cũ đo DOM thật = 0 match cả ngày (FB bỏ
      // data-testid="unread-count"/.unread). Chấm chưa đọc mới là div tròn
      // 6-16px nền xanh FB - dò hình dạng+màu, kèm aria-label (so JS regex
      // vì CSS i-flag không gập Đ/đ).
      const rawContainerText = String(rowContainer.innerText || rowContainer.textContent || '');
      let hasUnreadDot = (rowContainer.querySelector('[data-testid="unread-count"], .unread') || /(?:Tin nhắn chưa đọc|Unread messages?)\s*:/iu.test(rawContainerText)) ? true : false;
      if (!hasUnreadDot) {
        for (const el of rowContainer.querySelectorAll('[aria-label]')) {
          const lbl = (el.getAttribute('aria-label') || '').trim();
          if (/^(?:đánh dấu(?: là)? chưa đọc|mark as unread)$/i.test(lbl)) { hasUnreadDot = false; break; }
          if (/^(?:đánh dấu(?: là)? đã đọc|mark as read)$/i.test(lbl)) { hasUnreadDot = true; break; }
          if (!/đánh dấu|mark as/i.test(lbl) && /chưa đọc|unread|tin nhắn mới|new message/i.test(lbl)) { hasUnreadDot = true; break; }
        }
      }
      if (!hasUnreadDot) {
        for (const el of rowContainer.querySelectorAll('div, span, i')) {
          const w = el.offsetWidth; const h = el.offsetHeight;
          if (w < 6 || w > 16 || h < 6 || h > 16 || Math.abs(w - h) > 3) continue;
          if (el.children.length > 0 || (el.textContent || '').trim()) continue;
          if (el.closest('svg, img')) continue;
          const rTarget = typeof rowContainer !== 'undefined' ? rowContainer : row;
          const rRect = rTarget && rTarget.getBoundingClientRect ? rTarget.getBoundingClientRect() : null;
          if (rRect && rRect.width > 0 && el.getBoundingClientRect().left < rRect.left + rRect.width * 0.45) continue;
          const st = window.getComputedStyle(el);
          const radius = parseFloat(st.borderTopLeftRadius);
          if (!(Number.isFinite(radius) && radius >= Math.min(w, h) / 2)) continue;
          const bgM = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(st.backgroundColor);
          if (!bgM) continue;
          const bgAlpha = bgM[4] === undefined ? 1 : Number(bgM[4]);
          if (bgAlpha < 0.2) continue;
          if (+bgM[3] >= 175 && +bgM[1] <= 100 && +bgM[2] >= 40 && +bgM[2] <= 185) { hasUnreadDot = true; break; }
        }
      }
      // 4. Lấy đoạn tin nhắn cuối & thời gian relative
      const stripRowDecorations = (val) => String(val || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[\u00A0\u202F\u2007]/g, ' ')
        .replace(/^(?:Tin nhắn chưa đọc|Unread messages?)\s*:\s*/iu, '')
        .replace(/\s*[·•]\s*(?:trả\s*lời\s*\??|trao\s+đổi\s+thêm\s*\??|follow\s*-?\s*up\s*\??)\s*$/iu, '')
        .replace(/\s*[·•]\s*(?:bây giờ|just now|vừa xong|vài giây|a few seconds ago|hôm qua|yesterday|thứ\s+[a-zà-ỹ]+|chủ\s+nhật|mon|tue|wed|thu|fri|sat|sun|\d{1,2}:\d{2}|\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|sec|secs|m|min|mins|h|hr|hrs|d|w|y|wk|yr)(?:\s*(?:trước|ago))?)(?:\s*[·•]?\s*(?:trả\s*lời\s*\??|trao\s+đổi\s+thêm\s*\??|follow\s*-?\s*up\s*\??))?\s*$/iu, '')
        .replace(/^[\s\u00b7\u2022.\-|•·]+|[\s\u00b7\u2022.\-|•·]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      let row_time_text = '';
      const inlineTimeMatch = rawContainerText.match(/[·•]\s*((?:bây giờ|just now|vừa xong|vài giây|a few seconds ago|hôm qua|yesterday|thứ\s+[a-zà-ỹ]+|chủ\s+nhật|mon|tue|wed|thu|fri|sat|sun|\d{1,2}:\d{2}|\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y|min|mins|hr|hrs|wk|yr)(?:\s*(?:trước|ago))?))(?=\s|$|\n|[·•])/iu);
      if (inlineTimeMatch) {
        row_time_text = inlineTimeMatch[1].trim().slice(0, 24);
      }

      const spans = rowContainer.querySelectorAll('span, div[dir="auto"]');
      let last_message = '';
      for (const span of spans) {
        if (span.querySelector('span, div[dir="auto"]')) continue;
        const rawSpanTxt = String(span.textContent || '').replace(/^[\s\u00b7\u2022.\-|•·]+|[\s\u00b7\u2022.\-|•·]+$/g, '').trim();
        if (!rawSpanTxt) continue;
        if (!row_time_text && rawSpanTxt.length <= 24 && SIDEBAR_TIME_LINE_RE.test(rawSpanTxt)) {
          row_time_text = rawSpanTxt;
          continue;
        }
        const txt = stripRowDecorations(rawSpanTxt);
        if (!txt) continue;
        if (SIDEBAR_TIME_LINE_RE.test(txt) || SIDEBAR_SNIPPET_JUNK_RE.test(txt) || PRESENCE_EXACT.test(txt)) continue;
        if (txt === name || (name && txt.startsWith(name) && txt.length <= name.length + 2)) continue;
        if (!isSystemText(txt) && txt.length >= 1 && txt.length < 200) {
          last_message = (name && txt.startsWith(name) && txt.length > name.length)
            ? stripRowDecorations(txt.slice(name.length)) || txt
            : txt;
        }
      }
      if (!row_time_text) {
        row_time_text = (rawContainerText.split(/\n+/).map((l) => l.replace(/^[\s\u00b7\u2022.\-|•·]+|[\s\u00b7\u2022.\-|•·]+$/g, '').trim()).reverse().find((l) => l && l.length <= 24 && SIDEBAR_TIME_LINE_RE.test(l)) || '');
      }
      if (!last_message) {
        const lineCandidates = rawContainerText
          .replace(/((?:Tin nhắn chưa đọc|Unread messages?)\s*:)/giu, '\n$1\n')
          .split(/\n+/)
          .map(stripRowDecorations)
          .filter((l) => l && l !== name && l.length >= 1 && l.length < 200 && !SIDEBAR_TIME_LINE_RE.test(l) && !SIDEBAR_SNIPPET_JUNK_RE.test(l) && !PRESENCE_EXACT.test(l) && !isSystemText(l));
        if (lineCandidates.length > 0) {
          last_message = lineCandidates[lineCandidates.length - 1];
        }
      }

      // Icon-only Like has no text preview and Facebook may omit the unread dot.
      // Sidebar rows contain no composer quick-like control, so the exact SVG title is safe evidence.
      const sidebarLike = Array.from(rowContainer.querySelectorAll('svg title, img[alt], [aria-label], [title]')).some((el) =>
        /(?:giơ ngón tay cái|thumbs?\s*up|\blike\b|thích|👍)/i.test(String(el.textContent || el.getAttribute?.('alt') || el.getAttribute?.('aria-label') || el.getAttribute?.('title') || '').trim())
      );
      if (sidebarLike) last_message = '👍';
      if (name && last_message && last_message !== '👍' && name.length > last_message.length + 1 && name.endsWith(last_message)) {
        const trimmedName = name.slice(0, name.length - last_message.length).trim();
        if (isValidCandidateName(trimmedName)) name = trimmedName;
      }
      // Hidden/background Messenger tabs may mark the open conversation read
      // before CRM sees it. Direction is therefore more reliable than unread:
      // Facebook prefixes our own sidebar previews with Bạn:/You:.
      const preview_is_outgoing = /(?:^|[^\p{L}])(?:Bạn|Tôi|You)\s*:/iu.test(String(last_message || '').trim()) || /^(?:Bạn đã gửi|You (?:sent|shared))/iu.test(String(last_message || '').trim());
      // 5. Lấy Avatar chuẩn phạm vi ô trái của row (tránh nhặt nhầm icon seen 16px bên phải; gộp 2 vòng tròn nếu là avatar nhóm)
      let avatar_url = null;
      let avatar_base64 = null;
      const rowRectForAv = rowContainer.getBoundingClientRect ? rowContainer.getBoundingClientRect() : null;
      const mediaElements = rowContainer.querySelectorAll('img, image, [style*="background-image"]');
      const avatarCandidates = [];
      for (const el of mediaElements) {
        const er = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (rowRectForAv && rowRectForAv.width > 0 && er && er.width > 0) {
          if ((er.left - rowRectForAv.left) > Math.min(110, rowRectForAv.width * 0.42)) continue;
          if (er.width < 22 || er.height < 22) continue;
        }
        let src = el.currentSrc || el.src || el.getAttribute?.('xlink:href') || el.getAttribute?.('href') || '';
        if (!src && el.style?.backgroundImage) {
          const bgMatch = el.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
          if (bgMatch) src = bgMatch[1];
        }
        if (src && !/^(?:data:|blob:)/i.test(src) && !/\/emoji\.php|\/rsrc\.php/i.test(src) && /(?:fbcdn|scontent|facebook\.com|platform\.facebook\.com)/i.test(src)) {
          avatarCandidates.push({ el, src });
        }
      }
      if (avatarCandidates.length >= 2 && avatarCandidates[0].el.tagName === 'IMG' && avatarCandidates[1].el.tagName === 'IMG'
        && avatarCandidates[0].el.complete && avatarCandidates[1].el.complete
        && avatarCandidates[0].el.naturalWidth > 10 && avatarCandidates[1].el.naturalWidth > 10) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 64;
          const ctx = canvas.getContext('2d');
          const drawCircleImg = (img, cx, cy, r) => {
            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.clip();
            ctx.drawImage(img, cx - r, cy - r, r * 2, r * 2);
            ctx.restore();
          };
          drawCircleImg(avatarCandidates[0].el, 42, 22, 19);
          drawCircleImg(avatarCandidates[1].el, 22, 42, 19);
          avatar_base64 = canvas.toDataURL('image/png');
        } catch (e) {}
      } else if (avatarCandidates.length >= 1) {
        const first = avatarCandidates[0];
        avatar_url = first.src;
        if (first.el.tagName === 'IMG' && first.el.complete && first.el.naturalWidth > 10) {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = first.el.naturalWidth || 56;
            canvas.height = first.el.naturalHeight || 56;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(first.el, 0, 0);
            avatar_base64 = canvas.toDataURL('image/jpeg', 0.85);
          } catch (e) {}
        }
      }

      threads.push({
        thread_id,
        name,
        last_message,
        is_unread: !!hasUnreadDot,
        is_like: sidebarLike,
        preview_is_outgoing,
        row_time_text,
        avatar_url,
        avatar_base64,
        thread_url,
        is_e2ee: /\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?e2ee\/t\//.test(thread_url)
      });

      if (threads.length >= 100) break;
    } catch (e) {
      // Skip lỗi từng item
    }
  }

  return threads;
}

// ── Điều hướng/xác thực tab Facebook trước khi scrape lịch sử ──────────────

// Additive fallback for Message Requests. Request rows can expose their id in
// query parameters and wrap anchors in role=button instead of normal rows.
function scrapeMessageRequestsSidebar() {
  const currentPath = String(location.pathname || '').replace(/\/$/, '');
  if (!/^\/messages\/(?:(?:e2ee\/)?(?:requests(?:\/spam)?|spam)|(?:requests(?:\/spam)?|spam)\/e2ee)$/i.test(currentPath)) {
    return [];
  }
  const threads = [];
  const seen = new Set();
  const controls = [...document.querySelectorAll('a[href], [role="row"], [role="listitem"], [role="button"]')]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      // Ignore anchors in the open chat/main panel, top banner, or floating chat tabs.
      return rect.width > 0
        && rect.height > 0
        && rect.right > 0
        && rect.left < Math.min(680, window.innerWidth * 0.55)
        && !element.closest('[role="tab"], [role="banner"], [data-pagelet*="ChatTab"], [aria-label="Chats" i], [aria-label="Đoạn chat" i]');
    });
  const extractThread = (rawHref) => {
    const href = String(rawHref || '');
    // Chỉ chấp nhận link có chứa /requests/ hoặc /spam/ thật sự, TUYỆT ĐỐI
    // không khớp link /messages/t/ hoặc /messages/e2ee/t/ của hộp thư chính!
    const pathMatch = href.match(/\/messages\/e2ee\/(?:requests(?:\/spam)?|spam)\/t\/([^\/?#]+)/i)
      || href.match(/\/messages\/(?:requests(?:\/spam)?|spam)\/(?:e2ee\/)?t\/([^\/?#]+)/i);
    if (pathMatch) return decodeURIComponent(pathMatch[1]);
    return null;
  };
  for (const control of controls) {
    const anchors = control.tagName === 'A' ? [control] : [...control.querySelectorAll('a[href]')];
    let anchor = null;
    let threadId = null;
    for (const candidate of anchors) {
      const anchorRect = candidate.getBoundingClientRect();
      if (anchorRect.width <= 0 || anchorRect.height <= 0 || anchorRect.right <= 0
        || anchorRect.left >= Math.min(680, window.innerWidth * 0.55)) continue;
      threadId = extractThread(candidate.getAttribute('href') || candidate.href);
      if (threadId) { anchor = candidate; break; }
    }
    if (!threadId || seen.has(String(threadId))) continue;
    const row = anchor.closest('[role="row"], [role="listitem"]') || anchor;
    const rect = row.getBoundingClientRect();
    const leafTexts = [...row.querySelectorAll('h2, h3, [role="heading"], [dir="auto"], span')]
      .filter((el) => !el.querySelector('span, div[dir="auto"]'))
      .map((el) => String(el.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007\s]+/g, ' ').trim())
      .filter(Boolean);
    const lines = (leafTexts.length > 0 ? leafTexts : String(row.innerText || row.textContent || '').split(/\n+/))
      .map((line) => line.replace(/^(?:Active\s+now|Active\s+recently|Active\s+\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w)(?:\s+ago)?|Đang\s+hoạt\s+động)\s*(?=[\p{L}])/iu, '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (rect.width <= 0 || rect.height <= 0 || lines.length === 0) continue;
    const image = row.querySelector('img[src], image[href]');
    if (!image && lines.length < 2) continue;
    const systemLine = /^(?:Có thể bạn biết|Bạn có thể biết|Những người bạn có thể biết|You may know|People you may know|Spam|Thư rác|Xem thêm|See more|(?:\d+\s+)?(?:new\s+)?message\s+requests?|yêu cầu tin nhắn(?:\s+mới)?|tin nhắn (?:đang )?chờ(?:\s+mới)?|chats?|đoạn chat|trò chuyện|unread|chưa đọc|active now|active recently|active \d+.*|đang hoạt động.*|hoạt động.*|follow\s*-?\s*up\??|trao đổi thêm\??)$/iu;
    const name = lines.find((line) => !systemLine.test(line) && line.length >= 2 && line.length <= 80)
      || `Khách hàng (${String(threadId).slice(0, 8)})`;
    const lastMessage = [...lines].reverse().find((line) => line !== name && !systemLine.test(line) && line.length < 200) || '';
    const rawHref = anchor?.getAttribute('href') || anchor?.href || '';
    let threadUrl = rawHref;
    try { threadUrl = new URL(rawHref, location.origin).toString(); } catch (_) {}
    seen.add(String(threadId));
    threads.push({
      thread_id: String(threadId), name, last_message: lastMessage,
      preview_is_outgoing: /(?:^|[^\p{L}])(?:Bạn|Tôi|You)\s*:/iu.test(String(lastMessage || '').trim()) || /^(?:Bạn đã gửi|You (?:sent|shared))/iu.test(String(lastMessage || '').trim()),
      is_unread: (() => {
        // 2026-10-03: cùng bộ dò với scrapeFacebookSidebar - selector cũ chết,
        // dò chấm tròn xanh + aria-label.
        if (row.querySelector('[data-testid="unread-count"], .unread')) return true;
        for (const el of row.querySelectorAll('[aria-label]')) {
          const lbl = (el.getAttribute('aria-label') || '').trim();
          if (/^(?:đánh dấu(?: là)? chưa đọc|mark as unread)$/i.test(lbl)) return false;
          if (/^(?:đánh dấu(?: là)? đã đọc|mark as read)$/i.test(lbl)) return true;
          if (!/đánh dấu|mark as/i.test(lbl) && /chưa đọc|unread|tin nhắn mới|new message/i.test(lbl)) return true;
        }
        for (const el of row.querySelectorAll('div, span, i')) {
          const w = el.offsetWidth; const h = el.offsetHeight;
          if (w < 6 || w > 16 || h < 6 || h > 16 || Math.abs(w - h) > 3) continue;
          if (el.children.length > 0 || (el.textContent || '').trim()) continue;
          if (el.closest('svg, img')) continue;
          const rTarget = typeof rowContainer !== 'undefined' ? rowContainer : row;
          const rRect = rTarget && rTarget.getBoundingClientRect ? rTarget.getBoundingClientRect() : null;
          if (rRect && rRect.width > 0 && el.getBoundingClientRect().left < rRect.left + rRect.width * 0.45) continue;
          const st = getComputedStyle(el);
          const radius = parseFloat(st.borderTopLeftRadius);
          if (!(Number.isFinite(radius) && radius >= Math.min(w, h) / 2)) continue;
          const bgM = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(st.backgroundColor);
          if (!bgM) continue;
          const bgAlpha = bgM[4] === undefined ? 1 : Number(bgM[4]);
          if (bgAlpha < 0.2) continue;
          if (+bgM[3] >= 180 && +bgM[1] <= 90 && +bgM[2] >= 50 && +bgM[2] <= 170) return true;
        }
        return false;
      })(),
      avatar_url: image?.currentSrc || image?.src || image?.getAttribute?.('href') || null,
      avatar_base64: null, thread_url: threadUrl,
      is_e2ee: /\/messages\/(?:e2ee\/(?:requests(?:\/spam)?|spam)|(?:requests(?:\/spam)?|spam)\/e2ee|e2ee)\/t\//i.test(threadUrl)
    });
  }
  return threads;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function extractThreadIdFromMessengerUrl(url) {
  const match = String(url || '').match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
                String(url || '').match(/[?&](?:selected_item_id|thread_id)=(\d+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function normalizeMessengerUrl(url) {
  if (!url) return null;
  try {
    return new URL(url, 'https://www.facebook.com').toString();
  } catch (e) {
    return null;
  }
}

async function getCurrentThreadIdInTab(tabId) {
  try {
    const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
    const tabUrlId = extractThreadIdFromMessengerUrl(tabInfo?.url);
    if (tabUrlId) return tabUrlId;
    const res = await executeScriptWithTimeout({
      target: { tabId },
      func: () => {
        const urlMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/) ||
                         location.href.match(/[?&](?:selected_item_id|thread_id)=(\d+)/);
        if (urlMatch) return decodeURIComponent(urlMatch[1]);

        const selected = document.querySelector('[role="navigation"] [aria-selected="true"], [role="gridcell"] [aria-selected="true"], [data-surface*="thread_list"] [aria-selected="true"], [aria-selected="true"], [aria-current="page"], [aria-current="true"]');
        if (selected) {
          const links = selected.tagName === 'A' ? [selected] : Array.from(selected.querySelectorAll('a[href]'));
          for (const l of links) {
            const m = l.href?.match(/(?:selected_item_id|thread_id)=(\d+)/) || l.href?.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/);
            if (m) return m[1];
          }
        }

        return null;
      }
    }, 2000);
    return res?.[0]?.result || null;
  } catch (e) {
    return null;
  }
}

async function findThreadUrlInTab(tabId, targetThreadId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: (targetId) => {
        const links = Array.from(document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="selected_item_id="]'));
        for (const link of links) {
          const href = link.getAttribute('href') || link.href || '';
          const match = href.match(/\/messages\/(?:e2ee\/)?t\/([^\/?#]+)/) || href.match(/(?:selected_item_id|thread_id)=(\d+)/);
          if (match && decodeURIComponent(match[1]) === String(targetId)) {
            return new URL(href, location.origin).toString();
          }
        }
        return null;
      },
      args: [String(targetThreadId)]
    });
    return res?.[0]?.result || null;
  } catch (e) {
    return null;
  }
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise(resolve => {
    let done = false;
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete' && !done) {
        done = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    };
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(false);
      }
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Đọc các tên ứng viên đang hiển thị trên header khung chat Business Suite
// (so khớp danh tính sau điều hướng - không tin vào URL/aria-selected một mình).
// Trả về MẢNG dòng-text ứng viên (thứ tự trên->trái) vì header có nhiều phần tử
// data-surface, dòng đầu của wrapper có thể không phải tên khách.
async function getVisibleBizContactNames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const candidates = Array.from(document.querySelectorAll('[data-surface*="detail_column"]')).sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (Math.round(ra.top) - Math.round(rb.top)) || (Math.round(ra.left) - Math.round(rb.left));
        });
        const names = [];
        for (const el of candidates) {
          if (el.closest('[role="complementary"], aside')) continue;
          const lines = (el.textContent || '').split('\n').map((s) => s.trim()).filter(Boolean);
          for (const txt of lines.slice(0, 3)) {
            if (txt && txt.length >= 2 && txt.length <= 80 && !/^\d+$/.test(txt) && !names.includes(txt)) {
              names.push(txt);
            }
          }
          if (names.length >= 6) break;
        }
        return names;
      }
    });
    const raw = Array.isArray(results?.[0]?.result) ? results[0].result : [];
    // 2026-09-29: bo label nut hanh dong ("Chuyen den thu muc Spam"...) khoi
    // candidate ten - header cua hoi thoai lanh render nut truoc ten, tracker
    // nhat nhầm label lam ten khach roi abort ca sync (thread_route_mismatch).
    // Chi con label -> mang rong -> verifyBizHeaderIdentity roi vao nhanh
    // "khong doc duoc header" (tin vao ID) thay vi abort.
    return (typeof FbCrmPageIdentityGate !== 'undefined')
      ? FbCrmPageIdentityGate.filterCandidateNames(raw)
      : raw;
  } catch (_) { return []; }
}

function looseBizNameMatch(a, b) {
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]/g, '');
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

// Verify kiên nhẫn: SPA cập nhật URL/sidebar TRƯỚC khi header render lại tên,
// nên lần đọc đầu có thể thấy tên của hội thoại TRƯỚC. Poll tới timeoutMs;
// header không đọc được -> tin vào ID (không abort nhầm); hết giờ vẫn sai -> fail.
async function verifyBizHeaderIdentity(tabId, contactName, timeoutMs = 3500) {
  if (!contactName) return { ok: true, visible: null };
  const deadline = Date.now() + timeoutMs;
  let lastNames = [];
  while (Date.now() < deadline) {
    const names = await getVisibleBizContactNames(tabId);
    if (!names.length) return { ok: true, visible: null }; // không đọc được header -> tin vào ID
    lastNames = names;
    if (names.some((n) => looseBizNameMatch(n, contactName))) return { ok: true, visible: names[0] };
    await new Promise((r) => setTimeout(r, 350));
  }
  console.warn(`[FB Engine] [BIZ_IDENTITY] ❌ Header "${lastNames.slice(0, 2).join('" | "')}" không khớp "${contactName}" sau ${timeoutMs}ms`);
  return { ok: false, visible: lastNames[0] || null };
}

async function ensureTabOnThread(tab, targetThreadId, requestedThreadUrl, pageId = null, navigationToken = null, contactName = null, options = {}) {
  const targetId = String(targetThreadId);
  const forceCleanViewport = options?.forceCleanViewport === true;
  const isBiz = isBusinessSuiteUrl(tab.url);
  // Verify danh tính cuối cùng cho Business Suite: URL/aria-selected có thể
  // stale (khớp ID nhưng khung chat đang mount hội thoại KHÁC - reproduce
  // 2026-09-19: yêu cầu Phạm Hùng, tab đang mở Lê Kim Thanh Ngân).
  const verifyBizIdentity = async () => {
    if (!contactName) return true; // không có tên để đối chiếu -> tin vào ID
    // URL do Facebook TỰ ghi selected_item_id=<target> là bằng chứng định tuyến
    // mạnh nhất - override bộ đọc header (bộ này có thể nhặt nhãn nút hành động
    // kiểu "Chuyển đến thư mục Spam" thay vì tên khách - reproduce 2026-09-21).
    try {
      const fresh = await chrome.tabs.get(tab.id).catch(() => null);
      const urlId = String(fresh?.url || '').match(/[?&](?:selected_item_id|thread_id)=(\d+)/)?.[1];
      const allowedTargetIds = [targetId, options?.customer_uid, options?.recipientPsid].filter(Boolean).map(String);
      if (urlId && allowedTargetIds.includes(String(urlId))) return true;
    } catch (_) {}
    const verdict = await verifyBizHeaderIdentity(tab.id, contactName, 3500);
    return verdict.ok;
  };
  // URL tab là bằng chứng định tuyến chính thức: khi Facebook TỰ ghi
  // selected_item_id=<target> vào URL, hội thoại đó đã mở - tin tuyệt đối,
  // không veto bằng header (tránh race header render chậm hơn URL).
  const currentFromUrl = isBiz
    ? (String(tab.url || '').match(/[?&](?:selected_item_id|thread_id)=(\d+)/)?.[1] || null)
    : extractThreadIdFromMessengerUrl(tab.url);
  const currentFromPage = currentFromUrl || await getCurrentThreadIdInTab(tab.id);
  const validTargetIds = [targetId, options?.customer_uid, options?.recipientPsid].filter(Boolean).map(String);
  if (isBiz) {
    logBsDom('ENSURE_CURRENT_THREAD', 'Kiểm tra thread hiện tại của tab', {
      targetId,
      validTargetIds,
      currentFromUrl,
      currentFromPage,
      tabUrl: tab.url,
      contactName
    });
  }
  const alreadyOnTarget = validTargetIds.includes(String(currentFromPage));
  if ((!forceCleanViewport || alreadyOnTarget) && (alreadyOnTarget || (isBiz && contactName && looseBizNameMatch(contactName, await getVisibleBizContactNames(tab.id).then(n => n[0] || ''))))) {
    if (isBiz) {
      if (currentFromUrl && validTargetIds.includes(String(currentFromUrl))) return true; // URL khớp -> Facebook đã route đúng
      return await verifyBizIdentity();
    }
    return true;
  }

  // Business Suite keeps its existing routing path. Personal-navigation tokens
  // deliberately do not affect Page tabs.
  if (isBiz) {
    const pId = pageId || (tab.url?.match(/[?&]asset_id=(\d+)/)?.[1] || null);
    if (!pId) {
      logBsDom('NAV_MISSING_PAGE_ID', 'Không thể chuyển Business Suite thread vì thiếu page_id', { targetId });
      console.warn('[FB Engine] Không thể chuyển Business Suite thread vì thiếu page_id:', targetId);
      return false;
    }

    // 1. Thử Fast DOM click trong sidebar của Business Suite trước
    try {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (tid, name) => {
          const links = Array.from(document.querySelectorAll('a[href*="selected_item_id="], [role="row"] a, [role="listitem"] a, [data-surface*="thread_list"] a'));
          let link = links.find(a => {
            const href = a.getAttribute('href') || a.href || '';
            return href.includes(`selected_item_id=${tid}`);
          });

          if (!link && name) {
            const cleanName = name.trim().toLowerCase();
            const sidebar = document.querySelector('[role="navigation"]') || 
                            document.querySelector('[data-surface*="thread_list"]') || 
                            document.querySelector('div[role="grid"]') || 
                            document.body;
            const nodes = Array.from(sidebar.querySelectorAll('span, div'));
            const matchingNode = nodes.find(el => {
              const text = (el.textContent || '').trim().toLowerCase();
              return text === cleanName && el.children.length === 0;
            });
            if (matchingNode) {
              link = matchingNode.closest('a[href]') || matchingNode.closest('[role="row"]') || matchingNode.closest('[role="listitem"]') || matchingNode.closest('div[tabindex]');
            }
          }

          if (link) {
            if (typeof link.click === 'function') link.click();
            link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            return { ok: true, type: 'dom_biz_sidebar_click' };
          }
          return { ok: false, availableLinksCount: links.length };
        },
        args: [targetId, contactName]
      });

      logBsDom('SIDEBAR_CLICK_RESULT', 'Kết quả tìm và click sidebar hội thoại', {
        targetId,
        contactName,
        clicked: clicked?.[0]?.result
      });

      if (clicked?.[0]?.result?.ok) {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          await delay(200);
          const currentId = await getCurrentThreadIdInTab(tab.id);
          if (String(currentId) === targetId) {
            // URL/aria khớp chưa đủ - header phải khớp tên mới tin SPA đã đổi hội thoại
            if (!(await verifyBizIdentity())) break;
            logBsDom('SIDEBAR_NAV_SUCCESS', `Chuyển thread ${targetId} thành công qua click sidebar`);
            console.log(`[FB Engine] ✅ Navigation Business Suite tới thread ${targetId} thành công (dom_biz_sidebar_click)`);
            return true;
          }
        }
      }
    } catch (e) {
      logBsDom('SIDEBAR_NAV_ERROR', 'Fast Business Suite DOM navigation thất bại', { error: e.message });
      console.warn('[FB Engine] Fast Business Suite DOM navigation thất bại, fallback sang tabs.update:', e.message);
    }

    const targetBizUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(pId)}&mailbox_id=${encodeURIComponent(pId)}&selected_item_id=${encodeURIComponent(targetId)}&thread_type=FB_MESSAGE`;
    try {
      logBsDom('NAVIGATE_BIZ_URL', 'Fallback tabs.update sang targetBizUrl', { targetBizUrl });
      const loadPromise = waitForTabComplete(tab.id, 8000);
      await chrome.tabs.update(tab.id, { url: targetBizUrl });
      await Promise.race([loadPromise, delay(4500)]);
      await delay(1500);

      const currentId = await getCurrentThreadIdInTab(tab.id);
      if (String(currentId) === targetId) return await verifyBizIdentity();
      logBsDom('NAV_FAILED_MATCH', `Chưa vào đúng thread. requested=${targetId}, current=${currentId || 'unknown'}`);
      console.warn(`[FB Engine] Business Suite chưa vào đúng thread. requested=${targetId}, current=${currentId || 'unknown'}`);
      return false;
    } catch (e) {
      logBsDom('NAV_UPDATE_ERROR', 'Không thể chuyển Business Suite tab sang thread', { error: e.message });
      console.warn('[FB Engine] Không thể chuyển Business Suite tab sang thread:', targetId, e.message);
      return false;
    }
  }

  // Personal Messenger: try fast SPA navigation (DOM or dynamic <a> click) first
  // to avoid destroying tab JS state with unnecessary full-page reloads.
  const isMessengerTab = tab.url && /\/messages(?:\/|$|\?)/.test(tab.url);
  const requestedUrlThreadId = extractThreadIdFromMessengerUrl(requestedThreadUrl);
  const trustedRequestedThreadUrl = requestedUrlThreadId && String(requestedUrlThreadId) === targetId
    ? requestedThreadUrl
    : null;
  if (requestedThreadUrl && !trustedRequestedThreadUrl) {
    console.warn(`[FB Engine] Ignore stale thread_url. requested=${targetId}, urlThread=${requestedUrlThreadId || 'unknown'}`);
  }
  const targetPath = trustedRequestedThreadUrl
    ? (new URL(trustedRequestedThreadUrl, 'https://www.facebook.com')).pathname
    : `/messages/t/${encodeURIComponent(targetId)}/`;

  // A thread switch requested by CRM must not reuse the old React viewport.
  // Go through the canonical route below in that case; SPA link click may
  // update location.href before it replaces the mounted message rows.
  if (isMessengerTab && !forceCleanViewport) {
    try {
      if (!isPersonalNavigationCurrent(navigationToken)) return false;
      const clicked = await executeScriptWithTimeout({
        target: { tabId: tab.id },
        func: (tid, reqUrl) => {
          const prevMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i);
          const prevThreadId = prevMatch ? decodeURIComponent(prevMatch[1]) : '';
          if (prevThreadId !== String(tid)) {
            const mainEl = document.querySelector('div[role="main"]');
            if (mainEl) {
              const staleTag = prevThreadId || '__stale_previous_thread__';
              for (const oldRow of mainEl.querySelectorAll('div[role="row"], div[role="article"], [data-message-id]')) {
                if (!oldRow.dataset.crmThreadId) oldRow.dataset.crmThreadId = staleTag;
              }
            }
          }
          const links = Array.from(document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"]'))
            .filter((a) => !a.closest('[role="main"], [role="complementary"], [role="dialog"], [role="log"]'));
          const link = links.find((anchor) => {
            const href = anchor.getAttribute('href') || anchor.href || '';
            const match = href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i);
            return match && String(decodeURIComponent(match[1])) === String(tid);
          });

          if (link) {
            if (typeof link.click === 'function') link.click();
            else link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            return { ok: true, type: 'dom_sidebar_click' };
          }

          const targetPath = reqUrl
            ? (new URL(reqUrl, location.origin)).pathname
            : `/messages/t/${encodeURIComponent(tid)}/`;

          // Sidebar ao hoa: row thread dich thuong KHONG render (1000+
          // threads) -> khong co link de click. Muon href cua 1 link sidebar
          // dang co thanh link dich roi click: router SPA bat click <a> va
          // dieu huong ngay tai cho. Gắn cờ data-crm-href-spoof và trả lại
          // savedHref ngay tick 0ms để observer sidebar KHÔNG BAO GIỜ đọc nhầm
          // avatar/preview của dòng donor (#1) gán sang hội thoại đích!
          const donor = links.find((a) => typeof a.click === 'function');
          if (donor) {
            const savedHref = donor.getAttribute('href');
            donor.setAttribute('data-crm-href-spoof', '1');
            donor.setAttribute('href', targetPath);
            try {
              donor.click();
            } finally {
              setTimeout(() => {
                try {
                  donor.setAttribute('href', savedHref);
                  donor.removeAttribute('data-crm-href-spoof');
                } catch (_) {}
              }, 0);
            }
            return { ok: true, type: 'href_spoof_click' };
          }

          window.location.href = targetPath;
          return { ok: true, type: 'location_assign' };
        },
        args: [targetId, trustedRequestedThreadUrl]
      });

      if (clicked?.[0]?.result?.ok) {
        const deadline = Date.now() + 4000;
        let navOk = false;
        let lastSeenId = null;
        while (Date.now() < deadline) {
          if (!isPersonalNavigationCurrent(navigationToken)) return false;
          await delay(200);
          lastSeenId = await getCurrentThreadIdInTab(tab.id);
          if (String(lastSeenId) === targetId) { navOk = true; break; }
        }
        bgDebug({ stage: 'SPA_NAV', type: clicked[0].result.type, ok: navOk, current: String(lastSeenId || '').substring(0, 24), target: String(targetId).substring(0, 24) });
        if (navOk) {
          console.log(`[FB Engine] ✅ Navigation tới thread ${targetId} thành công (${clicked[0].result.type})`);
          return true;
        }
      }
    } catch (e) {
      console.warn('[FB Engine] Fast SPA navigation thất bại, fallback sang tabs.update:', e.message);
    }
  }

  // Fallback: full-page update if tab was not on /messages or SPA routing did not update location.href
  const canonicalUrl = trustedRequestedThreadUrl || `https://www.facebook.com/messages/t/${encodeURIComponent(targetId)}`;
  try {
    if (!isPersonalNavigationCurrent(navigationToken)) return false;
    const loadPromise = waitForTabComplete(tab.id, 8000);
    await chrome.tabs.update(tab.id, { url: canonicalUrl });
    await Promise.race([loadPromise, delay(4000)]);
    const deadline = Date.now() + 4800;
    let navOk = false;
    let lastSeenId = null;
    while (Date.now() < deadline) {
      if (!isPersonalNavigationCurrent(navigationToken)) return false;
      lastSeenId = await getCurrentThreadIdInTab(tab.id);
      if (String(lastSeenId) === targetId) { navOk = true; break; }
      await delay(150);
    }
    bgDebug({ stage: 'NAV_FALLBACK', ok: navOk, current: String(lastSeenId || '').substring(0, 24), target: String(targetId).substring(0, 24) });
    if (navOk) {
      console.log(`[FB Engine] ✅ Personal Messenger đã vào đúng thread ${targetId} via tabs.update`);
      return true;
    }
  } catch (e) {
    console.warn('[FB Engine] Điều hướng URL Messenger cá nhân thất bại:', targetId, e.message);
  }

  return false;
}

// ── Đồng bộ lịch sử tin nhắn của 1 hội thoại cụ thể ────────────────────────
async function dispatchTrustedMouseClick(tabId, point) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    return true;
  } catch (error) {
    console.warn('[FB Engine] Trusted message-request click failed:', error.message);
    return false;
  } finally {
    try { await chrome.debugger.detach(target); } catch (_) {}
  }
}

async function inspectMessageRequestControls(tabId) {
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
      const actionLabels = new Map([
        ['chấp nhận', 'accept'], ['accept', 'accept'],
        ['tiếp tục', 'continue'], ['continue', 'continue'],
        ['xóa', 'delete'], ['delete', 'delete'],
        ['chặn', 'block'], ['block', 'block'],
        ['từ chối', 'decline'], ['decline', 'decline'], ['reject', 'decline'],
        ['từ chối yêu cầu', 'decline'], ['từ chối kết bạn', 'decline'],
        ['decline request', 'decline'], ['ignore', 'decline']
      ]);
      // Also detect buttons whose label starts with 'từ chối' (covers all variants)
      const declinePrefixTest = (label) => label.startsWith('từ chối') || label.startsWith('decline') || label.startsWith('reject');
      const visible = (element) => {
        if (!element || element.closest('[aria-hidden="true"]')) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 20 && rect.height > 20 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const controls = [];
      for (const element of document.querySelectorAll('button, [role="button"], a[role="button"]')) {
        if (!visible(element)) continue;
        const labels = [element.innerText, element.textContent, element.getAttribute('aria-label'), element.getAttribute('title')];
        const action = labels.map(normalize).map((label) => actionLabels.get(label) || (declinePrefixTest(label) ? 'decline' : undefined)).find(Boolean);
        if (!action) continue;
        const rect = element.getBoundingClientRect();
        controls.push({ action, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, inDialog: Boolean(element.closest('[role="dialog"][aria-modal="true"]')) });
      }
      const unique = [];
      for (const control of controls) {
        if (!unique.some((item) => item.action === control.action)) unique.push(control);
      }
      const pageText = normalize(document.body?.innerText);
      const contactUnavailable = /không (?:thể|còn) liên lạc|can't (?:contact|message)|cannot (?:contact|message)/i.test(pageText);
      return { controls: unique, contactUnavailable, href: location.href };
    }
  });
  return result?.[0]?.result || { controls: [], contactUnavailable: false };
}

async function handleMessageRequestAction(data) {
  const requestId = String(data.request_id || '');
  const threadId = String(data.external_thread_id || data.thread_id || '');
  const accountId = String(data.account_id || user_id || '');
  const action = String(data.action || 'query');
  const reply = (payload) => sendToBackend('MESSAGE_REQUEST_ACTION_RESULT', {
    request_id: requestId, thread_id: data.thread_id || threadId, action, ...payload
  });
  if (!requestId || !threadId || !accountId || !['query', 'accept', 'continue', 'delete', 'block', 'decline'].includes(action)) {
    reply({ success: false, error: 'INVALID_MESSAGE_REQUEST_ACTION' });
    return;
  }
  try {
    const tab = await ensureRoleMessengerTab(accountId, 'request_action');
    if (!tab?.id) throw new Error('Không tìm thấy tab Messenger của tài khoản.');
    await chrome.tabs.update(tab.id, { active: true }).catch(() => null);
    const navigationToken = beginPersonalNavigation(accountId);
    const onThread = await ensureTabOnThread(tab, extractBareThreadId(threadId), data.thread_url || null, null, navigationToken, data.contact_name || null);
    if (!onThread) throw new Error('Không mở đúng được hội thoại Tin nhắn chờ trên Messenger.');
    let snapshot = { controls: [], contactUnavailable: false };
    for (let attempt = 0; attempt < 12; attempt += 1) {
      snapshot = await inspectMessageRequestControls(tab.id);
      if (snapshot.controls.length || snapshot.contactUnavailable) break;
      await delay(250);
    }
    if (action === 'query') {
      reply({ success: true, available_actions: snapshot.controls.map((control) => control.action), contact_unavailable: snapshot.contactUnavailable });
      return;
    }
    const requestedControl = snapshot.controls.find((control) => control.action === action)
      || (action === 'accept' ? snapshot.controls.find((control) => control.action === 'continue') : null)
      || (action === 'decline' ? snapshot.controls.find((control) => control.action !== 'accept' && control.action !== 'continue') : null);
    if (!requestedControl) throw new Error(`Messenger hiện không có nút ${action} cho hội thoại này.`);
    if (!await dispatchTrustedMouseClick(tab.id, requestedControl)) throw new Error('Không thể gửi cú bấm tin cậy tới Messenger.');
    await delay(450);
    const confirmation = await inspectMessageRequestControls(tab.id).catch(() => ({ controls: [] }));
    const confirmationControl = confirmation.controls.find((control) => control.action === action && control.inDialog);
    if (confirmationControl) {
      if (!await dispatchTrustedMouseClick(tab.id, confirmationControl)) throw new Error('Không thể xác nhận thao tác trên Messenger.');
      await delay(500);
    }
    const after = await inspectMessageRequestControls(tab.id).catch(() => ({ controls: [] }));
    reply({ success: true, available_actions: after.controls.map((control) => control.action), contact_unavailable: Boolean(after.contactUnavailable) });
  } catch (error) {
    reply({ success: false, error: error.message || 'MESSAGE_REQUEST_ACTION_FAILED' });
  }
}

// 2026-09-30 (Phase 2 - ngân sách tab page cho máy 8GB): track thời gian sync
// gần nhất từng page + ngân sách tab page mở đồng thời.
const lastPageSyncAt = new Map(); // pageId -> ms
// CHẶN process.env ở đây (2026-10-01): service worker chạy trong Chrome nên
// KHÔNG có biến process - dòng `Number(process.env...)` cũ làm SW chết ngay
// lúc nạp với "process is not defined" => extension không bao giờ nối được
// WebSocket, account kẹt "Chưa kết nối" vĩnh viễn dù restart server (đã để
// lọt qua vì node --check/unit test đều chạy trong Node - nơi có process).
// Giữ hằng số; nếu cần cấu hình động thì server đọc env rồi đẩy xuống
// extension bằng message (mẫu sẵn có: SET_SIDEBAR_SYNC_WINDOW).
const PAGE_TAB_BUDGET = 5;

const historyTabActivity = new Map();
function beginHistoryTabUse(accountId) {
  const key = String(accountId);
  const state = historyTabActivity.get(key) || { active: 0, timer: null };
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.active += 1;
  state.generation = (state.generation || 0) + 1;
  historyTabActivity.set(key, state);
  return () => {
    state.active -= 1;
    if (state.active) return;
    // Idle starts AFTER the last scan, including navigation/hydration, ends.
    const generation = state.generation;
    state.timer = setTimeout(async () => {
      const isIdle = () => historyTabActivity.get(key) === state && state.generation === generation && !state.active && !bulkHistorySyncInFlight;
      if (!isIdle()) return;
      try {
        const histRole = FbCrmMessengerTabRoles.roleKey(accountId, 'history');
        const histTab = await getRegisteredTab(histRole);
        const chatTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(accountId, 'chat'));
        if (!isIdle() || manualHistoryTabOwners.has(histTab?.id)) return;
        if (histTab?.id && histTab.id !== chatTab?.id) {
          await unregisterTab(histRole);
          if (isIdle() && !manualHistoryTabOwners.has(histTab.id)) {
            await chrome.tabs.remove(histTab.id).catch(() => {});
          }
        }
      } catch (_) {}
    }, 5000);
  };
}

async function handleSyncThreadMessages({ account_id, thread_id, external_thread_id = null, thread_url, page_id = null, mode = 'initial', cursor = null, contact_name = null, reason = null, allow_navigation = false, scroll_delta = 0, _history_tab_id = null }) {
  console.log(`[FB Engine] 🔄 Sync lịch sử tin nhắn cho thread: ${thread_id} (${contact_name || 'unknown'}, account=${account_id || user_id}) mode=${mode}`);
  if (!thread_id) return;
  bgDebug({ stage: 'SYNC_THREAD_START', thread: String(thread_id || '').substring(0, 24), mode, reason: reason || null, allow_nav: allow_navigation === true });
  const allowedReasons = new Set(['crm_navigation', 'crm_scroll_older', 'crm_scroll_viewport', 'initial_sweep', 'manual_resync', 'history_retry', 'sidebar_incoming', 'sidebar_catchup', 'sidebar_fresh_repeat', 'sidebar_outgoing']);
  // 2026-10-03: tab history CÁ NHÂN chỉ di chuyển theo thao tác operator
  // (click hội thoại / kéo lên đầu / resync) và retry của các job đó.
  // sidebar_incoming + initial_sweep chỉ còn hợp lệ cho thread Page - lane
  // Page dùng tab Business Suite riêng. Preview + bump tin khách đã chạy ở
  // server; nội dung đầy đủ sync khi operator click/kéo hoặc khi hội thoại
  // đang mở sẵn ở tab chat (observer bắt trực tiếp).
  const pageOnlyReasons = new Set();
  const baseReason = FbCrmMessengerTabRoles.stripSyncReasonSuffix(reason);
  if (!_history_tab_id && (allow_navigation !== true || !allowedReasons.has(baseReason)
    || (!page_id && pageOnlyReasons.has(baseReason)))) {
    bgDebug({ stage: 'SYNC_SKIP', why: pageOnlyReasons.has(baseReason) ? 'personal_history_tab_idle' : 'navigation_not_authorized', thread: String(thread_id || '').substring(0, 24), reason: reason || null });
    sendToBackend('THREAD_MESSAGES_SYNCED', {
      account_id: account_id || user_id,
      thread_id,
      messages: [],
      reason: 'navigation_not_authorized',
      mode,
      cursor
    });
    return;
  }
  // If user has explicitly clicked a thread, the history tab is locked to it.
  // Background sync for any OTHER thread must not navigate the history tab —
  // but only during the 30s click window, otherwise threads the operator never
  // clicks would never sync their messages (images/videos included).
  const isUserDrivenReason = ['crm_navigation', 'crm_scroll_older', 'crm_scroll_viewport'].includes(baseReason);
  const activePersonalSendLock = !page_id && (personalOutboundSendActiveCount > 0 || Date.now() < personalOutboundSendLockUntil);
  if (activePersonalSendLock && !isUserDrivenReason) {
    bgDebug({ stage: 'SYNC_SKIP', why: 'outbound_send_in_flight', thread: String(thread_id || '').substring(0, 24) });
    sendToBackend('THREAD_MESSAGES_SYNCED', {
      account_id: account_id || user_id,
      thread_id,
      messages: [],
      reason: 'navigation_locked_by_user_selection',
      mode,
      cursor
    });
    return;
  }
  // Tab 'chat' phục vụ hội thoại operator đang xem (crm_navigation), còn tab
  // 'history' độc lập phục vụ đồng bộ nền (sidebar_incoming). Không khóa
  // sidebar_incoming trên tab 'history' khi operator đang xem hội thoại khác,
  // nếu không ảnh/video của khách khác sẽ không thể tự đồng bộ nền.
  if (!_history_tab_id && !page_id && !isUserDrivenReason && baseReason !== 'sidebar_incoming'
    && userNavigationLockThreadId
    && Date.now() < userNavigationLockUntil
    && userNavigationLockThreadId !== String(thread_id || '')) {
    console.log(`[FB Engine] [NAV_LOCK] Skipping background sync for thread=${thread_id} — history tab locked to ${userNavigationLockThreadId}`);
    bgDebug({ stage: 'SYNC_SKIP', why: 'locked_by_user_selection', thread: String(thread_id || '').substring(0, 24), locked_to: String(userNavigationLockThreadId || '').substring(0, 24) });
    sendToBackend('THREAD_MESSAGES_SYNCED', {
      account_id: account_id || user_id,
      thread_id,
      messages: [],
      reason: 'navigation_locked_by_user_selection',
      mode,
      cursor
    });
    return;
  }
  if (page_id && !isUserDrivenReason) {
    const pid = String(page_id);
    const lockedUntil = pageNavigationLockUntil.get(pid) || 0;
    const lockedThread = pageNavigationLockThreadId.get(pid);
    if (Date.now() < lockedUntil && lockedThread && lockedThread !== String(thread_id || '')) {
      console.log(`[FB Engine] [PAGE_NAV_LOCK] Skipping background sync for thread=${thread_id} on page=${pid} — tab locked to ${lockedThread}`);
      bgDebug({ stage: 'SYNC_SKIP', why: 'page_locked', thread: String(thread_id || '').substring(0, 24) });
      sendToBackend('THREAD_MESSAGES_SYNCED', {
        account_id: account_id || user_id,
        thread_id,
        page_id: pid,
        messages: [],
        reason: 'page_locked_by_user_action',
        mode,
        cursor
      });
      return;
    }
  }
  const targetAcc = account_id || user_id;
  if (page_id) lastPageSyncAt.set(String(page_id), Date.now());
  const navigationThreadId = extractBareThreadId(external_thread_id || thread_id);
  const isRequestSurfaceUrl = /\/messages\/(?:(?:e2ee\/)?(?:requests|spam)|(?:requests|spam)\/e2ee)(?:\/|\?)/i.test(String(thread_url || ''));
  const usesVisibleCrmTab = !page_id && !_history_tab_id && !isRequestSurfaceUrl
    && ['crm_navigation', 'crm_scroll_older', 'crm_scroll_viewport'].includes(baseReason);
  const navigationToken = (page_id || _history_tab_id)
    ? null
    : beginPersonalNavigation(`${targetAcc}:history`);

  // Cover early navigation returns and exceptions as well as the parser.
  const releaseHistoryTabUse = !page_id ? beginHistoryTabUse(targetAcc) : () => {};
  try {
  // Page threads use the exact Business Suite asset. Personal threads always
  // go through ensureFacebookMessagesTab, which validates c_user/account_id;
  // never trust an arbitrary active Messenger tab.
  // Tuyệt đối KHÔNG điều hướng tab 'chat' chính vào URL /messages/requests/... để tránh
  // làm cột danh sách hội thoại chính trên Chrome tự nhảy sang giao diện Tin nhắn chờ.
  let tab = _history_tab_id
    ? await chrome.tabs.get(_history_tab_id).catch(() => null)
    : page_id
      ? await getBusinessSuiteTab(page_id)
      : isRequestSurfaceUrl
        ? (await ensureRoleMessengerTab(targetAcc, 'requests', { freshOnly: true }) || await ensureRoleMessengerTab(targetAcc, 'history'))
        : usesVisibleCrmTab
          ? await ensureRoleMessengerTab(targetAcc, 'chat')
          : await ensureRoleMessengerTab(targetAcc, 'history');

  if (!tab && page_id) {
    // 2026-09-30 (Phase 2): ngân sách tab page - trước khi tạo tab mới, đuổi
    // tab page idle lâu nhất không được sync (không đuổi tab đang hiển thị).
    // Tab bị đuổi sẽ tự mở lại khi lượt quét của page đó tới.
    try {
      const bsTabs = await new Promise((resolve) => {
        chrome.tabs.query({ url: ['*://business.facebook.com/*'] }, (result) => resolve(result || []));
      });
      const eviction = FbCrmTabAudit.pickPageTabEviction({
        tabs: bsTabs,
        targetPageId: page_id,
        budget: PAGE_TAB_BUDGET,
        lastSyncAtMs: Object.fromEntries(lastPageSyncAt)
      });
      if (eviction?.tabId != null) {
        await unregisterTab(`page:${eviction.pageId}`).catch(() => {});
        await chrome.tabs.remove(eviction.tabId).catch(() => {});
        console.log(`[FB Engine] [PAGE_TAB_BUDGET] Evicted page ${eviction.pageId} tab=${eviction.tabId} (budget=${PAGE_TAB_BUDGET})`);
      }
    } catch (_) {}
    const pageTargetUrl = thread_url || `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(page_id)}&mailbox_id=${encodeURIComponent(page_id)}&selected_item_id=${encodeURIComponent(navigationThreadId)}&thread_type=FB_MESSAGE`;
    tab = await new Promise((resolve) => {
      chrome.tabs.create({ url: pageTargetUrl, active: false }, (createdTab) => {
        if (createdTab?.id) {
          registerTab(`page:${page_id}`, createdTab.id).catch(() => {});
          chrome.tabs.update(createdTab.id, { pinned: true }).catch(() => {});
        }
        resolve(createdTab);
      });
    });
    if (tab?.id) await Promise.race([waitForTabComplete(tab.id, 12000), delay(3500)]);
  }
  if (!tab) {
    console.warn('[FB Engine] Không có/tạo được Chrome tương ứng để sync thread messages.');
    sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'no_background_tab', mode, cursor });
    return;
  }

  if (!isPersonalNavigationCurrent(navigationToken)) {
    sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'navigation_superseded', mode, cursor });
    return;
  }
  const isScrollingOlderHistory = mode === 'older' || Number(scroll_delta) > 0 || bulkHistorySyncInFlight;
  const manualHistoryOwner = isScrollingOlderHistory ? (navigationToken?.sequence || Date.now()) : null;
  if (isScrollingOlderHistory && manualHistoryOwner != null) manualHistoryTabOwners.set(tab.id, manualHistoryOwner);
  const lastCrmThreadId = usesVisibleCrmTab ? String(crmHistoryThreadByTab.get(tab.id) || '') : '';
  const forceCleanViewport = false; // SPA click already stamps stale rows with dataset.crmThreadId; avoid 15s full page reloads on every click.
  const releaseManualHistoryOwner = () => {
    if (manualHistoryOwner != null && manualHistoryTabOwners.get(tab.id) === manualHistoryOwner) {
      manualHistoryTabOwners.delete(tab.id);
    }
  };
  // 2026-09-29: Focus the page's Business Suite tab before scanning. Chrome
  // throttles rendering of background tabs, which stretched each scan cycle
  // to 20-40s and blew the lane deadline mid-scan - successful batches were
  // still reported as extension_history_timeout (reproduce: SW console log,
  // batch committed then deadline fired for the same thread). Focusing the
  // per-page tab is also the requested UX: the operator sees which
  // conversation is being synced.
  if (page_id && tab && tab.id != null) {
    // Nhịp chuyển tab gom về một điểm: tối đa 1 lần/5s, Messenger ưu tiên.
    // Click của operator vẫn chuyển ngay (immediate).
    requestTabActivation(tab.id, { immediate: isUserDrivenReason });
    // Chỉ bật cửa sổ Chrome lên trên CRM khi người dùng chủ động click
    // thread. Sync nền (sidebar_incoming/initial_sweep/retry) không được
    // giật cửa sổ Chrome mỗi lần khách nhắn - tab vẫn active trong cửa sổ
    // nên Chrome render đầy đủ, không bị throttle (reproduce 2026-09-30:
    // khách nhắn là Chrome nhảy lên che mất CRM).
    
  } else if (!page_id && !usesVisibleCrmTab && tab && tab.id != null
    && ['sidebar_incoming', 'initial_sweep', 'history_retry', 'manual_resync'].includes(baseReason)) {
    // Tab Messenger cá nhân là "tab nhà": request active của nó đè request
    // Page đang chờ, không giật cửa sổ Chrome (chỉ tabs.update nội bộ).
    // immediate vì job ĐANG chạy cần render media ngay, đợi gap 5s là
    // Messenger throttle làm blob/data-url không mount -> ảnh/video mất.
    requestTabActivation(tab.id, { isMessengerHome: true, immediate: true });
  }
  const onTargetThread = await ensureTabOnThread(
    tab,
    navigationThreadId,
    thread_url,
    page_id,
    navigationToken,
    contact_name,
    { forceCleanViewport }
  )
    .catch((error) => {
      console.warn('[FB Engine] Messenger navigation failed:', error?.message || error);
      return false;
    });
  if (!isPersonalNavigationCurrent(navigationToken)) {
    bgDebug({ stage: 'SYNC_ABORT', why: 'navigation_superseded', thread: String(thread_id || '').substring(0, 24), mode });
    console.log(`[FB Engine] Bỏ sync thread ${thread_id}: đã có click Messenger cá nhân mới hơn.`);
    sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'navigation_superseded', mode, cursor });
    releaseManualHistoryOwner();
    return;
  }
  let currentTabThreadId = await getCurrentThreadIdInTab(tab.id);
  // 2026-09-29: Facebook ghi selected_item_id vao URL TRE tren hoi thoai lanh
  // (chua tung mo) - doc 1 lan tra null va day ca sync vao nhanh header fallback.
  // Thu lai toi da 2 lan x 1s cho page thread va 3 lan x 500ms cho ca nhan truoc khi cham dich.
  if (String(currentTabThreadId || '') !== String(navigationThreadId || '')) {
    const maxAttempts = page_id ? 2 : 3;
    const waitMs = page_id ? 1000 : 500;
    for (let attempt = 0; attempt < maxAttempts && String(currentTabThreadId || '') !== String(navigationThreadId || ''); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (!isPersonalNavigationCurrent(navigationToken)) break;
      currentTabThreadId = await getCurrentThreadIdInTab(tab.id);
    }
  }
  const updatedTab = await chrome.tabs.get(tab.id).catch(() => tab);

  console.log(`[DOM Sync Verification] requested thread: ${thread_id} | current Facebook URL: ${updatedTab?.url || tab.url} | current thread id: ${currentTabThreadId}`);

  if (onTargetThread) crmHistoryThreadByTab.set(tab.id, navigationThreadId);

  // Page thread yêu cầu danh tính NGHIÊM NGẶT: URL (Facebook tự ghi
  // selected_item_id khi mở hội thoại) là bằng chứng chính - khớp là ĐỦ, không
  // phụ thuộc onTargetThread (verify header có thể nhặt nhầm nhãn nút hành
  // động kiểu "Chuyển đến thư mục Spam" - reproduce 2026-09-21). Chỉ khi URL
  // không có ID mới dùng header làm bằng chứng phụ.
  let pageIdentityOk = true;
  let routeDetail = null;
  if (page_id) {
    if (currentTabThreadId != null && String(currentTabThreadId) === String(navigationThreadId)) {
      pageIdentityOk = true;
    } else if (contact_name) {
      const verdict = await verifyBizHeaderIdentity(tab.id, contact_name, 10000);
      pageIdentityOk = verdict.ok;
      routeDetail = verdict.visible || 'không đọc được';
      if (!pageIdentityOk) {
        console.warn(`[FB Engine] [PAGE_IDENTITY] ❌ Header "${routeDetail}" không khớp "${contact_name}" cho thread ${thread_id}`);
      }
    } else {
      pageIdentityOk = false;
    }
  }

  if (!onTargetThread || !pageIdentityOk || (currentTabThreadId && String(currentTabThreadId) !== navigationThreadId)) {
    bgDebug({ stage: 'SYNC_ABORT', why: page_id ? 'thread_route_mismatch' : 'url_mismatch', on_target: onTargetThread === true, current: String(currentTabThreadId || '').substring(0, 24), target: String(navigationThreadId || '').substring(0, 24) });
    console.warn(`[DOM Sync Verification] ⚠️ Tab Facebook đang mở thread ${currentTabThreadId || 'khác'} (header: ${routeDetail || 'n/a'}), không khớp thread ${thread_id}. Hủy sync để tránh ghi nhầm DB.`);
    sendToBackend('THREAD_MESSAGES_SYNCED', {
      account_id: targetAcc,
      thread_id,
      page_id: page_id || null,
      messages: [],
      reason: page_id ? 'thread_route_mismatch' : 'url_mismatch',
      route_detail: page_id ? routeDetail : null,
      mode,
      cursor
    });
    releaseManualHistoryOwner();
    return;
  }

  if (page_id) {
    const pageMode = mode === 'ondemand_older' ? 'page_scroll_older' : (mode === 'ondemand_viewport' ? 'ondemand_viewport' : 'page_initial');
    chrome.tabs.sendMessage(tab.id, {
      type: 'REQUEST_PAGE_BATCH_SYNC',
      data: { account_id: targetAcc, thread_id, page_id, mode: pageMode, cursor, expected_bare_id: navigationThreadId, contact_name: contact_name || null }
    }).catch(async (error) => {
      console.warn('[FB Engine] Page content script unavailable:', error?.message || error);
      if (error?.message && error.message.includes('Receiving end does not exist')) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['textFilter.js', 'pageTimestampParser.js', 'threadScanStateMachine.js', 'pageDirection.js', 'pageActiveScroller.js', 'pageVideoDetector.js', 'pageNameExtractor.js', 'page_content.js']
          });
          await new Promise(r => setTimeout(r, 600));
          return chrome.tabs.sendMessage(tab.id, {
            type: 'REQUEST_PAGE_BATCH_SYNC',
            data: { account_id: targetAcc, thread_id, page_id, mode: pageMode, cursor, expected_bare_id: navigationThreadId, contact_name: contact_name || null }
          });
        } catch (injectErr) {
          console.warn('[FB Engine] Re-inject page scripts thất bại:', injectErr.message);
        }
      }
      sendToBackend('PAGE_SCROLLER_DEBUG', { thread_id, stage: 'TAB_DISCONNECTED', error: error?.message || String(error) });
      sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'page_content_unavailable', mode, cursor });
    });
    return;
  }
  // Messenger can leave a newly opened conversation completely unmounted in
  // an inactive background tab. Activate initial sync as well as older-page
  // sync so a blank CRM conversation does not require sending a message before
  // Facebook creates its first message rows.
  let previousActiveTabId = null;
  if (!page_id && ['ondemand_initial', 'ondemand_viewport', 'ondemand_older', 'incremental', 'initial'].includes(mode)) {
    setPersonalSyncBusy(mode === 'incremental' ? 20000 : 65000);
    const [activeTab] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
    if (activeTab?.id && activeTab.id !== tab.id) previousActiveTabId = activeTab.id;
    await chrome.tabs.update(tab.id, { active: true }).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, mode === 'incremental' ? 350 : 250));
  }

  // Facebook ignores synthetic WheelEvent for its virtualized history list.
  // Dispatch one trusted CDP wheel at the actual chat scroller before parsing,
  // so React mounts the preceding page just as it does for a real user wheel.
  let trustedHistoryViewportChanged = false;
  if (!page_id && (mode === 'ondemand_older' || (mode === 'ondemand_viewport' && Number(scroll_delta) < 0))) {
    const pointResult = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const main = document.querySelector('div[role="main"]');
        if (!main) return null;
        const rows = [...main.querySelectorAll('div[role="row"], div[role="article"], [data-message-id]')];
        const candidates = new Set();
        for (const row of rows) {
          let node = row;
          while (node && node !== main.parentElement) {
            const style = getComputedStyle(node);
            if (node.scrollHeight > node.clientHeight + 8 && ['auto', 'scroll'].includes(style.overflowY)) candidates.add(node);
            node = node.parentElement;
          }
        }
        const scroller = [...candidates].sort((a, b) => (b.clientHeight * b.clientWidth) - (a.clientHeight * a.clientWidth))[0];
        const rect = (scroller || main).getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const identity = rows.map((row) => (
          row.querySelector('[data-message-id]')?.getAttribute('data-message-id')
          || row.getAttribute('data-message-id')
          || row.getAttribute('aria-label')
          || String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120)
        )).filter(Boolean).join('||');
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + Math.min(rect.height - 24, Math.max(24, rect.height / 2)),
          height: rect.height,
          identity
        };
      }
    }).catch(() => []);
    const wheelPoint = pointResult?.[0]?.result || null;
    // No snapshot is taken during the native wheel. Keep a quarter-page overlap.
    const wheelDistance = -Math.max(1, Math.floor(Number(wheelPoint?.height || 600) * 0.75));
    const trustedWheel = await dispatchTrustedHistoryWheel(tab.id, wheelPoint, wheelDistance);
    console.log(`[FB History CDP] trusted wheel success=${!!trustedWheel.success} delta=${wheelDistance}${trustedWheel.error_code ? ` error=${trustedWheel.error_code}` : ''}`);
    if (trustedWheel.success) {
      // A trusted wheel being accepted is not proof that Messenger finished
      // mounting the previous virtual page. Wait for a different row set and
      // for its loading indicator to settle before the parser takes a snapshot.
      let stableChangedRounds = 0;
      let previousIdentity = '';
      for (let waitRound = 0; waitRound < 24; waitRound += 1) {
        await new Promise((resolve) => setTimeout(resolve, 180));
        const viewportState = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (beforeIdentity) => {
            const main = document.querySelector('div[role="main"]');
            if (!main) return { changed: false, loading: true };
            const rows = [...main.querySelectorAll('div[role="row"], div[role="article"], [data-message-id]')];
            const afterIdentity = rows.map((row) => (
              row.querySelector('[data-message-id]')?.getAttribute('data-message-id')
              || row.getAttribute('data-message-id')
              || row.getAttribute('aria-label')
              || String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120)
            )).filter(Boolean).join('||');
            return {
              changed: Boolean(afterIdentity && afterIdentity !== beforeIdentity),
              identity: afterIdentity,
              loading: Boolean(main.querySelector('svg[aria-label="Loading"], div[role="progressbar"]'))
            };
          },
          args: [String(wheelPoint?.identity || '')]
        }).then((rows) => rows?.[0]?.result).catch(() => null);
        stableChangedRounds = viewportState?.changed && !viewportState?.loading
          ? (viewportState.identity === previousIdentity ? stableChangedRounds + 1 : 1)
          : 0;
        previousIdentity = viewportState?.identity || '';
        if (stableChangedRounds >= 3) {
          trustedHistoryViewportChanged = true;
          break;
        }
      }
      console.log(`[FB History CDP] viewport changed=${trustedHistoryViewportChanged}`);
    }
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (targetThreadId, mode, cursor, contactName, scrollDelta, trustedViewportChanged) => {
        try {
        const MESSAGE_ROW_SELECTOR = 'div[role="row"], div[role="article"]';
        const FALLBACK_MESSAGE_SELECTOR = 'div[data-scope="messages_table"] div[dir="auto"]';
        const UI_EXCLUDE = 'form, [contenteditable="true"], [role="textbox"], [role="contentinfo"], header, nav, [role="complementary"]';
        const COMPOSER_EXCLUDE = 'form, [contenteditable="true"], [role="textbox"], [aria-label="Aa"], [aria-label="Tin nhắn"], [aria-label*="composer"], [aria-label*="Soạn"], [role="contentinfo"], header, nav, [role="complementary"], [aria-label*="Thông tin về đoạn chat"], [aria-label*="Conversation information"], [aria-label*="Chi tiết cuộc trò chuyện"]';
        const CHAT_INFO_DRAWER_MARKER_SELECTOR = '[aria-label*="Thành viên trong đoạn chat" i], [aria-label*="Chat members" i], [aria-label*="Thành viên nhóm" i], [aria-label*="Group members" i], [aria-label*="Thông tin về đoạn chat" i], [aria-label*="Conversation information" i], [aria-label*="Chat info" i], [aria-label*="Chi tiết cuộc trò chuyện" i], [aria-label*="Tùy chỉnh đoạn chat" i], [aria-label*="Customize chat" i], [aria-label*="File phương tiện" i], [aria-label*="Media, files and links" i], [aria-label*="Quyền riêng tư và hỗ trợ" i], [aria-label*="Privacy and support" i], [aria-label*="Privacy & support" i]';
        const CHAT_INFO_ACCORDION_TEXT_RE = /^(?:Chat info|Conversation information|Customize chat|Media,?\s*files and links|Privacy\s*(?:&|and)\s*support|Thông tin về đoạn chat|Chi tiết cuộc trò chuyện|Tùy chỉnh đoạn chat|File phương tiện,?\s*file và liên kết|Quyền riêng tư và hỗ trợ)$/i;
        function hasChatInfoDrawerMarkers(container) {
          if (!container?.querySelector) return false;
          if (container.querySelector(CHAT_INFO_DRAWER_MARKER_SELECTOR)) return true;
          if (container.querySelector('[data-message-id], [data-scope="messages_table"], [role="log"], [role="textbox"], [contenteditable="true"]')) {
            return false;
          }
          const headings = container.querySelectorAll('span[dir="auto"], div[dir="auto"], h2, h3, h4, [role="button"] span');
          for (let i = 0; i < headings.length && i < 80; i++) {
            const txt = String(headings[i].textContent || '').trim();
            if (txt.length >= 8 && txt.length <= 45 && CHAT_INFO_ACCORDION_TEXT_RE.test(txt)) {
              return true;
            }
          }
          return false;
        }
        function getHistoryChatDirectionRect(mainEl, preferredBoxEl) {
          const baseEl = (preferredBoxEl && preferredBoxEl !== mainEl) ? preferredBoxEl : mainEl;
          const rawRect = baseEl?.getBoundingClientRect?.() || { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
          if (!rawRect || rawRect.width <= 0) return rawRect;
          const mainRect = mainEl?.getBoundingClientRect?.() || rawRect;
          if (preferredBoxEl && preferredBoxEl !== mainEl && rawRect.width < mainRect.width - 120) {
            return rawRect;
          }
          let clampedRight = rawRect.right;
          if (mainEl) {
            const composerEl = mainEl.querySelector('[role="textbox"], [contenteditable="true"]');
            const composerContainer = composerEl?.closest?.('form') || composerEl;
            if (composerContainer) {
              let colProbe = composerContainer;
              while (colProbe && colProbe.parentElement && colProbe.parentElement !== mainEl) {
                const pr = colProbe.parentElement.getBoundingClientRect?.();
                if (pr && pr.width >= mainRect.width - 40) break;
                colProbe = colProbe.parentElement;
              }
              const colRect = colProbe?.getBoundingClientRect?.();
              if (colRect && colRect.width >= 240 && colRect.right < mainRect.right - 140 && colRect.right > rawRect.left + 220) {
                clampedRight = Math.min(clampedRight, colRect.right);
              }
            }
            for (const child of Array.from(mainEl.querySelectorAll('[role="complementary"], aside, div'))) {
              if (child === mainEl) continue;
              const cr = child.getBoundingClientRect?.();
              if (!cr || cr.width < 180 || cr.height < 200) continue;
              if (cr.left < mainRect.left + 240 || cr.left >= clampedRight) continue;
              if (child.querySelector?.('[data-message-id], [role="textbox"], [contenteditable="true"]')) continue;
              if (child.matches?.('[role="complementary"], aside') || hasChatInfoDrawerMarkers(child)) {
                clampedRight = Math.min(clampedRight, cr.left);
              }
            }
          }
          if (clampedRight < rawRect.right && clampedRight > rawRect.left + 180) {
            return {
              left: rawRect.left,
              right: clampedRight,
              top: rawRect.top,
              bottom: rawRect.bottom,
              width: clampedRight - rawRect.left,
              height: rawRect.height
            };
          }
          return rawRect;
        }
        function isInsideChatInfoDrawer(el, boundaryRoot) {
          if (!el || el.nodeType !== 1) return false;
          if (el.matches?.('[data-message-id], [data-scope="messages_table"]') || el.closest?.('[data-message-id], [data-scope="messages_table"]')) {
            return false;
          }
          if (el.closest?.('[role="complementary"], [role="navigation"], [role="dialog"]')) {
            return true;
          }
          if (el.closest?.(CHAT_INFO_DRAWER_MARKER_SELECTOR)) {
            return true;
          }
          const listItem = el.closest?.('[role="listitem"]');
          if (listItem) {
            const region = listItem.closest?.('[role="region"], aside');
            if (region && (hasChatInfoDrawerMarkers(region) || hasChatInfoDrawerMarkers(region.parentElement))) {
              return true;
            }
          }
          const scopeRoot = boundaryRoot || document.querySelector('div[role="main"]') || document.body;
          let cur = el;
          while (cur && cur !== scopeRoot && cur !== document.body) {
            if (
              !cur.querySelector?.('[data-message-id], [data-scope="messages_table"], [role="log"], [role="grid"], [role="textbox"], [contenteditable="true"], [aria-label*="Tin nhắn do"], [aria-label*="Message sent"]')
              && hasChatInfoDrawerMarkers(cur)
            ) {
              return true;
            }
            cur = cur.parentElement;
          }
          return false;
        }
        function isSafeMessageRowWrapper(wrapper, scopeRoot) {
          if (!wrapper || !scopeRoot?.contains(wrapper)) return false;
          if (wrapper.closest?.(UI_EXCLUDE) || isInsideChatInfoDrawer(wrapper, scopeRoot)) return false;
          if (wrapper.querySelector?.('[role="log"], [role="grid"]')) return false;
          if (hasChatInfoDrawerMarkers(wrapper)) return false;
          const nestedRows = wrapper.querySelectorAll?.('div[role="row"], div[role="article"]');
          if (nestedRows && nestedRows.length > 0) return false;
          return true;
        }
        function splitNativeMessageRow(row) {
          if (row.matches?.('[data-message-id]')) return [row];
          const nodes = row.querySelectorAll?.('[data-message-id]');
          if (!nodes || nodes.length < 2) return [row];
          const units = Array.from(nodes).filter(unit => {
            // A nested ID may be a quoted message. Only split independent siblings.
            const parent = unit.parentElement?.closest?.('[data-message-id]');
            if (parent && row.contains(parent)) return false;
            const quote = unit.closest?.('[aria-label*="tin nhắn đã trả lời" i], [aria-label*="tin nhắn gốc" i], [aria-label*="replied-to message" i], [aria-label*="original message" i]');
            return !quote || !row.contains(quote);
          });
          return units.length > 1 ? units : [row];
        }
        function collectMessageRows(root) {
          const logCandidate = root?.querySelector?.('[role="log"]');
          const logHasMessages = Boolean(logCandidate?.querySelector?.('[data-message-id], div[role="row"], div[role="article"], [data-scope="messages_table"]'));
          const effectiveRoot = logHasMessages ? logCandidate : root;
          if (!effectiveRoot) return [];
          const rows = new Set(
            Array.from(effectiveRoot.querySelectorAll(MESSAGE_ROW_SELECTOR))
              .filter((r) => isSafeMessageRowWrapper(r, root))
          );
          const semanticUnits = effectiveRoot.querySelectorAll(
            '[data-message-id], [data-scope="messages_table"][aria-label], [aria-roledescription][aria-label]'
          );
          for (const unit of semanticUnits) {
            if (unit.closest(UI_EXCLUDE) || isInsideChatInfoDrawer(unit, root)) continue;
            const wrapper = unit.closest(MESSAGE_ROW_SELECTOR);
            rows.add(isSafeMessageRowWrapper(wrapper, root) && effectiveRoot.contains(wrapper) ? wrapper : unit);
          }
          if (rows.size === 0) {
            Array.from(effectiveRoot.querySelectorAll(FALLBACK_MESSAGE_SELECTOR))
            .filter((node) => !node.closest(UI_EXCLUDE) && !isInsideChatInfoDrawer(node, root))
            .filter((node) => node.hasAttribute('data-message-id') || node.closest('[data-message-id], [aria-roledescription]'))
            .forEach((node) => {
              const wrapper = node.closest(MESSAGE_ROW_SELECTOR);
              rows.add(isSafeMessageRowWrapper(wrapper, root) && effectiveRoot.contains(wrapper) ? wrapper : node);
            });
          }
          return [...rows].filter((node) => root.contains(node) && !isInsideChatInfoDrawer(node, root)).sort((left, right) => {
            if (left === right) return 0;
            return left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
          });
        }
        // 1. Helper chờ DOM Ready
        async function waitForThreadDomReady(targetThreadId, timeoutMs = 8000) {
          const startTime = Date.now();
          let lastReason = 'timeout';
          let emptySince = 0;
          let lastRowsSignature = '';
          let stableRowsRounds = 0;

          while (Date.now() - startTime < timeoutMs) {
            // Personal Messenger exposes the thread in /messages/t/<id>;
            // Business Suite exposes it as selected_item_id/thread_id query params.
            const currentThreadMatch = location.href.match(/\/messages\/(?:e2ee\/)?t\/([^\/?#]+)/) ||
              location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
            const currentThreadId = currentThreadMatch ? decodeURIComponent(currentThreadMatch[1]) : null;
            if (String(currentThreadId) !== String(targetThreadId)) {
              lastReason = 'url_mismatch';
              await new Promise(r => setTimeout(r, 400));
              continue;
            }

            // Kiểm tra sidebar active nếu có
            const activeSidebarItem = document.querySelector('a[aria-current="page"][href*="/messages/"], a[aria-current="true"][href*="/messages/"]');
            if (activeSidebarItem) {
              const activeUrl = activeSidebarItem.getAttribute('href') || '';
              const activeMatch = activeUrl.match(/\/messages\/(?:e2ee\/)?t\/([^\/?#]+)/);
              const activeId = activeMatch ? decodeURIComponent(activeMatch[1]) : null;
              if (activeId && String(activeId) !== String(targetThreadId)) {
                lastReason = 'sidebar_mismatch';
                await new Promise(r => setTimeout(r, 400));
                continue;
              }
            }

            // Kiểm tra message rows trong main & chỉ báo error_screen khi KHÔNG có khung chat hoạt động.
            // Tuyệt đối không bắt chuỗi "unavailable" bên trong bong bóng tin nhắn (vd: card Story hết hạn
            // "Status unavailable" / "Attachment unavailable" trên Messenger sẽ khiến sync từ chối vĩnh viễn).
            const mainContainer = document.querySelector('div[role="main"]');
            const hasActiveChatSurface = Boolean(
              mainContainer && (
                mainContainer.querySelector('[contenteditable="true"], [role="textbox"]')
                || collectMessageRows(mainContainer).length > 0
              )
            );
            if (!hasActiveChatSurface) {
              const errorNodes = document.querySelectorAll('span[dir="auto"], div[dir="auto"]');
              let isErrorScreen = false;
              for (const node of errorNodes) {
                if (node.closest('[role="log"], [role="grid"], [role="navigation"], [role="complementary"], [role="row"]')) continue;
                const txt = String(node.textContent || '').trim();
                if (!txt || txt.length > 260) continue;
                if (
                  txt.includes('Nội dung này hiện không hiển thị')
                  || txt.includes('Trang này hiện không hiển thị')
                  || txt.includes('This content isn\'t available')
                  || txt.includes('This page isn\'t available')
                  || txt.includes('hiện không có mặt')
                ) {
                  isErrorScreen = true;
                  break;
                }
              }
              if (isErrorScreen) return { ok: false, reason: 'error_screen' };
            }

            if (!mainContainer) {
              lastReason = 'no_main_container';
              await new Promise(r => setTimeout(r, 400));
              continue;
            }

            // A Facebook SPA route changes before React replaces the old
            // conversation DOM. Wait briefly if identity differs AND stale rows
            // from a previous thread are still mounted, but never permanently
            // fail a thread whose URL already matches targetThreadId (e.g. group
            // chats, nicknames, or truncated sidebar names).
            if (contactName) {
              const normalizeIdentity = (value) => String(value || '')
                .normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
              const expectedIdentity = normalizeIdentity(contactName);
              const conversationLabel = mainContainer.querySelector(
                '[aria-label^="Tin nhắn trong cuộc trò chuyện với "], [aria-label^="Tin nhắn trong cuộc trò chuyện có tiêu đề "], [aria-label^="Messages in conversation with "], [aria-label^="Messages in conversation titled "]'
              )?.getAttribute('aria-label') || '';
              const labelIdentity = normalizeIdentity(conversationLabel
                .replace(/^(?:Tin nhắn trong cuộc trò chuyện (?:với|có tiêu đề)|Messages in conversation (?:with|titled))\s+/i, ''));
              const headingCandidates = Array.from(mainContainer.querySelectorAll('h1, h2, span[aria-level="1"], span[aria-level="2"]'))
                .map((node) => normalizeIdentity(node.textContent))
                .filter(Boolean);
              const hasIdentitySignal = Boolean(labelIdentity || headingCandidates.length);
              const looseMatch = (a, b) => Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));
              const identityReady = !hasIdentitySignal
                || looseMatch(labelIdentity, expectedIdentity)
                || headingCandidates.some((h) => looseMatch(h, expectedIdentity));
              const hasStaleStampedRows = Array.from(mainContainer.querySelectorAll('[data-crm-thread-id]'))
                .some((el) => el.dataset.crmThreadId && el.dataset.crmThreadId !== String(targetThreadId));
              if (!identityReady && hasStaleStampedRows) {
                lastReason = 'contact_identity_pending';
                await new Promise(r => setTimeout(r, 250));
                continue;
              }
            }

            const existingRows = collectMessageRows(mainContainer);
            if (existingRows.length === 0) {
              const composerReady = !!mainContainer.querySelector('[contenteditable="true"], [role="textbox"]');
              const loading = !!mainContainer.querySelector('svg[aria-label="Loading"], div[role="progressbar"]');
              if (composerReady && !loading) {
                if (!emptySince) emptySince = Date.now();
                // A just-activated background tab often exposes its composer
                // 1-2 seconds before React mounts historical rows. Preserve
                // the old short wait for other modes, but give first-open sync
                // enough time to hydrate an apparently blank conversation.
                const emptyConfirmationMs = mode === 'ondemand_initial'
                  ? (location.href.includes('/messages/e2ee/') ? 8000 : 4000)
                  : 1200;
                if (Date.now() - emptySince >= emptyConfirmationMs) return { ok: true, empty: true, mainContainer };
              } else emptySince = 0;
              lastReason = 'no_rows';
              await new Promise(r => setTimeout(r, 400));
              continue;
            }

            // Kiểm tra marker crmThreadId từ content.js hoặc pre-nav stamp
            let markerMismatch = false;
            for (const row of existingRows) {
              if (!historyRowMatchesThread(row)) {
                markerMismatch = true;
                break;
              }
            }
            if (markerMismatch) {
              lastReason = 'marker_mismatch';
              await new Promise(r => setTimeout(r, 400));
              continue;
            }

            // Route readiness occurs before React has necessarily mounted the
            // whole latest viewport. Wait for the visible row set to settle,
            // otherwise an initial sync can persist only the last 1-2 bubbles.
            const rowsSignature = existingRows.map((row) => (
              row.querySelector('[data-message-id]')?.getAttribute('data-message-id')
              || row.getAttribute('data-message-id')
              || row.getAttribute('aria-label')
              || String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
            )).join('|');
            if (mode === 'ondemand_initial' || mode === 'initial' || mode === 'incremental') {
              const scrollerForBottom = typeof findHistoryScroller === 'function' ? findHistoryScroller(mainContainer) : null;
              if (scrollerForBottom && (scrollerForBottom.scrollHeight - scrollerForBottom.scrollTop - scrollerForBottom.clientHeight) > 40) {
                scrollerForBottom.scrollTop = scrollerForBottom.scrollHeight;
                scrollerForBottom.dispatchEvent(new Event('scroll', { bubbles: true }));
                stableRowsRounds = 0;
                lastRowsSignature = '';
                lastReason = 'rows_settling';
                await new Promise(r => setTimeout(r, 200));
                continue;
              }
            }
            if (rowsSignature && rowsSignature === lastRowsSignature) stableRowsRounds += 1;
            else stableRowsRounds = 0;
            lastRowsSignature = rowsSignature;
            const requiredStableRounds = mode === 'ondemand_initial' ? 2 : 3;
            if (stableRowsRounds >= requiredStableRounds) return { ok: true, mainContainer };
            lastReason = 'rows_settling';
            await new Promise(r => setTimeout(r, mode === 'ondemand_initial' ? 120 : 250));
          }
          if (lastReason === 'rows_settling') {
            const finalMain = document.querySelector('div[role="main"]');
            if (finalMain && collectMessageRows(finalMain).length > 0) {
              return { ok: true, mainContainer: finalMain };
            }
          }
          return { ok: false, reason: lastReason };
        }

        const domReadyStatus = await waitForThreadDomReady(
          targetThreadId,
          mode === 'bulk_full' ? 30000 : (location.href.includes('/messages/e2ee/') ? 14000 : 8000)
        );
        if (!domReadyStatus.ok) {
          return { _reason: domReadyStatus.reason };
        }

        const mainContainer = domReadyStatus.mainContainer;

        // 2. Helper scroll lazy load nhiều vòng
        let boundaryReached = false;
        let stopReason = null;
        const boundaryId = mode === 'incremental'
          ? cursor?.newest_message_id
          : (mode === 'ondemand_older' ? cursor?.oldest_message_id : null);
        const boundaryContent = mode === 'ondemand_older' ? String(cursor?.oldest_content || '').trim() : '';
        const boundaryMediaUrl = mode === 'ondemand_older' ? String(cursor?.oldest_media_url || '') : '';
        const boundaryTimestampMs = mode === 'ondemand_older' ? Number(cursor?.oldest_timestamp_ms || 0) : 0;
        // Keep the durable resume marker separate from the moving per-page
        // cursor. Reopening a thread mounts the newest viewport first; that
        // initial page must not erase where the previous crawl stopped.
        const resumeMarkerId = String(cursor?.resume_message_id || '').replace(/_media$/, '');
        const resumeMarkerContent = String(cursor?.resume_content || '').trim();
        const resumeMarkerTimestampMs = Number(cursor?.resume_timestamp_ms || 0);
        let resumeMarkerReached = cursor?.resume_marker_reached === true;
        // Round-budget phải khớp đúng mode server thực sự gửi (initial/incremental/deep_backfill) -
        // trước đây map này canh theo 'backfill' (không bao giờ được gửi) nên 'initial', mode quan
        // trọng nhất cho lần sync đầu tiên, luôn rơi vào default 5 vòng.
        // One navigation pass must persist one Facebook virtualized page. If
        // several pages are scrolled inside one executeScript call, React
        // unmounts the intermediate rows before the parser runs and CRM loses
        // them. Multi-page sync still works through the existing checkpoint /
        // next-batch loop, but every page is now extracted before continuing.
        const ROUND_BUDGET = { incremental: 1, ondemand_initial: 1, ondemand_older: 3, initial: 12, deep_backfill: 20, bulk_full: 12 };
        function findHistoryScroller(container) {
          const rows = collectMessageRows(container);
          const candidates = new Set([container]);
          for (const seed of [container.querySelector('[role="log"]'), container.querySelector('[data-scope="messages_table"]'), rows[0], rows[rows.length - 1]].filter(Boolean)) {
            let node = seed;
            while (node && node !== document.body) {
              candidates.add(node);
              node = node.parentElement;
            }
          }
          for (const node of container.querySelectorAll('div')) {
            if (node.scrollHeight > node.clientHeight + 40) candidates.add(node);
          }
          return [...candidates].map((node) => {
            const style = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            const range = Math.max(0, node.scrollHeight - node.clientHeight);
            const score = range
              + (['auto', 'scroll'].includes(style.overflowY) ? 100000 : 0)
              + (rows.some((row) => node.contains(row)) ? 200000 : 0)
              + (rect.width > 180 && rect.height > 180 ? 50000 : 0);
            return { node, score };
          }).filter(({ node }) => node.scrollHeight > node.clientHeight + 8)
            .sort((a, b) => b.score - a.score)[0]?.node || null;
        }

        function historyRowIdentity(row) {
          const marker = row?.querySelector?.('[data-message-id], [data-id], [id^="mid."]') || row;
          const nativeId = marker?.getAttribute?.('data-message-id') || marker?.getAttribute?.('data-id') || marker?.getAttribute?.('id');
          if (nativeId) return nativeId;
          if (!row) return '';
          // Some Messenger rows expose no stable id. This fingerprint is only
          // used to wait until the virtualized page has actually changed.
          const labels = Array.from(row.querySelectorAll('[aria-label], [title], time[datetime]'))
            .slice(0, 8)
            .map((element) => element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('datetime') || '')
            .filter(Boolean)
            .join('|');
          const media = Array.from(row.querySelectorAll('img[src], video[src], source[src], a[href]'))
            .slice(0, 6)
            .map((element) => element.currentSrc || element.src || element.href || '')
            .filter(Boolean)
            .join('|');
          const text = String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);
          return text || labels || media ? `fallback_${stringHash(`${text}|${labels}|${media}`)}` : '';
        }

        function historyViewportIdentity(container) {
          return collectMessageRows(container).map((row) => historyRowIdentity(row)).filter(Boolean).join('||');
        }

        function readStampedRelativeCenter(element, attribute) {
          const raw = element?.getAttribute?.(attribute);
          if (typeof raw !== 'string' || !raw.trim()) return null;
          const value = Number(raw);
          return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
        }
        // Keep inline emoji with their own text, never join adjacent message rows.
        function inlineMessageText(el) {
          const images = Array.from(el.querySelectorAll('img[alt]'));
          if (!images.length) return '';
          const clone = el.cloneNode(true);
          let found = false;
          for (const img of clone.querySelectorAll('img[alt]')) {
            const alt = img.getAttribute('alt') || '';
            if (!/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f]+$/u.test(alt)
              || img.closest('button,[role="button"],[aria-hidden="true"],[data-visualcompletion="ignore"]')) continue;
            img.replaceWith(alt);
            found = true;
          }
          return found ? clone.textContent.trim() : '';
        }
        function keepInlineText(nodes) {
          return nodes.filter(child => !nodes.some(parent => parent !== child && parent.contains(child)
            && child.matches('span[dir="auto"]') && !/[\p{L}\p{N}]/u.test(child.textContent || '')
            && (child.querySelector('img[alt]') || /\p{Extended_Pictographic}/u.test(child.textContent || ''))
            && Array.from(parent.childNodes).some(n => n.nodeType === 3 && /[\p{L}\p{N}]/u.test(n.textContent))
            && !parent.querySelector('[data-message-id],button,[role="button"],blockquote,[role="row"]')));
        }
        function preferCompleteText(visible, fiber) {
          const text = String(visible || '').trim();
          if (!fiber) return text;
          const plain = text.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f]/gu,'').trim();
          return plain && (plain === fiber || (!/[\p{L}\p{N}]/u.test(fiber) && text.includes(fiber))) ? text : fiber;
        }
        function readMessageFiberAttribute(element, field) {
          const mid = element?.getAttribute?.('data-message-id');
          if (!mid || element.getAttribute('data-crm-fiber-mid') !== mid
            || element.getAttribute('data-crm-fiber-thread') !== String(targetThreadId)
            || element.getAttribute('data-crm-fiber-stamped') !== '1') return '';
          return element.getAttribute(`data-crm-fiber-${field}`) || '';
        }
        function historyRowMatchesThread(row) {
          for (let node = row; node; node = node.parentElement) {
            const tag = node.getAttribute?.('data-crm-thread-id');
            if (tag && tag !== String(targetThreadId)) return false;
          }
          return !Array.from(row.querySelectorAll('[data-crm-thread-id]'))
            .some((node) => node.getAttribute('data-crm-thread-id') !== String(targetThreadId));
        }
        let historyContextChanged = false;
        function historyContextMatches(container) {
          const match = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i);
          const active = document.querySelector('a[aria-current="page"][href*="/messages/"], a[aria-current="true"][href*="/messages/"]');
          const activeMatch = (active?.getAttribute('href') || '').match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i);
          return !historyContextChanged && container?.isConnected
            && document.querySelector('div[role="main"]') === mainContainer
            && match && decodeURIComponent(match[1]) === String(targetThreadId)
            && (!activeMatch || decodeURIComponent(activeMatch[1]) === String(targetThreadId));
        }
        function isVisuallyHiddenScreenReaderNode(el, stopAt) {
          if (!el || el.nodeType !== 1) return false;
          if (el.getAttribute?.('aria-hidden') === 'true' || el.getAttribute?.('data-crm-sr-hidden') === '1') return true;
          if (el.closest?.('[aria-hidden="true"], [data-crm-sr-hidden="1"]')) return true;
          if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
          if (el.isConnected === false) return false;
          let cur = el;
          let depth = 0;
          while (cur && cur !== stopAt && cur !== document.body && depth < 8) {
            depth++;
            const style = window.getComputedStyle(cur);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return true;
            const clip = String(style.clip || '');
            const clipPath = String(style.clipPath || '');
            if (/rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)/i.test(clip)) return true;
            if (/inset\(\s*(?:50%|100%)/i.test(clipPath)) return true;
            if (typeof cur.getBoundingClientRect === 'function') {
              const rect = cur.getBoundingClientRect();
              if (rect && rect.width > 0 && rect.width <= 4 && rect.height > 0 && rect.height <= 4
                && (style.overflow === 'hidden' || style.overflowX === 'hidden' || (clip && clip !== 'auto') || (clipPath && clipPath !== 'none'))) {
                return true;
              }
            }
            cur = cur.parentElement;
          }
          return false;
        }
        const harvestedUnitsByMid = new Map();
        function harvestMountedRows(container) {
          if (!historyContextMatches(container)) {
            historyContextChanged = true;
            harvestedUnitsByMid.clear();
            return;
          }
          try { window.postMessage({ type: 'CRM_STAMP_FIBER_MESSAGES' }, '*'); } catch (_) {}
          const dirBox = container.querySelector('[role="log"]') || findHistoryScroller(container) || container;
          const dirRect = getHistoryChatDirectionRect(mainContainer, dirBox) || { left: 0, right: 0, width: 0 };
          const units = Array.from(container.querySelectorAll('[data-message-id]')).filter((unit) => {
            if (unit.closest(COMPOSER_EXCLUDE)) return false;
            const parentUnit = unit.parentElement?.closest('[data-message-id]');
            return !parentUnit || !container.contains(parentUnit);
          });
          for (const unit of units) {
            const mid = String(unit.getAttribute('data-message-id') || '').trim();
            if (!mid || !historyRowMatchesThread(unit)) continue;
            // Geometry/group stamps belong to this mounted observation, not
            // an earlier native ID that React rendered in the same DOM node.
            for (const field of ['left-avatar', 'group-sender', 'group-avatar']) unit.removeAttribute(`data-crm-${field}`);
            for (const element of unit.querySelectorAll('[data-crm-rel-center], [data-crm-media-rel-center], [data-crm-img-w], [data-crm-img-h], [data-crm-svg-w], [data-crm-svg-h], [data-crm-svg-rel-center], [data-crm-sr-hidden]')) {
              for (const field of ['rel-center', 'media-rel-center', 'img-w', 'img-h', 'svg-w', 'svg-h', 'svg-rel-center', 'sr-hidden']) element.removeAttribute(`data-crm-${field}`);
            }
            if (dirRect.width > 0) {
              for (const b of unit.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
                if (isVisuallyHiddenScreenReaderNode(b, unit)) {
                  b.setAttribute('data-crm-sr-hidden', '1');
                  continue;
                }
                const br = b.getBoundingClientRect();
                if (br && br.width > 0) {
                  const rel = (br.left + br.width / 2 - dirRect.left) / dirRect.width;
                  b.setAttribute('data-crm-rel-center', rel.toFixed(4));
                }
              }
              let hasLeftAv = false;
              for (const img of unit.querySelectorAll('img[src], svg image')) {
                const measureEl = img.tagName?.toLowerCase() === 'image' ? (img.closest('svg') || img) : img;
                const ir = measureEl.getBoundingClientRect();
                const alt = String(img.getAttribute('alt') || '').trim();
                const isOpenPhoto = /^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i.test(alt);
                const isSeenOrAvatar = !isOpenPhoto && (
                  /(?:đã xem|seen by|\bseen\b|ảnh đại diện|profile picture|avatar)/i.test(alt)
                  || Boolean(img.closest?.('[aria-label*="đã xem" i], [aria-label*="seen by" i]'))
                );
                const attrW = Number(img.getAttribute('width') || 0);
                const attrH = Number(img.getAttribute('height') || 0);
                const hasSmallAttr = !isOpenPhoto && ((attrW > 0 && attrW <= 48) || (attrH > 0 && attrH <= 48));
                const w = (ir.width > 0) ? Math.round(ir.width) : (isOpenPhoto ? Math.round(img.naturalWidth || 0) : 0);
                const h = (ir.height > 0) ? Math.round(ir.height) : (isOpenPhoto ? Math.round(img.naturalHeight || 0) : 0);
                if (img.tagName?.toLowerCase() === 'img' && !isSeenOrAvatar && !hasSmallAttr) {
                  if (w > 0) img.setAttribute('data-crm-img-w', String(w));
                  if (h > 0) img.setAttribute('data-crm-img-h', String(h));
                }
                if (!isOpenPhoto && ir.width >= 18 && ir.width <= 64 && ir.height >= 18 && ir.height <= 64) {
                  const leftGap = ir.left - dirRect.left;
                  const rightGap = dirRect.right - ir.right;
                  if (leftGap >= -8 && leftGap <= 96 && leftGap < rightGap) hasLeftAv = true;
                }
                if (img.tagName?.toLowerCase() === 'img' && !isSeenOrAvatar && !hasSmallAttr && w >= 72 && h >= 72 && ir.width > 0) {
                  const rel = (ir.left + ir.width / 2 - dirRect.left) / dirRect.width;
                  img.setAttribute('data-crm-media-rel-center', rel.toFixed(4));
                }
              }
              for (const svg of unit.querySelectorAll('svg')) {
                if (svg.closest(COMPOSER_EXCLUDE) || svg.closest('[role="button"], button, a, h3, h4, header, nav')) continue;
                if (svg.querySelector('image, img, mask, pattern, foreignObject')) continue;
                const sr = svg.getBoundingClientRect();
                const sw = Math.round(sr.width || parseFloat(svg.getAttribute('width')) || 0);
                const sh = Math.round(sr.height || parseFloat(svg.getAttribute('height')) || 0);
                if (sw > 0) svg.setAttribute('data-crm-svg-w', String(sw));
                if (sh > 0) svg.setAttribute('data-crm-svg-h', String(sh));
                if (sr.width > 0) {
                  const sRel = (sr.left + sr.width / 2 - dirRect.left) / dirRect.width;
                  svg.setAttribute('data-crm-svg-rel-center', sRel.toFixed(4));
                }
              }
              if (hasLeftAv) unit.setAttribute('data-crm-left-avatar', '1');
              const outerRow = unit.closest('div[role="article"], div[role="row"]') || unit;
              const articleRow = outerRow.querySelectorAll('[data-message-id]').length > 1 ? unit : outerRow;
              let groupSender = '';
              const unitLabel = String(unit.getAttribute('aria-label') || '');
              const uMatch = unitLabel.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::|$)/iu) || unitLabel.match(/Tin nhắn do ([^]+?) gửi lúc/i) || unitLabel.match(/Message sent by ([^]+?) at/i);
              if (uMatch && !/^(?:Bạn|You)$/i.test(uMatch[1].trim())) groupSender = uMatch[1].trim();
              if (!groupSender) {
                for (const sib of articleRow.querySelectorAll('[data-message-id][aria-label], [aria-label^="Lúc "], [aria-label*="Tin nhắn do"]')) {
                  const sLbl = String(sib.getAttribute('aria-label') || '');
                  const sMatch = sLbl.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::|$)/iu) || sLbl.match(/Tin nhắn do ([^]+?) gửi lúc/i) || sLbl.match(/Message sent by ([^]+?) at/i);
                  if (sMatch && !/^(?:Bạn|You)$/i.test(sMatch[1].trim())) { groupSender = sMatch[1].trim(); break; }
                }
              }
              if (!groupSender) {
                const h3Text = String(articleRow.querySelector('h3')?.textContent || '').trim();
                const isCallTitleH3 = /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call(?:\s+\d{1,2}(?::\d{2}){1,2}\s*(?:am|pm)?)?$|^(?:missed\s+call|call\s+ended|no\s+answer)$|^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi(?:\s+(?:thoại|video|âm\s*thanh|nhỡ|bị\s*lỡ)){0,2}$/iu.test(h3Text);
                if (h3Text && h3Text.length <= 60 && !isCallTitleH3 && !/^(?:Bạn|You)$/i.test(h3Text) && !/đã trả lời|replied to/i.test(h3Text)) groupSender = h3Text;
              }
              if (groupSender && /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call|^(?:missed\s+call|call\s+ended|no\s+answer)$|^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi/iu.test(groupSender)) {
                groupSender = '';
              }
              if (groupSender) unit.setAttribute('data-crm-group-sender', groupSender);
              for (const avImg of articleRow.querySelectorAll('img[src]')) {
                const avSrc = avImg.currentSrc || avImg.src || '';
                if (!avSrc || avSrc.length < 50 || !/fbcdn\.net|scontent|platform\.facebook\.com/.test(avSrc) || /transparent|blank/.test(avSrc)) continue;
                const avr = avImg.getBoundingClientRect();
                const avW = Math.round(avr.width || Number(avImg.getAttribute('data-crm-img-w') || 0) || avImg.width || 0);
                const avH = Math.round(avr.height || Number(avImg.getAttribute('data-crm-img-h') || 0) || avImg.height || 0);
                if (avW < 20 || avW > 68 || avH < 20 || avH > 68) continue;
                const avLbl = (String(avImg.getAttribute('alt') || '') + ' ' + String(avImg.getAttribute('aria-label') || '')).toLowerCase();
                if (/open photo|view photo|mở ảnh|xem ảnh|video|đã xem|seen by/.test(avLbl)) continue;
                unit.setAttribute('data-crm-group-avatar', avSrc);
                break;
              }
            }
            const cloned = unit.cloneNode(true);
            cloned.setAttribute('data-crm-thread-id', String(targetThreadId));
            const prev = harvestedUnitsByMid.get(mid);
            if (!prev || String(cloned.textContent || '').length >= String(prev.textContent || '').length || cloned.hasAttribute('data-crm-fiber-text')) {
              harvestedUnitsByMid.set(mid, cloned);
            }
          }
        }

        async function forceLoadOlder(container) {
          const scroller = findHistoryScroller(container);
          if (!scroller) return { moved: false, reason: 'no_scroll_container' };
          const beforeTop = scroller.scrollTop;
          const beforeHeight = scroller.scrollHeight;
          const beforeFirst = historyViewportIdentity(container);
          harvestMountedRows(container);
          scroller.focus?.({ preventScroll: true });
          const pageDistance = Math.max(1, scroller.clientHeight);
          // Move in visible-sized stages so Messenger has time to mount the
          // preceding page instead of jumping over it in its virtual list.
          for (let step = 0; step < 4; step++) {
            const stepDistance = Math.max(1, Math.floor(pageDistance / 4));
            scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -stepDistance, deltaMode: 0, bubbles: true, cancelable: true }));
            scroller.scrollBy?.({ top: -stepDistance, behavior: 'auto' });
            scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 250));
            harvestMountedRows(container);
          }
          // Only nudge the lazy loader near the edge. Jumping to the top of
          // a long virtual list unmounts the rows between the two snapshots.
          // Do NOT force scrollTop = 0 on flex-direction: column-reverse scrollers
          // because 0 is the BOTTOM of the chat in column-reverse.
          const isColumnReverse = String(getComputedStyle(scroller).flexDirection || '').toLowerCase() === 'column-reverse';
          if (!isColumnReverse && scroller.scrollTop <= 2) {
            if (scroller.scrollTop <= 2 && scroller.scrollHeight > scroller.clientHeight + 20) {
              scroller.scrollTop = Math.min(120, Math.max(40, scroller.scrollHeight - scroller.clientHeight));
              scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
              await new Promise((resolve) => setTimeout(resolve, 80));
            }
            scroller.scrollTop = 0;
            scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
          }
          let lastHeight = beforeHeight;
          let lastFirst = beforeFirst;
          let stableRounds = 0;
          let changed = false;
          for (let waitRound = 0; waitRound < 24; waitRound++) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            harvestMountedRows(container);
            const afterFirst = historyViewportIdentity(container);
            const afterHeight = scroller.scrollHeight;
            const spinnerVisible = !!container.querySelector('svg[aria-label="Loading"], div[role="progressbar"]');
            if (afterHeight !== beforeHeight || (afterFirst && afterFirst !== beforeFirst)) changed = true;
            if (!spinnerVisible && afterHeight === lastHeight && afterFirst === lastFirst) stableRounds += 1;
            else stableRounds = 0;
            lastHeight = afterHeight;
            lastFirst = afterFirst;
            // 1 second stable after a real DOM change is sufficient for all
            // bubbles/media of that page to mount before extraction.
            if (changed && stableRounds >= 4) return { moved: true };
            if (!changed && !spinnerVisible && stableRounds >= 4) break;
          }
          return { moved: changed || beforeTop !== scroller.scrollTop };
        }

        async function mirrorCrmViewportScroll(container, requestedDelta) {
          const scroller = findHistoryScroller(container);
          if (!scroller) return { moved: false, reason: 'no_scroll_container' };
          const rawDelta = Number(requestedDelta) || 0;
          // A CRM wheel gesture covers fewer CSS pixels than Messenger's
          // virtualized viewport. Scale it to a useful Messenger page while
          // preserving direction; this also prevents tiny trackpad deltas
          // from producing a visually imperceptible crawl.
          const scaledDelta = Math.sign(rawDelta) * Math.max(
            Math.abs(rawDelta) * 9,
            Math.min(1400, Math.max(700, scroller.clientHeight * 1.35))
          );
          const limit = Math.max(1, scroller.clientHeight * 0.75);
          const delta = Math.max(-limit, Math.min(limit, scaledDelta));
          if (!delta) return { moved: false, reason: 'zero_delta' };
          const beforeTop = scroller.scrollTop;
          const beforeViewportIdentity = historyViewportIdentity(container);
          harvestMountedRows(container);
          scroller.focus?.({ preventScroll: true });
          // One CRM gesture intentionally advances Messenger by three wheel
          // steps. Yield between them so Facebook can mount the intermediate
          // virtual page instead of jumping past content that was never DOM.
          const stepDelta = delta / 3;
          for (let step = 0; step < 3; step++) {
            scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: stepDelta, deltaMode: 0, bubbles: true, cancelable: true }));
            scroller.scrollBy?.({ top: stepDelta, behavior: 'auto' });
            scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 160));
            harvestMountedRows(container);
          }
          let stableRounds = 0;
          let lastViewportIdentity = beforeViewportIdentity;
          let lastTop = beforeTop;
          for (let round = 0; round < 24; round++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            harvestMountedRows(container);
            const afterViewportIdentity = historyViewportIdentity(container);
            const pageChanged = afterViewportIdentity !== beforeViewportIdentity;
            const top = scroller.scrollTop;
            const loading = !!container.querySelector('svg[aria-label="Loading"], div[role="progressbar"]');
            if (!loading && pageChanged && afterViewportIdentity === lastViewportIdentity && top === lastTop) stableRounds += 1;
            else stableRounds = 0;
            lastViewportIdentity = afterViewportIdentity;
            lastTop = top;
            if (stableRounds >= 4) break;
          }
          // A scrollTop change alone is not proof that React finished swapping
          // the virtual page. Only report success after the complete mounted
          // row set changed; otherwise the caller would parse the old page and
          // CRM would appear not to synchronize.
          return { moved: beforeViewportIdentity !== lastViewportIdentity, scrollMoved: beforeTop !== scroller.scrollTop };
        }

        async function loadOlderMessages(container, modeStr) {
          const maxRounds = ROUND_BUDGET[modeStr] || 5;

          let prevScrollHeight = 0;
          let previousRows = '';
          let roundsWithoutIncrease = 0;
          for (let i = 0; i < maxRounds; i++) {
            const rowsForBoundary = collectMessageRows(container);
            harvestMountedRows(container);
            if (!resumeMarkerReached && (resumeMarkerId || resumeMarkerContent)) {
              resumeMarkerReached = rowsForBoundary.some((row) => {
                const marker = row.querySelector('[data-message-id], [data-id], [id^="mid."]') || row;
                const nativeId = String(marker.getAttribute('data-message-id') || marker.getAttribute('data-id') || marker.getAttribute('id') || '').replace(/_media$/, '');
                if (resumeMarkerId && nativeId === resumeMarkerId) return true;
                if (!resumeMarkerContent || resumeMarkerTimestampMs <= 0) return false;
                const text = String(row.textContent || '').replace(/\s+/g, ' ').trim();
                const label = Array.from(row.querySelectorAll('[aria-label], [title], time[datetime], [data-utime]'))
                  .map((element) => element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('datetime') || '')
                  .find((value) => /\b\d{1,2}:\d{2}\b/.test(value)) || row.getAttribute('aria-label') || '';
                const unixSeconds = Number(row.querySelector('[data-utime]')?.getAttribute('data-utime') || 0);
                const timestampMs = unixSeconds > 0 ? unixSeconds * 1000 : parseTimeFromLabel(label, resumeMarkerTimestampMs);
                return text.includes(resumeMarkerContent) && timestampMs > 0
                  && Math.abs(timestampMs - resumeMarkerTimestampMs) <= 90000;
              });
            }
            const foundBoundary = (boundaryId || boundaryContent || boundaryMediaUrl) && rowsForBoundary.some(row => {
              const el = row.querySelector('[data-message-id], [data-id], [id^="mid."]') || row;
              const rawBoundaryId = String(boundaryId || '').replace(/_media$/, '');
              const idMatched = rawBoundaryId && (el.getAttribute('data-message-id') === rawBoundaryId || el.getAttribute('data-id') === rawBoundaryId || el.getAttribute('id') === rawBoundaryId);
              const normalizedRowText = String(row.textContent || '').replace(/\s+/g, ' ').trim();
              const rowTimeLabel = Array.from(row.querySelectorAll('[aria-label], [title], time[datetime], [data-utime]'))
                .map((element) => element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('datetime') || '')
                .find((label) => /\b\d{1,2}:\d{2}\b/.test(label)) || row.getAttribute('aria-label') || '';
              const rowUnixSeconds = Number(row.querySelector('[data-utime]')?.getAttribute('data-utime') || 0);
              const rowTimestampMs = rowUnixSeconds > 0
                ? rowUnixSeconds * 1000
                : parseTimeFromLabel(rowTimeLabel, boundaryTimestampMs || Date.now());
              // Repeated message text is common. Content alone is never a
              // resume boundary: it must also match the saved Facebook minute.
              const timestampMatched = boundaryTimestampMs > 0 && rowTimestampMs > 0
                && Math.abs(rowTimestampMs - boundaryTimestampMs) <= 90000;
              const textMatched = boundaryContent.length >= 2 && normalizedRowText.includes(boundaryContent) && timestampMatched;
              const mediaMatched = boundaryMediaUrl && Array.from(row.querySelectorAll('img[src], video[src], source[src]'))
                .some((media) => (media.currentSrc || media.src || '') === boundaryMediaUrl) && timestampMatched;
              return idMatched || textMatched || mediaMatched;
            });
            const loadOnePagePastBoundary = foundBoundary && modeStr === 'ondemand_older';
            if (foundBoundary && !loadOnePagePastBoundary) {
              boundaryReached = true;
              stopReason = 'boundary_reached';
              console.log(`[FB LazyLoad] Đã gặp boundary ${boundaryId}; dừng crawl ${modeStr}.`);
              break;
            }
            const currentCount = rowsForBoundary.length;
            const explicitLog = container.querySelector('[role="log"], div[aria-label*="Messages"], div[aria-label*="Đoạn chat"], div[aria-label*="Tin nhắn trong cuộc trò chuyện"]');
            let scrollContainer = explicitLog || container;
            let scrollProbe = scrollContainer;
            while (scrollProbe && scrollProbe !== document.body) {
              if (scrollProbe.scrollHeight > scrollProbe.clientHeight + 8) {
                scrollContainer = scrollProbe;
                break;
              }
              scrollProbe = scrollProbe.parentElement;
            }
            scrollContainer = findHistoryScroller(container) || scrollContainer;
            const currentScrollHeight = scrollContainer ? scrollContainer.scrollHeight : 0;
            const currentScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;
            const spinnerVisible = !!container.querySelector('svg[aria-label="Loading"], div[role="progressbar"]');

            console.log(`[FB LazyLoad] Vòng ${i + 1}/${maxRounds} - Rows: ${currentCount} | ScrollHeight: ${currentScrollHeight} | ScrollTop: ${currentScrollTop}${spinnerVisible ? ' | spinner' : ''}`);

            const currentRows = rowsForBoundary.map(historyRowIdentity).filter(Boolean).join('||');
            if (currentScrollHeight > prevScrollHeight || (currentRows && currentRows !== previousRows)) {
              roundsWithoutIncrease = 0;
              prevScrollHeight = currentScrollHeight;
            } else if (spinnerVisible) {
              // Facebook vẫn đang tải - không tính vòng này là "không tăng" kẻo dừng nhầm
              // trong khi nội dung cũ hơn vẫn đang trên đường về (FR-006).
            } else if (i > 0) {
              roundsWithoutIncrease++;
            } else {
              prevScrollHeight = currentScrollHeight;
            }

            previousRows = currentRows;
            const noGrowthLimit = modeStr === 'incremental' ? 2 : 5;
            if (roundsWithoutIncrease >= noGrowthLimit) {
              stopReason = 'no_scroll_growth';
              console.log('[FB LazyLoad] Lịch sử chưa tiến triển sau', roundsWithoutIncrease, 'vòng.');
              break;
            }

            if (spinnerVisible) await new Promise(r => setTimeout(r, 300));
            const loadResult = await forceLoadOlder(container);
            if (!loadResult.moved && loadResult.reason === 'no_scroll_container') {
              stopReason = 'no_scroll_growth';
              break;
            }
            if (!loadResult.moved && modeStr === 'ondemand_older' && i === maxRounds - 1) {
              stopReason = 'no_scroll_growth';
              break;
            }
            if (loadOnePagePastBoundary && loadResult.moved) {
              boundaryReached = true;
              stopReason = 'on_demand_page';
              break;
            }
          }
          if (!stopReason) stopReason = 'max_rounds_hit';
        }

        if (domReadyStatus.empty && mode === 'ondemand_older') {
          // Even when the latest viewport mounted no rows, an explicit upward
          // CRM wheel should still probe the Messenger scroller. This is the
          // recovery path for conversations whose first background render was
          // blank; previously they became scrollable only after sending text.
          await loadOlderMessages(mainContainer, mode);
        } else if (domReadyStatus.empty) stopReason = 'no_scroll_growth';
        else if (mode === 'ondemand_initial' || mode === 'initial' || mode === 'crm_navigation') {
          // Opening a user synchronizes only the messages already mounted on
          // screen. Messenger scrolls only after the operator reaches the top
          // of the CRM conversation and requests `ondemand_older`.
          stopReason = 'on_demand_page';
        } else if (mode === 'ondemand_viewport') {
          if (trustedViewportChanged && Number(scrollDelta) < 0) stopReason = 'on_demand_page';
          else {
            const mirrorResult = await mirrorCrmViewportScroll(mainContainer, scrollDelta);
            stopReason = mirrorResult.moved ? 'on_demand_page' : 'no_scroll_growth';
          }
        } else if (mode === 'ondemand_older') {
          await loadOlderMessages(mainContainer, mode);
        } else {
          stopReason = 'on_demand_page';
        }

        // Kiểm tra marker lại lần cuối xem có lạc thread không
        const finalRows = collectMessageRows(mainContainer);
        for (const row of finalRows) {
          const taggedId = row.dataset.crmThreadId;
          if (taggedId && String(taggedId) !== String(targetThreadId)) {
            return { _reason: 'marker_mismatch' };
          }
        }

        // Inline text filter helpers
        const CALL_CARD_TITLE_HIST_RE = /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call(?:\s+\d{1,2}(?::\d{2}){1,2}\s*(?:am|pm)?)?$|^(?:missed\s+call|call\s+ended|no\s+answer)$|^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi(?:\s+(?:thoại|video|âm\s*thanh|nhỡ|bị\s*lỡ)){0,2}$/iu;
        function formatHistoryCallCardLabel(rawTitle, fullRowText) {
          const t = String(rawTitle || '').trim();
          const missed = /(?:missed|nhỡ|bỏ\s*lỡ|no\s+answer|unanswered|declined)/iu.test(t);
          const video = /video/iu.test(t);
          let base = missed
            ? (video ? 'Cuộc gọi video nhỡ' : 'Cuộc gọi nhỡ')
            : (video ? 'Cuộc gọi video' : 'Cuộc gọi thoại');
          if (!missed) {
            const durM = String(fullRowText || '').match(/\b(\d{1,3})\s*(giây|phút|giờ|secs?|seconds?|mins?|minutes?|hrs?|hours?)\b/iu);
            if (durM) {
              const u = durM[2].toLowerCase();
              const vnUnit = /^s/.test(u) || u === 'giây' ? 'giây' : (/^m/.test(u) || u === 'phút' ? 'phút' : 'giờ');
              base += ` • ${durM[1]} ${vnUnit}`;
            }
          }
          return base;
        }
        const SYSTEM_PATTERNS = [
          /Tin nh\u1eafn v\u00e0 cu\u1ed9c g\u1ecdi .*b\u1ea3o m\u1eadt/i,
          /^(?:\d+\s*(?:gi\u00e2y|ph\u00fat|gi\u1edd|ng\u00e0y|tu\u1ea7n|th\u00e1ng|n\u0103m|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?)(?:\s*(?:tr\u01b0\u1edbc|ago))?|\d{1,3}\s*(?:m|min|mins|minutes?|ph\u00fat|h|hr|hrs|hours?|gi\u1edd)\s+\d{1,2}\s*(?:s|sec|secs|seconds?|gi\u00e2y))$/iu,
          /^\d{1,2}\s?(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y)$/i,
          /^(?:\u0110\u00e3 g\u1eedi|\u0110\u00e3 nh\u1eadn|\u0110\u00e3 xem|Sent|Delivered|Seen)$/i,
          /^(?:Sent|Delivered|Seen)\s+(?:just\s+now|\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s+ago)$/i,
          /^(?:\u0110ang ho\u1ea1t \u0111\u1ed9ng|Ho\u1ea1t \u0111\u1ed9ng|\u0110\u00e3 ho\u1ea1t \u0111\u1ed9ng).*$/i,
          /^(?:\u0110ang nh\u1eadp|\u0110ang g\u1eedi|\u0110ang t\u1ea3i|Typing|Sending|Loading)[.\u2026]*$/i,
          /^Messages and calls are secured with end-to-end encryption\.?$/i,
          /^Messages and calls are end-to-end encrypted\.?$/i,
          /^Enter,\s*Message sent\b/i,
          /^(?:Trao\s+đổi\s+thêm|Follow\s*-?\s*up)\??$/i,
          /^(?:Trả\s*lời|Reply)\s*\?$/iu,
          /^(?:Unread\s*|Chưa\s+đọc\s*)?[^\n]{1,80}\s+(?:sent\s+you\s+a\s+message|sent\s+a\s+message|đã\s+gửi\s+(?:một\s+)?tin\s+nhắn(?:\s+cho\s+bạn)?)(?:\s*:\s*["“][\s\S]*["”])?\.?(?:\s*\d+\s*[smhdwy])?$/iu,
          /^(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+|An?)\s+(?:(?:rich\s+content|media|file|audio|voice)\s+)?(?:attachments?|images?|photos?|videos?|files?|audios?|stickers?|gifs?)\s+attached(?:,\s*titled\s+[^\n]+)?\.?$/i,
          /^(?:Rich\s+content\s+attachment|Một\s+tệp\s+đính\s+kèm\s+nội\s+dung\s+phong\s+phú(?:\s+được\s+đính\s+kèm)?)\.?$/iu,
          /^Có\s+(?:một|\d+)\s+(?:hình\s+ảnh|ảnh|bức\s+ảnh|video|tệp|tập\s+tin|file|tệp\s+âm\s+thanh|tin\s+nhắn\s+thoại|liên\s+kết|nhãn\s+dán|nội\s+dung\s+phong\s+phú|file\s+đính\s+kèm)(?:\s+được)?\s+đính\s+kèm(?:\s*,\s*tiêu\s+đề\s+là\s+[^\n]+)?\.?$/iu,
          /Tin nhắn và cuộc gọi (?:đang )?được bảo mật/i,
          /bảo mật bằng tính năng mã hóa/i,
          /bảo mật đầu cuối/i,
          /^Tìm hiểu thêm$/i,
          /^Xem thêm$/i,
          /^Quyền riêng tư/i,
          /^Cookie$/i,
          /^Facebook$/i,
          /^Messenger$/i,
          /^Meta$/i,
          /^Trang chủ$/i,
          /^(?:Trang cá nhân|View profile)$/i,
          /^(?:Tắt thông báo|Mute notifications)$/i,
          /^(?:Tìm kiếm|Search)$/i,
          /^(?:Thông tin về đoạn chat|Conversation information|Chat info|Chi tiết cuộc trò chuyện)$/i,
          /^(?:Tùy chỉnh đoạn chat|Customize chat)$/i,
          /^(?:File phương tiện,? file và liên kết|Media,? files and links)$/i,
          /^(?:Quyền riêng tư và hỗ trợ|Privacy and support|Privacy & support)$/i,
          /^(?:Chủ đề|Theme)$/i,
          /^(?:Biểu tượng cảm xúc|Emoji)$/i,
          /^(?:Biệt danh|Nicknames)$/i,
          /^(?:Tạo nhóm|Create group)$/i,
          /^(?:Thành viên|Members|Thành viên trong đoạn chat|Thành viên nhóm|Người trong đoạn chat|Chat members|Group members|Người tạo nhóm|Group creator|Quản trị viên nhóm|Group admin|Thêm người|Add people|Mời thành viên|Facebook user|Người dùng Facebook)$/iu,
          /^[^\n]{1,60}\s+đã thêm$/iu,
          /^Added by\s+[^\n]{1,60}$/iu,
          /^(?:Tên người dùng|Username)$/i,
          /^(?:Gỡ|Remove|Unsend)$/i,
          /^(?:Trả lời|Reply)$/i,
          /^(?:Chuyển tiếp|Forward)$/i,
          /^(?:Ghim|Pin)$/i,
          /^(?:Sao chép|Copy)$/i,
          /^Khôi phục ngay$/i,
          /^Khôi phục tin nhắn$/i,
          /^Restore now$/i,
          /^Restore messages$/i,
          /^Personal chats are secured with end-to-end encryption/i,
          /^Thiếu lịch sử chat/i,
          /^Thiếu tin nhắn\.?$/i,
          /^Không khôi phục được tin nhắn\.?$/i,
          /^(?:Enter,\s*|Nhập,\s*)?Messages?\s+(?:not\s+restored|are\s+missing|is\s+missing|unavailable|cannot\s+be\s+displayed)\.?$/iu,
          /^(?:Enter,\s*|Nhập,\s*)?(?:This\s+message\s+(?:was\s+not\s+restored|is\s+unavailable|cannot\s+be\s+displayed)|Couldn['’]t\s+restore\s+messages?|Unable\s+to\s+restore\s+messages?|Missing\s+messages?|Missing\s+chat\s+history|Some\s+messages\s+are\s+missing|Waiting\s+for\s+this\s+message(?:\.\s*This\s+may\s+take\s+a\s+while)?)\.?$/iu,
          /^Learn\s+more\.?$/i,
          /^Bạn đã tạo nhóm này/i,
          /^Chỉ những người tham gia/i,
          /^Bản quyền Meta/i,
          /^Thêm tin nhắn được cá nhân h(?:óa|oá)\.?$/i,
          /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i,
/^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)\s+\d+\s+(?:giây|phút|giờ|ngày|tuần|tháng|năm)\s+(?:trước|ago)$/i,
          /^(?:Đang hoạt động.*|Hoạt động(?:\s+\d+.*)?|Đã hoạt động.*|Active now|Active recently|Active \d+.*|Online|Offline)$/i,
          /^(?:Typing[.…]*|Đang nhập[.…]*|Đang gửi[.…]*|Sending[.…]*)$/i,
          /^(?:Đang tải|Loading)[.…]*$/i,
          /^(?:Tin nhắn do|Message sent by) .+?(?:gửi lúc|at) .+?:\s*.*$/i,
          /^Nhấn Enter để gửi$/i,
          /^\d{1,2}:\d{2}(?:\s*(?:T[2-7]|CN|AM|PM|SA|CH))?$/i,
          /^(?:T[2-7]|CN)$/i,
          /^(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|Today|Yesterday),?\s+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|SA|CH))?$/i,
          /^\d{1,2}:\d{2}\s+\d{1,2}\s+Tháng\s+\d{1,2},?\s+\d{4}$/i,
          /^\d{1,2}\s+Tháng\s+\d{1,2}(?:,?\s*\d{4})?$/i,
          /^(?:Thứ (?:Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|Hôm nay|Hôm qua|Today|Yesterday)$/i,
          // Pill ngày EN ("Oct 16, 2026, 10:49 AM") + mảnh pill cắt DOM
          // ("58 AM by Khang") - DOM history nhặt thành tin rác (2026-11-03).
          /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}(?:,?\s+\d{1,2}:\d{2}\s*(?:AM|PM)?)?$/i,
          /^\d{1,2}(?::\d{2})?\s*(?:AM|PM|am|pm|SA|CH|sa|ch)\s+by(?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\s+\p{Lu}[\p{L}\p{M}\s.]{0,40})$/u,
          /^\d{1,2}:\d{2}\s+by(?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\s+\p{Lu}[\p{L}\p{M}\s.]{0,40})$/u,
          /^(?:(?:Bạn|Tôi|You|[^\n]{1,80})\s+)?(?:đã gửi|sent|shared)\s+(?:(?:một|\d+|an?|one)\s+)?(?:ảnh|bức ảnh|photo|photos|image|images|video|videos|tệp|file|files|tập tin|nhãn dán|sticker|GIF|tin nhắn thoại|file âm thanh|voice message|audio)(?:\s+đính kèm)?\.?$/iu,
          /^(?:[^\n]{1,60}[\s\u00a0]*[·•][\s\u00a0]*)?(?:Đã chỉnh sửa|Edited|Đã ghim|Pinned)\.?$/iu,
          /^(?:drive\.google\.com|docs\.google\.com|Google Docs|Google Drive|youtube\.com|youtu\.be|facebook\.com|fb\.watch|tiktok\.com|vt\.tiktok\.com|instagram\.com|zalo\.me|shopee\.vn|lazada\.vn|tiki\.vn|maps\.app\.goo\.gl|goo\.gl|bit\.ly)$/i
        ];

        function isSystemText(txt) {
          if (!txt) return true;
          const t = String(txt).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
          if (!t) return true;
          for (const pat of SYSTEM_PATTERNS) {
            if (pat.test(t)) return true;
          }
          return false;
        }

        function cleanText(raw) {
          if (!raw) return '';
          let t = String(raw).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
          if (!t) return '';
          t = t.replace(/^(?:Tin nh\u1eafn ch\u01b0a \u0111\u1ecdc|Unread messages?):\s*/iu, '').trim();
          t = t.replace(/^(?:Nhập,\s*|Enter,\s*)?Tin nhắn do [^\n:]+? gửi lúc [^\n:]*?(?:\b\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|sáng|chiều|tối))?[^\n:]*?:\s*|ch:\s*|\b\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|sáng|chiều|tối))?(?:[:\s]+|$))\s*/iu, '').trim();
          t = t.replace(/^(?:Nhập,\s*|Enter,\s*)?Message sent by [^\n:]+? at [^\n:]*?(?:\b\d{1,2}:\d{2}(?:\s*(?:[ap]m))?[^\n:]*?:\s*|:\s+|\b\d{1,2}:\d{2}(?:\s*(?:[ap]m))?(?:[:\s]+|$))\s*/iu, '').trim();
          t = t.replace(/^(?:Enter,\s*|Nhập,\s*)?Message sent\b[^:\n]*(?::\d{2}[^:\n]*)?:\s*/iu, '').trim();
          t = t.replace(/^(?:Nhập,\s*|Enter,\s*)?Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*[^,:\n]{1,60}:\s*/iu, '').trim();
          t = t.replace(/^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ\s*Nhật|T[2-7]|CN),?\s*)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?(?:,?\s*(?:lúc\s+)?\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH|sáng|chiều|tối))?)?\s*:(?!\/\/)\s*/iu, '').trim();
          t = t.replace(/^(?:(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?),?\s*)?(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:,?\s*\d{4})?)(?:,?\s*(?:at\s+)?\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)?\s*:(?!\/\/)\s*/iu, '').trim();
          t = t.replace(/^Nhập,\s*/i, '').trim();
          t = t.replace(/^[:\s]+/, '').trim();
          const sentEmojiMatch = t.match(/^[^,\n]{1,80}\s+(?:đã gửi|sent),\s*(.+)$/i);
          if (sentEmojiMatch) {
            const payload = sentEmojiMatch[1].trim();
            if (payload && !/[A-Za-zÀ-ỹ0-9]/.test(payload)) t = payload;
          }
          t = t.replace(/(?:\n|\r|\s{2,})(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen|Nhấn Enter để gửi)\s*$/i, '').trim();
          t = t.replace(/(?<=\S)(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i, '').trim();
          t = t.replace(/^\d{1,2}:\d{2}\s*(?:T[2-7]|CN|AM|PM|SA|CH)?\s*$/i, '').replace(/(?:\n|\r)\s*\d{1,2}:\d{2}\s*(?:T[2-7]|CN|AM|PM|SA|CH)?$/i, '').trim();
          t = t.replace(/^(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|Today|Yesterday),?\s+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|SA|CH))?\s*$/i, '').trim();
          t = t.replace(/^[:\s]+/, '').trim();
          if (
            /^(?:thích|like|biểu tượng thích|biểu tượng cảm xúc thích|gửi biểu tượng thích|thumbs up)$/i.test(t)
            || /^(?:Có\s+một\s+nhãn\s+dán\s+đính\s+kèm,\s*tiêu\s+đề\s+là|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|thích)\.?$/iu.test(t)
          ) {
            return '👍';
          }
          if (!t || isSystemText(t)) return '';
          return t;
        }

        function isClockMinuteFragment(value, label, midTs = 0) {
          const normalized = String(value || '').trim().replace(/\s+/g, '');
          const fragment = normalized.match(/^(\d{1,2})(?:sáng|chiều|tối|am|pm|sa|ch)?$/i);
          if (!fragment) return false;
          const valNum = Number(fragment[1]);
          const match = String(label || '').match(/\b(\d{1,2}):(\d{2})\b/);
          if (match && (valNum === Number(match[1]) || valNum === Number(match[2]))) return true;
          // A native timestamp alone cannot prove that a numeric payload is chrome.
          return false;
        }

        function isSenderLabelFragment(value) {
          const t = String(value || '').trim();
          if (!t) return false;
          // Mảnh nhãn giờ-gửi FB dính vào bong bóng ("59 PM by You", "3:36 PM
          // by Khang", "36 AM by a participant", "22pm by a participant", "55 PM by").
          return /(?:^|\s)\d{0,2}:\d{2}\s?(?:[AaPp][Mm]|[Ss][Aa]|[Cc][Hh]|[Ss][Áá][Nn][Gg]|[Cc][Hh][Ii][Ềề][Uu]|[Tt][Ốố][Ii])?\s+[Bb][Yy]\s+(?:(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})$/u.test(t)
            || /^\d{1,2}\s?(?:[AaPp][Mm]|[Ss][Aa]|[Cc][Hh])\s+[Bb][Yy]\s+(?:(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})$/u.test(t)
            || /^(?:[Ee]nter,\s*|[Nn]hập,\s*)?\d{1,2}(?::\d{2})?\s*(?:[AaPp][Mm]|[Ss][Aa]|[Cc][Hh]|[Ss][Áá][Nn][Gg]|[Cc][Hh][Ii][Ềề][Uu]|[Tt][Ốố][Ii])\s+[Bb][Yy](?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\s+\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})?$/u.test(t)
            || /^(?:[Ee]nter,\s*|[Nn]hập,\s*)?\d{1,2}:\d{2}\s+[Bb][Yy](?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\s+\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})?$/u.test(t);
        }

        function stringHash(str) {
          let hash = 0;
          for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash |= 0;
          }
          return (hash >>> 0).toString(36);
        }

        function parseTimeFromLabel(label, fallbackDate, allowTodayFallback = true) {
          if (!label) return null;
          const timeMatch = label.match(/\b(\d{1,2}):(\d{2})(?:\s*(AM|PM|SA|CH|SÁNG|CHIỀU|TỐI))?/i);
          if (!timeMatch) return null;

          let hours = parseInt(timeMatch[1], 10);
          const minutes = parseInt(timeMatch[2], 10);
          const ampm = timeMatch[3]?.toUpperCase();
          if (ampm === 'PM' || ampm === 'CH' || ampm === 'CHIỀU' || ampm === 'TỐI') {
            if (hours < 12) hours += 12;
          } else if (ampm === 'AM' || ampm === 'SA' || ampm === 'SÁNG') {
            if (hours === 12) hours = 0;
          }

          const now = new Date();
          now.setHours(hours, minutes, 0, 0);

          // Phát hiện ngày trong label (Hôm qua, Thứ Hai, 31 tháng 7, 2026...)
          const lowerLabel = label.toLowerCase();
          const yesterdayMatch = lowerLabel.match(/hôm qua|yesterday/);
          const dateMatch = lowerLabel.match(/(\d{1,2})\s*tháng\s*(\d{1,2})(?:,?\s*(\d{4}))?/i);
          const enDateMatch = lowerLabel.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,?\s*(\d{4}))?\b/i);
          const weekdayMatch = lowerLabel.match(/(thứ hai|thứ ba|thứ tư|thứ năm|thứ sáu|thứ bảy|chủ nhật|t2|t3|t4|t5|t6|t7|cn)/i);

          if (dateMatch) {
            const day = parseInt(dateMatch[1], 10);
            const month = parseInt(dateMatch[2], 10) - 1;
            const year = dateMatch[3] ? parseInt(dateMatch[3], 10) : now.getFullYear();
            now.setFullYear(year, month, day);
          } else if (enDateMatch) {
            // Label tiếng Anh ("Message sent October 14, 2026, 3:36 PM"): không
            // parse được tháng tên thì ngày bị đè bằng ngày fallback của row
            // khác → cả cụm tin dồn về một ngày (reproduce 2026-10-30).
            const enMonths = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
            const day = parseInt(enDateMatch[2], 10);
            const month = enMonths[enDateMatch[1].toLowerCase()];
            const year = enDateMatch[3] ? parseInt(enDateMatch[3], 10) : now.getFullYear();
            now.setFullYear(year, month, day);
          } else if (yesterdayMatch) {
            now.setDate(now.getDate() - 1);
          } else if (weekdayMatch) {
            // Tính ngược về thứ gần nhất
            const daysMap = {
              'chủ nhật': 0, 'cn': 0,
              'thứ hai': 1, 't2': 1,
              'thứ ba': 2, 't3': 2,
              'thứ tư': 3, 't4': 3,
              'thứ năm': 4, 't5': 4,
              'thứ sáu': 5, 't6': 5,
              'thứ bảy': 6, 't7': 6
            };
            const targetDay = daysMap[weekdayMatch[1].toLowerCase()];
            const currentDay = now.getDay();
            let diff = currentDay - targetDay;
            if (diff <= 0) diff += 7; // Trừ lùi về tuần trước
            now.setDate(now.getDate() - diff);
          } else if (fallbackDate) {
            // Dùng ngày của fallbackDate nhưng đè giờ phút mới (vì label chỉ có giờ phút của ngày hôm nay)
            const fallback = new Date(fallbackDate);
            now.setFullYear(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
          } else if (!allowTodayFallback) {
            // Đường quét không được dán ngày máy khi label không có ngày và
            // chưa có mốc nào trong batch - trả null để row đi tiếp không giờ.
            return null;
          }

          if (now.getTime() > Date.now() + 60000) {
            now.setDate(now.getDate() - 1);
          }
          return now.getTime();
        }

        const messages = [];
        function extractMidTimestampMs(nativeId) {
          const raw = String(nativeId || '').replace(/__bubble_\d+$/, '').replace(/_media(?:_\d+)?$/, '').trim();
          const midMatch = raw.match(/^mid\.\$([A-Za-z0-9_-]{20,44})$/);
          if (midMatch) {
            try {
              const clean = midMatch[1].replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
              const usableLen = clean.length % 4 === 1 ? clean.length - 1 : clean.length;
              const padded = clean.slice(0, usableLen) + '='.repeat((4 - (usableLen % 4)) % 4);
              const bin = atob(padded);
              if (bin.length >= 16) {
                let last8 = 0n;
                for (let i = bin.length - 8; i < bin.length; i++) {
                  last8 = (last8 << 8n) | BigInt(bin.charCodeAt(i) & 0xff);
                }
                const sf = (last8 & 0x03ffffffffffffffn) << 6n;
                const ts = Number(sf >> 22n);
                if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return ts;
              }
            } catch (_) {}
          }
          const sfMatch = raw.match(/(?:@(?:msgr|g\.us)\.|^)(\d{15,21})$/);
          if (sfMatch) {
            try {
              const ts = Number(BigInt(sfMatch[1]) >> 22n);
              if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return ts;
            } catch (_) {}
          }
          return 0;
        }
        const boundaryIds = new Set([cursor?.newest_message_id, cursor?.oldest_message_id].filter(Boolean));
        const occurrencesMap = {};
        const nativeIdCounts = new Map();
        const seenBubblesInPass = new Set();

        // Icon-only messages (especially a customer Like) have no dir=auto
        // text bubble. Read only a glyph itself, or an img/SVG semantic Like.
        // Button controls are deliberately excluded so the composer hover Like
        // can never become a fake incoming CRM message.
        function extractHistoryBubbleEmoji(container) {
          if (!container?.querySelectorAll) return '';
          const candidates = container.querySelectorAll('img[alt], [role="img"][aria-label], svg[aria-label], [aria-label], [title], svg title');
          for (const element of candidates) {
            if (element.closest?.(COMPOSER_EXCLUDE)) continue;
            const isTitleTag = String(element.tagName || '').toUpperCase() === 'TITLE';
            const rawVal = String(
              (isTitleTag ? element.textContent : '')
              || element.getAttribute('alt')
              || element.getAttribute('aria-label')
              || element.getAttribute('title')
              || ''
            ).trim();
            if (isTitleTag && /^(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|bi\u1ec3u t\u01b0\u1ee3ng (?:c\u1ea3m x\u00fac )?th\u00edch|thumbs?\s*up(?:\s*(?:symbol|sign|icon|sticker|emoji))?|like,\s*thumbs?\s*up)$/iu.test(rawVal)) {
              if (!element.closest?.('[role="button"], button, a')) return '👍';
            }
            if (element.matches?.('[role="button"], button, a') || element.closest?.('[role="button"], button, a')) continue;
            if (!rawVal) continue;
            if (rawVal.length <= 16 && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u20D0-\u20FF]*$/u.test(rawVal)) return rawVal;
            if (/^(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|bi\u1ec3u t\u01b0\u1ee3ng (?:c\u1ea3m x\u00fac )?th\u00edch|nh\u00e3n d\u00e1n th\u00edch|thumbs?\s*up(?:\s*(?:symbol|sign|icon|sticker|emoji))?|like,\s*thumbs?\s*up)$/iu.test(rawVal)
              && (isTitleTag || element.matches?.('title, svg, img, [role="img"]') || element.closest?.('svg, [role="img"]'))) return '👍';
            if (/(?:C\u00f3\s+m\u1ed9t\s+nh\u00e3n\s+d\u00e1n\s+\u0111\u00ednh\s+k\u00e8m,\s*ti\u00eau\s+\u0111\u1ec1\s+l\u00e0|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|th\u00edch)\.?/iu.test(rawVal)) return '👍';
            if (/(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|thumbs?\s*up\s*symbol)/i.test(rawVal)
              && (isTitleTag || element.matches?.('title') || element.closest?.('svg') || /^Lúc\s+.+:\s*(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|thumbs?\s*up\s*symbol)$/i.test(rawVal))) return '👍';
            if (/^(?:Lúc\s+.+|Tin nhắn do .+ gửi lúc[^:]*|Message sent[^:]*):\s*(\u{1F44D})$/iu.test(rawVal)) return '👍';
          }
          for (const spanEl of container.querySelectorAll('span, div')) {
            if (spanEl.children?.length > 0) continue;
            if (spanEl.closest?.('[role="button"], button, a') || spanEl.closest?.(COMPOSER_EXCLUDE)) continue;
            const srTxt = String(spanEl.textContent || '').trim();
            if (!srTxt || srTxt.length > 120) continue;
            if (/^(?:C\u00f3\s+m\u1ed9t\s+nh\u00e3n\s+d\u00e1n\s+\u0111\u00ednh\s+k\u00e8m,\s*ti\u00eau\s+\u0111\u1ec1\s+l\u00e0|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|th\u00edch)\.?$/iu.test(srTxt)) {
              return '👍';
            }
          }
          const fiberNode = container.matches?.('[data-message-id]') ? container : container.querySelector?.('[data-message-id]');
          const fiberText = readMessageFiberAttribute(fiberNode, 'text');
          if (fiberText && fiberText.length <= 16 && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u20D0-\u20FF]*$/u.test(fiberText)) {
            return fiberText;
          }
          const directText = String(container.textContent || '').trim();
          return directText.length <= 4 && /^\p{Extended_Pictographic}+$/u.test(directText) ? directText : '';
        }

        // Avatar thành viên trong tin NHÓM: chỉ quét img profile-size trong
        const verifiedSenderAvatars = new Map();
        // CHÍNH row tin (không leo lên ancestor), CHỈ nhận avatar nằm sát MÉP TRÁI
        // cột chat (leftGap <= 96 && leftGap < rightGap, 24-56px) để tuyệt đối không
        // bắt nhầm avatar nhỏ "Đã xem" (seen-by) ở mép phải của thành viên khác.
        function extractHistoryMemberAvatar(messageRow, senderName) {
          const rowWrapper = messageRow?.closest?.('div[role="row"], div[role="article"]');
          const scopes = [messageRow, (rowWrapper && rowWrapper !== messageRow) ? rowWrapper : null].filter(Boolean);
          const nameLower = String(senderName || '').trim().toLowerCase();
          const chatBoxRect = getHistoryChatDirectionRect(mainContainer, historyDirectionContainer);
          let fallback = '';
          for (const scope of scopes) {
            const mediaEls = scope?.querySelectorAll?.('img, svg image');
            if (!mediaEls || !mediaEls.length) continue;
            for (const el of mediaEls) {
              if (el.closest?.('[aria-label*="đã xem" i], [aria-label*="seen by" i], [aria-label*="cảm xúc" i], [aria-label*="reaction" i]')) continue;
              const isSvgImage = String(el.tagName || '').toLowerCase() === 'image';
              const src = isSvgImage
                ? (el.getAttribute?.('xlink:href') || el.getAttribute?.('href') || '')
                : (el.currentSrc || el.src || '');
              if (!src || src.length < 50) continue;
              if (!/fbcdn\.net|scontent|platform\.facebook\.com/.test(src)) continue;
              if (/transparent|blank|\/emoji\.php|\/rsrc\.php|static\.xx\.fbcdn\.net|\/images\/emoji|\/images\/loaders\/|\/stickers\/|\/reaction|\.gif(?:[?#]|$)/i.test(src)) continue;
              const rectEl = isSvgImage ? (el.closest('svg') || el) : el;
              const rect = rectEl.getBoundingClientRect?.();
              const width = Number(rect?.width || el.getAttribute?.('data-crm-img-w') || el.getAttribute?.('width') || el.width?.baseVal?.value || el.width || 0);
              const height = Number(rect?.height || el.getAttribute?.('data-crm-img-h') || el.getAttribute?.('height') || el.height?.baseVal?.value || el.height || 0);
              if (!(width >= 24 && height >= 24 && width <= 56 && height <= 56)) continue;
              if (chatBoxRect && chatBoxRect.width > 0 && rect && rect.width > 0) {
                const leftGap = rect.left - chatBoxRect.left;
                const rightGap = chatBoxRect.right - rect.right;
                if (!(leftGap >= -8 && leftGap <= 96 && leftGap < rightGap)) continue;
              }
              const label = (
                String(el.getAttribute?.('alt') || '') + ' ' +
                String(el.getAttribute?.('aria-label') || '') + ' ' +
                String(rectEl.getAttribute?.('aria-label') || '')
              ).toLowerCase();
              if (/open photo|view photo|mở ảnh|xem ảnh|video|đã xem|seen by/.test(label)) continue;
              if (nameLower && label.includes(nameLower)) {
                verifiedSenderAvatars.set(nameLower, src);
                return src;
              }
              if (!fallback) fallback = src;
            }
            if (fallback) break;
          }
          if (fallback) {
            if (nameLower) verifiedSenderAvatars.set(nameLower, fallback);
            return fallback;
          }
          if (nameLower && verifiedSenderAvatars.has(nameLower)) {
            return verifiedSenderAvatars.get(nameLower);
          }
          return '';
        }

        // ── Chiến lược: Chỉ lấy tin từ message row đã xác minh ──
        // Facebook đã chuyển message container từ role="row" sang role="article"
        // (xác nhận qua live DOM inspection 2026-08-19, giống fix đã có ở
        // content.js:401-407 cho luồng real-time) - phải nhận cả hai để không
        // bỏ sót toàn bộ lịch sử của thread dùng cấu trúc mới.
        // `data-scope="messages_table"` is attached to individual message
        // units in current Messenger builds. Selecting the first one here
        // made the history scraper inspect only a single bubble after scroll.
        // A real role=log can be used as the conversation root; otherwise the
        // verified main container is the only safe complete scan boundary.
        const resolveLiveMainContainer = () => (mainContainer?.isConnected ? mainContainer : document.querySelector('div[role="main"]')) || mainContainer;
        const resolveActiveMessageLog = (rootEl) => {
          const candidate = rootEl?.querySelector?.('[role="log"]');
          const hasMsgNodes = Boolean(candidate?.querySelector?.('[data-message-id], div[role="row"], div[role="article"], [data-scope="messages_table"]'));
          return hasMsgNodes ? candidate : rootEl;
        };
        const explicitMessageLog = resolveActiveMessageLog(resolveLiveMainContainer()) !== resolveLiveMainContainer()
          ? resolveLiveMainContainer()?.querySelector?.('[role="log"]')
          : null;
        let messageLog = resolveActiveMessageLog(resolveLiveMainContainer());
        const historyDirectionContainer = findHistoryScroller(resolveLiveMainContainer()) || explicitMessageLog || resolveLiveMainContainer();
        // Tên riêng dạng "Ninh", "Hà Anh", "Tôi": 1-4 từ viết hoa, không số/
        // ký tự đặc biệt. Chỉ dùng để bỏ lá text = header tên người gửi khi
        // nhãn chưa hydrate — KHÔNG dùng để lọc nội dung đã có nhãn xác thực.
        function isHistoryNameLikeText(text) {
          const t = String(text || '').trim();
          if (t.length < 2 || t.length > 30) return false;
          if (/\d/.test(t)) return false;
          if (!/^[^\p{P}\p{S}\d]*$/u.test(t.replace(/[\s.]/gu, ''))) return false;
          const words = t.split(/\s+/);
          if (words.length > 4) return false;
          return words.every((w) => /^[\p{Lu}][\p{Ll}\p{M}]*\.?$/u.test(w.replace(/\.$/, '')));
        }
        // Tab ẩn vừa kích hoạt: FB mount bong bóng TRƯỚC khi hydrate nhãn giờ
        // ("Tin nhắn do X gửi lúc HH:MM"). Harvest đúng khoảnh khắc đó cho cả
        // loạt tin ts=0 (reproduce 2026-11-08: 13 tin realtime_fallback/dom_order
        // làm MAX(timestamp_ms) kẹt ở tin cũ, thread chìm trong sort). Chờ tối
        // đa ~4.5s cho bằng chứng giờ đầu tiên trước khi thu row; hết chờ vẫn
        // thu như cũ (ts=0 + Fix 4 phía server vẫn an toàn). Probe chốt cứng
        // "lúc|at|gửi HH:MM" để không dính nhãn duration video ("0:15").
        let hydrationWaitRounds = 0;
        const historyHydrationRoot = () => (mainContainer?.isConnected ? mainContainer : document.querySelector('div[role="main"]'));
        const historyHasTimeEvidence = () => {
          const root = historyHydrationRoot();
          if (!root) return false;
          if (root.querySelector('time[datetime], abbr[data-utime], [data-utime]')) return true;
          for (const el of root.querySelectorAll('[aria-label]')) {
            if (/(?:l\u00fac|at|g\u1eedi)\s+\d{1,2}:\d{2}\b/i.test(el.getAttribute('aria-label') || '')) return true;
          }
          return false;
        };
        // Nhãn article ("Tin nhắn do X gửi lúc" / "Lúc ..., X: ...") mới mang
        // TÊN người gửi. Render dang dở có thể có giờ nhưng CHƯA có nhãn tên:
        // harvest lúc đó biến header tên thành tin "Ninh"/"Tôi" riêng biệt
        // (reproduce 2026-11-06→08 nhóm ORDER MEDIA). Chờ thêm nhãn tên.
        const historyHasSenderLabelEvidence = () => {
          const root = historyHydrationRoot();
          if (!root) return false;
          const articles = root.querySelectorAll('[data-message-id]');
          if (!articles.length) return false;
          for (const article of Array.from(articles).slice(0, 60)) {
            const label = article.getAttribute('aria-label')
              || article.querySelector('[aria-label]')?.getAttribute('aria-label') || '';
            if (/^(?:L\u00fac\s|Tin nh\u1eafn do |Message sent|You sent|B\u1ea1n \u0111\u00e3 g\u1eedi)/i.test(label.trim())
              || /g\u1eedi l\u00fac|sent by|sent \d{1,2}:\d{2}/i.test(label)) return true;
          }
          return false;
        };
        if (mode === 'incremental' || mode === 'initial' || mode === 'ondemand_initial') {
          const bottomScroller = findHistoryScroller(resolveLiveMainContainer());
          if (bottomScroller && bottomScroller.scrollHeight > bottomScroller.clientHeight + 32) {
            const beforeBottomTop = bottomScroller.scrollTop;
            bottomScroller.scrollTop = bottomScroller.scrollHeight;
            bottomScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
            if (Math.abs(bottomScroller.scrollTop - beforeBottomTop) > 16) {
              await new Promise((resolve) => setTimeout(resolve, 260));
            }
          }
        }
        if (!historyHasTimeEvidence() || !historyHasSenderLabelEvidence()) {
          const maxHydrationRounds = mode === 'ondemand_initial' ? 6 : 15;
          const hydrationStepMs = mode === 'ondemand_initial' ? 180 : 300;
          for (hydrationWaitRounds = 1; hydrationWaitRounds <= maxHydrationRounds; hydrationWaitRounds += 1) {
            await new Promise((resolve) => setTimeout(resolve, hydrationStepMs));
            if (historyHasTimeEvidence() && historyHasSenderLabelEvidence()) break;
          }
        }
        // Khi khách vừa gửi ảnh/video E2EE ở đáy khung chat, React mount khung
        // bubble/spinner trước rồi mới giải mã WebCrypto ra blob:/data-crm-video-url.
        // Chờ tối đa ~2.4s nếu các row cuối còn media chưa kịp gắn src/blob.
        if (mode === 'incremental' || mode === 'initial' || mode === 'ondemand_initial') {
          const tailNeedsMediaHydration = () => {
            const root = historyHydrationRoot();
            if (!root) return false;
            const tailRows = collectMessageRows(root).slice(-6);
            for (const tr of tailRows) {
              if (tr.querySelector('[role="progressbar"], svg[aria-label="Loading"], svg[aria-label*="Đang tải" i]')) return true;
              for (const vid of tr.querySelectorAll('video')) {
                const vs = vid.currentSrc || vid.src || vid.getAttribute('src') || vid.getAttribute('data-crm-video-url') || '';
                if (!vs) return true;
              }
              const hasPlayBtn = Array.from(tr.querySelectorAll('[role="button"][aria-label], button[aria-label]')).some((b) => {
                const lbl = String(b.getAttribute('aria-label') || '').trim();
                return /^(?:(?:phát|mở|xem|play|open|watch)\s+video\b|(?:phát|play)$)/i.test(lbl) && !/call|gọi/i.test(lbl);
              });
              if (hasPlayBtn) {
                const stampedV = tr.getAttribute('data-crm-video-url') || tr.querySelector('[data-crm-video-url]')?.getAttribute('data-crm-video-url') || '';
                const hasThumb = Boolean(tr.querySelector('img[src]'));
                if (!stampedV && !hasThumb) return true;
              }
              for (const im of tr.querySelectorAll('img[src^="blob:"]')) {
                if (!im.complete || im.naturalWidth === 0) return true;
              }
            }
            return false;
          };
          const maxMediaWait = mode === 'ondemand_initial' ? 6 : 8;
          const mediaWaitMs = mode === 'ondemand_initial' ? 200 : 300;
          for (let mediaWait = 0; mediaWait < maxMediaWait && tailNeedsMediaHydration(); mediaWait += 1) {
            await new Promise((resolve) => setTimeout(resolve, mediaWaitMs));
            hydrationWaitRounds += 1;
          }
        }
        messageLog = resolveActiveMessageLog(resolveLiveMainContainer());
        if ((mode === 'ondemand_initial' || mode === 'initial' || mode === 'crm_navigation')
          && collectMessageRows(messageLog).length === 0) {
          for (let remountWait = 0; remountWait < 6; remountWait += 1) {
            await new Promise((resolve) => setTimeout(resolve, 350));
            hydrationWaitRounds += 1;
            messageLog = resolveActiveMessageLog(resolveLiveMainContainer());
            if (collectMessageRows(messageLog).length > 0) break;
          }
        }
        // React may still be replacing the last bubbles after the first ready row.
        if (['incremental','initial','ondemand_initial','crm_navigation'].includes(mode)) {
          let previous = null;
          for (let pass = 0; pass < 4; pass++) {
            messageLog = resolveActiveMessageLog(resolveLiveMainContainer());
            if (!messageLog) break;
            harvestMountedRows(messageLog);
            const tail = collectMessageRows(messageLog).slice(-6);
            const signature = tail.map(r =>
              [r.getAttribute('data-message-id'),r.textContent,r.getAttribute('data-crm-fiber-text'),
               r.getAttribute('data-crm-fiber-outgoing')]);
            const current = JSON.stringify(signature);
            const ready = tail.length > 0 && tail.every(r =>
              readMessageFiberAttribute(r, 'text') && readMessageFiberAttribute(r, 'outgoing') && !r.querySelector('img,video,[aria-busy="true"]'));
            if (ready && current === previous) break;
            if (pass >= 2 && signature.length && current === previous) break;
            previous = current;
            if (pass < 3) await new Promise(resolve => setTimeout(resolve, ready ? 90 : 320));
          }
        }
        harvestMountedRows(messageLog);
        const liveRows = collectMessageRows(messageLog).flatMap((row) => {
          const isLayoutContainer = hasChatInfoDrawerMarkers(row)
            || Boolean(row.querySelector?.('[role="log"], [role="grid"]'))
            || (row.querySelectorAll?.('div[role="row"], div[role="article"]')?.length || 0) > 0;
          if (!isLayoutContainer) return splitNativeMessageRow(row);
          const nativeUnits = Array.from(row.querySelectorAll('[data-message-id]'))
            .filter((unit) => {
              const parentUnit = unit.parentElement?.closest('[data-message-id]');
              return !parentUnit || !row.contains(parentUnit);
            });
          return nativeUnits.length > 0 ? nativeUnits : [row];
        });
        const liveMids = new Set();
        for (const r of liveRows) {
          const midEl = r.matches?.('[data-message-id]') ? r : r.querySelector?.('[data-message-id]');
          const midVal = midEl?.getAttribute?.('data-message-id');
          if (midVal) liveMids.add(midVal);
        }
        const unmountedHarvestedEntries = [];
        let harvestIdx = 0;
        for (const [midKey, clonedUnit] of harvestedUnitsByMid.entries()) {
          if (!liveMids.has(midKey)) {
            unmountedHarvestedEntries.push({
              node: clonedUnit,
              ts: extractMidTimestampMs(midKey),
              harvestIdx: harvestIdx++
            });
          }
        }
        unmountedHarvestedEntries.sort((a, b) => {
          if (a.ts > 0 && b.ts > 0 && a.ts !== b.ts) return a.ts - b.ts;
          return a.harvestIdx - b.harvestIdx;
        });
        // Giữ nguyên tuyệt đối thứ tự DOM của liveRows (đặc biệt với icon Like 👍
        // và bubble chữ gộp không có data-message-id riêng có ts=0). Chỉ chèn các
        // row đã unmount (unmountedHarvested) vào đúng khe thời gian tương ứng.
        const allRows = [...liveRows];
        for (const entry of unmountedHarvestedEntries) {
          if (entry.ts > 0) {
            let insertAt = -1;
            for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
              const candEl = allRows[rIdx].matches?.('[data-message-id]') ? allRows[rIdx] : allRows[rIdx].querySelector?.('[data-message-id]');
              const candTs = extractMidTimestampMs(candEl?.getAttribute?.('data-message-id'));
              if (candTs > 0 && candTs > entry.ts) {
                insertAt = rIdx;
                break;
              }
            }
            if (insertAt >= 0) allRows.splice(insertAt, 0, entry.node);
            else allRows.push(entry.node);
          } else if (mode === 'bulk_full' || mode === 'deep_backfill') {
            allRows.unshift(entry.node);
          } else {
            allRows.push(entry.node);
          }
        }

        let dom_order = 0;
        // KHÔNG khởi Date.now(): batch quét mà row đầu không parse được giờ
        // sẽ dán giờ-quét rồi pass đơn điệu đẩy +1ms cả loạt tin cũ xuống
        // hiện tại (reproduce 2026-11-03: 12 row ts cách nhau 1ms 07:11:08.51x).
        // 0 = chưa có mốc; row thiếu giờ thật gửi ts=0, server tự giữ giờ cũ.
        let lastFallbackTime = 0;
        const pendingHistoryBlobHydrations = [];

        allRows.forEach((row, idx) => {
          if (row.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(row, mainContainer) || !historyRowMatchesThread(row)) return;

          const rowAriaLabel = row.getAttribute('aria-label') || '';
          const childMsgEl = !rowAriaLabel ? (
            row.querySelector('[data-scope="messages_table"][aria-label], [aria-roledescription="tin nhắn"][aria-label]') ||
            row.querySelector('[aria-label*="Tin nhắn do"], [aria-label*="Message sent"]')
          ) : null;
          let effectiveLabel = rowAriaLabel || (childMsgEl?.getAttribute('aria-label') || '');
          if (!/Tin nh\u1eafn do .+ g\u1eedi l\u00fac|Message sent by|Message sent \d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s+by|^L\u00fac\s+.+?,\s*.+?:|You sent|B\u1ea1n \u0111\u00e3 g\u1eedi/i.test(effectiveLabel)) {
            effectiveLabel = Array.from(row.querySelectorAll('[aria-label]'))
              .map((element) => element.getAttribute('aria-label') || '')
              .find((label) => /Tin nh\u1eafn do .+ g\u1eedi l\u00fac|Message sent by|Message sent \d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s+by|^L\u00fac\s+.+?,\s*.+?:|You sent|B\u1ea1n \u0111\u00e3 g\u1eedi/i.test(label))
              || effectiveLabel;
          }

          const hasMessageLabel = /Tin nhắn do .+ gửi lúc|Message sent by|Message sent \d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s+by|^Lúc\s+.+?,\s*.+?:|You sent|Bạn đã gửi/i.test(effectiveLabel);
          const nativeIdEl = row.matches?.('[data-message-id], [data-id], [id^="mid."]')
            ? row
            : (row.querySelector('[data-message-id]') || row.querySelector('[data-id], [id^="mid."]'));
          const hasNativeId = !!nativeIdEl;
          let rowEmojiContent = extractHistoryBubbleEmoji(row);

          const videoElements = Array.from(row.querySelectorAll('video')).filter((element) => !element.closest(COMPOSER_EXCLUDE) && !isInsideChatInfoDrawer(element, mainContainer));
          const videoElement = videoElements[0] || null;
          const semanticVideoElement = Array.from(row.querySelectorAll('[role="button"][aria-label], button[aria-label], [role=img], a[href]')).find((element) => {
            if (element.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(element, mainContainer)) return false;
            const label = String(element.getAttribute('aria-label') || element.getAttribute('title') || '').trim();
            if (/(?:cu\u1ed9c g\u1ecdi|video call|call video|g\u1ecdi video|b\u1eaft \u0111\u1ea7u g\u1ecdi)/i.test(label)) return false;
            const href = String(element.getAttribute('href') || '');
            return /^(?:(?:ph\u00e1t|m\u1edf|xem|play|open|watch)\s+video\b|(?:ph\u00e1t|play)$)/i.test(label)
              || /\/(?:watch|videos|reel)\/|\.mp4(?:\?|$)/i.test(href);
          }) || null;
          const photoElements = Array.from(row.querySelectorAll('img[src]')).filter((element) => {
            if (element.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(element, mainContainer)) return false;
            if (element.closest('a[href*="l.facebook.com"], a[href*="drive.google.com"], a[href*="docs.google.com"], a[href*="youtube.com"], a[href*="youtu.be"]')) return false;
            if (element.closest('[aria-label*="đã xem" i], [aria-label*="seen by" i], [aria-label*="cảm xúc" i], [aria-label*="reaction" i], svg')) return false;
            const alt = String(element.getAttribute('alt') || element.getAttribute('aria-label') || '').trim();
            if (/^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i.test(alt)) return true;
            if (/đã xem|seen by|cảm xúc|reaction/i.test(alt)) return false;
            const src = element.currentSrc || element.src || '';
            if (/transparent|blank|\/emoji\.php|\/rsrc\.php|\/images\/emoji|\/reaction/i.test(src)) return false;
            const rect = element.getBoundingClientRect();
            const stampedW = Number(element.getAttribute('data-crm-img-w') || 0);
            const stampedH = Number(element.getAttribute('data-crm-img-h') || 0);
            const width = rect.width || stampedW || 0;
            const height = rect.height || stampedH || 0;
            const altLower = alt.toLowerCase();
            const normalizedContactName = String(contactName || '').trim().toLowerCase();
            const namesContact = normalizedContactName && altLower.includes(normalizedContactName);
            const isSmallProfileImage = width > 0 && height > 0 && width <= 48 && height <= 48;
            const isFbAvatarCdnUrl = /(?:t39\.30808-1|\/(?:p|s)(?:14|16|24|28|32|36|40|48|50|60|64|80|100)x(?:14|16|24|28|32|36|40|48|50|60|64|80|100)\b|_s(?:14|16|24|28|32|36|40|48|50|60|64|80|100)x(?:14|16|24|28|32|36|40|48|50|60|64|80|100)\b)/i.test(src);
            const isCircularAvatar = (() => {
              try {
                for (const node of [element, element.parentElement]) {
                  if (!node) continue;
                  const br = String(window.getComputedStyle(node)?.borderRadius || '').trim();
                  if (br === '50%' || parseFloat(br) >= 999) return true;
                  if (width > 0 && Math.abs(width - height) <= 4 && parseFloat(br) >= Math.min(width, height) * 0.45) return true;
                }
              } catch (_) {}
              return false;
            })();
            const isLikelyAvatar = namesContact || isSmallProfileImage || isCircularAvatar || isFbAvatarCdnUrl;
            if (/^blob:/i.test(src) && !isLikelyAvatar) return true;
            return !isLikelyAvatar && width >= 52 && height >= 52;
          });
          const bgStickerElements = Array.from(row.querySelectorAll('[role="img"][style*="background-image"], div[style*="background-image"]')).filter((bgEl) => {
            if (bgEl.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(bgEl, mainContainer)) return false;
            const style = String(bgEl.getAttribute?.('style') || '');
            const match = style.match(/background-image\s*:\s*url\((['"]?)(https?:\/\/[^'")]+)\1\)/i);
            if (!match) return false;
            const bgUrl = match[2];
            if (/(?:369239263222822|369239343222814|369239383222810|like_sticker|thumbs-up|thumbsup)/i.test(bgUrl)) return false;
            const rect = bgEl.getBoundingClientRect?.();
            return Number(rect?.width || 0) >= 48 && Number(rect?.height || 0) >= 48;
          });
          const mediaElement = videoElement || photoElements[0] || bgStickerElements[0] || null;
          const mediaAnchor = row.querySelector('a[href*="fbcdn"], a[href*=".mp4"], a[href*="video"]');
          const stampedFiberVideoUrl = row.getAttribute('data-crm-video-url')
            || nativeIdEl?.getAttribute('data-crm-video-url')
            || row.querySelector('[data-crm-video-url]')?.getAttribute('data-crm-video-url')
            || null;
          const rawStampedPosterUrl = row.getAttribute('data-crm-poster-url')
            || nativeIdEl?.getAttribute('data-crm-poster-url')
            || row.querySelector('[data-crm-poster-url]')?.getAttribute('data-crm-poster-url')
            || null;
          const stampedFiberPosterUrl = (rawStampedPosterUrl && !/t39\.30808-1|ctp=s(?:14|16|24|28|32|36|40|48|50|60|64|80|100)x(?:14|16|24|28|32|36|40|48|50|60|64|80|100)\b|(?:\/(?:p|s)|_s)(?:14|16|24|28|32|36|40|48|50|60|64|80|100)x(?:14|16|24|28|32|36|40|48|50|60|64|80|100)\b/i.test(rawStampedPosterUrl))
            ? rawStampedPosterUrl
            : null;
          const videoPoster = videoElement?.poster || videoElement?.getAttribute?.('poster')
            || stampedFiberPosterUrl
            || ((videoElement || semanticVideoElement) && photoElements[0] ? (photoElements[0].currentSrc || photoElements[0].src || null) : null);
          const bgFirstUrl = bgStickerElements[0]
            ? (String(bgStickerElements[0].getAttribute?.('style') || '').match(/background-image\s*:\s*url\((['"]?)(https?:\/\/[^'")]+)\1\)/i)?.[2] || null)
            : null;
          const rawMediaUrl = stampedFiberVideoUrl
            || mediaElement?.currentSrc || mediaElement?.src
            || mediaElement?.querySelector?.('source[src]')?.src
            || bgFirstUrl
            || mediaAnchor?.href || videoPoster || null;
          const mediaUrl = rawMediaUrl && !String(rawMediaUrl).startsWith('blob:')
            ? rawMediaUrl
            : (videoPoster && !String(videoPoster).startsWith('blob:') ? videoPoster : null);
          const mediaBlobUrl = String(rawMediaUrl || '').startsWith('blob:')
            ? String(rawMediaUrl)
            : (String(videoPoster || '').startsWith('blob:') ? String(videoPoster) : null);
          const isVideoMessage = Boolean(videoElement || semanticVideoElement || stampedFiberVideoUrl)
            || /\.mp4(?:\?|$)|video/i.test(String(mediaUrl || ''));
          const mediaType = isVideoMessage ? 'video' : ((mediaUrl || mediaBlobUrl) ? 'image' : null);

          // Thông báo hoạt động nhóm căn giữa trên Messenger (vd: "3 đã xóa Hưng Nguyễn Khắc khỏi nhóm.",
          // "X đã thêm Y vào nhóm.", "X đã rời khỏi nhóm.", "X đã đặt tên nhóm là ...", "X đã đổi biệt danh ...")
          // thường là div[role="row"] KHÔNG có aria-label tin nhắn và KHÔNG có data-message-id.
          if (!hasMessageLabel && !hasNativeId && !rowEmojiContent && !mediaUrl && !mediaBlobUrl && !isVideoMessage && photoElements.length === 0 && bgStickerElements.length === 0) {
            const rawNoticeText = String(row.innerText || row.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            const GROUP_ACTIVITY_NOTICE_RE = /^.{1,80}\s+(?:đã xóa\s+.{1,80}\s+khỏi nhóm|đã thêm\s+.{1,80}\s+vào nhóm|đã rời khỏi nhóm|đã tạo nhóm|đã đặt tên nhóm|đã đổi tên nhóm|đã thay đổi ảnh nhóm|đã đổi chủ đề|đã thay đổi chủ đề|đã đặt biệt danh|đã đổi biệt danh|đã xóa biệt danh|đã đặt biểu tượng cảm xúc|đã ghim một tin nhắn|đã bỏ ghim một tin nhắn|đã chỉ định\s+.{1,80}\s+làm quản trị viên|đã gỡ quyền quản trị viên|removed\s+.{1,80}\s+from the group|added\s+.{1,80}\s+to the group|left the group|created the group|named the group|changed the group(?:\s+name|\s+photo)?|changed the theme|set the nickname|cleared the nickname|set the quick reaction|pinned a message|unpinned a message|made\s+.{1,80}\s+an admin|removed\s+.{1,80}\s+as an admin)\b/iu;
            if (rawNoticeText && rawNoticeText.length >= 8 && rawNoticeText.length <= 220 && GROUP_ACTIVITY_NOTICE_RE.test(rawNoticeText)) {
              const noticeNorm = rawNoticeText.toLowerCase().replace(/\s+/g, ' ').trim();
              let h = 2166136261;
              for (let ci = 0; ci < noticeNorm.length; ci += 1) {
                h ^= noticeNorm.charCodeAt(ci);
                h = Math.imul(h, 16777619);
              }
              const noticeHash = (h >>> 0).toString(36);
              const noticeId = `admin_notice_${targetThreadId}_${noticeHash}`;
              if (!messages.some((m) => m.fb_message_id === noticeId)) {
                const prevMsg = messages.length > 0 ? messages[messages.length - 1] : null;
                const noticeTs = prevMsg && Number(prevMsg.timestamp_ms) > 0
                  ? Number(prevMsg.timestamp_ms) + 1
                  : (tsMs ? tsMs + dom_order : Date.now());
                messages.push({
                  fb_message_id: noticeId,
                  thread_id: targetThreadId,
                  sender_id: null,
                  sender_name: '',
                  member_name: null,
                  member_avatar: null,
                  content: rawNoticeText,
                  media_type: 'text',
                  media_url: null,
                  is_outgoing: 0,
                  direction_evidence: 'system_notice',
                  sender_role: 'customer',
                  source: 'dom_history_sync',
                  timestamp_ms: noticeTs,
                  timestamp_source: prevMsg?.timestamp_source || tsSource || 'dom_order',
                  dom_order,
                  sequence_order: dom_order,
                  _clock_minutes: clockMinutes,
                  _timestamp_has_explicit_date: Boolean(prevMsg?._timestamp_has_explicit_date || timestampHasExplicitDate),
                  created_at: new Date(noticeTs).toISOString()
                });
                dom_order++;
              }
            }
            return;
          }

          const bubbleScope = (nativeIdEl && row !== nativeIdEl && hasChatInfoDrawerMarkers(row)) ? nativeIdEl : row;
          const bubblesInRow = Array.from(bubbleScope.querySelectorAll('div[dir="auto"], span[dir="auto"]'));
          const visibleBubblesInRow = bubblesInRow.filter(b => {
            if (b.closest(COMPOSER_EXCLUDE)) return false;
            if (isInsideChatInfoDrawer(b, mainContainer)) return false;
            if (nativeIdEl && b.closest('[data-message-id]') && b.closest('[data-message-id]') !== nativeIdEl) return false;
            if (isVisuallyHiddenScreenReaderNode(b, row)) return false;
            return true;
          });
          const filteredVisibleBubblesInRow = keepInlineText(visibleBubblesInRow).filter((b) => {
            if (!b.closest('a[href]')) return true;
            return !visibleBubblesInRow.some((other) => other !== b && other.contains(b) && !other.closest('a[href]'));
          });
          let leafBubbles = filteredVisibleBubblesInRow.filter(b => !filteredVisibleBubblesInRow.some(other => other !== b && b.contains(other)));
          if (leafBubbles.length > 1 && leafBubbles.some((b) => !b.closest('a[href]'))) {
            leafBubbles = leafBubbles.filter((b) => !b.closest('a[href]'));
          }

          const rowMidTs = extractMidTimestampMs(nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || row.getAttribute('data-message-id'))
            || Number(readMessageFiberAttribute(nativeIdEl || row, 'ts')) || 0;
          let sawActualClockMinuteInRow = false;
          let hadFilteredSystemLeafInRow = false;
          const hasOnlyClockFragments = leafBubbles.length > 0 && leafBubbles.every((bubble) => {
            if (bubble.closest('h3')) return true;
            const rawLeaf = String(bubble.textContent || '').trim();
            const bubbleText = cleanText(rawLeaf);
            if (!bubbleText) {
              if (rawLeaf) hadFilteredSystemLeafInRow = true;
              return true;
            }
            if (isSenderLabelFragment(bubbleText)) {
              hadFilteredSystemLeafInRow = true;
              return true;
            }
            if (/^(?:Tôi|Bạn|You)$/i.test(bubbleText.trim())) return true;
            if (rowEmojiContent && /^\d{1,2}(?:\s*(?:sáng|chiều|tối|am|pm|sa|ch))?$/i.test(bubbleText.trim())) {
              sawActualClockMinuteInRow = true;
              return true;
            }
            const ownArt = bubble.closest('[data-message-id]');
            const ownLbl = ownArt?.getAttribute('aria-label') || '';
            const ownSender = ownLbl.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60}):\s+([\s\S]+)$/iu);
            if (ownSender && bubbleText.replace(/\s+/g, ' ').trim().toLowerCase() === ownSender[1].replace(/\s+/g, ' ').trim().toLowerCase()) return true;
            if (isClockMinuteFragment(bubbleText, effectiveLabel || ownLbl, rowMidTs)) {
              sawActualClockMinuteInRow = true;
              return true;
            }
            return false;
          });
          // Tuyệt đối KHÔNG lấy bừa row.querySelector('svg') làm '👍': mọi tin nhắn đến
          // đều có avatar khách <svg><mask/><g><image/></g></svg> bên trái kèm giờ phút,
          // và các dòng E2EE "Message not restored" đều có icon cảnh báo <svg>!
          // Chỉ nhận Like SVG không có <title> khi: không có lá text hệ thống bị lọc,
          // có mảnh phút thật, trong cùng [data-message-id]/row cha không có bất kỳ lá
          // nội dung chữ nào khác, và thẻ <svg> là vector thuần kích thước sticker (32-68px,
          // không chứa <image>/<mask>, không nằm trong nút bấm).
          let standaloneLikeSvgs = [];
          if (!mediaUrl && !mediaBlobUrl && !isVideoMessage && photoElements.length === 0 && (leafBubbles.length === 0 || hasOnlyClockFragments)) {
            const familyUnit = row.closest('[data-message-id], div[role="row"], div[role="article"]') || nativeIdEl || row;
            const rawFamilyText = String(familyUnit.textContent || '').trim();
            const hasUnrestoredOrCallBanner = /(?:not\s+restored|are\s+missing|is\s+missing|kh\u00f4i\s+ph\u1ee5c|thi\u1ebfu\s+tin\s+nh\u1eafn|thi\u1ebfu\s+l\u1ecbch\s+s\u1eed|end-to-end\s+encrypted|m\u00e3\s+h\u00f3a\s+\u0111\u1ea7u\s+cu\u1ed1i|missed\s+(?:audio|video|voice)?\s*call|cu\u1ed9c\s*g\u1ecdi\s*(?:tho\u1ea1i|video|nh\u1ee1|\u00e2m\s*thanh)|audio\s+call|video\s+call)/iu.test(rawFamilyText);
            const cleanContactLower = String(contactName || '').replace(/\s·\s[^·]*$/, '').trim().toLowerCase();
            const familyHasOtherText = !hasUnrestoredOrCallBanner && Array.from(familyUnit.querySelectorAll('div[dir="auto"], span[dir="auto"]')).some((el) => {
              if (el.closest(COMPOSER_EXCLUDE) || el.closest('h3, h4') || isVisuallyHiddenScreenReaderNode(el, familyUnit)) return false;
              const ct = cleanText(el.textContent || '');
              if (!ct || isSenderLabelFragment(ct) || /^(?:Tôi|Bạn|You)$/i.test(ct)) return false;
              const ctLow = ct.replace(/\s+/g, ' ').trim().toLowerCase();
              if (cleanContactLower && (ctLow === cleanContactLower || (ctLow.length >= 3 && cleanContactLower.includes(ctLow)))) return false;
              return !isClockMinuteFragment(ct, effectiveLabel, rowMidTs);
            });
            if (!hasUnrestoredOrCallBanner && !familyHasOtherText) {
              standaloneLikeSvgs = Array.from(row.querySelectorAll('svg')).filter((svg) => {
                if (svg.closest(COMPOSER_EXCLUDE)) return false;
                if (svg.closest('[role="button"], button, a, h3, h4, header, nav')) return false;
                if (svg.querySelector('image, img, mask, pattern, foreignObject')) return false;
                const paths = svg.querySelectorAll('path');
                if (paths.length < 1 || paths.length > 6) return false;
                const r = svg.getBoundingClientRect?.();
                const w = Number(r?.width || svg.getAttribute('data-crm-svg-w') || parseFloat(svg.getAttribute('width')) || parseFloat(svg.style?.width) || 0);
                const h = Number(r?.height || svg.getAttribute('data-crm-svg-h') || parseFloat(svg.getAttribute('height')) || parseFloat(svg.style?.height) || 0);
                return w >= 24 && w <= 130 && h >= 24 && h <= 130 && Math.abs(w - h) <= 18;
              });
              if (!rowEmojiContent && standaloneLikeSvgs.length > 0) rowEmojiContent = '👍';
            }
          }
          if (rowEmojiContent && (leafBubbles.length === 0 || hasOnlyClockFragments) && !mediaUrl && !mediaBlobUrl && !isVideoMessage && photoElements.length === 0) {
            leafBubbles = standaloneLikeSvgs.length > 0 ? standaloneLikeSvgs : [row];
          }
          // upstream v1.0.26: row thuần chrome (không lá, không media, không
          // photo — kiểu "Đã gửi 1 ảnh") bị bỏ sớm, không sinh row rác.
          // H2 (2026-11-09): các trường hợp CÒN LẠI (bubble phức tạp còn
          // media/photo) KHÔNG return sớm — fallback aria-label cuối row còn
          // cứu được text báo cáo.
          if (leafBubbles.length === 0 && !hasMessageLabel && !mediaUrl && !isVideoMessage && photoElements.length === 0) return;

          // H5 (2026-11-09): history sync chưa từng extract quote reply (chỉ
          // CẮT khối quote khỏi content) -> tin rep lần đầu bắt bằng quét lại
          // còn 1 row nhưng mất "Trả lời tin nhắn của X" (reproduce: "chuển
          // luôn nhe s" thread ORDER MEDIA - lá realtime có quote bị guard
          // skip, base history không quote). Mirror content.js: khối quote nằm
          // trong element [aria-label="Đi đến tin nhắn đã trả lời"] trong
          // article. KHÔNG dùng cleanText: filter coi "Tin nhắn gốc:..." là
          // metadata và trả rỗng.
          const rowQuoteScopeEl = row.closest('[data-message-id]') || row;
          let rowReplyQuoteText = readMessageFiberAttribute(nativeIdEl || rowQuoteScopeEl, 'reply');
          for (const quoteEl of (rowQuoteScopeEl?.querySelectorAll?.('[aria-label]') || [])) {
            const quoteAria = String(quoteEl.getAttribute('aria-label') || '');
            if (/tin nhắn (đã trả lời|gốc)|replied-to message|original message/i.test(quoteAria)) {
              rowReplyQuoteText = String(quoteEl.textContent || '').replace(/\s+/g, ' ').trim()
                .replace(/^(?:Tin nhắn gốc|Original message|Replied[- ]to message)\s*:\s*/i, '')
                .trim().slice(0, 500);
              break;
            }
          }

          const timestampElement = row.querySelector('time[datetime], abbr[data-utime], [data-utime]');
          const unixSeconds = Number(timestampElement?.getAttribute('data-utime') || 0);
          const dateTimeValue = timestampElement?.getAttribute('datetime') || '';
          const timestampLabel = effectiveLabel || Array.from(row.querySelectorAll('[aria-label], [title]'))
            .map((element) => element.getAttribute('aria-label') || element.getAttribute('title') || '')
            .find((label) => /\b\d{1,2}:\d{2}\b/.test(label)) || '';
          const clockMatch = timestampLabel.match(/\b(\d{1,2}):(\d{2})(?:\s*(AM|PM|SA|CH|SÁNG|CHIỀU|TỐI))?/i);
          let clockMinutes = null;
          if (clockMatch) {
            let clockHour = Number(clockMatch[1]);
            const clockSuffix = String(clockMatch[3] || '').toUpperCase();
            if (['PM', 'CH', 'CHIỀU', 'TỐI'].includes(clockSuffix) && clockHour < 12) clockHour += 12;
            if (['AM', 'SA', 'SÁNG'].includes(clockSuffix) && clockHour === 12) clockHour = 0;
            clockMinutes = clockHour * 60 + Number(clockMatch[2]);
          }
          const timestampHasExplicitDate = Boolean(rowMidTs > 0) || /(?:hôm qua|yesterday|thứ\s+(?:hai|ba|tư|năm|sáu|bảy)|chủ nhật|\bT[2-7]\b|\bCN\b|\d{1,2}\s*tháng\s*\d{1,2}|\b\d{1,2}[\/-]\d{1,2}(?:[\/-]\d{2,4})?|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b)/i.test(timestampLabel);
          let tsMs = rowMidTs > 0
            ? rowMidTs
            : (unixSeconds > 0
              ? unixSeconds * 1000
              : (dateTimeValue && Number.isFinite(Date.parse(dateTimeValue)) ? Date.parse(dateTimeValue) : parseTimeFromLabel(timestampLabel, lastFallbackTime || null, false)));
          let tsSource = rowMidTs > 0 ? 'facebook_payload' : (tsMs ? (unixSeconds > 0 || dateTimeValue ? 'facebook_timestamp' : 'facebook_label') : 'fallback');

          if (tsMs) {
            lastFallbackTime = tsMs;
          } else {
            tsMs = lastFallbackTime || 0;
          }

          // Nhận diện thẻ Cuộc gọi (Audio call / Missed audio call / Video call / Cuộc gọi...)
          // để phát đúng 1 row media_type='call' thay vì để lọt lá '9 secs' hoặc
          // 'One rich content attachment attached' kèm sender_name='Audio call'.
          if (!mediaUrl && !isVideoMessage && photoElements.length === 0) {
            const callTitleCandidates = [
              ...Array.from(row.querySelectorAll('h3, h4, [role="heading"]')).map((el) => String(el.textContent || '').trim()),
              ...leafBubbles.map((el) => String(el.textContent || '').trim()),
            ].filter(Boolean);
            const matchedCallTitle = callTitleCandidates.find((cand) => CALL_CARD_TITLE_HIST_RE.test(cand));
            if (matchedCallTitle) {
              const callNativeId = nativeIdEl?.getAttribute('data-message-id')
                || nativeIdEl?.getAttribute('data-id')
                || nativeIdEl?.getAttribute('id')
                || row.getAttribute('data-message-id')
                || row.getAttribute('data-id')
                || null;
              const isMissedCallCard = /(?:missed|nhỡ|bỏ\s*lỡ|no\s+answer|unanswered|declined)/iu.test(matchedCallTitle);
              const dirBoxCall = explicitMessageLog || historyDirectionContainer;
              const dirRectCall = getHistoryChatDirectionRect(mainContainer, dirBoxCall) || { left: 0, right: 0, width: 0 };
              const hasLeftAvCall = row.getAttribute('data-crm-left-avatar') === '1'
                || nativeIdEl?.getAttribute('data-crm-left-avatar') === '1'
                || (dirRectCall.width > 0 && Array.from(row.querySelectorAll('img[src]')).some((img) => {
                  if (img.closest(COMPOSER_EXCLUDE)) return false;
                  const r = img.getBoundingClientRect();
                  if (!r || r.width < 18 || r.width > 64 || r.height < 18 || r.height > 64) return false;
                  return (r.left - dirRectCall.left) <= 96 && (r.left - dirRectCall.left) < (dirRectCall.right - r.right);
                }));
              const labelSaysOutCall = /do B\u1ea1n g\u1eedi|sent by you|You sent|Message sent[^:]*by You/i.test(effectiveLabel);
              const callOutgoing = isMissedCallCard ? false : (hasLeftAvCall ? false : (labelSaysOutCall ? true : !hasLeftAvCall));
              const callDisplayLabel = formatHistoryCallCardLabel(matchedCallTitle, row.textContent || '');
              const callStableId = callNativeId || `dom_${targetThreadId}_call_${stringHash(`${callDisplayLabel}:${effectiveLabel}:${idx}`)}`;
              if (!messages.some((m) => m.fb_message_id === callStableId)) {
                const callFinalTs = (extractMidTimestampMs(callNativeId) || tsMs) ? (extractMidTimestampMs(callNativeId) || tsMs) + dom_order : 0;
                messages.push({
                  fb_message_id: callStableId,
                  thread_id: targetThreadId,
                  sender_id: callOutgoing ? 'current_user' : null,
                  sender_name: callOutgoing ? 'Bạn' : (contactName || 'Khách hàng'),
                  member_name: null,
                  member_avatar: null,
                  content: callDisplayLabel,
                  media_type: 'call',
                  media_url: null,
                  is_outgoing: callOutgoing ? 1 : 0,
                  direction_evidence: hasLeftAvCall ? 'avatar' : 'call_card',
                  sender_role: callOutgoing ? 'operator' : 'customer',
                  source: 'dom_history_sync',
                  timestamp_ms: callFinalTs,
                  timestamp_source: extractMidTimestampMs(callNativeId) ? 'facebook_payload' : tsSource,
                  dom_order,
                  sequence_order: dom_order,
                  _clock_minutes: clockMinutes,
                  _timestamp_has_explicit_date: Boolean(extractMidTimestampMs(callNativeId)) || timestampHasExplicitDate,
                  created_at: new Date(callFinalTs || Date.now()).toISOString()
                });
                dom_order++;
              }
              return;
            }
          }

          let rowMediaMessage = null;
          if (mediaUrl || isVideoMessage || photoElements.length > 0 || bgStickerElements.length > 0) {
            // Alignment from the REAL media element wins: aria-labels can be
            // inherited from a surrounding accessibility wrapper and describe a
            // NEIGHBOURING bubble (reproduce 2026-10-30: customer video+map
            // stored outgoing because a row-level "...by You" label from an
            // adjacent own text leaked into effectiveLabel). Never measure the
            // row wrapper itself - it is 100% wide, so its right edge always
            // reads >= 0.80 and mislabels every media row as outgoing.
            let mediaOutgoing = null;
            let mediaDirectionEvidence = 'geometry';
            const directionBoxEl = explicitMessageLog || historyDirectionContainer;
            const directionRect = getHistoryChatDirectionRect(mainContainer, directionBoxEl);
            const hasLeftAvatarInRow = directionRect.width > 0 && Array.from(row.querySelectorAll('img[src]')).some((img) => {
              if (img.closest(COMPOSER_EXCLUDE)) return false;
              const alt = String(img.getAttribute('alt') || '').trim();
              if (/^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i.test(alt)) return false;
              const r = img.getBoundingClientRect();
              if (!r || r.width < 18 || r.width > 64 || r.height < 18 || r.height > 64) return false;
              const leftGap = r.left - directionRect.left;
              const rightGap = directionRect.right - r.right;
              return leftGap >= -8 && leftGap <= 96 && leftGap < rightGap;
            });
            if (hasLeftAvatarInRow || row.getAttribute('data-crm-left-avatar') === '1' || nativeIdEl?.getAttribute('data-crm-left-avatar') === '1') {
              mediaOutgoing = false;
              mediaDirectionEvidence = 'avatar';
            }
            const measuredMediaEl = mediaElement || mediaAnchor || semanticVideoElement || null;
            let mediaGeometryConfirmedRight = false;
            if (mediaOutgoing === null && measuredMediaEl) {
              const mediaRect = measuredMediaEl.getBoundingClientRect();
              if (directionRect.width > 0 && mediaRect.width > 0) {
                const leftGap = Math.max(0, mediaRect.left - directionRect.left);
                const rightGap = Math.max(0, directionRect.right - mediaRect.right);
                if (leftGap <= 96 && leftGap < rightGap) {
                  mediaOutgoing = false;
                } else if (rightGap <= Math.max(96, directionRect.width * 0.22) && rightGap < leftGap) {
                  mediaOutgoing = true;
                  mediaGeometryConfirmedRight = true;
                } else {
                  const relativeCenter = (mediaRect.left + mediaRect.width / 2 - directionRect.left) / directionRect.width;
                  if (relativeCenter >= 0.55) {
                    mediaOutgoing = true;
                    mediaGeometryConfirmedRight = true;
                  } else if (relativeCenter <= 0.45) {
                    mediaOutgoing = false;
                  }
                }
              }
            }
            if (mediaOutgoing === null) {
              const stampedRel = readStampedRelativeCenter(measuredMediaEl, 'data-crm-media-rel-center');
              if (stampedRel !== null && (stampedRel <= 0.45 || stampedRel >= 0.55)) {
                mediaOutgoing = stampedRel >= 0.55;
                mediaDirectionEvidence = 'geometry';
                if (mediaOutgoing) mediaGeometryConfirmedRight = true;
              } else {
                const fiberOut = readMessageFiberAttribute(nativeIdEl || row, 'outgoing');
                if (fiberOut === '0' || fiberOut === '1') {
                  mediaOutgoing = fiberOut === '1';
                  mediaDirectionEvidence = 'fiber';
                }
              }
            }
            if (mediaOutgoing === null) {
              const labelSaysOutgoing = /do B\u1ea1n g\u1eedi|Tin nh\u1eafn do B\u1ea1n g\u1eedi l\u00fac|B\u1ea1n \u0111\u00e3 g\u1eedi|sent by you|You sent|Message sent by you/i.test(effectiveLabel);
              mediaOutgoing = labelSaysOutgoing ? true : false;
              mediaDirectionEvidence = 'label';
            }
            const mediaNativeId = nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id')
              || nativeIdEl?.getAttribute('id') || row.getAttribute('data-message-id') || row.getAttribute('data-id') || null;
            const mediaSenderMatch = effectiveLabel.match(/Tin nh\u1eafn do ([^]+?) g\u1eedi l\u00fac/i) || effectiveLabel.match(/Message sent by ([^]+?) at/i) || effectiveLabel.match(/Message sent [^]*? by ([^:]+?):/i);
            if (mediaSenderMatch && !/^(?:B\u1ea1n|You)$/i.test(mediaSenderMatch[1].trim()) && !mediaGeometryConfirmedRight) {
              mediaOutgoing = false;
              mediaDirectionEvidence = 'label_name';
            }
            let mediaMemberName = (!mediaOutgoing && mediaSenderMatch
              && !/^(?:B\u1ea1n|You)$/i.test(mediaSenderMatch[1].trim()))
              ? mediaSenderMatch[1].trim()
              : '';
            const mediaArticleLabel = nativeIdEl?.getAttribute('aria-label')
              || row.getAttribute('aria-label') || '';
            const mediaArticleSender = mediaArticleLabel.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::\s*([\s\S]*))?$/iu);
            if (mediaArticleSender && !/^(?:Bạn|You)$/i.test(mediaArticleSender[1].trim()) && !mediaGeometryConfirmedRight) {
              mediaOutgoing = false;
              mediaMemberName = mediaArticleSender[1].trim();
              mediaDirectionEvidence = 'label_name';
            }
            const rowMediaList = [];
            if (isVideoMessage) {
              rowMediaList.push({
                type: 'video',
                url: mediaUrl,
                blobUrl: !mediaUrl ? mediaBlobUrl : null,
                el: videoElement || photoElements[0] || semanticVideoElement
              });
            } else {
              for (const pEl of photoElements) {
                const pSrc = pEl.currentSrc || pEl.src || '';
                const pIsBlob = String(pSrc).startsWith('blob:');
                const pUrl = pSrc && !pIsBlob ? pSrc : null;
                if (pUrl || pIsBlob) {
                  rowMediaList.push({ type: 'image', url: pUrl, blobUrl: pIsBlob ? pSrc : null, el: pEl });
                }
              }
              for (const bgEl of bgStickerElements) {
                const bgMatch = String(bgEl.getAttribute?.('style') || '').match(/background-image\s*:\s*url\((['"]?)(https?:\/\/[^'")]+)\1\)/i);
                const bgUrl = bgMatch?.[2] || null;
                if (bgUrl && !rowMediaList.some((item) => item.url === bgUrl)) {
                  rowMediaList.push({ type: 'image', url: bgUrl, blobUrl: null, el: bgEl });
                }
              }
              if (rowMediaList.length === 0 && (mediaUrl || mediaBlobUrl)) {
                rowMediaList.push({ type: mediaType || 'image', url: mediaUrl, blobUrl: !mediaUrl ? mediaBlobUrl : null, el: mediaElement });
              }
            }
            rowMediaList.forEach((mItem, mIdx) => {
              const itemNativeEl = mItem.el?.closest?.('[data-message-id], [data-id], [id^="mid."]');
              const itemNativeId = itemNativeEl?.getAttribute?.('data-message-id')
                || itemNativeEl?.getAttribute?.('data-id')
                || itemNativeEl?.getAttribute?.('id')
                || mediaNativeId;
              const mediaStableId = itemNativeId
                ? (mIdx > 0 ? `${itemNativeId}_media_${mIdx}` : `${itemNativeId}_media`)
                : `dom_${targetThreadId}_media_${stringHash((mItem.url || mItem.blobUrl || `${effectiveLabel}:${idx}:video`) + `:${mIdx}`)}`;
              const pushedMediaMsg = {
                fb_message_id: mediaStableId,
                thread_id: targetThreadId,
                sender_id: mediaOutgoing ? 'current_user' : null,
                sender_name: mediaOutgoing ? 'Bạn' : (mediaMemberName || contactName || 'Khách hàng'),
                member_name: mediaMemberName || null,
                member_avatar: mediaMemberName ? extractHistoryMemberAvatar(row, mediaMemberName) : null,
                content: '',
                media_type: mItem.type,
                media_url: mItem.url,
                reply_quote_text: mIdx === 0 ? (rowReplyQuoteText || null) : null,
                is_outgoing: mediaOutgoing ? 1 : 0,
                direction_evidence: mediaDirectionEvidence,
                sender_role: mediaOutgoing ? 'operator' : 'customer',
                source: 'dom_history_sync',
                timestamp_ms: tsMs ? tsMs + dom_order : 0,
                timestamp_source: tsSource,
                dom_order,
                sequence_order: dom_order,
                _clock_minutes: clockMinutes,
                _timestamp_has_explicit_date: timestampHasExplicitDate,
                created_at: new Date(tsMs ? tsMs + dom_order : Date.now()).toISOString()
              };
              messages.push(pushedMediaMsg);
              if (!pushedMediaMsg.media_url && mItem.blobUrl) {
                pendingHistoryBlobHydrations.push({
                  msgObj: pushedMediaMsg,
                  blobUrl: mItem.blobUrl,
                  el: mItem.el,
                  kind: mItem.type
                });
              }
              if (mIdx === 0) rowMediaMessage = pushedMediaMsg;
              dom_order++;
            });
          }

          let bubble_idx = 0;
          let rowPushedText = false;
          let rowHasEditedHeader = false;
          for (const leafBubble of leafBubbles) {
            if (seenBubblesInPass.has(leafBubble)) continue;
            seenBubblesInPass.add(leafBubble);

            const isSyntheticLikeLeaf = Boolean(rowEmojiContent && (leafBubble === row || String(leafBubble.tagName || '').toLowerCase() === 'svg'));
            const rawBubbleText = isSyntheticLikeLeaf
              ? rowEmojiContent
              : inlineMessageText(leafBubble) || (leafBubble.textContent || '').trim();
            const rawEmojiContent = isSyntheticLikeLeaf ? rowEmojiContent : extractHistoryBubbleEmoji(leafBubble);

            const bubbleLabelEl = leafBubble.closest('[aria-label]');
            const bubbleLabel = bubbleLabelEl ? (bubbleLabelEl.getAttribute('aria-label') || '') : '';
            const currentLabel = bubbleLabel || effectiveLabel;

            let isOutgoing = false;
            let senderName = '';
            let labelSenderName = '';
            let directionMatched = false;
            if (/do Bạn gửi|Tin nhắn do Bạn gửi lúc|Bạn đã gửi|sent by you|You sent|Message sent by you/i.test(currentLabel)) {
              isOutgoing = true;
              senderName = 'Bạn';
              directionMatched = true;
            } else {
              // Format label mới của FB (2026-11-03): "Message sent 4:03 PM by <tên>: <nội dung>"
              const nameMatch = currentLabel.match(/Tin nhắn do ([^]+?) gửi lúc/i) || currentLabel.match(/Message sent by ([^]+?) at/i) || currentLabel.match(/Message sent \d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s+by\s+([^:]+?):/i);
              if (nameMatch) {
                const rawSender = nameMatch[1].trim();
                if (/^(?:Bạn|You)$/i.test(rawSender)) {
                  isOutgoing = true;
                  senderName = 'Bạn';
                } else {
                  isOutgoing = false;
                  senderName = rawSender;
                  labelSenderName = rawSender;
                }
                directionMatched = true;
              } else {
                const newLabelMatch = currentLabel.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60}):\s*/iu);
                if (newLabelMatch) {
                  const rawSender = newLabelMatch[1].trim();
                  if (/^(?:Bạn|You)$/i.test(rawSender)) {
                    isOutgoing = true;
                    senderName = 'Bạn';
                    directionMatched = true;
                  } else {
                    isOutgoing = false;
                    senderName = rawSender;
                    labelSenderName = rawSender;
                    directionMatched = true;
                  }
                }
              }
            }

            const robustOutgoing = /do B\u1ea1n g\u1eedi|Tin nh\u1eafn do B\u1ea1n g\u1eedi l\u00fac|B\u1ea1n \u0111\u00e3 g\u1eedi|sent by you|You sent|Message sent by you/i.test(currentLabel);
            const robustSender = currentLabel.match(/Tin nh\u1eafn do ([^]+?) g\u1eedi l\u00fac/i) || currentLabel.match(/Message sent by ([^]+?) at/i) || currentLabel.match(/Message sent \d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s+by\s+([^:]+?):/i);
            if (robustOutgoing) {
              isOutgoing = true;
              senderName = 'Bạn';
              directionMatched = true;
            } else if (robustSender) {
              const rawSender = robustSender[1].trim();
              isOutgoing = /^(?:B\u1ea1n|You)$/i.test(rawSender);
              senderName = isOutgoing ? 'Bạn' : rawSender;
              if (!isOutgoing) labelSenderName = rawSender;
              directionMatched = true;
            }

            if (!directionMatched) {
              // Check if row contains contact's avatar (Facebook puts alt="<Contact Name>" or circular left <svg><image> on incoming message avatars)
              const safeName = (contactName || '').replace(/\s·\s[^·]*$/, '').trim().toLowerCase();
              const dirRectForAvatar = getHistoryChatDirectionRect(mainContainer, historyDirectionContainer);
              const stampedLeftAv = row.getAttribute('data-crm-left-avatar') === '1'
                || nativeIdEl?.getAttribute('data-crm-left-avatar') === '1';
              const hasContactAvatar = stampedLeftAv || (safeName ? !!(
                Array.from(row.querySelectorAll('img[alt], div[role="img"][aria-label], img[aria-label]')).some(el => {
                  const alt = (el.getAttribute('alt') || el.getAttribute('aria-label') || '').trim().toLowerCase();
                  if (!alt || /đã xem|seen by/i.test(alt)) return false;
                  if (!(alt.includes(safeName) || (alt.length >= 3 && safeName.includes(alt)))) return false;
                  const r = el.getBoundingClientRect?.();
                  if (r && r.width > 0 && (r.width < 20 || r.width > 64 || r.height < 20 || r.height > 64)) return false;
                  if (dirRectForAvatar && dirRectForAvatar.width > 0 && r && r.width > 0) {
                    const leftGap = r.left - dirRectForAvatar.left;
                    const rightGap = dirRectForAvatar.right - r.right;
                    return leftGap >= -8 && leftGap <= 96 && leftGap < rightGap;
                  }
                  return true;
                })
              ) : false) || Boolean(dirRectForAvatar && dirRectForAvatar.width > 0 && Array.from(row.querySelectorAll('img[src], svg image')).some((img) => {
                if (img.closest(COMPOSER_EXCLUDE)) return false;
                const alt = String(img.getAttribute('alt') || '').trim();
                if (/^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i.test(alt) || /đã xem|seen by/i.test(alt)) return false;
                const measureEl = img.tagName?.toLowerCase() === 'image' ? (img.closest('svg') || img) : img;
                const r = measureEl.getBoundingClientRect?.();
                if (!r || r.width < 20 || r.width > 64 || r.height < 20 || r.height > 64) return false;
                const leftGap = r.left - dirRectForAvatar.left;
                const rightGap = dirRectForAvatar.right - r.right;
                return leftGap >= -8 && leftGap <= 96 && leftGap < rightGap;
              }));

              if (hasContactAvatar) {
                isOutgoing = false;
                senderName = contactName || 'Khách hàng';
              } else {
                isOutgoing = true;
                senderName = 'Bạn';
              }
            }

            // Messenger's visual alignment is the final authority. Labels can
            // be inherited from a surrounding accessibility wrapper and refer
            // to a neighbouring bubble, especially in grouped call/messages.
            // Gắn evidence để server chỉ nhận heal/sửa chiều từ geometry
            // quyết đoán — nhãn tên bị 2 acc trùng tên làm mơ hồ.
            let historyDirectionEvidence = directionMatched ? 'label' : 'guess';
            const directionRect = getHistoryChatDirectionRect(mainContainer, historyDirectionContainer);
            const geometryTargetEl = leafBubble === row
              ? (Array.from(row.querySelectorAll('svg, img[alt], [role="img"]')).find((el) => {
                  if (el.closest(COMPOSER_EXCLUDE) || el.closest('[role="button"], button, a, h3, h4, header, nav')) return false;
                  if (el.tagName?.toLowerCase() === 'svg' && el.querySelector('image, img, mask, pattern, foreignObject')) return false;
                  const r = el.getBoundingClientRect?.();
                  const w = Number(r?.width || el.getAttribute?.('data-crm-svg-w') || 0);
                  const h = Number(r?.height || el.getAttribute?.('data-crm-svg-h') || 0);
                  return w >= 20 && w <= 140 && h >= 20 && h <= 140;
                }) || leafBubble)
              : leafBubble;
            let geometryConfirmedRight = false;
            const bubbleRect = geometryTargetEl.getBoundingClientRect();
            if (directionRect.width > 0 && bubbleRect.width > 0 && geometryTargetEl !== row && bubbleRect.width < directionRect.width * 0.92) {
              const leftGap = Math.max(0, bubbleRect.left - directionRect.left);
              const rightGap = Math.max(0, directionRect.right - bubbleRect.right);
              const relativeCenter = (bubbleRect.left + bubbleRect.width / 2 - directionRect.left) / directionRect.width;
              // On Messenger, outgoing bubbles hug the right edge (rightGap <= 48px),
              // while wide incoming bubbles (e.g. Fanpage auto-replies) sit ~50-80px from
              // the left edge with a larger rightGap even when relativeCenter is ~0.46-0.50.
              const isVisualLeft = relativeCenter <= 0.46 || (leftGap <= 110 && leftGap + 12 < rightGap);
              const isVisualRight = relativeCenter >= 0.56 || (rightGap <= 48 && rightGap + 12 < leftGap);
              if (isVisualLeft !== isVisualRight) {
                isOutgoing = isVisualRight;
                senderName = isOutgoing ? 'Bạn' : (contactName || 'Khách hàng');
                directionMatched = true;
                historyDirectionEvidence = 'geometry';
                if (isOutgoing) {
                  geometryConfirmedRight = true;
                }
              } else if (leftGap <= 110 && rightGap > 60 && leftGap < rightGap) {
                isOutgoing = false;
                senderName = contactName || 'Khách hàng';
                directionMatched = true;
                historyDirectionEvidence = 'geometry';
              }
            }
            const ownArticleEl = leafBubble.closest('[data-message-id]') || (leafBubble.matches?.('[data-message-id]') ? leafBubble : null) || leafBubble.querySelector?.('[data-message-id]') || nativeIdEl;
            if (historyDirectionEvidence !== 'geometry') {
              const stampedRel = readStampedRelativeCenter(geometryTargetEl, 'data-crm-rel-center')
                ?? readStampedRelativeCenter(geometryTargetEl, 'data-crm-svg-rel-center');
              if (stampedRel !== null && (stampedRel <= 0.45 || stampedRel >= 0.55)) {
                isOutgoing = stampedRel >= 0.55;
                senderName = isOutgoing ? 'Bạn' : (contactName || 'Khách hàng');
                directionMatched = true;
                historyDirectionEvidence = 'geometry';
                if (isOutgoing) geometryConfirmedRight = true;
              } else {
                const fiberOut = readMessageFiberAttribute(ownArticleEl, 'outgoing');
                if (fiberOut === '0' || fiberOut === '1') {
                  isOutgoing = fiberOut === '1';
                  senderName = isOutgoing ? 'Bạn' : (readMessageFiberAttribute(ownArticleEl, 'sender') || contactName || 'Khách hàng');
                  directionMatched = true;
                  historyDirectionEvidence = 'fiber';
                }
              }
            }
            const ownArticleLabel = ownArticleEl ? (ownArticleEl.getAttribute('aria-label') || '') : '';
            const ownSenderMatch = ownArticleLabel.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::\s*([\s\S]*))?$/iu);
            if (ownSenderMatch && !geometryConfirmedRight) {
              const ownSender = ownSenderMatch[1].trim();
              if (!/^(?:Bạn|You)$/i.test(ownSender)) {
                isOutgoing = false;
                senderName = ownSender;
                labelSenderName = ownSender;
                historyDirectionEvidence = 'label_name';
              }
            }

            // Tên thành viên giải từ aria-label mạnh hơn hình ảnh trong NHÓM:
            // visual override phía trên đổi sender_name thành tên nhóm cho tin
            // trái - khôi phục tên thành viên để member_name không mất.
            if (!isOutgoing && !labelSenderName) {
              const stampedGroupSender = ownArticleEl?.getAttribute?.('data-crm-group-sender') || row.getAttribute?.('data-crm-group-sender') || '';
              if (stampedGroupSender && !/^(?:Bạn|You)$/i.test(stampedGroupSender)) {
                labelSenderName = stampedGroupSender;
                senderName = stampedGroupSender;
              } else {
                const outerArt = ownArticleEl || row;
                for (const sib of outerArt.querySelectorAll?.('[data-message-id][aria-label], [aria-label^="Lúc "], [aria-label*="Tin nhắn do"]') || []) {
                  const sLbl = String(sib.getAttribute('aria-label') || '');
                  const sMatch = sLbl.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::|$)/iu) || sLbl.match(/Tin nhắn do ([^]+?) gửi lúc/i);
                  if (sMatch && !/^(?:Bạn|You)$/i.test(sMatch[1].trim())) {
                    labelSenderName = sMatch[1].trim();
                    senderName = labelSenderName;
                    break;
                  }
                }
              }
            }
            if (labelSenderName && CALL_CARD_TITLE_HIST_RE.test(labelSenderName)) {
              labelSenderName = '';
              senderName = isOutgoing ? 'Bạn' : (contactName || 'Khách hàng');
            }
            if (!isOutgoing && labelSenderName) senderName = labelSenderName;

            // A stamped sender belongs to this native message and thread only.
            const exactDirection = readMessageFiberAttribute(ownArticleEl, 'outgoing');
            if (exactDirection === '1' || exactDirection === '0') {
              isOutgoing = exactDirection === '1';
              labelSenderName = isOutgoing ? '' : (readMessageFiberAttribute(ownArticleEl, 'sender') || labelSenderName);
              senderName = isOutgoing ? 'Bạn' : (labelSenderName || contactName || 'Khách hàng');
              historyDirectionEvidence = 'fiber';
            }
            let textContent = rawBubbleText;
            const minuteFragment = isClockMinuteFragment(textContent, currentLabel || timestampLabel || ownArticleLabel, rowMidTs);
            const emojiContent = rawEmojiContent || (minuteFragment ? rowEmojiContent : '');
            if (emojiContent && (!textContent || minuteFragment)) textContent = emojiContent;
            if (!textContent) { bubble_idx++; continue; }
            const rawTextTrimmed = String(textContent || '').trim();
            if (leafBubbles.length > 1) {
              const editedMatch = rawTextTrimmed.match(/^(.*?)\s*(?:Đã chỉnh sửa|Edited)$/iu);
              if (editedMatch) {
                const editedPrefix = String(editedMatch[1] || '').trim();
                const normPrefix = editedPrefix.toLowerCase();
                const knownNames = [senderName, labelSenderName, contactName, 'bạn', 'tôi', 'you']
                  .filter(Boolean)
                  .map((v) => String(v).replace(/\s+/g, ' ').trim().toLowerCase());
                const matchesKnownPrefix = !normPrefix
                  || knownNames.some((n) => n === normPrefix || n.endsWith(' ' + normPrefix))
                  || (editedPrefix.length <= 40 && !/[?!.,:]/.test(editedPrefix) && !/\s(?:Đã chỉnh sửa|Edited)$/i.test(rawTextTrimmed));
                if (matchesKnownPrefix) {
                  rowHasEditedHeader = true;
                  const ownMid = ownArticleEl?.getAttribute?.('data-message-id') || ownArticleEl?.getAttribute?.('data-id') || null;
                  if (ownMid) {
                    for (const prevMsg of messages) {
                      if (prevMsg.fb_message_id === ownMid || String(prevMsg.fb_message_id || '').startsWith(`${ownMid}__bubble_`)) {
                        prevMsg.is_edited = 1;
                      }
                    }
                  }
                  continue;
                }
              }
            }
            const isSoleNativeBubble = Boolean(ownArticleEl && (leafBubbles.length === 1 || (rowHasEditedHeader && leafBubbles.length === 2)) && !leafBubble.closest('h3, h4'));
            if (!isOutgoing && !isSoleNativeBubble && (senderName || labelSenderName)) {
              const normTxt = textContent.replace(/\s+/g, ' ').trim().toLowerCase();
              const normSender = String(labelSenderName || senderName || '').replace(/\s+/g, ' ').trim().toLowerCase();
              if (normTxt && normSender && normTxt === normSender) { bubble_idx++; continue; }
            }
            const isLiteralStatusMessage = Boolean(
              isSoleNativeBubble
              && !mediaUrl
              && !isVideoMessage
              && /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i.test(rawTextTrimmed)
              && !leafBubble.closest('[role="status"]')
            );
            const cleaned = isLiteralStatusMessage ? rawTextTrimmed : cleanText(textContent);
            if (!cleaned || cleaned.length < 1 || cleaned.length > 1000 || (!isLiteralStatusMessage && isSystemText(cleaned))) { bubble_idx++; continue; }
            if ((mediaUrl || isVideoMessage) && /^\d{2}$/.test(cleaned)
              && Number.isFinite(Number(clockMinutes))
              && Number(cleaned) === (Number(clockMinutes) % 60)) { bubble_idx++; continue; }
            if (isClockMinuteFragment(cleaned, currentLabel || timestampLabel || ownArticleLabel, rowMidTs)) { bubble_idx++; continue; }
            if (isSenderLabelFragment(cleaned)) { bubble_idx++; continue; }
            if (!isSoleNativeBubble && contactName && cleaned.toLowerCase() === String(contactName).trim().toLowerCase()) { bubble_idx++; continue; }
            if (/^(?:Gọi lại|Call again|Call back)$/i.test(cleaned.trim())
              && leafBubble.closest('[role="button"], button, a')) { bubble_idx++; continue; }
            // Header <h3> trong article = tên người gửi / "Bạn đã trả lời X" —
            // không bao giờ là nội dung tin nhắn. Cắt ở đây thay vì chỉ so
            // khớp labelSenderName vì fragment có thể đi cùng article của tin
            // thật (cùng mid) mà label chưa được giải.
            if (leafBubble.closest('h3')) { bubble_idx++; continue; }
            // Header reply "X đã trả lời Y" render bằng div ở một số pass
            // hydration -> lọt thành tin ma song song tin reply thật (nhóm
            // Cfggh 2026-10-15). Đồng bộ REPLY_HEADER_BUBBLE_RE trong
            // content.js; tin quảng cáo "X đã trả lời một quảng cáo." là nội
            // dung thật (isAdNotice), giữ.
            if (!/quảng cáo|replied to (?:an |your )?ad/i.test(cleaned)
              && /^[^?！?\n]{1,48}\s(?:đã trả lời|replied to)\s(?!(?:.*\s)?(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|nhé|thôi|luôn|vậy|đấy|đó|ạ|nhá|rùi|nè|được|yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu.test(cleaned)) { bubble_idx++; continue; }
            // Khối quote của tin reply: "Tin nhắn gốc:" + nội dung tin gốc nằm
            // trong div[aria-label="Đi đến tin nhắn đã trả lời"] BÊN TRONG
            // article reply. Không cắt thì text gốc thành bubble thứ hai của
            // tin reply (reproduce 2026-10-11: "chắc vẫn hơn em"×2,
            // "là sao"×2 — quote chiếm mid thật, leaf reply thật bị nuốt).
            let inReplyQuote = false;
            for (let qn = leafBubble.parentElement; qn && qn !== ownArticleEl; qn = qn.parentElement) {
              const qAria = qn.getAttribute ? (qn.getAttribute('aria-label') || '') : '';
              if (qAria && /tin nhắn (đã trả lời|gốc)|replied-to message|original message/i.test(qAria)) { inReplyQuote = true; break; }
            }
            if (inReplyQuote) { bubble_idx++; continue; }
            // Group chat: a bubble whose text is just the sender's aria-label name
            // is the name fragment rendered above real bubbles, not a message.
            if (!isOutgoing && labelSenderName
              && cleaned.replace(/\s+/g, ' ').trim().toLowerCase() === labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase()) { bubble_idx++; continue; }
            // Render dang dở: nhãn chưa resolve tên (labelSenderName rỗng) mà
            // article chỉ có đúng MỘT lá text dạng tên riêng, không media —
            // đó là header tên người gửi chưa hydrate, không phải tin. Bỏ lá
            // này; lần quét sau khi hydrate đủ sẽ bắt tin thật theo mid.
            if (!isOutgoing && !labelSenderName && !mediaUrl && !isVideoMessage
              && leafBubbles.length === 1 && leafBubbles[0] === leafBubble && leafBubble !== row
              && isHistoryNameLikeText(cleaned)) { bubble_idx++; continue; }

            rowPushedText = true;
            const bubbleNativeEl = leafBubble.closest('[data-message-id], [data-id], [id^="mid."]');
            const nativeId = bubbleNativeEl?.getAttribute('data-message-id') || bubbleNativeEl?.getAttribute('data-id') || bubbleNativeEl?.getAttribute('id')
              || nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id')
              || row.getAttribute('data-message-id') || row.getAttribute('data-id') || null;

            const dirKey = isOutgoing ? 'out' : 'in';
            const textHash = stringHash(cleaned);
            const comboKey = `${targetThreadId}_${dirKey}_${textHash}`;
            occurrencesMap[comboKey] = (occurrencesMap[comboKey] || 0) + 1;
            const occIndex = occurrencesMap[comboKey];

            const identityKey = `${targetThreadId}|${dirKey}|${textHash}`;
            const labelHash = stringHash(currentLabel || String(tsMs));
            // Same text may be sent repeatedly in the same minute, and a single
            // article [data-message-id] can hold several consecutive bubbles.
            // Suffix subsequent bubbles in the same nativeId family with __bubble_N
            // so history sync never drops consecutive messages sharing one wrapper.
            const fiberTextForBubble = cleanText(readMessageFiberAttribute(bubbleNativeEl || ownArticleEl, 'text'));
            // Fiber text belongs to the wrapper, never copy it over sibling leaves.
            const hasFiberContent = leafBubbles.length === 1 && fiberTextForBubble && fiberTextForBubble.length <= 1000 && !isSystemText(fiberTextForBubble);
            let deterministicId;
            if (nativeId) {
              const nativeOcc = nativeIdCounts.get(nativeId) || 0;
              nativeIdCounts.set(nativeId, nativeOcc + 1);
              // Without exact fiber content a native wrapper may still contain
              // multiple real bubbles. Preserve the local family suffixes.
              deterministicId = hasFiberContent ? nativeId : (nativeOcc === 0 ? nativeId : `${nativeId}__bubble_${nativeOcc}`);
            } else {
              deterministicId = `dom_${targetThreadId}_hash_${textHash}_${labelHash}_${dirKey}_occ_${occIndex}`;
            }

            const effectiveBubbleContent = preferCompleteText(cleaned, hasFiberContent ? fiberTextForBubble : '');
            const existingMsgInPass = messages.find(m => m.fb_message_id === deterministicId);
            if (existingMsgInPass && /^(?:mid\.\$|\d+@(?:msgr|g\.us)\.\d+)/.test(String(deterministicId))) {
              const prevTxt = String(existingMsgInPass.content || '');
              const prevHasUrl = /https?:\/\/|drive\.google\.com|docs\.google\.com/i.test(prevTxt);
              const nextHasUrl = /https?:\/\/|drive\.google\.com|docs\.google\.com/i.test(effectiveBubbleContent);
              if ((nextHasUrl && !prevHasUrl) || (effectiveBubbleContent.length > prevTxt.length && (!prevHasUrl || nextHasUrl))) {
                existingMsgInPass.content = effectiveBubbleContent;
              }
            } else if (!existingMsgInPass) {
              const bubbleMidTs = extractMidTimestampMs(nativeId) || tsMs;
              const finalTsMs = bubbleMidTs ? bubbleMidTs + dom_order : 0;
              let replyQuoteText = readMessageFiberAttribute(ownArticleEl, 'reply') || null;
              const quoteRootEl = ownArticleEl || row;
              const quoteEls = quoteRootEl?.querySelectorAll?.('[aria-label]') || [];
              for (const qEl of quoteEls) {
                const qAria = String(qEl.getAttribute('aria-label') || '');
                if (/tin nhắn (đã trả lời|gốc)|replied-to message|original message/i.test(qAria)) {
                  const qRaw = String(qEl.textContent || '').replace(/\s+/g, ' ').trim();
                  replyQuoteText = qRaw.replace(/^(?:Tin nhắn gốc|Original message|Replied[- ]to message)\s*:\s*/i, '').trim().slice(0, 500) || null;
                  break;
                }
              }

              messages.push({
                fb_message_id: deterministicId,
                thread_id: targetThreadId,
                sender_id: isOutgoing ? 'current_user' : null,
                sender_name: senderName,
                member_name: (!isOutgoing && labelSenderName) ? labelSenderName : null,
                member_avatar: (!isOutgoing && labelSenderName) ? extractHistoryMemberAvatar(row, labelSenderName) : null,
                content: effectiveBubbleContent,
                is_verified_literal: isSoleNativeBubble,
                is_edited: rowHasEditedHeader ? 1 : 0,
                reply_quote_text: rowReplyQuoteText || replyQuoteText || null,
                is_outgoing: isOutgoing ? 1 : 0,
                direction_evidence: historyDirectionEvidence,
                sender_role: isOutgoing ? 'operator' : 'customer',
                source: 'dom_history_sync',
                timestamp_ms: finalTsMs,
                timestamp_source: extractMidTimestampMs(nativeId) ? 'facebook_payload' : tsSource,
                dom_order,
                sequence_order: dom_order,
                _clock_minutes: clockMinutes,
                _timestamp_has_explicit_date: Boolean(extractMidTimestampMs(nativeId)) || timestampHasExplicitDate,
                created_at: new Date(finalTsMs || Date.now()).toISOString()
              });
            }
            bubble_idx++;
            dom_order++;
          }

          // H2 (2026-11-09): không lá text nào được emit cho row (bubble phức
          // tạp trượt hết các lá dir=auto) — aria-label article vẫn mang
          // preview ĐỦ text ("Lúc 12:14 PM, Hà Anh: Báo cáo 12h Media...").
          // Gắn vào row media cùng article nếu media chưa có caption, ngược
          // lại push row text riêng để tin báo cáo không biến mất khỏi DB
          // (reproduce: 2 tin báo cáo 12:14 nhóm ORDER MEDIA chỉ còn row tên).
          const rowArticleEl = row.closest('[data-message-id]') || row;
          const rowArticleLabel = rowArticleEl?.getAttribute?.('aria-label') || '';
          const rowArticleSender = rowArticleLabel.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60}):\s+([\s\S]+)$/iu);
          if (rowArticleSender && !/^(?:Bạn|You)$/i.test(rowArticleSender[1].trim())) {
            const ariaContent = cleanText(String(rowArticleSender[2] || '').replace(/\s+/g, ' ').trim());
            const ariaName = rowArticleSender[1].replace(/\s+/g, ' ').trim();
            if (ariaContent && ariaContent.length <= 1000
              && !CALL_CARD_TITLE_HIST_RE.test(ariaName)
              && ariaContent.toLowerCase() !== ariaName.toLowerCase()
              && !isSystemText(ariaContent)) {
              if (rowMediaMessage && !String(rowMediaMessage.content || '').trim() && ariaContent !== '👍') {
                rowMediaMessage.content = ariaContent;
              } else if (!rowMediaMessage && !rowPushedText) {
                const fallbackNative = nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id')
                  || nativeIdEl?.getAttribute('id') || row.getAttribute('data-message-id') || row.getAttribute('data-id') || null;
                const fallbackId = fallbackNative || `dom_${targetThreadId}_aria_${stringHash(ariaContent)}_${idx}`;
                if (!messages.some(m => m.fb_message_id === fallbackId)) {
                  messages.push({
                    fb_message_id: fallbackId,
                    thread_id: targetThreadId,
                    sender_id: null,
                    sender_name: ariaName,
                    member_name: ariaName,
                    member_avatar: extractHistoryMemberAvatar(row, ariaName),
                    content: ariaContent,
                    reply_quote_text: rowReplyQuoteText || null,
                    is_outgoing: 0,
                    direction_evidence: 'label_name',
                    sender_role: 'customer',
                    source: 'dom_history_sync',
                    timestamp_ms: tsMs ? tsMs + dom_order : 0,
                    timestamp_source: tsSource,
                    dom_order,
                    sequence_order: dom_order,
                    _clock_minutes: clockMinutes,
                    _timestamp_has_explicit_date: timestampHasExplicitDate,
                    created_at: new Date(tsMs ? tsMs + dom_order : Date.now()).toISOString()
                  });
                  dom_order++;
                }
              }
            }
          }
        });

        if (pendingHistoryBlobHydrations.length > 0) {
          const resolveHistoryBlob = async ({ msgObj, blobUrl, el, kind }) => {
            let resolvedDataUrl = null;
            // 1) Try direct fetch in page context
            try {
              const res = await fetch(String(blobUrl));
              const blob = await res.blob();
              if (blob && blob.size > 0 && blob.size <= 35 * 1024 * 1024) {
                resolvedDataUrl = await new Promise((resolve) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(String(reader.result || ''));
                  reader.onerror = () => resolve(null);
                  reader.readAsDataURL(blob);
                });
              }
            } catch (_) {}
            // 2) Fast canvas capture for already-decoded <img> / <video> BEFORE waiting 4s on bridge
            if (!resolvedDataUrl && el) {
              try {
                if (el.tagName === 'IMG' && el.naturalWidth > 0 && el.naturalHeight > 0) {
                  const canvas = document.createElement('canvas');
                  const scale = Math.min(1, 1280 / Math.max(el.naturalWidth, el.naturalHeight));
                  canvas.width = Math.max(1, Math.round(el.naturalWidth * scale));
                  canvas.height = Math.max(1, Math.round(el.naturalHeight * scale));
                  const ctx = canvas.getContext('2d');
                  if (ctx) {
                    ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
                    resolvedDataUrl = canvas.toDataURL('image/jpeg', 0.88);
                  }
                } else if (el.tagName === 'VIDEO' && el.videoWidth > 0 && el.videoHeight > 0) {
                  const canvas = document.createElement('canvas');
                  canvas.width = Math.min(el.videoWidth, 640);
                  canvas.height = Math.round((canvas.width / el.videoWidth) * el.videoHeight);
                  const ctx = canvas.getContext('2d');
                  if (ctx) {
                    ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
                    resolvedDataUrl = canvas.toDataURL('image/jpeg', 0.85);
                  }
                }
              } catch (_) {}
            }
            // 3) Fallback via MAIN-world injected.js CRM_FETCH_BLOB bridge
            if (!resolvedDataUrl) {
              resolvedDataUrl = await new Promise((resolve) => {
                const rid = `hist_vb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                let settled = false;
                const onMsg = (ev) => {
                  if (ev.source !== window || !ev.data || ev.data.type !== 'CRM_BLOB_DATA' || ev.data.rid !== rid) return;
                  if (settled) return;
                  settled = true;
                  window.removeEventListener('message', onMsg);
                  resolve(ev.data.dataUrl ? String(ev.data.dataUrl) : null);
                };
                window.addEventListener('message', onMsg);
                try { window.postMessage({ type: 'CRM_FETCH_BLOB', rid, url: String(blobUrl) }, '*'); } catch (_) {}
                setTimeout(() => {
                  if (!settled) {
                    settled = true;
                    window.removeEventListener('message', onMsg);
                    resolve(null);
                  }
                }, 4000);
              });
            }
            if (resolvedDataUrl && /^data:(?:application\/octet-stream)?;base64,/i.test(resolvedDataUrl)) {
              const fallbackMime = kind === 'video' ? 'video/mp4' : 'image/jpeg';
              resolvedDataUrl = resolvedDataUrl.replace(/^data:(?:application\/octet-stream)?;base64,/i, `data:${fallbackMime};base64,`);
            }
            if (resolvedDataUrl && (resolvedDataUrl.startsWith('data:image/') || resolvedDataUrl.startsWith('data:video/'))) {
              msgObj.media_url = resolvedDataUrl;
            }
          };
          await Promise.all(pendingHistoryBlobHydrations.slice(0, 24).map(resolveHistoryBlob));
          for (let mIdx = messages.length - 1; mIdx >= 0; mIdx--) {
            const m = messages[mIdx];
            if (m.media_type && m.media_type !== 'text' && m.media_type !== 'call' && !m.media_url && !String(m.content || '').trim()) {
              messages.splice(mIdx, 1);
            }
          }
        }

        // Facebook labels can expose only a clock time and omit the date. Work
        // backwards from the newest visible row so a clock rollover creates a
        // previous day instead of flattening several days into one date.
        let nextChronologicalAnchor = Date.now() + 60000;
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i];
          if (message._timestamp_has_explicit_date) {
            nextChronologicalAnchor = Number(message.timestamp_ms || nextChronologicalAnchor);
            continue;
          }
          if (Number.isFinite(Number(message._clock_minutes))) {
            const anchorDate = new Date(nextChronologicalAnchor);
            let inferred = new Date(
              anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate(),
              Math.floor(Number(message._clock_minutes) / 60), Number(message._clock_minutes) % 60, 0, 0
            ).getTime();
            while (inferred > nextChronologicalAnchor + 60000) inferred -= 86400000;
            message.timestamp_ms = inferred;
            message.timestamp_source = 'dom_clock_order';
            message.created_at = new Date(inferred).toISOString();
            nextChronologicalAnchor = inferred;
          } else {
            nextChronologicalAnchor = Math.min(nextChronologicalAnchor, Number(message.timestamp_ms || nextChronologicalAnchor));
          }
        }

        // Facebook labels can expose only a clock time and omit the date. That
        // can make a later DOM row appear hours/days older than the row above
        // it (observed: image -> "E gui nha" -> "Ok em"). DOM order is the
        // authoritative visual order, so keep timestamps strictly monotonic in
        // that order while preserving every trustworthy timestamp anchor.
        let previousDomTimestamp = 0;
        for (const message of messages) {
          let currentTimestamp = Number(message.timestamp_ms || 0);
          if (!Number.isFinite(currentTimestamp) || currentTimestamp <= 0) {
            // Không có mốc nào trong batch thì giữ ts=0 (unknown) - KHÔNG dán
            // Date.now(): batch toàn tin cũ sẽ bị đóng dấu hiện tại rồi pass
            // này đẩy +1ms cả loạt xuống cuối thread (reproduce 2026-11-03).
            currentTimestamp = previousDomTimestamp > 0 ? previousDomTimestamp + 1 : 0;
            message.timestamp_source = 'dom_order';
          } else if (previousDomTimestamp > 0 && currentTimestamp <= previousDomTimestamp && message.timestamp_source !== 'facebook_payload') {
            currentTimestamp = previousDomTimestamp + 1;
            message.timestamp_source = 'dom_order';
          }
          message.timestamp_ms = currentTimestamp;
          message.created_at = new Date(currentTimestamp || Date.now()).toISOString();
          delete message._clock_minutes;
          delete message._timestamp_has_explicit_date;
          previousDomTimestamp = currentTimestamp;
        }

        const finalThreadMatch = location.href.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i) ||
          location.href.match(/\/messages\/e2ee\/(?:requests(?:\/spam)?|spam)\/t\/([^\/?#]+)/i) ||
          location.href.match(/[?&](?:selected_item_id|thread_id)=([^&#]+)/);
        const finalThreadId = finalThreadMatch ? decodeURIComponent(finalThreadMatch[1]) : null;
        const finalActiveSidebar = document.querySelector('a[aria-current="page"][href*="/messages/"], a[aria-current="true"][href*="/messages/"]');
        const finalActiveHref = finalActiveSidebar?.getAttribute('href') || '';
        const finalActiveMatch = finalActiveHref.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i) ||
          finalActiveHref.match(/\/messages\/e2ee\/(?:requests(?:\/spam)?|spam)\/t\/([^\/?#]+)/i);
        const finalActiveId = finalActiveMatch ? decodeURIComponent(finalActiveMatch[1]) : null;
        if (!historyContextMatches(mainContainer) || String(finalThreadId) !== String(targetThreadId) || (finalActiveId && String(finalActiveId) !== String(targetThreadId))) {
          return { _reason: 'thread_changed_during_parse' };
        }

        const isStillOnRequestSurface = /\/messages\/(?:(?:e2ee\/)?(?:requests|spam)|(?:requests|spam)\/e2ee)(?:\/|\?|$)/i.test(location.pathname);
        const hasRequestDecisionButtons = [...document.querySelectorAll('button, [role="button"], a[role="button"]')].some((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 16 || r.height <= 16) return false;
          const lbl = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return /^(?:Chấp nhận|Accept|Xóa|Delete|Từ chối|Decline|Ignore)$/i.test(lbl);
        });
        const hasNormalComposer = Boolean(document.querySelector('[contenteditable="true"], [role="textbox"]'));
        const promotedToInbox = !isStillOnRequestSurface || (hasNormalComposer && !hasRequestDecisionButtons) || messages.some((m) => m.is_outgoing === 1 || m.is_outgoing === true);

        let headerAvatarUrl = null;
        try {
          if (mainContainer) {
            const mRect = mainContainer.getBoundingClientRect();
            const hdrMedia = [...mainContainer.querySelectorAll('img, svg image')]
              .filter((el) => {
                if (el.closest('[role="log"], [role="grid"], [role="complementary"], [role="dialog"], [contenteditable="true"], [role="textbox"]')) return false;
                const r = el.getBoundingClientRect();
                if (!r || r.width < 22 || r.width > 96 || r.height < 22 || r.height > 96) return false;
                if ((r.top - mRect.top) > 105 || (r.left - mRect.left) > 140) return false;
                const src = el.currentSrc || el.src || el.getAttribute?.('xlink:href') || el.getAttribute?.('href') || '';
                return Boolean(src && !/^(?:data:|blob:)/i.test(src) && !/\/emoji\.php|\/rsrc\.php/i.test(src) && /(?:fbcdn|scontent)/i.test(src));
              });
            if (hdrMedia.length >= 2 && hdrMedia[0].tagName === 'IMG' && hdrMedia[1].tagName === 'IMG'
              && hdrMedia[0].complete && hdrMedia[1].complete && hdrMedia[0].naturalWidth > 10 && hdrMedia[1].naturalWidth > 10) {
              const canvas = document.createElement('canvas');
              canvas.width = 64; canvas.height = 64;
              const ctx = canvas.getContext('2d');
              const drawC = (img, cx, cy, r) => {
                ctx.save();
                ctx.beginPath(); ctx.arc(cx, cy, r + 2, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
                ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
                ctx.drawImage(img, cx - r, cy - r, r * 2, r * 2);
                ctx.restore();
              };
              drawC(hdrMedia[0], 42, 22, 19);
              drawC(hdrMedia[1], 22, 42, 19);
              headerAvatarUrl = canvas.toDataURL('image/png');
            } else if (hdrMedia.length === 1) {
              const first = hdrMedia[0];
              if (first.tagName === 'IMG' && first.complete && first.naturalWidth > 10) {
                try {
                  const canvas = document.createElement('canvas');
                  canvas.width = first.naturalWidth || 56;
                  canvas.height = first.naturalHeight || 56;
                  canvas.getContext('2d').drawImage(first, 0, 0);
                  headerAvatarUrl = canvas.toDataURL('image/jpeg', 0.85);
                } catch (_) {}
              }
              if (!headerAvatarUrl) {
                headerAvatarUrl = first.currentSrc || first.src || first.getAttribute?.('xlink:href') || first.getAttribute?.('href') || null;
              }
            }
          }
        } catch (_) {}

        const filteredMessages = messages.filter(m => !boundaryIds.has(m.fb_message_id));
        return { messages: filteredMessages, skipped_count: messages.length - filteredMessages.length, boundary_reached: boundaryReached, stop_reason: stopReason, resume_marker_reached: resumeMarkerReached, hydration_wait_rounds: hydrationWaitRounds, promoted_to_inbox: promotedToInbox, header_avatar_url: headerAvatarUrl };
        } catch (scriptErr) {
          return { _reason: `script_error:${String(scriptErr?.message || scriptErr || 'unknown').slice(0, 160)}` };
        }
      },
      args: [navigationThreadId, mode, cursor, contact_name, Number(scroll_delta) || 0, trustedHistoryViewportChanged]
    });

    const parsedResult = results?.[0]?.result;
    if (!parsedResult || typeof parsedResult !== 'object') {
      sendToBackend('THREAD_MESSAGES_SYNCED', {
        account_id: targetAcc,
        thread_id,
        messages: [],
        reason: 'empty_script_result',
        mode,
        cursor
      });
      return { ok: false };
    }
    const verifiedThreadAfterParse = await getCurrentThreadIdInTab(tab.id);
    if (verifiedThreadAfterParse && String(verifiedThreadAfterParse) !== navigationThreadId) {
      console.warn('[DOM Sync Verification] Thread changed during parse. requested=' + navigationThreadId + ', current=' + verifiedThreadAfterParse);
      sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'thread_changed_after_parse', mode, cursor });
      return { ok: false, cancelled: true };
    }
    if (!isPersonalNavigationCurrent(navigationToken)) {
      console.log(`[FB Engine] Cancelled stale history result for thread ${thread_id}: a newer conversation owns the history tab.`);
      sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'navigation_superseded', mode, cursor });
      return { ok: false, cancelled: true };
    }
    const parsedMessages = Array.isArray(parsedResult) ? parsedResult : (parsedResult?.messages || []);
    const parserSkipped = Array.isArray(parsedResult) ? 0 : (parsedResult?.skipped_count || 0);

    if (parsedResult && parsedResult._reason) {
      console.warn(`[FB Engine] ⚠️ DOM chưa sẵn sàng. Hủy sync. Lý do: ${parsedResult._reason}`);
      sendToBackend('THREAD_MESSAGES_SYNCED', {
        account_id: targetAcc,
        thread_id,
        messages: [],
        reason: parsedResult._reason,
        mode,
        cursor
      });
      return;
    }

    const messagesArray = Array.isArray(parsedMessages)
      ? parsedMessages.map((message) => ({ ...message, thread_id: String(thread_id) })).sort((a, b) => {
          const domDiff = Number(a.dom_order || 0) - Number(b.dom_order || 0);
          if (domDiff !== 0) return domDiff;
          return String(a.fb_message_id || '').localeCompare(String(b.fb_message_id || ''));
        })
      : [];
    const hydrationWaitRounds = !Array.isArray(parsedResult) ? Number(parsedResult?.hydration_wait_rounds || 0) : 0;
    console.log(`[FB Engine] ✅ Synced ${messagesArray.length} new history messages for thread ${thread_id}; skipped=${parserSkipped}${hydrationWaitRounds > 0 ? `; hydration_wait_rounds=${hydrationWaitRounds}` : ''}`);

    // Update cursor using timestamp extrema, not DOM array order.
    let newCursor = { ...(cursor || {}) };
    newCursor.mode = mode;
    // Cho server biết crawl có thực sự chạm hết lịch sử hay chỉ dừng vì hết ngân sách vòng cuộn -
    // thiếu field này khiến server luôn coi là SYNCED dù còn tin nhắn cũ hơn chưa lấy được.
    newCursor.boundary_reached = !!(parsedResult && parsedResult.boundary_reached);
    newCursor.stop_reason = (parsedResult && parsedResult.stop_reason) || null;
    if (mode === 'ondemand_initial' && cursor?.oldest_message_id) {
      newCursor.resume_message_id = cursor.oldest_message_id;
      newCursor.resume_content = cursor.oldest_content || '';
      newCursor.resume_timestamp_ms = Number(cursor.oldest_timestamp_ms || 0);
      newCursor.resume_marker_reached = false;
    }
    if (parsedResult?.resume_marker_reached) {
      newCursor.resume_marker_reached = true;
    }
    if (messagesArray.length > 0) {
      newCursor.oldest_timestamp_ms = messagesArray[0].timestamp_ms;
      newCursor.oldest_message_id = messagesArray[0].fb_message_id;
      newCursor.oldest_content = messagesArray[0].content || '';
      newCursor.oldest_is_outgoing = messagesArray[0].is_outgoing ? 1 : 0;
      newCursor.oldest_media_type = messagesArray[0].media_type || null;
      newCursor.oldest_media_url = messagesArray[0].media_url || null;
      newCursor.newest_timestamp_ms = messagesArray[messagesArray.length - 1].timestamp_ms;
      newCursor.newest_message_id = messagesArray[messagesArray.length - 1].fb_message_id;
    }

    sendToBackend('THREAD_MESSAGES_SYNCED', {
      account_id: targetAcc,
      thread_id,
      messages: messagesArray,
      mode,
      checkpoint: newCursor,
      fetched_count: messagesArray.length + parserSkipped,
      skipped_count: parserSkipped,
      scroll_delta: Number(scroll_delta) || 0,
      promoted_to_inbox: Boolean(!Array.isArray(parsedResult) && parsedResult?.promoted_to_inbox),
      header_avatar_url: (!Array.isArray(parsedResult) && parsedResult?.header_avatar_url) || null
    });
    return { ok: true, checkpoint: newCursor };
  } catch (err) {
    console.error('[FB Engine] Lỗi sync thread messages:', err.message);
    sendToBackend('THREAD_MESSAGES_SYNCED', { account_id: targetAcc, thread_id, messages: [], reason: 'timeout' });
    return false;
  } finally {
    releaseManualHistoryOwner();
    if (baseReason === 'crm_navigation' && userNavigationLockThreadId === String(thread_id || '')) {
      userNavigationLockUntil = Math.min(userNavigationLockUntil, Date.now() + 1200);
    }
    if (previousActiveTabId) {
      await chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => null);
    }
  }
  } finally {
    releaseHistoryTabUse();
  }
}

let bulkHistorySyncInFlight = false;

// Set to true when a user-click sync needs the history tab immediately.
// The bulk sync worker loop checks this flag and yields on each thread.
let bulkHistorySyncAbortRequested = false;

// Tracks the thread the user last explicitly clicked in the CRM.
// While the 30s window below is active, the history tab is LOCKED to this
// thread — background syncs must not navigate it elsewhere. After expiry the
// shared history tab is free again for other threads (mirrors Page lock).
let userNavigationLockThreadId = null;
let userNavigationLockUntil = 0;
let personalOutboundSendActiveCount = 0;
let personalOutboundSendLockUntil = 0;

async function handleBulkHistorySync({ account_id, job_id, threads = [] } = {}) {
  const targetAcc = account_id || user_id;
  const personalThreads = (Array.isArray(threads) ? threads : [])
    .filter((thread) => thread?.thread_id && !thread.page_id);

  if (bulkHistorySyncInFlight) {
    sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
      account_id: targetAcc, job_id, status: 'failed',
      error: 'BULK_HISTORY_ALREADY_RUNNING', total: personalThreads.length
    });
    return;
  }
  if (!targetAcc || personalThreads.length === 0) {
    sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
      account_id: targetAcc, job_id, status: 'completed', total: 0, completed: 0, failed: 0
    });
    return;
  }

  bulkHistorySyncInFlight = true;
  const createdTabIds = [];
  let keeper = null;
  let completed = 0;
  let failed = 0;
  try {
    keeper = await ensureRoleMessengerTab(targetAcc, 'history');
    if (!keeper?.id) throw new Error('HISTORY_TAB_NOT_AVAILABLE');

    // Use only 1 worker tab (the existing history tab) to avoid creating
    // extra Chrome tabs that confuse the user. A user-click can abort the
    // bulk loop at any thread boundary via bulkHistorySyncAbortRequested.
    bulkHistorySyncAbortRequested = false;
    const workerTabs = [keeper];

    sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
      account_id: targetAcc, job_id, status: 'running', total: personalThreads.length,
      completed: 0, failed: 0
    });

    let nextThreadIndex = 0;
    await Promise.all(workerTabs.map(async (workerTab) => {
      while (true) {
        // If a user clicked a thread or is actively sending a message, stop bulk
        // sync immediately so the tab is freed for the higher-priority action.
        if (bulkHistorySyncAbortRequested || personalOutboundSendActiveCount > 0 || Date.now() < personalOutboundSendLockUntil) {
          console.log('[BULK_HISTORY] Aborted by user-click or outbound send request.');
          return;
        }
        const index = nextThreadIndex++;
        if (index >= personalThreads.length) return;
        const thread = personalThreads[index];
        try {
          let syncResult = null;
          for (let chunk = 0; chunk < 40; chunk++) {
            syncResult = await handleSyncThreadMessages({
              account_id: targetAcc,
              thread_id: String(thread.thread_id),
              thread_url: thread.thread_url || null,
              contact_name: thread.contact_name || null,
              mode: 'bulk_full',
              cursor: syncResult?.checkpoint || null,
              reason: 'bulk_history_sync',
              allow_navigation: true,
              _history_tab_id: workerTab.id
            });
            if (!syncResult?.ok) throw new Error('THREAD_HISTORY_SYNC_FAILED');
            // Every chunk above has already been sent to the server/DB. Continue
            // only while the round budget, rather than the top of history, ended it.
            if (syncResult.checkpoint?.stop_reason !== 'max_rounds_hit') break;
            await delay(120);
          }
          completed += 1;
          sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
          account_id: targetAcc, job_id, status: 'running',
          thread_id: String(thread.thread_id), total: personalThreads.length,
          completed, failed
          });
        } catch (error) {
          failed += 1;
          console.warn(`[BULK_HISTORY] thread=${thread.thread_id} failed:`, error.message);
          sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
          account_id: targetAcc, job_id, status: 'running',
          thread_id: String(thread.thread_id), total: personalThreads.length,
          completed, failed, error: error.message
          });
        }
      }
    }));

    sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
      account_id: targetAcc, job_id, status: 'completed',
      total: personalThreads.length, completed, failed
    });
  } catch (error) {
    console.error('[BULK_HISTORY] fatal:', error.message);
    sendToBackend('BULK_HISTORY_SYNC_PROGRESS', {
      account_id: targetAcc, job_id, status: 'failed', total: personalThreads.length,
      completed, failed: Math.max(failed, personalThreads.length - completed), error: error.message
    });
  } finally {
    // Only the registered keeper survives. Closing by explicit IDs avoids
    // touching interaction/discovery or any user-opened Messenger tab.
    for (const tabId of createdTabIds) {
      try { await chrome.tabs.remove(tabId); } catch (_) {}
    }
    if (keeper?.id) {
      await registerTab(FbCrmMessengerTabRoles.roleKey(targetAcc, 'history'), keeper.id);
    }
    bulkHistorySyncInFlight = false;
  }
}

const handledCallRequests = new Map();
const recentOutgoingCallThreads = new Map();
let callTriggerInFlight = false;

async function handleTriggerMessengerCall({ thread_id, account_id = user_id, call_type = 'audio', call_request_id = '' }) {
  if (callTriggerInFlight) {
    sendToBackend('CALL_TRIGGER_RESULT', { thread_id, success: false, error: 'CALL_TRIGGER_ALREADY_RUNNING' });
    return;
  }
  callTriggerInFlight = true;
  try {
    const now = Date.now();
    const requestKey = String(call_request_id || `${account_id}:${thread_id}:${call_type}`);
    for (const [key, timestamp] of handledCallRequests) {
      if (now - timestamp > 30000) handledCallRequests.delete(key);
    }
    if (handledCallRequests.has(requestKey)) return;
    handledCallRequests.set(requestKey, now);

    // Never start another Messenger call while this Chrome profile already
    // owns a groupcall window. Focus the existing call and collapse any stale
    // duplicates left by Facebook instead.
    const existingTabs = await chrome.tabs.query({});
    const existingPlan = CallTabDeduplicator.planGroupCallTabs(existingTabs);
    if (existingPlan.keeper) {
      for (const duplicateTabId of existingPlan.duplicateTabIds) {
        try { await chrome.tabs.remove(duplicateTabId); } catch (_) {}
      }
      try {
        await chrome.tabs.update(existingPlan.keeper.id, { active: true });
        await chrome.windows.update(existingPlan.keeper.windowId, { focused: true });
      } catch (_) {}
      sendToBackend('CALL_TRIGGER_RESULT', {
        thread_id,
        success: true,
        call_type,
        reused_existing_window: true
      });
      return;
    }

    // Calls never create Messenger tabs. They only reuse the one background
    // Messenger tab established by account startup.
    const registeredCallTab = await getRegisteredTab(FbCrmMessengerTabRoles.roleKey(account_id, 'interaction'))
      || await getRegisteredTab(FbCrmMessengerTabRoles.legacyInteractionKey(account_id));
    const tab = registeredCallTab || await ensureRoleMessengerTab(account_id, 'chat');
    if (!tab) {
      sendToBackend('CALL_TRIGGER_RESULT', { thread_id, success: false, error: 'Không tìm thấy Tab Facebook Messenger' });
      return;
    }

    await registerTab(FbCrmMessengerTabRoles.roleKey(account_id, 'interaction'), tab.id);
    await registerTab(FbCrmMessengerTabRoles.legacyInteractionKey(account_id), tab.id);

    // Execute call trigger in background Messenger tab so user stays on CRM page (http://localhost:5050)
    // while Facebook's "Cuộc gọi qua Messenger" popup window opens on top.

    const recipientPsid = extractBareThreadId(thread_id);
    const onThread = await ensureTabOnThread(tab, recipientPsid, null);
    if (!onThread) {
      sendToBackend('CALL_TRIGGER_RESULT', { thread_id, success: false, error: 'Không thể điều hướng tới cuộc trò chuyện' });
      return;
    }

    await delay(1200);

    const windowsBeforeCall = await chrome.windows.getAll();
    const windowIdsBeforeCall = new Set(windowsBeforeCall.map((win) => win.id));

    const callResult = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (targetType) => {
        const lockKey = `crm_call_lock:${location.pathname}:${targetType}`;
        const previousLock = Number(sessionStorage.getItem(lockKey) || 0);
        if (Date.now() - previousLock < 15000) {
          return { success: false, duplicate: true, error: 'DUPLICATE_CALL_TRIGGER' };
        }
        sessionStorage.setItem(lockKey, String(Date.now()));
        const isVideo = targetType === 'video';

        const findButton = () => {
          // 1. Direct query for Facebook's exact aria-label strings (Voice and Video)
          const exactAttr = isVideo
            ? '[aria-label="Bắt đầu gọi video"], [aria-label="Bắt đầu cuộc gọi video"]'
            : '[aria-label="Bắt đầu gọi thoại"], [aria-label="Bắt đầu cuộc gọi thoại"]';
          const exactEl = document.querySelector(exactAttr);
          if (exactEl) return exactEl;

          // 2. SVG path detection for phone vs video camera icon
          if (!isVideo) {
            const svgPath = document.querySelector('svg path[d*="4.776 1.111"]');
            if (svgPath) {
              const svgBtn = svgPath.closest('[role="button"]') || svgPath.closest('button') || svgPath.closest('div[tabindex]');
              if (svgBtn) return svgBtn;
            }
          } else {
            const allRoleBtns = [...document.querySelectorAll('[role="button"], button, [tabindex]')];
            for (const btnEl of allRoleBtns) {
              const label = (btnEl.getAttribute('aria-label') || '').toLowerCase();
              if (label.includes('video') || label.includes('máy quay')) return btnEl;
            }
          }

          // 3. Broad attribute scan
          const elements = [...document.querySelectorAll('[aria-label], [role="button"], [tabindex], button')];
          for (const el of elements) {
            const label = (el.getAttribute('aria-label') || '').toLowerCase();
            if (!label) continue;
            if (isVideo) {
              if (label.includes('bắt đầu gọi video') || label.includes('cuộc gọi video') || label.includes('gọi video') || label.includes('video call')) {
                return el;
              }
            } else {
              if (label.includes('bắt đầu gọi thoại') || label.includes('cuộc gọi thoại') || label.includes('gọi thoại') || label.includes('gọi âm thanh') || label.includes('voice call') || label.includes('audio call')) {
                return el;
              }
            }
          }
          return null;
        };

        let btn = findButton();
        if (!btn) {
          // Facebook Messenger SPA can take 3-6 seconds to fully render thread header icons.
          // Retry for up to ~14 seconds.
          for (let i = 0; i < 35; i++) {
            await new Promise((r) => setTimeout(r, 400));
            btn = findButton();
            if (btn) break;
          }
        }

        if (btn) {
          btn.focus();
          // HTMLElement.click() already performs the full activation. The
          // previous synthetic mouse sequence included a second click and
          // could open two Messenger call windows.
          btn.click();
          return { success: true, label: btn.getAttribute('aria-label') };
        }
        return { success: false, error: 'Không tìm thấy nút gọi trên Facebook Messenger' };
      },
      args: [call_type]
    });

    const res = callResult?.[0]?.result;
    if (res?.success) {
      recentOutgoingCallThreads.set(String(thread_id).split(':').pop(), Date.now());
      console.log('[FB Engine] ✅ Đã kích hoạt cuộc gọi Messenger thành công:', res.label);
      sendToBackend('CALL_TRIGGER_RESULT', { thread_id, success: true, call_type, label: res.label });

      // ===========================================================
      // CALL POPUP MONITOR: detect when the call popup window closes
      // → automatically send call log to server → CRM shows bubble
      // ===========================================================
      const callStartTime = Date.now();

      // Deduplicate by TAB, not by window. Facebook sometimes navigates the
      // already-existing hidden Messenger tab to /groupcall and also creates
      // a popup, so filtering only newly-created window IDs misses one copy.
      let guardedCallTabId = null;
      for (let guardTick = 0; guardTick < 40; guardTick++) {
        await delay(200);
        const allTabs = await chrome.tabs.query({});
        const preferredWindowIds = allTabs
          .filter((candidate) => !windowIdsBeforeCall.has(candidate.windowId))
          .map((candidate) => candidate.windowId);
        const plan = CallTabDeduplicator.planGroupCallTabs(
          allTabs,
          guardedCallTabId,
          preferredWindowIds
        );
        if (!plan.keeper) continue;
        guardedCallTabId = plan.keeper.id;
        for (const duplicateTabId of plan.duplicateTabIds) {
          try { await chrome.tabs.remove(duplicateTabId); } catch (_) {}
        }
        // The keeper is enough to install end-of-call monitoring. Continuing
        // this loop delayed listener registration by ~8 seconds and lost short
        // calls that ended before the loop completed.
        break;
      }

      // Snapshot all windows before the popup opens so we can detect the new one
      // Wait up to 8 seconds for the Facebook call popup window to open
      let callWindowId = null;
      if (guardedCallTabId != null) {
        try {
          const guardedTab = await chrome.tabs.get(guardedCallTabId);
          callWindowId = guardedTab.windowId;
        } catch (_) {}
      }
      for (let i = 0; !callWindowId && i < 40; i++) {
        await delay(200);
        const allWindows = await chrome.windows.getAll({ populate: true });
        const callWindows = allWindows.filter((win) =>
          !windowIdsBeforeCall.has(win.id) &&
          (win.tabs || []).some((callTab) => /facebook\.com\/groupcall\//i.test(String(callTab.url || '')))
        );
        if (callWindows.length > 0) {
          const [newWin, ...duplicates] = callWindows;
          callWindowId = newWin.id;
          for (const duplicate of duplicates) {
            try { await chrome.windows.remove(duplicate.id); } catch (_) {}
          }
          // Late duplicate cleanup must not block listener registration.
          for (let guardTick = 0; guardTick < 0; guardTick++) {
            await delay(250);
            const settledWindows = await chrome.windows.getAll({ populate: true });
            const lateDuplicates = settledWindows.filter((win) =>
              win.id !== callWindowId &&
              !windowIdsBeforeCall.has(win.id) &&
              (win.tabs || []).some((callTab) => /facebook\.com\/groupcall\//i.test(String(callTab.url || '')))
            );
            for (const duplicate of lateDuplicates) {
              try { await chrome.windows.remove(duplicate.id); } catch (_) {}
            }
          }
          console.log('[FB Engine] 📞 Phát hiện window cuộc gọi mới, window ID:', callWindowId, 'type:', newWin.type);
          break;
        }
      }

      let callEndReported = false;
      const reportCallEnded = () => {
        if (callEndReported) return;
        callEndReported = true;
        const callDurationMs = Date.now() - callStartTime;
        const callDurationSec = Math.max(0, Math.round(callDurationMs / 1000));
        const isVideo = call_type === 'video';
        const callLabel = isVideo ? 'Cu\u1ed9c g\u1ecdi video' : 'Cu\u1ed9c g\u1ecdi tho\u1ea1i';
        const durationText = callDurationSec < 60
          ? `${callDurationSec} gi\u00e2y`
          : `${Math.floor(callDurationSec / 60)} ph\u00fat ${callDurationSec % 60} gi\u00e2y`;
        sendToBackend('CALL_ENDED', {
          thread_id,
          account_id,
          call_type,
          call_label: callLabel,
          duration_text: durationText,
          duration_ms: callDurationMs,
          timestamp_ms: Date.now()
        });
      };

      if (guardedCallTabId != null) {
        const onCallTabRemoved = (removedTabId) => {
          if (removedTabId !== guardedCallTabId) return;
          chrome.tabs.onRemoved.removeListener(onCallTabRemoved);
          chrome.tabs.onUpdated.removeListener(onCallTabUpdated);
          reportCallEnded();
        };
        const onCallTabUpdated = (updatedTabId, changeInfo) => {
          if (updatedTabId !== guardedCallTabId || !changeInfo.url) return;
          if (/facebook\.com\/groupcall\//i.test(String(changeInfo.url))) return;
          chrome.tabs.onRemoved.removeListener(onCallTabRemoved);
          chrome.tabs.onUpdated.removeListener(onCallTabUpdated);
          reportCallEnded();
        };
        chrome.tabs.onRemoved.addListener(onCallTabRemoved);
        chrome.tabs.onUpdated.addListener(onCallTabUpdated);
      }

      if (callWindowId) {
        // Listen for this specific popup window to close
        const onWindowRemoved = (removedWindowId) => {
          if (removedWindowId !== callWindowId) return;
          chrome.windows.onRemoved.removeListener(onWindowRemoved);
          if (callEndReported) return;
          callEndReported = true;

          const callDurationMs = Date.now() - callStartTime;
          const callDurationSec = Math.round(callDurationMs / 1000);
          const isVideo = call_type === 'video';
          const callLabel = isVideo ? 'Cuộc gọi video' : 'Cuộc gọi thoại';
          const durationText = callDurationSec < 60
            ? `${callDurationSec} giây`
            : `${Math.floor(callDurationSec / 60)} phút ${callDurationSec % 60} giây`;

          console.log(`[FB Engine] 📞 Cuộc gọi kết thúc sau ${durationText}. Gửi log về server.`);

          // Send call log to backend → will be saved to DB and emitted to CRM
          sendToBackend('CALL_ENDED', {
            thread_id,
            account_id,
            call_type,
            call_label: callLabel,
            duration_text: durationText,
            duration_ms: callDurationMs,
            timestamp_ms: Date.now()
          });
        };
        chrome.windows.onRemoved.addListener(onWindowRemoved);
      } else {
        console.warn('[FB Engine] ⚠️ Không tìm thấy popup cuộc gọi để giám sát.');
      }

    } else {
      console.warn('[FB Engine] ❌ Không thể kích hoạt cuộc gọi:', res?.error);
      sendToBackend('CALL_TRIGGER_RESULT', { thread_id, success: false, error: res?.error || 'Lỗi không tìm thấy nút gọi' });
    }
  } catch (err) {
    console.error('[FB Engine] ❌ Lỗi ngoại lệ khi kích hoạt cuộc gọi:', err.message);
    sendToBackend('CALL_TRIGGER_RESULT', { thread_id, success: false, error: err.message });
  } finally {
    callTriggerInFlight = false;
  }
}

async function handleAnswerIncomingCall({ action, thread_id, source_tab_id, source_frame_id, call_id }) {
  const message = { type: 'ANSWER_INCOMING_CALL', action, thread_id };
  let lastError = 'Call button was not found in Messenger';

  try {
    let tabId = Number.isInteger(source_tab_id) ? source_tab_id : null;
    let frameId = tabId && Number.isInteger(source_frame_id) ? source_frame_id : 0;

    // Handle the action on exactly one tab. Prefer the tab that emitted the
    // ringing event; otherwise use the first managed Messenger tab only.
    if (!tabId) {
      const tabs = await chrome.tabs.query({ url: '*://*.facebook.com/messages/*' }).catch(() => []);
      tabId = tabs.find((tab) => Number.isInteger(tab.id))?.id || null;
      frameId = 0;
    }

    if (!tabId) {
      sendToBackend('ANSWER_INCOMING_CALL_RESULT', { action, thread_id, call_id, source_tab_id: null, success: false, error: lastError });
      return;
    }

    const response = await chrome.tabs.sendMessage(tabId, message, { frameId }).catch(() => null);
    if (response?.success) {
      sendToBackend('ANSWER_INCOMING_CALL_RESULT', { action, thread_id, call_id, source_tab_id: tabId, success: true });
      return;
    }

    lastError = response?.error || lastError;

    sendToBackend('ANSWER_INCOMING_CALL_RESULT', { action, thread_id, call_id, source_tab_id: tabId, success: false, error: lastError });
  } catch (error) {
    sendToBackend('ANSWER_INCOMING_CALL_RESULT', { action, thread_id, call_id, source_tab_id, success: false, error: error?.message || lastError });
  }
}

// Khởi chạy kết nối WS khi service worker load
connectWebSocket();

// Manifest V3 service workers are non-persistent - Chrome kills this one after
// ~30s idle and re-runs the whole script from scratch on the next event,
// wiping ws/user_id/fb_dtsg/reconnectDelay and forcing a fresh REGISTER_ACCOUNT
// handshake every time. A repeating alarm below ~30s keeps the worker woken up
// on a schedule instead of leaving it to Chrome's idle heuristics, cutting down
// how often that churn happens (spec 042). The handler is intentionally a
// no-op: any real work here would be a side effect nobody asked for.
const KEEPALIVE_ALARM_NAME = 'fb_engine_keepalive';
function maintainBackendHeartbeat() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'HEARTBEAT', data: { account_id: user_id || null, at: Date.now() } }));
      return;
    } catch (_) {}
  }
  connectWebSocket();
  checkFacebookCookiesAndRegister().catch(() => {});
}

let realtimeReceiverRecovery = null;
function recoverRealtimeReceiver() {
  if (realtimeReceiverRecovery) return realtimeReceiverRecovery;
  realtimeReceiverRecovery = (async () => {
    await checkFacebookCookiesAndRegister();
    if (!user_id) return false;
    const tab = await ensureRoleMessengerTab(user_id, 'chat');
    const observerReady = await ensureRealtimeObserver(tab?.id);
    if (observerReady) await flushBackendOutbox();
    // 2026-10-02: tao truoc tab history (tab messenger ca nhan thu 2) thay vi
    // de job sync dau tien tao - truoc day tab nay xuat hien muot hon cac tab
    // Page duoc server mo truc tiep qua puppeteer, user thay "2 tab messenger
    // ca nhan mo cham". active:false nen khong gianh focus.
    ensureRoleMessengerTab(user_id, 'history').catch(() => {});
    return observerReady;
  })().catch((error) => {
    console.warn('[FB Engine] Realtime receiver recovery failed:', error?.message || error);
    return false;
  }).finally(() => {
    realtimeReceiverRecovery = null;
  });
  return realtimeReceiverRecovery;
}

async function reapIdleAuxiliaryTabs() {
  if (!self.FbCrmIdleTabReaper?.selectTabsToReap) return;
  try {
    await loadTabRegistry();
    const [allTabs, allWindows] = await Promise.all([
      chrome.tabs.query({}).catch(() => []),
      chrome.windows.getAll({}).catch(() => []),
    ]);
    const now = Date.now();
    for (const t of allTabs || []) {
      if (t?.id != null && !tabLastUsedAt.has(Number(t.id))) {
        tabLastUsedAt.set(Number(t.id), now);
      }
    }
    const protectedRoleSuffixes = [];
    if (typeof discoverySyncInFlight !== 'undefined' && discoverySyncInFlight) {
      protectedRoleSuffixes.push(':discovery', ':requests', ':request_action');
    }
    const historyBusy = (typeof bulkHistorySyncInFlight !== 'undefined' && bulkHistorySyncInFlight)
      || (typeof personalHistoryUserJobActive !== 'undefined' && personalHistoryUserJobActive.size > 0);
    if (historyBusy) {
      protectedRoleSuffixes.push(':history');
    }

    const focusedWin = (allWindows || []).find((w) => w && w.focused);
    const { tabIdsToClose, rolesToUnregister } = self.FbCrmIdleTabReaper.selectTabsToReap({
      tabs: allTabs || [],
      registryEntries: [...tabRegistry.entries()],
      tabLastUsedAt,
      protectedRoleSuffixes,
      focusedWindowId: focusedWin ? focusedWin.id : null,
      now,
    });
    if (!tabIdsToClose.length) return;
    for (const rk of rolesToUnregister) {
      await unregisterTab(rk).catch(() => {});
    }
    for (const tid of tabIdsToClose) {
      tabLastUsedAt.delete(Number(tid));
      await chrome.tabs.remove(tid).catch(() => {});
    }
    console.log(`[FB Engine] 🧹 IdleTabReaper đã đóng ${tabIdsToClose.length} tab phụ/thừa (giữ đúng 1 tab chat chính).`);
  } catch (err) {
    console.warn('[FB Engine] IdleTabReaper error:', err?.message || err);
  }
}

setInterval(() => {
  reapIdleAuxiliaryTabs().catch(() => {});
}, 60000);

setInterval(maintainBackendHeartbeat, 10000);
// Chrome can restart a Messenger renderer while the extension socket stays
// connected. Re-check the live receiver frequently so realtime never waits
// for the 20-minute MV3 alarm or a history crawl.
setInterval(() => recoverRealtimeReceiver(), 5000);
chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
chrome.alarms.create('fb_engine_tab_audit', { periodInMinutes: 5, delayInMinutes: 2 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM_NAME) {
    console.log('[FB Engine] 💓 Keepalive alarm tick');
    // An alarm wakes a suspended MV3 worker. Re-open the backend socket and
    // restore the realtime observer before another customer message arrives.
    maintainBackendHeartbeat();
    recoverRealtimeReceiver();
  }
  if (alarm.name === 'fb_engine_tab_audit') {
    // 2026-09-29: tab hygiene - dong tab rác/trùng (messenger leftover,
    // BS trùng cùng page), giữ tab page + tab mess cá nhân dùng để quét.
    runTabAudit();
  }
});

// 2026-09-29: Tab hygiene - phân loại giữ/đóng qua FbCrmTabAudit (pure, đã
// test). Giữ tab page đang dùng + tab messenger có role làm việc; đóng tab
// messenger không registry, tab discovery/requests leftover, tab BS trùng
// cùng page. Không đụng tab ngoài pattern extension (của người dùng).
async function runTabAudit() {
  try {
    await loadTabRegistry();
    const registrySnapshot = {};
    for (const [role, tabId] of tabRegistry) registrySnapshot[role] = tabId;
    const protectedIds = Array.from(markerTabIds.keys()).concat(Array.from(domSendProtectedTabIds));
    const tabs = await new Promise((resolve) => {
      chrome.tabs.query({
        url: ['*://business.facebook.com/*', '*://*.messenger.com/*', '*://messenger.com/*', '*://*.facebook.com/*', '*://facebook.com/*']
      }, (result) => resolve(result || []));
    });
    const verdict = FbCrmTabAudit.classifyTabsForAudit({ tabs, registry: registrySnapshot, protectedIds });
    const tabsById = new Map(tabs.map((t) => [t.id, t]));
    const keepIds = new Set(verdict.keepIds);
    let closed = 0;
    for (const closeId of verdict.closeIds) {
      const t = tabsById.get(closeId);
      if (!t) continue;
      if (t.active) {
        const keeperInWindow = verdict.keepIds.find((kid) => tabsById.get(kid) && tabsById.get(kid).windowId === t.windowId);
        if (keeperInWindow != null) {
          await chrome.tabs.update(keeperInWindow, { active: true }).catch(() => {});
        }
      }
      try { await chrome.tabs.remove(closeId); closed += 1; } catch (_) {}
    }
    if (closed > 0 || verdict.closeIds.length > 0) {
      console.log(`[FB Engine] [TAB_AUDIT] keep=${verdict.keepIds.length} closed=${closed}/${verdict.closeIds.length}`);
    }
    await closeBlankTabsIfRealTabExists().catch(() => {});
    if (!discoverySyncInFlight) {
      await closeLeftoverTransientTabs().catch(() => {});
    }
  } catch (error) {
    console.warn('[FB Engine] [TAB_AUDIT] failed:', error?.message || error);
  }
}
runTabAudit();

// 2026-10-02: tab discovery/requests la be mat transient - chi ton tai trong
// cua so operator bam icon (hoac khi operator mo tab "Tin nhan cho" trong
// CRM). Tab mo coi song sot qua lan restart app truoc day vi audit chay som
// co the chon no lam keeper messenger; don dep truc tiep theo URL ngay khi
// worker khoi dong (flow tu tao lai tab khi can - quet 'full'/WAITING).
async function closeLeftoverTransientTabs() {
  try {
    const tabs = await new Promise((resolve) => {
      chrome.tabs.query({
        url: ['*://*.facebook.com/*', '*://facebook.com/*', '*://*.messenger.com/*', '*://messenger.com/*']
      }, (result) => resolve(result || []));
    });
    let closed = 0;
    for (const t of tabs) {
      const u = String(t.url || '');
      const isTransient = /\/messages\/requests(?:\/|$|\?)/i.test(u) || /[?&]crm_tab_role=(?:discovery|requests)/i.test(u);
      if (!isTransient) continue;
      for (const [role, tabId] of [...tabRegistry.entries()]) {
        if (tabId === t.id) {
          tabRegistry.delete(role);
          await persistTabRegistry().catch(() => {});
        }
      }
      try { await chrome.tabs.remove(t.id); closed += 1; } catch (_) {}
    }
    if (closed > 0) console.log(`[FB Engine] [TAB_AUDIT] Closed ${closed} leftover transient tab(s) at worker start.`);
  } catch (error) {
    console.warn('[FB Engine] [TAB_AUDIT] leftover sweep failed:', error?.message || error);
  }
}
closeLeftoverTransientTabs();

// Do not wait for the first outbound CRM command. Restore the Messenger tab,
// content observer and queued customer messages as soon as the worker starts.
recoverRealtimeReceiver();
chrome.runtime.onStartup?.addListener(() => recoverRealtimeReceiver());
