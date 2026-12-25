// AutoChatbot FB Engine - Content Script (Unified with Avatar Extraction)
(function () {
  // A boolean marker survives an extension/app reload in an already-open
  // Facebook tab. The old content-script context can no longer talk to
  // chrome.runtime, but that stale boolean used to make the replacement
  // script exit immediately. Keep a short-lived instance marker instead:
  // simultaneous injections are still collapsed, while a health-check
  // failure can install a fresh realtime observer in the existing page.
  const previousContentInstance = globalThis.__FB_CRM_CONTENT_ACTIVE__;
  const contentInstanceStartedAt = Date.now();
  if (previousContentInstance && typeof previousContentInstance === 'object'
    && contentInstanceStartedAt - Number(previousContentInstance.started_at || 0) < 5000) return;
  const contentInstance = {
    started_at: contentInstanceStartedAt,
    last_health_at: contentInstanceStartedAt
  };
  globalThis.__FB_CRM_CONTENT_ACTIVE__ = contentInstance;
  // Facebook sets c_user=0 as a placeholder while a page is mid-login/logged
  // out - a naive \d+ regex treats "0" as a real user id, which registered a
  // bogus "FB Account (0)" the moment an existing profile's session cookie
  // had expired and Facebook was showing a login screen (no actual login
  // action needed to trigger it).
  function sanitizeUserId(rawId) {
    if (!rawId) return null;
    const id = String(rawId).trim();
    return (!id || id === '0') ? null : id;
  }

  let capturedFbDtsg = null;
  let capturedUserId = sanitizeUserId(document.cookie.match(/c_user=(\d+)/)?.[1]);
  let capturedAccountName = '';
  let capturedAccountAvatarUrl = '';

  // Bắt crm_pending_key từ URL nếu có và lưu vào chrome.storage.local
  const urlParams = new URLSearchParams(window.location.search);
  let pendingKeyFromUrl = urlParams.get('crm_pending_key');
  if (!pendingKeyFromUrl) {
    const nextParam = urlParams.get('next');
    if (nextParam) {
      try {
        const nextUrl = new URL(nextParam, window.location.origin);
        pendingKeyFromUrl = nextUrl.searchParams.get('crm_pending_key');
      } catch (_) { }
    }
  }
  if (pendingKeyFromUrl) {
    try {
      if (chrome?.storage?.local) {
        chrome.storage.local.set({ crm_pending_key: pendingKeyFromUrl });
      }
    } catch (e) { }
  }

  // Keep the interactive login/PIN page lightweight. The document_start
  // pending-key script and background cookie watcher are sufficient during
  // setup; full DOM/message/call observers start after setup completes and
  // the tab is reloaded once without this marker.
  try {
    // A sessionStorage marker can survive an extension/app rebuild in the
    // existing tab. Only the explicit setup URL may suppress realtime hooks;
    // otherwise the marker can disable inbound messages indefinitely.
    if (pendingKeyFromUrl) {
      console.log('[FB Content] Heavy observers skipped during account setup.');
      return;
    }
  } catch (_) { }

  // 2026-10-09: tab ẩn vẫn render liên tục (occlusion bị tắt để quét DOM nền)
  // -> 1-2 lõi CPU. DOM mutation + observer không cần animation: dừng animation
  // CSS khi tab hidden, trả lại khi visible. Không đụng logic quét.
  (function installHiddenTabAnimationPause() {
    try {
      const style = document.createElement('style');
      style.id = 'crm-pause-hidden-anim';
      style.textContent = 'html[data-crm-hidden="1"] *, html[data-crm-hidden="1"] *::before,'
        + ' html[data-crm-hidden="1"] *::after { animation-play-state: paused !important; transition: none !important; }';
      (document.head || document.documentElement).appendChild(style);
      const applyHiddenAnimState = () => {
        if (document.visibilityState === 'hidden') document.documentElement.setAttribute('data-crm-hidden', '1');
        else document.documentElement.removeAttribute('data-crm-hidden');
      };
      document.addEventListener('visibilitychange', applyHiddenAnimState);
      applyHiddenAnimState();
    } catch (_) { }
  })();

  function stopAllRingtoneAudio() {
    try {
      var mediaEls = document.querySelectorAll('audio, video');
      for (var i = 0; i < mediaEls.length; i++) {
        var el = mediaEls[i];
        if (!el.paused) {
          try {
            el.pause();
            el.currentTime = 0;
          } catch (_) { }
        }
      }
    } catch (_) { }
  }

  function triggerCallAnswer(action, callback) {
    var targetLabel = action === 'accept' ? 'Ch\u1ea5p nh\u1eadn' : 'T\u1eeb ch\u1ed1i';
    var deadline = Date.now() + 5000;
    var completed = false;
    function finish(success) {
      if (completed) return;
      completed = true;
      callback?.(!!success);
    }
    function findExactButton() {
      // Additive fallback for Facebook's icon-only decline control.
      if (action === 'decline') {
        var defensiveDecline = findKnownMessengerDeclineButton() ||
          findCallButtonFromRingingText('decline') ||
          findRedIncomingCallDeclineButton();
        if (defensiveDecline) return defensiveDecline;
      }
      var selectors = action === 'accept'
        ? ['[aria-label="Ch\u1ea5p nh\u1eadn"][role="button"]', '[aria-label="Ch\u1ea5p nh\u1eadn"]', '[role="button"][aria-label*="Accept"]', '[role="button"][aria-label*="Answer"]']
        : ['[aria-label="T\u1eeb ch\u1ed1i"][role="button"]', '[aria-label="T\u1eeb ch\u1ed1i"]', '[role="button"][aria-label*="Decline"]', '[role="button"][aria-label*="Reject"]'];
      for (var i = 0; i < selectors.length; i++) {
        var exact = document.querySelector(selectors[i]);
        if (exact && isVisibleCallElement(exact)) return exact;
      }
      var allButtons = document.querySelectorAll('[role="button"], button');
      for (var j = 0; j < allButtons.length; j++) {
        var button = allButtons[j];
        if (!isVisibleCallElement(button)) continue;
        var txt = (button.textContent || '').trim();
        if (txt === targetLabel || txt.includes(targetLabel)) return button;
        if (callButtonIntent(button) === action) return button;
      }
      return null;
    }
    function attempt() {
      if (completed) return;
      var btn = findExactButton();
      if (btn) {
        try {
          btn.click();
          // Do not stop the ringtone here. Messenger may ignore an untrusted
          // HTMLElement.click(); the background verifies the control and
          // retries with a trusted CDP click before declaring success.
          finish(true);
          return;
        } catch (_) { }
      }
      if (Date.now() < deadline) window.setTimeout(attempt, 100);
      else finish(false);
    }
    attempt();
  }

  try {
    if (chrome?.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        // CRM_FETCH_LINK_PREVIEW: doc og:image + og:title cho link preview card
        // (dung indexOf thay regex de tranh loi nhay quote trong chuoi XML meta)
        if (msg && msg.type === 'CRM_FETCH_LINK_PREVIEW' && msg.url && msg.hash) {
          (async () => {
            let image = null, title = null;
            try {
              const res = await fetch(msg.url, { credentials: 'include' });
              const html = (await res.text()).slice(0, 2000000);
              const pickOg = (prop) => {
                let idx = html.indexOf('"' + prop + '"');
                while (idx >= 0) {
                  const win = html.slice(Math.max(0, idx - 140), idx + 220);
                  const ci = win.indexOf('content="');
                  if (ci >= 0) {
                    const start = ci + 9;
                    const endQ = win.indexOf('"', start);
                    if (endQ > start) {
                      return win.slice(start, endQ)
                        .replace('&amp;', '&').replace('&quot;', '"')
                        .replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
                    }
                  }
                  idx = html.indexOf('"' + prop + '"', idx + 1);
                }
                return '';
              };
              title = pickOg('og:title') || null;
              image = pickOg('og:image') || null;
            } catch (_) { }
            try {
              chrome.runtime.sendMessage({ type: 'CRM_LINK_IMAGE', hash: msg.hash, image: image, title: title });
            } catch (_) { }
          })();
        }

        if (msg.type === 'CRM_FETCH_THREAD') {
          try { window.postMessage({ type: 'CRM_FETCH_THREAD', data: msg.data || {} }, '*'); } catch (e) { }
          return;
        }
        if (msg.type === 'CRM_QUERY_TEMPLATE_RESTORE') {
          try { window.postMessage({ type: 'CRM_QUERY_TEMPLATE_RESTORE', data: msg.data || {} }, '*'); } catch (e) { }
          return;
        }
        if (msg.type === 'FB_CRM_HEALTH_CHECK') {
          if (globalThis.__FB_CRM_CONTENT_ACTIVE__ !== contentInstance) return;
          contentInstance.last_health_at = Date.now();
          sendResponse?.({ success: true, thread_id: extractThreadIdFromUrl?.() || null });
          return;
        }
        if (msg.type === 'CLEAR_PENDING_KEY') {
          try {
            if (chrome?.storage?.local) {
              chrome.storage.local.remove(['crm_pending_key']);
            }
          } catch (e) { }
        }
        if (msg.type === 'ANSWER_INCOMING_CALL') {
          triggerCallAnswer(msg.action, (success) => sendResponse?.({ success }));
          return true;
        }
        if (msg.type === 'GET_INCOMING_CALL_BUTTON_RECT') {
          var candidate = findIncomingCallCandidate();
          var button = (candidate && (msg.action === 'accept' ? candidate.acceptButton : candidate.declineButton)) ||
            (msg.action === 'decline' ? (findKnownMessengerDeclineButton() || findCallButtonFromRingingText('decline') || findRedIncomingCallDeclineButton()) : null) ||
            findIncomingCallActionButton(msg.action);
          if (!button || !isVisibleCallElement(button)) {
            sendResponse?.({ success: false });
            return;
          }
          var rect = button.getBoundingClientRect();
          sendResponse?.({ success: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
          return;
        }
      });
    }
  } catch (e) { }

  function normalizeTimestampMs(ts) {
    if (!ts) return null;
    let numericTs = Number(ts);
    if (isNaN(numericTs)) return null;
    // Nếu timestamp < 10000000000 (10 digits), nó là giây -> nhân 1000 ra mili giây
    if (numericTs > 0 && numericTs < 10000000000) {
      numericTs *= 1000;
    }
    return numericTs;
  }

  // Lắng nghe tin nhắn từ injected.js (MAIN World Interceptor)
  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'CRM_MQTT_DEBUG') {
      try {
        if (chrome?.runtime?.id) {
          chrome.runtime.sendMessage({ type: 'CONTENT_DEBUG', data: { kind: 'mqtt', ...event.data.data } });
        }
      } catch (e) { }
      return;
    }
    if (event.data && (event.data.type === 'CRM_QUERY_TEMPLATE' || event.data.type === 'CRM_FETCH_RESULT')) {
      try {
        if (chrome?.runtime?.id) {
          chrome.runtime.sendMessage({ type: event.data.type, data: event.data.data });
        }
      } catch (e) { }
      return;
    }
    if (event.data && event.data.type === 'FB_NETWORK_MESSAGE') {
      const netMsg = event.data.data;
      let netDbgCount = 0;
      let netDbgWindow = Date.now();
      const netDbg = (stage, extra) => {
        try {
          if (Date.now() - netDbgWindow > 60000) { netDbgCount = 0; netDbgWindow = Date.now(); }
          if (netDbgCount++ > 60) return;
          if (chrome?.runtime?.id) {
            chrome.runtime.sendMessage({ type: 'CONTENT_DEBUG', data: { kind: 'netmsg', stage, ...(extra || {}) } });
          }
        } catch (e) { }
      };
      if (!netMsg || !netMsg.thread_id || !netMsg.fb_message_id) {
        netDbg('NO_THREAD_OR_MID', { hasThread: Boolean(netMsg?.thread_id), hasMid: Boolean(netMsg?.fb_message_id), hasContent: Boolean(netMsg?.content), hasUrl: Boolean(netMsg?.media_url), mediaType: netMsg?.media_type });
        return;
      }
      // MQTT frames for image/video carry the CDN URL with no text. Frames
      // whose URL Facebook has not granted yet still name the attachment type;
      // relaying them lets the server hold the message slot by mid until the
      // history pass fills the URL - otherwise every incoming media waits for
      // the slow history sweep.
      if (!netMsg.content && !netMsg.media_url && (netMsg.media_type || 'text') === 'text') return;

      capturedUserId = capturedUserId || sanitizeUserId(document.cookie.match(/c_user=(\d+)/)?.[1]);
      let sender_id = netMsg.sender_id || (netMsg.is_outgoing ? capturedUserId : null);
      let is_outgoing = netMsg.is_outgoing || false;
      // Ignore incomplete main-world fragments; DOM/history will provide the canonical row.
      if (!sender_id) {
        netDbg('NO_SENDER', { mid: String(netMsg.fb_message_id).substring(0, 30), isOutgoing: netMsg.is_outgoing, cookieUser: capturedUserId ? String(capturedUserId).substring(0, 12) : null });
        return;
      }

      if (sender_id && capturedUserId && String(sender_id) === String(capturedUserId)) {
        is_outgoing = true;
      }
      if (is_outgoing && netMsg.content) markObservedOutgoing(netMsg.thread_id, netMsg.content);

      const finalTsMs = normalizeTimestampMs(netMsg.timestamp_ms);

      try {
        if (chrome?.runtime?.id) {
          // Several facebook tabs relay the same account-wide MQTT frame; the
          // mid is the message identity (server INSERT OR IGNORE dedupes too).
          const midKey = `${netMsg.thread_id}_${netMsg.fb_message_id}`;
          const relayedHadUrl = relayedNetworkMids.get(midKey);
          if (relayedHadUrl === true) { netDbg('DEDUP_FULL', { midKey }); return; }
          // Placeholder không URL đã đi trước: frame sau mang CDN URL phải
          // được relay tiếp để server enrich đúng mid thay vì giữ placeholder.
          if (relayedHadUrl === false && !netMsg.media_url) { netDbg('DEDUP_PLACEHOLDER', { midKey }); return; }
          relayedNetworkMids.set(midKey, Boolean(netMsg.media_url));
          if (relayedNetworkMids.size > 3000) relayedNetworkMids.delete(relayedNetworkMids.keys().next().value);
          netDbg('RELAYED', { midKey: midKey.substring(0, 60), mediaType: netMsg.media_type, hasUrl: Boolean(netMsg.media_url), isOutgoing });
          recentNetworkEmits.set(`${netMsg.thread_id}:${netMsg.content || netMsg.fb_message_id}`, Date.now());
          chrome.runtime.sendMessage({
            type: 'NEW_MESSAGE_FROM_FB',
            data: {
              thread_id: netMsg.thread_id,
              fb_message_id: netMsg.fb_message_id || null,
              sender_id: sender_id,
              sender_name: netMsg.sender_name || (is_outgoing ? 'Bạn' : ''),
              content: netMsg.content || '',
              is_outgoing: is_outgoing,
              source: 'network_interceptor',
              timestamp_ms: finalTsMs || null,
              timestamp_source: finalTsMs ? 'facebook_payload' : 'realtime_fallback',
              created_at: finalTsMs ? new Date(finalTsMs).toISOString() : (netMsg.created_at || new Date().toISOString()),
              media_type: netMsg.media_type || (netMsg.media_url ? 'image' : 'text'),
              media_url: netMsg.media_url || null,
              poster_url: netMsg.poster_url || null
            }
          });
        }
      } catch (e) { }
    }
    if (event.data && event.data.type === 'CRM_BLOB_DATA') {
      const pending = videoBlobHydration.pending.get(event.data.rid);
      if (!pending) return;
      videoBlobHydration.pending.delete(event.data.rid);
      let dataUrl = String(event.data.dataUrl || '');
      const targetMediaType = pending.mediaType || 'video';
      if (/^data:(?:application\/octet-stream)?;base64,/i.test(dataUrl)) {
        const fallbackMime = targetMediaType === 'image' ? 'image/jpeg' : 'video/mp4';
        dataUrl = dataUrl.replace(/^data:(?:application\/octet-stream)?;base64,/i, `data:${fallbackMime};base64,`);
      }
      if (!dataUrl.startsWith('data:video/') && !dataUrl.startsWith('data:image/')) {
        if (pending.doneKey) videoBlobHydration.done.delete(pending.doneKey);
        return;
      }
      const midTs = extractMidTimestampMs(pending.nativeId);
      const labelTs = parseLabelTimestampMs(pending.effectiveLabel);
      const tsMs = midTs > 0 ? midTs : labelTs;
      const hydratedOutgoing = Boolean(pending.isOutgoing);
      try {
        if (chrome?.runtime?.id) {
          console.log(`[DOM Observer] media blob hydrated: thread=${pending.threadId} mid=${pending.nativeId} type=${targetMediaType} out=${hydratedOutgoing} bytes=${dataUrl.length}`);
          chrome.runtime.sendMessage({
            type: 'NEW_MESSAGE_FROM_FB',
            data: {
              thread_id: pending.threadId,
              sender_id: hydratedOutgoing ? capturedUserId : null,
              sender_name: pending.senderName || (hydratedOutgoing ? 'Bạn' : ''),
              content: pending.caption || '',
              is_outgoing: hydratedOutgoing,
              direction_evidence: pending.directionEvidence || null,
              sender_role: hydratedOutgoing ? 'operator' : 'customer',
              fb_message_id: pending.nativeId,
              media_type: targetMediaType,
              media_url: dataUrl,
              timestamp_ms: tsMs,
              timestamp_source: midTs > 0 ? 'facebook_payload' : (labelTs ? 'facebook_label' : 'realtime_fallback'),
              created_at: new Date(tsMs || Date.now()).toISOString(),
              source: 'dom_video_hydration'
            }
          });
        }
      } catch (_) { }
    }
    if (event.data && event.data.type === 'FB_READ_RECEIPT') {
      // Read receipt MQTT từ injected.js: khách đã đọc tới watermark - dữ
      // liệu chuẩn của Facebook, không phụ thuộc DOM thread đang mở.
      const rr = event.data.data;
      if (!rr || !rr.thread_id || !(rr.watermark_ms > 0)) return;
      try {
        if (chrome?.runtime?.id) {
          chrome.runtime.sendMessage({
            type: 'CRM_READ_RECEIPT',
            thread_id: String(rr.thread_id),
            watermark_ms: Number(rr.watermark_ms) || 0,
            actor: rr.actor ? String(rr.actor) : ''
          });
        }
      } catch (e) { }
    }
    if (event.data && event.data.type === 'FB_TOKEN_DISCOVERED') {
      if (event.data.fb_dtsg) {
        capturedFbDtsg = event.data.fb_dtsg;
        capturedUserId = capturedUserId || sanitizeUserId(document.cookie.match(/c_user=(\d+)/)?.[1]);
        if (capturedFbDtsg && capturedUserId) {
          reportTokens(capturedFbDtsg, capturedUserId);
        }
      }
    }
  });

  const processedKeys = new Set();
  // Do not use text + timestamp as a packet key. Facebook may assign the same
  // second timestamp to several physical bubbles (v, v, v, v). The old key
  // silently discarded every occurrence after the first one.
  let fallbackNetworkObservation = 0;
  function networkPacketIdentity(prefix, threadId, payload, timestampMs) {
    const nativeId = payload && (
      payload.message_id || payload.messageId || payload.offline_threading_id || payload.id ||
      payload?.metadata?.message_id || payload?.metadata?.messageId
    );
    if (nativeId) return `${prefix}_mid_${String(nativeId)}`;
    fallbackNetworkObservation += 1;
    return `${prefix}_${String(threadId || '')}_${Number(timestampMs) || Date.now()}_${fallbackNetworkObservation}`;
  }
  const recentNetworkEmits = new Map();
  const relayedNetworkMids = new Map();
  const recentDomEmits = new Map();

  // E2EE video hydration: the playable bytes live in a page-scoped blob URL
  // that dies outside the tab. injected.js (MAIN world) fetches the blob and
  // returns a data: URL; this side schedules, dedupes and relays the row.
  const videoBlobHydration = { done: new Map(), pending: new Map(), ridSeq: 0 };
  function scheduleVideoBlobHydration(meta) {
    try {
      if (!chrome?.runtime?.id || !meta?.blobUrl) return;
      const threadId = extractThreadIdFromUrl();
      if (!threadId || !/^\d+$/.test(threadId)) return;
      const dispatchFetch = (resolvedId) => {
        if (!resolvedId) return;
        const key = `${threadId}_${resolvedId}`;
        if (videoBlobHydration.done.has(key)) return;
        videoBlobHydration.done.set(key, Date.now());
        if (videoBlobHydration.done.size > 500) videoBlobHydration.done.delete(videoBlobHydration.done.keys().next().value);
        const rid = `vb${++videoBlobHydration.ridSeq}`;
        videoBlobHydration.pending.set(rid, { ...meta, nativeId: resolvedId, threadId, doneKey: key, at: Date.now() });
        window.postMessage({ type: 'CRM_FETCH_BLOB', rid, url: meta.blobUrl }, '*');
        setTimeout(() => {
          const stale = videoBlobHydration.pending.get(rid);
          if (stale) {
            videoBlobHydration.pending.delete(rid);
            if (stale.doneKey) videoBlobHydration.done.delete(stale.doneKey);
          }
        }, 10000);
      };
      if (meta.nativeId) {
        dispatchFetch(meta.nativeId);
        return;
      }
      setTimeout(() => {
        try {
          const el = meta.element;
          const lateContainer = el?.closest?.('[data-message-id], [data-id], [id^="mid."]')
            || el?.closest?.('[role="row"], [role="article"]')?.querySelector?.('[data-message-id], [data-id], [id^="mid."]');
          const lateId = lateContainer?.getAttribute?.('data-message-id')
            || lateContainer?.getAttribute?.('data-id')
            || (String(lateContainer?.id || '').startsWith('mid.') ? lateContainer.id : null)
            || `dom_${threadId}_blob_${stringHash(String(meta.blobUrl))}`;
          dispatchFetch(lateId);
        } catch (_) { }
      }, 350);
    } catch (_) { }
  }
  const isDedicatedBackgroundTab = /(?:[?&])crm_tab_role=(?:requests|request_action)\b/i.test(window.location.search);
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
      } catch (_) { }
    }
    const sfMatch = raw.match(/(?:@(?:msgr|g\.us)\.|^)(\d{15,21})$/);
    if (sfMatch) {
      try {
        const ts = Number(BigInt(sfMatch[1]) >> 22n);
        if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return ts;
      } catch (_) { }
    }
    return 0;
  }
  function isChatScrolledAwayFromBottom() {
    try {
      const log = document.querySelector('div[role="main"] [role="log"]') || document.querySelector('div[role="main"]');
      if (!log) return false;
      let probe = log;
      while (probe && probe !== document.body) {
        if (probe.scrollHeight > probe.clientHeight + 8) {
          const dist = Math.max(0, probe.scrollHeight - probe.clientHeight - probe.scrollTop);
          return dist > 160;
        }
        probe = probe.parentElement;
      }
    } catch (_) { }
    return false;
  }
  // Direction ledger: Messenger may replay a rendered outgoing bubble as an
  // incoming DOM row while React hydrates its aria metadata.
  const recentObservedOutgoing = new Map();
  function normalizeObservedText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
  }
  function markObservedOutgoing(threadId, content) {
    const normalized = normalizeObservedText(content);
    if (!threadId || !normalized) return;
    const key = `${String(threadId)}:${normalized}`;
    recentObservedOutgoing.set(key, Date.now());
    if (recentObservedOutgoing.size > 500) recentObservedOutgoing.delete(recentObservedOutgoing.keys().next().value);
  }
  function isRecentObservedOutgoing(threadId, content) {
    const normalized = normalizeObservedText(content);
    const key = `${String(threadId || '')}:${normalized}`;
    const at = recentObservedOutgoing.get(key) || 0;
    if (!at) return false;
    // 90s là dư sức phủ khoảng gửi -> bubble echo render. Cửa sổ 10 phút cũ
    // nuốt cả tin thật của khách chỉ khác hoa/thường với tin operator.
    if (Date.now() - at > 90 * 1000) { recentObservedOutgoing.delete(key); return false; }
    return true;
  }
  const domOccurrenceIds = new WeakMap();
  let nextDomOccurrenceId = 1;
  function markDomOccurrence(parsed, sourceNode) {
    // A MutationObserver callback can be rooted at a shared wrapper that
    // contains several new bubbles. Use the exact article/row discovered by
    // the parser first; using callback sourceNode made c,c,c share one fallback
    // id and only the first bubble reached CRM.
    const parsedAnchor = parsed?.dom_anchor;
    const anchor = parsedAnchor?.closest?.('[role=article], [role=row]') || parsedAnchor
      || sourceNode?.closest?.('[role=article], [role=row]') || sourceNode;
    if (!anchor || typeof anchor !== 'object') return parsed;
    if (!domOccurrenceIds.has(anchor)) domOccurrenceIds.set(anchor, nextDomOccurrenceId++);
    parsed.dom_occurrence_id = domOccurrenceIds.get(anchor);
    return parsed;
  }

  function decodeFacebookString(value) {
    try { return JSON.parse(`"${value}"`); } catch (_) { return String(value || ''); }
  }

  function extractCurrentFacebookAccountName(userId, scripts) {
    const safeUserId = String(userId || '').replace(/[^0-9]/g, '');
    if (!safeUserId) return '';
    const badNameRe = /^(?:facebook|messenger|meta|meta business suite|trang cá nhân|profile|người dùng facebook|log in|đăng nhập)$/i;
    // Chỉ đọc tên gắn trực tiếp với đúng ACCOUNT_ID / User node của c_user
    // để tránh bắt nhầm tên Fanpage khi tab chuyển sang profile Page.
    const patterns = [
      new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"ACCOUNT_ID":"${safeUserId}"[^{}]{0,600}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"NAME":"((?:\\\\.|[^"\\\\])*)"[^{}]{0,600}?"ACCOUNT_ID":"${safeUserId}"`),
      new RegExp(`"ACCOUNT_ID":"${safeUserId}"[^{}\\]\\[]{0,400}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"NAME":"((?:\\\\.|[^"\\\\])*)"[^{}\\]\\[]{0,300}?"ACCOUNT_ID":"${safeUserId}"`),
      new RegExp(`"__typename":"User"[^{}]{0,160}?"id":"${safeUserId}"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"id":"${safeUserId}"[^{}]{0,160}?"__typename":"User"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`)
    ];
    for (const script of scripts || []) {
      const source = script.textContent || '';
      if (!source.includes(safeUserId)) continue;
      for (const pattern of patterns) {
        const match = source.match(pattern);
        const candidate = decodeFacebookString(match?.[1] || '').trim();
        if (candidate && candidate.length <= 100 && !badNameRe.test(candidate)) return candidate;
      }
    }
    return '';
  }
  function extractCurrentFacebookAccountAvatar(userId, scripts) {
    const safeUserId = String(userId || '').replace(/[^0-9]/g, '');
    if (!safeUserId) return '';
    const patterns = [
      new RegExp(`"ACCOUNT_ID":"${safeUserId}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"[^{}\\]\\[]{0,500}?"ACCOUNT_ID":"${safeUserId}"`),
      new RegExp(`"USER_ID":"${safeUserId}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"id":"${safeUserId}"[^{}]{0,700}?"profilePicLarge":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"id":"${safeUserId}"[^{}]{0,700}?"profile_picture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"id":"${safeUserId}"[^{}]{0,700}?"profilePicture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
      new RegExp(`"profile_picture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"\\}[^{}]{0,400}?"id":"${safeUserId}"`)
    ];
    for (const script of scripts || []) {
      const source = script.textContent || '';
      if (!source.includes(safeUserId)) continue;
      for (const pattern of patterns) {
        const match = source.match(pattern);
        const candidate = decodeFacebookString(match?.[1] || '').trim();
        if (/^https?:\/\//i.test(candidate) && candidate.length <= 4096) return candidate;
      }
    }
    try {
      const navAvatarEl = document.querySelector(
        '[aria-label="Trang cá nhân"] image, [aria-label="Your profile"] image, [aria-label*="Trang cá nhân của bạn"] image, [aria-label="Tài khoản"] image, [aria-label="Account"] image, [aria-label*="Tài khoản"] svg image, [aria-label*="Account"] svg image, [aria-label="Trang cá nhân"] img, [aria-label="Your profile"] img'
      );
      if (navAvatarEl) {
        const href = (navAvatarEl.getAttribute('xlink:href') || navAvatarEl.getAttribute('href') || navAvatarEl.src || '').trim();
        if (/^https?:\/\//i.test(href) && /scontent|fbcdn/i.test(href)) return href;
      }
    } catch (_) { }
    return '';
  }
  // Every facebook.com tab re-runs extraction every 3s. Reporting identical
  // tokens each tick made the background SW see name/avatar "changes" (tabs
  // scrape different profile-picture variants) and re-register the account
  // forever - server measured REGISTER_ACCOUNT every ~3s, 3000+ per session.
  let lastReportedTokens = '';
  function isFacebookLoginSurface() {
    try {
      const p = String(window.location.pathname || '').toLowerCase();
      if (/^\/(?:login|login\.php|recover|checkpoint|reg|r\.php)(?:\/|$)/i.test(p)) return true;
      if (document.querySelector('input[name="pass"][type="password"], form[action*="/login"] input[type="password"]')) return true;
    } catch (_) { }
    return false;
  }
  function reportTokens(fb_dtsg, user_id) {
    if (!user_id || isFacebookLoginSurface()) return;
    try {
      if (chrome?.runtime?.id) {
        if (chrome?.storage?.local) {
          chrome.storage.local.get(['crm_pending_key'], (res) => {
            const pending_key = res?.crm_pending_key || pendingKeyFromUrl || null;
            const fingerprint = JSON.stringify([fb_dtsg || '', String(user_id), pending_key || '', capturedAccountName || '', capturedAccountAvatarUrl || '']);
            if (fingerprint === lastReportedTokens) return;
            lastReportedTokens = fingerprint;
            chrome.runtime.sendMessage({ type: 'FB_TOKENS_EXTRACTED', data: { fb_dtsg: fb_dtsg || '', user_id, pending_key, name: capturedAccountName || null, avatar_url: capturedAccountAvatarUrl || null } });
          });
        } else {
          const fingerprint = JSON.stringify([fb_dtsg || '', String(user_id), pendingKeyFromUrl || '', capturedAccountName || '', capturedAccountAvatarUrl || '']);
          if (fingerprint === lastReportedTokens) return;
          lastReportedTokens = fingerprint;
          chrome.runtime.sendMessage({ type: 'FB_TOKENS_EXTRACTED', data: { fb_dtsg: fb_dtsg || '', user_id, pending_key: pendingKeyFromUrl || null, name: capturedAccountName || null, avatar_url: capturedAccountAvatarUrl || null } });
        }
      }
    } catch (e) { }
  }

  function extractFbTokensFromDOM() {
    if (!capturedUserId) {
      capturedUserId = sanitizeUserId(document.cookie.match(/c_user=(\d+)/)?.[1]);
    }
    const scripts = document.querySelectorAll('script');
    for (const script of scripts) {
      const text = script.textContent || '';
      if (!capturedUserId) {
        const uMatch = text.match(/"USER_ID":"(\d+)"/) || text.match(/"actorID":"(\d+)"/) || text.match(/"ACCOUNT_ID":"(\d+)"/);
        if (uMatch) capturedUserId = sanitizeUserId(uMatch[1]);
      }
      if (!capturedFbDtsg) {
        if (text.includes('DTSGInitialData') || text.includes('DTSGInitData') || text.includes('fb_dtsg')) {
          const match = text.match(/"token":"([^"]+)"/) || text.match(/"fb_dtsg":"([^"]+)"/) || text.match(/"async_get_token":"([^"]+)"/);
          if (match) capturedFbDtsg = match[1];
        }
      }
    }
    if (!capturedAccountName && capturedUserId) {
      capturedAccountName = extractCurrentFacebookAccountName(capturedUserId, scripts);
    }
    if (!capturedAccountAvatarUrl && capturedUserId) {
      capturedAccountAvatarUrl = extractCurrentFacebookAccountAvatar(capturedUserId, scripts);
    }
    const inputEl = document.querySelector('input[name="fb_dtsg"]');
    if (inputEl?.value) { capturedFbDtsg = inputEl.value; }

    if (capturedUserId) {
      reportTokens(capturedFbDtsg, capturedUserId);
    }
  }


  // WebSocket interceptor
  function patchWebSocket() {
    if (window._fb_ws_patched) return; window._fb_ws_patched = true;
    const origWebSocket = window.WebSocket;
    window.WebSocket = function (url, ...args) {
      const ws = new origWebSocket(url, args);
      ws.addEventListener('message', function (e) {
        const data = e.data;
        if (typeof data !== 'string') return;
        try {
          const parsed = JSON.parse(data);
          if (parsed.actions) parsed.actions.forEach(action => {
            if ((action.type === 'chat' || action.body) && action.body) {
              const thread_id = action.thread_fbid || action.thread_id;
              const sender_id = action.actor_fbid || action.sender_fbid || action.sender_user_id;
              const content = action.body;
              const timestampMs = normalizeTimestampMs(action.timestamp || Date.now());
              const packetId = networkPacketIdentity('ws', thread_id, action, timestampMs);
              const cacheKey = packetId;
              if (processedKeys.has(cacheKey)) return; processedKeys.add(cacheKey);
              if (processedKeys.size > 1000) processedKeys.delete(processedKeys.values().next().value);
              recentNetworkEmits.set(`${thread_id}:${content}`, Date.now());
              if (recentNetworkEmits.size > 500) recentNetworkEmits.delete(recentNetworkEmits.keys().next().value);
              if (chrome?.runtime?.id) {
                try {
                  capturedUserId = capturedUserId || document.cookie.match(/c_user=(\d+)/)?.[1] || null;
                  const is_outgoing = !!(sender_id && capturedUserId && String(sender_id) === String(capturedUserId));
                  if (is_outgoing) markObservedOutgoing(thread_id, content);
                  const fbMsgId = packetId;
                  chrome.runtime.sendMessage({
                    type: 'NEW_MESSAGE_FROM_FB',
                    data: {
                      thread_id,
                      sender_id,
                      content,
                      is_outgoing,
                      fb_message_id: fbMsgId,
                      media_type: 'text',
                      timestamp_ms: timestampMs || null,
                      timestamp_source: action.timestamp ? 'facebook_payload' : 'realtime_fallback',
                      created_at: new Date(timestampMs).toISOString(),
                      source: 'websocket'
                    }
                  });
                } catch (err) { }
              }
            }
          });
          if (parsed.payload_push?.mutations) parsed.payload_push.mutations.forEach(mut => {
            if (mut.path?.thread_key?.fbid2 || mut.path?.thread_key?.second_fbid) {
              const thread_id = mut.path.thread_key.fbid2 || mut.path.thread_key.second_fbid;
              if (mut.args?.[0]?.body) {
                const content = mut.args[0].body;
                const sender_id = mut.args[0].actor_fbid || mut.args[0].sender_fbid;
                const tsMs = normalizeTimestampMs(mut.args[0].timestamp || Date.now());
                const packetId = networkPacketIdentity('mercury', thread_id, mut.args[0], tsMs);
                const cacheKey = packetId;
                if (!processedKeys.has(cacheKey)) {
                  processedKeys.add(cacheKey);
                  recentNetworkEmits.set(`${thread_id}:${content}`, Date.now());
                  if (recentNetworkEmits.size > 500) recentNetworkEmits.delete(recentNetworkEmits.keys().next().value);
                  try {
                    if (chrome?.runtime?.id) {
                      capturedUserId = capturedUserId || document.cookie.match(/c_user=(\d+)/)?.[1] || null;
                      const is_outgoing = !!(sender_id && capturedUserId && String(sender_id) === String(capturedUserId));
                      if (is_outgoing) markObservedOutgoing(thread_id, content);
                      if (is_outgoing) markObservedOutgoing(thread_id, content);
                      console.log(`[Content Interceptor] mercury mutation intercepted message: thread_id=${thread_id} | content="${content.substring(0, 40)}"`);
                      chrome.runtime.sendMessage({
                        type: 'NEW_MESSAGE_FROM_FB',
                        data: {
                          thread_id,
                          sender_id,
                          content,
                          is_outgoing: is_outgoing,
                          fb_message_id: packetId,
                          media_type: 'text',
                          timestamp_ms: mut.args[0].timestamp ? tsMs : null,
                          timestamp_source: mut.args[0].timestamp ? 'facebook_payload' : 'realtime_fallback',
                          created_at: new Date(tsMs).toISOString(),
                          source: 'mercury'
                        }
                      });
                    }
                  } catch (err) { }
                }
              }
            }
          });
        } catch (err) { }
      });
      return ws;
    };
  }

  // XHR interceptor
  function patchXHR() {
    if (window._fb_xhr_patched) return; window._fb_xhr_patched = true;
    const origXHROpen = XMLHttpRequest.prototype.open, origXHRSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...args) { this._fbUrl = url; return origXHROpen.call(this, method, url, ...args); };
    XMLHttpRequest.prototype.send = function (...args) {
      const urlStr = this._fbUrl?.toString?.() || '';
      if (urlStr.includes('/api/graphql/') || urlStr.includes('graphql')) tryExtractDtsgFromBody(args[0]);
      this.addEventListener('load', function () { try { if (urlStr.includes('/api/graphql/') || urlStr.includes('ajax/mercury/')) tryParseMessages(this.responseText); } catch (e) { } });
      return origXHRSend.call(this, ...args);
    };
  }

  function tryExtractDtsgFromBody(body) {
    if (!body || typeof body !== 'string') return;
    const match = body.match(/fb_dtsg=([^&\s]+)/);
    if (match) {
      const decoded = decodeURIComponent(match[1]);
      if (decoded && decoded !== capturedFbDtsg) {
        capturedFbDtsg = decoded; capturedUserId = document.cookie.match(/c_user=(\d+)/)?.[1] || capturedUserId; reportTokens(capturedFbDtsg, capturedUserId);
      }
    }
  }

  // Fetch interceptor
  function patchFetch() {
    if (window._fb_fetch_patched) return; window._fb_fetch_patched = true;
    const origFetch = window.fetch;
    window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : input?.url || '';
      if (url.includes('/api/graphql/') || url.includes('graphql')) {
        const body = init?.body; if (typeof body === 'string') tryExtractDtsgFromBody(body);
      }
      const response = await origFetch.call(this, input, init);
      try { if (url.includes('/api/graphql/') || url.includes('ajax/mercury/')) response.clone().text().then(text => { tryParseMessages(text); }).catch(() => { }); } catch (e) { }; return response;
    };
  }

  // Parse messages from XHR/Fetch response
  function tryParseMessages(text) {
    try {
      const bodyRegex = /"body":"((?:[^"\\]|\\.)*)"/g;
      const threadRegex = /"thread_fbid":"?(\d+)"?|"threadFbId":"?(\d+)"?/;
      const senderRegex = /"actorFbId":"?(\d+)"?|"sender_fbid":"?(\d+)"?/;
      const timestampRegex = /"timestamp":"?(\d+)"?|"timestamp_precise":"?(\d+)"?/;
      const threadMatch = text.match(threadRegex); if (!threadMatch) return;
      const thread_id = threadMatch[1] || threadMatch[2];
      const senderMatch = text.match(senderRegex);
      const sender_id = senderMatch ? (senderMatch[1] || senderMatch[2]) : null;
      const tsMatch = text.match(timestampRegex);
      const timestampMs = tsMatch ? normalizeTimestampMs(tsMatch[1] || tsMatch[2]) : null;
      let match, bodies = [];
      while ((match = bodyRegex.exec(text)) !== null) {
        const msgText = match[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        if (msgText && msgText.length > 0 && msgText.length < 5000) bodies.push(msgText);
      }
      if (bodies.length === 0) return;
      const content = bodies[bodies.length - 1];
      const rawMessageIdMatch = text.match(/"(?:message_id|messageId)"\s*:\s*"([^"]+)"/);
      // A generic XHR response can contain an unrelated final body. Require
      // actor and durable id; DOM/history covers any incomplete frame.
      if (!sender_id || !rawMessageIdMatch?.[1]) return;
      const packetId = networkPacketIdentity('xhr', thread_id, { message_id: rawMessageIdMatch[1] }, timestampMs);
      const cacheKey = packetId;
      if (processedKeys.has(cacheKey)) return;
      processedKeys.add(cacheKey);
      if (processedKeys.size > 500) processedKeys.delete(processedKeys.values().next().value);
      recentNetworkEmits.set(`${thread_id}:${content}`, Date.now());
      if (recentNetworkEmits.size > 500) recentNetworkEmits.delete(recentNetworkEmits.keys().next().value);
      capturedUserId = capturedUserId || document.cookie.match(/c_user=(\d+)/)?.[1] || null;
      const is_outgoing = !!(sender_id && capturedUserId && String(sender_id) === String(capturedUserId));
      if (is_outgoing) markObservedOutgoing(thread_id, content);
      try {
        if (chrome?.runtime?.id) {
          console.log(`[Content Interceptor] network_xhr intercepted message: thread_id=${thread_id} | content="${content.substring(0, 40)}"`);
          chrome.runtime.sendMessage({
            type: 'NEW_MESSAGE_FROM_FB',
            data: {
              thread_id,
              sender_id,
              content,
              is_outgoing,
              fb_message_id: packetId,
              media_type: 'text',
              timestamp_ms: timestampMs,
              timestamp_source: timestampMs ? 'facebook_payload' : 'realtime_fallback',
              created_at: new Date(timestampMs || Date.now()).toISOString(),
              source: 'network_xhr'
            }
          });
        }
      } catch (e) { }
    } catch (e) { }
  }

  // ── DOM Observer with Avatar Extraction ──────────────────────────────────────
  // Map<fbMessageId, lastForwardedIsOutgoing> rather than a plain Set: an id is
  // now stable across direction-unstable re-scans of the same message (spec
  // 045), so "already observed" alone can no longer gate resending - a re-scan
  // that disagrees on direction must still reach the server (with the SAME id)
  // so ConversationRepository.reconcileExistingMessage's hysteresis (spec 019)
  // gets a chance to resolve it, instead of being silently dropped forever.
  let lastObservedMessages = new Map();
  // Row reply có quote đã forward ít nhất một lần trong phiên extension này.
  // Backfill quote cho row cũ cần re-emit ĐÚNG MỘT LẦN (baseline + family
  // tracker chặn re-emit thường) - set này mở cửa đúng một lần rồi đóng.
  let quotedReplyForwarded = new Set();

  // Messenger mounts an article before its media URL is hydrated. Let the
  // same stable message id pass again only when its payload becomes richer.
  function domObservationSignature(parsed) {
    return [
      parsed?.is_outgoing ? 'out' : 'in',
      parsed?.media_type || 'text',
      parsed?.media_url || '',
      parsed?.content || ''
    ].join('|');
  }

  function obsDebug(info) {
    try {
      if (!chrome?.runtime?.id) return;
      chrome.runtime.sendMessage({ type: 'CONTENT_DEBUG', data: { kind: 'obs', ...info } }).catch(() => { });
    } catch (_) { }
  }

  // ===== Bản dùng thật của createBubbleFamilyTracker trong domMessageDedup.js
  // ===== (mirror chỉ để test - PHẢI ĐỒNG BỘ khi sửa).
  // bubble_idx là chỉ số VỊ TRÍ trong lần quét, không phải định danh bền vững:
  // React hydrate lại article bằng lá dir="auto tạm thời, observer bắt node lá
  // nhỏ hơn article, hay đợt re-read muộn hơn đều làm CÙNG MỘT bong bóng vật
  // lý đổi chỉ số (mid.x <-> mid.x__bubble_1) giữa các lần quét. Hai id khác
  // nhau khiến guard theo id ở dưới và UNIQUE(fb_message_id) của máy chủ cùng
  // mù -> dòng tin ma nhân đôi (hội thoại "Yến", 08-10-2026). Định danh bền
  // vững: family (mid gốc) + chữ ký + slot thứ tự chữ ký đó trong đợt quét.
  function createBubbleFamilyTracker() {
    const seen = new Map(); // "familyId\u0000sig\u0000slot" -> true
    const MAX_SEEN = 20000;
    function markSeen(key) {
      if (!key || seen.has(key)) return;
      seen.set(key, true);
      if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value);
    }
    function resolveBatch(items) {
      const results = items.map((item) => ({
        id: String(item?.proposedId ?? ''),
        key: null,
        duplicate: false
      }));
      const byFamily = new Map();
      items.forEach((item, index) => {
        const nativeId = String(item?.nativeId || '');
        if (!/^mid\./.test(nativeId)) return;
        const familyId = nativeId.replace(/__bubble_\d+$/, '');
        if (!byFamily.has(familyId)) byFamily.set(familyId, []);
        byFamily.get(familyId).push({ index, sig: String(item?.sig ?? '') });
      });
      byFamily.forEach((observations, familyId) => {
        const slots = new Map(); // sig -> slot kế tiếp
        for (const obs of observations) {
          const slot = slots.get(obs.sig) || 0;
          slots.set(obs.sig, slot + 1);
          const key = `${familyId}\u0000${obs.sig}\u0000${slot}`;
          results[obs.index].key = key;
          results[obs.index].duplicate = seen.has(key);
        }
      });
      return results;
    }
    return { resolveBatch, markSeen };
  }

  const bubbleFamilyTracker = createBubbleFamilyTracker();

  function toTrackerItems(thread_id, parsedList) {
    return parsedList.map((parsed) => ({
      nativeId: parsed.native_id,
      proposedId: makeDomMessageId(thread_id, parsed),
      sig: domObservationSignature(parsed)
    }));
  }

  function extractThreadIdFromUrl() {
    const match = document.location.href.match(/\/messages\/(?:e2ee\/)?t\/(\d+)/) ||
      document.location.href.match(/\/messages\/t\/(\d+)/);
    if (match && /^\d+$/.test(match[1])) {
      return match[1];
    }
    return null;
  }

  const EXCLUDED_PATTERNS = [
    /Messenger/i,
    /Cuộc gọi video/i,
    /Cuộc gọi thoại/i,
    /Bạn đã bỏ lỡ cuộc gọi/i,
    /Meta/i,
    /Trang chủ/i,
    /Watch/i,
    /Marketplace/i,
    /Nhóm$/i,
    /Thông báo$/i,
  ];

  // Shared bubble-text cleanup, extracted so both the per-bubble text loop
  // and the image-caption extraction below use the exact same rules.
  function cleanBubbleText(rawText) {
    let cleanText = (rawText || '').trim();
    if (!cleanText) return '';
    const filter = globalThis.FbCrmTextFilter;
    if (filter?.cleanMessageText) {
      cleanText = filter.cleanMessageText(cleanText);
    } else {
      cleanText = cleanText.replace(/^(?:Nhập,\s*|Enter,\s*)?Tin nhắn do [^\n:]+? gửi lúc [^\n:]*?(?:\b\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|sáng|chiều|tối))?[^\n:]*?:\s*|ch:\s*|\b\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|sáng|chiều|tối))?(?:[:\s]+|$))\s*/iu, '').trim();
      cleanText = cleanText.replace(/^(?:Enter,\s*|Nhập,\s*)?Message sent\b[^:\n]*(?::\d{2}[^:\n]*)?:\s*/iu, '').trim();
      cleanText = cleanText.replace(/^(?:Nhập,\s*|Enter,\s*)?Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*[^,:\n]{1,60}:\s*/iu, '').trim();
      cleanText = cleanText.replace(/^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ\s*Nhật|T[2-7]|CN),?\s*)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?(?:,?\s*(?:lúc\s+)?\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH|sáng|chiều|tối))?)?\s*:(?!\/\/)\s*/iu, '').trim();
      cleanText = cleanText.replace(/^(?:(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?),?\s*)?(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:,?\s*\d{4})?)(?:,?\s*(?:at\s+)?\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)?\s*:(?!\/\/)\s*/iu, '').trim();
      cleanText = cleanText.replace(/^Nhập,\s*/i, '').trim();
      cleanText = cleanText.replace(/^[:\s]+/, '').trim();
      const sentEmojiMatch = cleanText.match(/^[^,\n]{1,80}\s+(?:đã gửi|sent),\s*(.+)$/i);
      if (sentEmojiMatch) {
        const payload = sentEmojiMatch[1].trim();
        if (payload && !/[A-Za-zÀ-ỹ0-9]/.test(payload)) cleanText = payload;
      }
      cleanText = cleanText.replace(/(?:\n|\r|\s{2,})(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen|Nhấn Enter để gửi)\s*$/i, '').trim();
      cleanText = cleanText.replace(/^(?:\d{1,2}:\d{2}(?:\s*(?:T[2-7]|CN|AM|PM|ch|sa|chiều|sáng|tối))?|\d{1,2}\s*(?:ch|sa|am|pm|chiều|sáng|tối)|T[2-7]|CN)\s*$/i, '').replace(/(?:\n|\r)\s*(?:\d{1,2}:\d{2}(?:\s*(?:T[2-7]|CN|AM|PM|ch|sa|chiều|sáng|tối))?|\d{1,2}\s*(?:ch|sa|am|pm|chiều|sáng|tối)|T[2-7]|CN)$/i, '').trim();
      cleanText = cleanText.replace(/^\d{1,2}(?::\d{2})?\s+\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?\s*$/i, '').trim();
      cleanText = cleanText.replace(/^[:\s]+/, '').trim();
      if (/^(?:Có\s+một\s+nhãn\s+dán\s+đính\s+kèm,\s*tiêu\s+đề\s+là|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|thích)\.?$/iu.test(cleanText)) {
        return '👍';
      }
      if (/^Có\s+(?:một|\d+)\s+(?:hình\s+ảnh|ảnh|bức\s+ảnh|video|tệp|tập\s+tin|file|tệp\s+âm\s+thanh|tin\s+nhắn\s+thoại|liên\s+kết|nhãn\s+dán|nội\s+dung\s+phong\s+phú|file\s+đính\s+kèm)(?:\s+được)?\s+đính\s+kèm(?:\s*,\s*tiêu\s+đề\s+là\s+[^\n]+)?\.?$/iu.test(cleanText)
        || /^Có\s+(?:một|\d+)\s+(?:file|tệp|tập\s+tin)\s+đính\s+kèm\s+nội\s+dung\s+phong\s+phú(?:\s+được\s+đính\s+kèm)?\.?$/iu.test(cleanText)) {
        return '';
      }
    }
    return cleanText;
  }

  // Personal Messenger renders many emoji as an image/SVG;
  // they are absent from textContent. Read only short pictographic labels so
  // avatar names and accessibility prose can never become chat content.
  // NOTE: Quick-like (👍 hover button / "Thích") detection is intentionally
  // removed — the floating reaction button shares the same aria-label as a
  // real Like message, causing ghost 👍 entries in CRM every time a message
  // is sent. We no longer report quick-likes from the left side at all.
  function extractAllBubbleEmojis(container) {
    if (!container?.querySelectorAll) return [];
    const found = [];
    const visited = new Set();
    const excludeChromeSelector = 'form, [contenteditable="true"], [role="textbox"], [aria-label="Aa"], [role="contentinfo"], header, nav, [role="complementary"]';
    const candidates = container.querySelectorAll('img[alt], [role="img"][aria-label], svg[aria-label], [aria-label], [title], svg title');
    for (const element of candidates) {
      if (visited.has(element)) continue;
      visited.add(element);
      if (element.closest?.(excludeChromeSelector)) continue;
      const isTitleTag = String(element.tagName || '').toUpperCase() === 'TITLE';
      const titleOrLabelText = String(
        (isTitleTag ? element.textContent : '')
        || element.getAttribute('alt')
        || element.getAttribute('aria-label')
        || element.getAttribute('title')
        || ''
      ).trim();
      if (isTitleTag && /^(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|bi\u1ec3u t\u01b0\u1ee3ng (?:c\u1ea3m x\u00fac )?th\u00edch|thumbs?\s*up(?:\s*(?:symbol|sign|icon|sticker|emoji))?|like,\s*thumbs?\s*up)$/iu.test(titleOrLabelText)) {
        if (!element.closest?.('[role="button"], button, a')) {
          found.push('\u{1F44D}');
          continue;
        }
      }
      // Controls for Like/reaction are UI, not message content.
      if (element.matches?.('[role="button"], button, a') || element.closest?.('[role="button"], button, a')) continue;
      const value = titleOrLabelText;
      if (!value) continue;
      if (value.length <= 16 && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u20D0-\u20FF]*$/u.test(value)) { found.push(value); continue; }
      if (/^(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|bi\u1ec3u t\u01b0\u1ee3ng (?:c\u1ea3m x\u00fac )?th\u00edch|nh\u00e3n d\u00e1n th\u00edch|thumbs?\s*up(?:\s*(?:symbol|sign|icon|sticker|emoji))?|like,\s*thumbs?\s*up)$/iu.test(value)
        && (isTitleTag || element.matches?.('title, svg, img, [role="img"]') || element.closest?.('svg, [role="img"]'))) {
        found.push('\u{1F44D}');
        continue;
      }
      if (/(?:C\u00f3\s+m\u1ed9t\s+nh\u00e3n\s+d\u00e1n\s+\u0111\u00ednh\s+k\u00e8m,\s*ti\u00eau\s+\u0111\u1ec1\s+l\u00e0|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|th\u00edch)\.?/iu.test(value)) {
        found.push('\u{1F44D}');
        continue;
      }
      if (/(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|thumbs?\s*up\s*symbol)/i.test(value)
        && (isTitleTag || element.matches?.('title') || element.closest?.('svg') || /^Lúc\s+.+:\s*(?:k\u00fd hi\u1ec7u gi\u01a1 ng\u00f3n tay c\u00e1i|thumbs?\s*up\s*symbol)$/i.test(value))) { found.push('\u{1F44D}'); continue; }
      if (/^(?:Lúc\s+.+|Tin nhắn do .+ gửi lúc[^:]*|Message sent[^:]*):\s*(\u{1F44D})$/iu.test(value)) { found.push('\u{1F44D}'); continue; }
    }
    if (!found.length) {
      for (const spanEl of container.querySelectorAll('span, div')) {
        if (spanEl.children?.length > 0) continue;
        if (spanEl.closest?.('[role="button"], button, a') || spanEl.closest?.(excludeChromeSelector)) continue;
        const srTxt = String(spanEl.textContent || '').trim();
        if (!srTxt || srTxt.length > 120) continue;
        if (/^(?:C\u00f3\s+m\u1ed9t\s+nh\u00e3n\s+d\u00e1n\s+\u0111\u00ednh\s+k\u00e8m,\s*ti\u00eau\s+\u0111\u1ec1\s+l\u00e0|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|th\u00edch)\.?$/iu.test(srTxt)) {
          found.push('\u{1F44D}');
          break;
        }
      }
    }
    if (!found.length) {
      const fiberNode = container.matches?.('[data-message-id]') ? container : container.querySelector?.('[data-message-id]');
      const fiberText = readMessageFiberAttribute(fiberNode, 'text');
      if (fiberText && fiberText.length <= 16 && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u20D0-\u20FF]*$/u.test(fiberText)) {
        found.push(fiberText);
      }
    }
    // Fallback: textContent of container itself is a single pictographic character
    if (!found.length) {
      const directText = (container.textContent || '').trim();
      if (directText.length <= 4 && /^\p{Extended_Pictographic}+$/u.test(directText)) found.push(directText);
    }
    return found;
  }

  function extractBubbleEmoji(container) {
    return extractAllBubbleEmojis(container)[0] || '';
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
      || element.getAttribute('data-crm-fiber-thread') !== String(extractThreadIdFromUrl() || '')
      || element.getAttribute('data-crm-fiber-stamped') !== '1') return '';
    return element.getAttribute(`data-crm-fiber-${field}`) || '';
  }

  function isClockMinuteFragment(value, label, midTs = 0) {
    if (!value || typeof value !== 'string') return false;
    const normalized = value.trim();
    if (/^\d{1,2}(?::\d{2})?\s*(?:ch|sa|am|pm|chiều|sáng|tối)$/i.test(normalized)) return true;
    if (/^\d{1,2}:\d{2}\s*(?:T[2-7]|CN|AM|PM)?$/i.test(normalized)) return true;
    if (/^\d{1,2}(?::\d{2})?\s+\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?$/i.test(normalized)) return true;

    const fragment = normalized.replace(/\s+/g, '').match(/^(\d{1,2})(?:sáng|chiều|tối|am|pm|sa|ch)?$/i);
    if (!fragment) return false;
    if (label) {
      const timeMatch = String(label).match(/\b(\d{1,2}):(\d{2})\b/);
      if (timeMatch) {
        const valNum = Number(fragment[1]);
        if (valNum === Number(timeMatch[1]) || valNum === Number(timeMatch[2])) return true;
      }
      const hourMatch = String(label).match(/\b(\d{1,2})\s*(?:ch|sa|am|pm|chiều|sáng|tối)\b/i);
      if (hourMatch && Number(fragment[1]) === Number(hourMatch[1])) return true;
    }
    // A native timestamp alone cannot prove that a numeric payload is chrome.
    return false;
  }


  const CHAT_INFO_DRAWER_MARKER_SELECTOR = '[aria-label*="Thành viên trong đoạn chat" i], [aria-label*="Chat members" i], [aria-label*="Thành viên nhóm" i], [aria-label*="Group members" i], [aria-label*="Thông tin về đoạn chat" i], [aria-label*="Conversation information" i], [aria-label*="Chat info" i], [aria-label*="Chi tiết cuộc trò chuyện" i], [aria-label*="Tùy chỉnh đoạn chat" i], [aria-label*="Customize chat" i], [aria-label*="File phương tiện" i], [aria-label*="Media, files and links" i], [aria-label*="Quyền riêng tư và hỗ trợ" i], [aria-label*="Privacy and support" i], [aria-label*="Privacy & support" i]';
  const CHAT_INFO_ACCORDION_TEXT_RE = /^(?:Chat info|Conversation information|Customize chat|Media,?\s*files and links|Privacy\s*(?:&|and)\s*support|Thông tin về đoạn chat|Chi tiết cuộc trò chuyện|Tùy chỉnh đoạn chat|File phương tiện,?\s*file và liên kết|Quyền riêng tư và hỗ trợ)$/i;

  function hasChatInfoDrawerMarkers(container) {
    if (!container?.querySelector) return false;
    if (container.querySelector(CHAT_INFO_DRAWER_MARKER_SELECTOR)) return true;
    const hasMessagesOrComposer = Boolean(
      container.querySelector('[data-message-id], [data-scope="messages_table"], [role="log"], [role="textbox"], [contenteditable="true"]')
    );
    if (hasMessagesOrComposer) return false;
    const headings = container.querySelectorAll('span[dir="auto"], div[dir="auto"], h2, h3, h4, [role="button"] span');
    let matchedCount = 0;
    for (let i = 0; i < headings.length && i < 80; i++) {
      const txt = String(headings[i].textContent || '').trim();
      if (txt.length >= 8 && txt.length <= 45 && CHAT_INFO_ACCORDION_TEXT_RE.test(txt)) {
        matchedCount += 1;
        if (matchedCount >= 1) return true;
      }
    }
    return false;
  }

  function getChatColumnDirectionRect(mainEl, preferredLogEl) {
    const baseEl = (preferredLogEl && preferredLogEl !== mainEl) ? preferredLogEl : mainEl;
    const rawRect = baseEl?.getBoundingClientRect?.();
    if (!rawRect || rawRect.width <= 0) return rawRect;
    if (preferredLogEl && preferredLogEl !== mainEl && rawRect.width < (mainEl?.getBoundingClientRect?.()?.width || 0) - 120) {
      return rawRect;
    }
    const mainRect = mainEl?.getBoundingClientRect?.() || rawRect;
    let clampedRight = rawRect.right;
    if (mainEl) {
      const composerEl = mainEl.querySelector('[role="textbox"], [contenteditable="true"]');
      const composerContainer = composerEl?.closest?.('form') || composerEl;
      if (composerContainer) {
        let colProbe = composerContainer;
        while (colProbe && colProbe.parentElement && colProbe.parentElement !== mainEl) {
          const pr = colProbe.parentElement.getBoundingClientRect?.();
          if (pr && pr.width > 240 && pr.width < mainRect.width - 140) {
            colProbe = colProbe.parentElement;
          } else if (pr && pr.width >= mainRect.width - 40) {
            break;
          } else {
            colProbe = colProbe.parentElement;
          }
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
    const scopeRoot = boundaryRoot || el.closest?.('div[role="main"]') || document.querySelector('div[role="main"]') || document.body;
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

  function isSingleMessageWrapper(wrapper) {
    if (!wrapper) return false;
    if (wrapper.querySelector?.('[role="log"], [role="grid"]') || hasChatInfoDrawerMarkers(wrapper)) return false;
    const nestedRows = wrapper.querySelectorAll?.('div[role="row"], div[role="article"]');
    return !nestedRows || nestedRows.length === 0;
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

  function parseMessagesFromDOMNode(node, isRealtime = false, nativeUnit = false) {
    if (!node || node.nodeType !== 1) return [];

    // ── Composer/UI exclusion tuyệt đối ──
    const COMPOSER_EXCLUDE = 'form, [contenteditable="true"], [role="textbox"], [aria-label="Aa"], [aria-label="Tin nhắn"], [aria-label*="composer"], [aria-label*="Soạn"], [role="contentinfo"], header, nav, [role="complementary"], [aria-label*="Thông tin về đoạn chat"], [aria-label*="Conversation information"], [aria-label*="Chi tiết cuộc trò chuyện"]';

    // Đảm bảo node nằm trong vùng chat trung tâm main, không nằm trong composer/header/nav
    const inMain = node.closest?.('div[role="main"]');
    const inComposer = node.closest?.(COMPOSER_EXCLUDE);
    if (!inMain || inComposer || isInsideChatInfoDrawer(node, inMain)) return [];

    const activeLogInMain = inMain.querySelector?.('[role="log"]');
    if (
      activeLogInMain
      && activeLogInMain.querySelector?.('[data-message-id], div[role="row"], div[role="article"]')
      && node !== activeLogInMain
      && node.contains(activeLogInMain)
      && !node.closest?.('div[role="article"], div[role="row"], [data-message-id]')
    ) {
      node = activeLogInMain;
    }

    // ── Xác minh node thuộc hoặc chứa message row thật ──
    // Facebook đã chuyển message container từ role="row" sang role="article"
    // (xác nhận qua live DOM inspection 2026-08-13) - một tin ảnh có caption
    // hiển thị caption và <img> dưới dạng 2 node con riêng biệt của cùng 1
    // article; MutationObserver chỉ báo node vừa thêm (thường là node caption
    // nhỏ), nên phải leo lên article mới thấy được cả <img> anh em của nó.
    const rawDirectArticle = node.closest?.('div[role="article"]');
    const safeDirectArticle = isSingleMessageWrapper(rawDirectArticle) ? rawDirectArticle : null;
    const rawDirectRow = node.closest?.('div[role="row"]');
    const safeDirectRow = isSingleMessageWrapper(rawDirectRow) ? rawDirectRow : null;
    const directRowMatch = nativeUnit ? node : (safeDirectArticle || safeDirectRow || node.closest?.('[data-message-id]'));
    if (!nativeUnit && directRowMatch) {
      const units = splitNativeMessageRow(directRowMatch);
      if (units.length > 1) return units.flatMap(unit => parseMessagesFromDOMNode(unit, isRealtime, true));
    }
    if (!directRowMatch && node.querySelectorAll) {
      const nestedRows = Array.from(node.querySelectorAll('div[role="article"], div[role="row"]')).filter((r) => (
        !r.closest?.(COMPOSER_EXCLUDE)
        && !isInsideChatInfoDrawer(r, inMain)
        && isSingleMessageWrapper(r)
      ));
      if (nestedRows.length > 1 || (nestedRows.length === 1 && (hasChatInfoDrawerMarkers(node) || node.querySelector?.('[role="log"], [role="grid"]')))) {
        let combined = [];
        for (const row of nestedRows) {
          combined = combined.concat(parseMessagesFromDOMNode(row, isRealtime));
        }
        return combined;
      }
      const nestedUnits = Array.from(node.querySelectorAll('[data-message-id]')).filter((unit) => {
        if (unit.closest?.(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(unit, inMain)) return false;
        const parentUnit = unit.parentElement?.closest?.('[data-message-id]');
        return !parentUnit || !node.contains(parentUnit);
      });
      if (nestedUnits.length > 1 || (nestedUnits.length === 1 && (hasChatInfoDrawerMarkers(node) || node.querySelector?.('[role="log"], [role="grid"]')))) {
        let combined = [];
        for (const unit of nestedUnits) {
          combined = combined.concat(parseMessagesFromDOMNode(unit, isRealtime));
        }
        return combined;
      }
    }
    const messageRow = directRowMatch || node;
    const rowEmojiList = extractAllBubbleEmojis(messageRow);
    let rowEmojiContent = rowEmojiList[0] || '';

    // ── STALE DOM GUARD (Self-Tagging Marker) ──
    if (messageRow && messageRow.dataset) {
      const currentUrlThreadId = extractThreadIdFromUrl();
      if (currentUrlThreadId) {
        for (let tagged = messageRow; tagged; tagged = tagged.parentElement) {
          if (tagged.dataset?.crmThreadId && tagged.dataset.crmThreadId !== currentUrlThreadId) return [];
        }
        if (Array.from(messageRow.querySelectorAll('[data-crm-thread-id]'))
          .some((tagged) => tagged.dataset.crmThreadId !== currentUrlThreadId)) return [];
      }
      if (currentUrlThreadId) {
        messageRow.dataset.crmThreadId = currentUrlThreadId;
      }
    }

    // ── Media detection (ảnh gửi/nhận trên Messenger cá nhân) ──
    // Live DOM inspection (2026-08-13, real sent-photo message) found the
    // photo <img>'s alt is always the fixed UI action label "Mở ảnh" ("Open
    // photo") - not empty, and not a description. An avatar/read-receipt
    // <img> next to a bubble always carries the contact's real name instead
    // (e.g. alt="Thu Oanh Nguyen" or "Thu Oanh Nguyen đã xem lúc..."), so
    // matching on this fixed label (rather than "alt is empty", which does
    // NOT hold here) reliably tells a sent/received photo apart from an
    // avatar without ever matching a real name. The <img> src for a
    // just-sent photo is often an inline `data:image/...;base64,...`
    // thumbnail rather than a real fbcdn/scontent URL - only forward src as
    // media_url when it's a real CDN link (an unusable, multi-KB data: URI
    // has no value to the backend, which never uses this value for
    // confirmation matching - only media_type - and would just waste a
    // failed download attempt in MediaDownloader).
    //
    // Checked BEFORE the aria-label-based hasMessageLabel gate below and
    // used to bypass it entirely when a photo is found: live testing showed
    // an image-only row's accessibility label (the "Tin nhắn do ... gửi
    // lúc" helper text) is not always present yet at the exact moment
    // MutationObserver's callback fires - React appears to hydrate it a
    // beat after inserting the <img> itself - so gating on that label made
    // every real-time photo detection silently miss (return []) while the
    // *separate*, later-arriving caption-only row (which has its own label
    // already attached) went through fine. The <img alt="Mở ảnh"> itself is
    // static markup set at creation time, not hydrated later, so it doesn't
    // have this race and is sufficient proof on its own that this is a real
    // message row, not composer/avatar/unrelated UI.
    const OPEN_PHOTO_ALT_PATTERN = /^(?:Mở ảnh|Xem ảnh|Open photo|View photo)$/i;
    const OPEN_VIDEO_LABEL_PATTERN = /^(?:(?:ph\u00e1t|m\u1edf|xem|play|open|watch)\s+video\b|(?:ph\u00e1t|play)$)/i;
    let isPhotoMessage = false;
    let isVideoMessage = false;
    let mediaUrl = null;
    let videoBlobSource = null;
    const mediaItems = [];
    const seenMediaEls = new Set();
    const rowVideos = messageRow.querySelectorAll?.('video') || [];
    for (const video of rowVideos) {
      if (video.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(video, inMain)) continue;
      const label = (video.getAttribute('aria-label') || video.getAttribute('title') || '').trim();
      const sourceCandidates = [
        video.currentSrc,
        video.getAttribute('src'),
        ...Array.from(video.querySelectorAll('source[src]')).map((source) => source.getAttribute('src'))
      ].filter(Boolean);
      const source = sourceCandidates.find((candidate) => /^https?:\/\//i.test(candidate)) || sourceCandidates[0] || '';
      if (!source && isRealtime && video.getAttribute('data-crm-vid-hooked') !== '1') {
        video.setAttribute('data-crm-vid-hooked', '1');
        const triggerReparse = () => { try { setTimeout(reconcileLatestIncomingMessages, 80); } catch (_) { } };
        video.addEventListener('loadedmetadata', triggerReparse, { once: true });
        video.addEventListener('loadeddata', triggerReparse, { once: true });
      }
      if (source || OPEN_VIDEO_LABEL_PATTERN.test(label) || video.closest('[aria-label*="video" i]') || video.parentElement) {
        if (seenMediaEls.has(video)) continue;
        seenMediaEls.add(video);
        isVideoMessage = true;
        const poster = video.poster || video.getAttribute('poster') || '';
        const itemUrl = /^https?:\/\//i.test(source)
          ? source
          : (/^(?:https?:\/\/|data:image\/)/i.test(poster) ? poster : null);
        const itemBlobUrl = /^blob:/i.test(source) ? source : (/^blob:/i.test(poster) ? poster : null);
        if (!mediaUrl && itemUrl) mediaUrl = itemUrl;
        if (!videoBlobSource && itemBlobUrl) videoBlobSource = itemBlobUrl;
        mediaItems.push({
          mediaType: 'video',
          mediaUrl: itemUrl,
          blobUrl: itemBlobUrl,
          element: video
        });
      }
    }
    if (!isVideoMessage) {
      const videoControl = Array.from(messageRow.querySelectorAll?.('[role="button"][aria-label], button[aria-label], [role="img"][aria-label], [aria-label], a[href]') || []).find((element) => {
        if (element.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(element, inMain)) return false;
        const label = (element.getAttribute('aria-label') || element.getAttribute('title') || '').trim();
        if (/(?:cu\u1ed9c g\u1ecdi|video call|call video|g\u1ecdi video|b\u1eaft \u0111\u1ea7u g\u1ecdi)/i.test(label)) return false;
        const href = element.getAttribute('href') || '';
        return OPEN_VIDEO_LABEL_PATTERN.test(label) || /\/(?:watch|videos|reel)\//i.test(href) || /\.mp4(?:\?|$)/i.test(href);
      });
      if (videoControl) {
        isVideoMessage = true;
        const href = videoControl.href || videoControl.getAttribute('href') || '';
        let posterImg = null;
        for (const candImg of (messageRow.querySelectorAll?.('img[src]') || [])) {
          if (candImg.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(candImg, inMain)) continue;
          const cRect = candImg.getBoundingClientRect?.();
          const cw = Number(cRect?.width || candImg.naturalWidth || 0);
          const ch = Number(cRect?.height || candImg.naturalHeight || 0);
          const cSrc = candImg.currentSrc || candImg.getAttribute('src') || '';
          if (cSrc && (cw >= 72 || /^blob:/i.test(cSrc)) && !(cw > 0 && cw <= 68 && ch > 0 && ch <= 68)) {
            posterImg = candImg;
            break;
          }
        }
        if (posterImg) seenMediaEls.add(posterImg);
        const fiberStampedVideo = messageRow.getAttribute?.('data-crm-video-url')
          || messageRow.querySelector?.('[data-crm-video-url]')?.getAttribute?.('data-crm-video-url')
          || '';
        const fiberStampedPoster = messageRow.getAttribute?.('data-crm-poster-url')
          || messageRow.querySelector?.('[data-crm-poster-url]')?.getAttribute?.('data-crm-poster-url')
          || '';
        const posterSrc = posterImg ? (posterImg.currentSrc || posterImg.getAttribute('src') || '') : fiberStampedPoster;
        const directMp4 = /^https?:\/\/.*\.mp4(?:\?|$)/i.test(href)
          ? href
          : (/^https?:\/\//i.test(fiberStampedVideo) ? fiberStampedVideo : null);
        const itemUrl = directMp4 || (/^(?:https?:\/\/|data:image\/)/i.test(posterSrc) ? posterSrc : null);
        const itemBlobUrl = /^blob:/i.test(fiberStampedVideo)
          ? fiberStampedVideo
          : (!itemUrl && /^blob:/i.test(posterSrc) ? posterSrc : null);
        if (!mediaUrl && itemUrl) mediaUrl = itemUrl;
        if (!videoBlobSource && itemBlobUrl) videoBlobSource = itemBlobUrl;
        mediaItems.push({
          mediaType: 'video',
          mediaUrl: itemUrl,
          blobUrl: itemBlobUrl,
          element: posterImg || videoControl
        });
      }
    }

    const rowImgs = messageRow.querySelectorAll?.('img[src]') || [];
    for (const img of rowImgs) {
      if (seenMediaEls.has(img)) continue;
      if (img.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(img, inMain)) continue;
      if (img.closest('[aria-label*="đã xem" i], [aria-label*="seen by" i], [aria-label*="cảm xúc" i], [aria-label*="reaction" i], svg')) continue;
      const src = img.currentSrc || img.getAttribute('src') || '';
      const alt = (img.getAttribute('alt') || '').trim();
      const isOpenPhotoAlt = Boolean(src && OPEN_PHOTO_ALT_PATTERN.test(alt));
      const isSeenOrAvatarAlt = !isOpenPhotoAlt && (
        /(?:đã xem|seen by|\bseen\b|ảnh đại diện|profile picture|avatar)/i.test(alt)
        || /(?:cảm xúc|reaction)/i.test(alt)
        || Boolean(img.closest?.('[aria-label*="đã xem" i], [aria-label*="seen by" i], [aria-label*="cảm xúc" i], [aria-label*="reaction" i]'))
      );
      if (isSeenOrAvatarAlt) continue;
      if (!isOpenPhotoAlt && /transparent|blank|\/emoji\.php|\/rsrc\.php|\/images\/emoji|\/reaction/i.test(src)) continue;
      const attrW = Number(img.getAttribute('width') || 0);
      const attrH = Number(img.getAttribute('height') || 0);
      const hasSmallHtmlAttr = !isOpenPhotoAlt && ((attrW > 0 && attrW <= 48) || (attrH > 0 && attrH <= 48));
      const rect = img.getBoundingClientRect?.();
      const rectW = Number(rect?.width || 0);
      const rectH = Number(rect?.height || 0);
      const hasVisibleLayout = rectW > 0 && rectH > 0;
      const width = hasVisibleLayout ? rectW : (isOpenPhotoAlt ? Number(img.naturalWidth || 0) : 0);
      const height = hasVisibleLayout ? rectH : (isOpenPhotoAlt ? Number(img.naturalHeight || 0) : 0);
      if (src && !hasSmallHtmlAttr && width === 0 && height === 0 && isRealtime && img.getAttribute('data-crm-load-hooked') !== '1') {
        img.setAttribute('data-crm-load-hooked', '1');
        img.addEventListener('load', () => {
          try { setTimeout(reconcileLatestIncomingMessages, 60); } catch (_) { }
        }, { once: true });
      }
      const contactLower = String(contactNameStr || '').trim().toLowerCase();
      const isNamedAvatar = Boolean(!isOpenPhotoAlt && contactLower && alt.toLowerCase().includes(contactLower));
      let isCircularAvatar = false;
      if (!isOpenPhotoAlt) {
        try {
          for (const node of [img, img.parentElement]) {
            if (!node) continue;
            const br = String(window.getComputedStyle?.(node)?.borderRadius || '').trim();
            if (br === '50%' || /^999\d*px$/i.test(br) || parseFloat(br) >= 999) {
              isCircularAvatar = true;
              break;
            }
            if (hasVisibleLayout && Math.abs(rectW - rectH) <= 2 && rectW <= 64) {
              const px = Number.parseFloat(br);
              if (Number.isFinite(px) && px >= rectW * 0.45) {
                isCircularAvatar = true;
                break;
              }
            }
          }
        } catch (_) {}
      }
      const isFbAvatarCdnUrl = !isOpenPhotoAlt && /(?:t39\.30808-1|\/(?:p|s)(?:14|16|24|28|32|36|40|48|50|60|64|80|100)x(?:14|16|24|28|32|36|40|48|50|60|64|80|100)\b|_s(?:14|16|24|28|32|36|40|48|50|60|64|80|100)x(?:14|16|24|28|32|36|40|48|50|60|64|80|100)\b)/i.test(src);
      const isSmallAvatarOrIcon = hasSmallHtmlAttr || isCircularAvatar || isNamedAvatar || isFbAvatarCdnUrl || (width > 0 && height > 0 && width <= 48 && height <= 48);
      const isExternalLinkCardImg = Boolean(img.closest('a[href*="l.facebook.com"], a[href*="drive.google.com"], a[href*="docs.google.com"], a[href*="youtube.com"], a[href*="youtu.be"]'));
      const isBlobAttachmentImg = Boolean(/^blob:/i.test(src) && !isSmallAvatarOrIcon && !img.closest('svg'));
      const isLargePhoto = Boolean(src && !isSmallAvatarOrIcon && !isExternalLinkCardImg && ((hasVisibleLayout && width >= 52 && height >= 52) || isBlobAttachmentImg));
      if (isOpenPhotoAlt || isLargePhoto) {
        seenMediaEls.add(img);
        const itemUrl = /^(?:https?:\/\/|data:image\/)/i.test(src) ? src : null;
        const itemBlobUrl = !itemUrl && /^blob:/i.test(src) ? src : null;
        // If a <video> in this same row exists, check if this <img> is the video's poster/overlay thumbnail
        if (isVideoMessage) {
          const matchingVidItem = mediaItems.find((m) => {
            if (m.mediaType !== 'video') return false;
            if (!m.mediaUrl && !m.blobUrl) return true;
            const vr = m.element?.getBoundingClientRect?.();
            if (!vr || !rect || vr.width <= 0 || rect.width <= 0) return true;
            const overlapX = Math.max(0, Math.min(vr.right, rect.right) - Math.max(vr.left, rect.left));
            const overlapY = Math.max(0, Math.min(vr.bottom, rect.bottom) - Math.max(vr.top, rect.top));
            const minArea = Math.max(1, Math.min(vr.width * vr.height, rect.width * rect.height));
            return (overlapX * overlapY) / minArea >= 0.45;
          });
          if (matchingVidItem) {
            if (!matchingVidItem.mediaUrl && itemUrl) matchingVidItem.mediaUrl = itemUrl;
            if (!matchingVidItem.blobUrl && itemBlobUrl) matchingVidItem.blobUrl = itemBlobUrl;
            if (!mediaUrl && itemUrl) mediaUrl = itemUrl;
            if (!videoBlobSource && itemBlobUrl) videoBlobSource = itemBlobUrl;
            continue;
          }
        }
        // Deduplicate layered <img> elements (e.g. E2EE blurred backdrop + foreground image of the same single photo)
        const overlappingImgItem = mediaItems.find((m) => {
          if (m.mediaType !== 'image') return false;
          if ((itemUrl && m.mediaUrl === itemUrl) || (itemBlobUrl && m.blobUrl === itemBlobUrl)) return true;
          const mr = m.element?.getBoundingClientRect?.();
          if (!mr || !rect || mr.width <= 0 || rect.width <= 0) return false;
          const overlapX = Math.max(0, Math.min(mr.right, rect.right) - Math.max(mr.left, rect.left));
          const overlapY = Math.max(0, Math.min(mr.bottom, rect.bottom) - Math.max(mr.top, rect.top));
          const minArea = Math.max(1, Math.min(mr.width * mr.height, rect.width * rect.height));
          return (overlapX * overlapY) / minArea >= 0.55;
        });
        if (overlappingImgItem) {
          if (!overlappingImgItem.mediaUrl && itemUrl) overlappingImgItem.mediaUrl = itemUrl;
          if (!overlappingImgItem.blobUrl && itemBlobUrl) overlappingImgItem.blobUrl = itemBlobUrl;
          continue;
        }
        isPhotoMessage = true;
        if (!mediaUrl && itemUrl) mediaUrl = itemUrl;
        mediaItems.push({
          mediaType: 'image',
          mediaUrl: itemUrl,
          blobUrl: itemBlobUrl,
          element: img
        });
      }
    }

    if (!isPhotoMessage && !isVideoMessage) {
      const bgEls = messageRow.querySelectorAll?.('[role="img"][style*="background-image"], div[style*="background-image"]') || [];
      for (const bgEl of bgEls) {
        if (seenMediaEls.has(bgEl)) continue;
        if (bgEl.closest(COMPOSER_EXCLUDE) || isInsideChatInfoDrawer(bgEl, inMain)) continue;
        const style = String(bgEl.getAttribute?.('style') || '');
        const match = style.match(/background-image\s*:\s*url\((['"]?)(https?:\/\/[^'")]+)\1\)/i);
        if (!match) continue;
        const bgUrl = match[2];
        if (/(?:369239263222822|369239343222814|369239383222810|like_sticker|thumbs-up|thumbsup)/i.test(bgUrl)) continue;
        const rect = bgEl.getBoundingClientRect?.();
        const width = Number(rect?.width || 0);
        const height = Number(rect?.height || 0);
        if (width < 48 || height < 48) continue;
        seenMediaEls.add(bgEl);
        isPhotoMessage = true;
        if (!mediaUrl) mediaUrl = bgUrl;
        mediaItems.push({
          mediaType: 'image',
          mediaUrl: bgUrl,
          blobUrl: null,
          element: bgEl
        });
      }
    }

    const rowAriaLabel = messageRow.getAttribute?.('aria-label') || '';
    const childMsgEl = !rowAriaLabel ? (messageRow.querySelector?.('[data-scope="messages_table"][aria-label], [aria-roledescription="tin nhắn"][aria-label], [data-message-id][aria-label]') || messageRow.querySelector?.('[aria-label*="Tin nhắn do"], [aria-label*="Message sent"], [aria-label^="Lúc "]')) : null;
    let effectiveLabel = rowAriaLabel || (childMsgEl?.getAttribute?.('aria-label') || '');

    const hasMessageLabel = /Tin nhắn do .+ gửi lúc|Message sent by|Message sent \d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s+by|^Lúc\s+.+?,\s*.+?:|You sent|Bạn đã gửi/i.test(effectiveLabel);
    // [data-message-id] checked first: live DOM inspection (spec 043) found it's
    // the reliable current-structure marker, set on the row at insertion time -
    // unlike the aria-label above, which React hydrates a beat later. Checking
    // it first means a message row already has a STABLE native_id on the very
    // first (label-not-yet-hydrated) MutationObserver pass, not just the second.
    const nativeIdEl = messageRow.matches?.('[data-message-id]') ? messageRow
      : messageRow.querySelector?.('[data-message-id], [data-id], [id^="mid."]');
    // Facebook commonly puts the native id on messageRow itself during the
    // first render. querySelector() above only searches descendants; include
    // the row so the first incoming message is captured immediately instead
    // of waiting for a second message to trigger a React re-render.
    const hasNativeId = !!nativeIdEl || messageRow.hasAttribute?.('data-message-id') ||
      messageRow.hasAttribute?.('data-id') || String(messageRow.id || '').startsWith('mid.');
    const rowBannerText = (messageRow.textContent || '').replace(/\s+/g, ' ').trim();
    if (!hasNativeId && /(?:Các bạn không phải là bạn bè trên Facebook|You(?:'re| are) not friends on Facebook|Các bạn (?:chưa|không) kết nối trên Messenger)/i.test(rowBannerText)) {
      return [];
    }

    if (!hasMessageLabel && !hasNativeId && !isPhotoMessage && !isVideoMessage && !rowEmojiContent) return []; // Không phải message row

    const rawText = (node.textContent || '').trim();
    if (!isPhotoMessage && !isVideoMessage) {
      if (!rawText && !rowEmojiContent && !hasMessageLabel) return [];

      for (const pat of EXCLUDED_PATTERNS) {
        if (pat.test(rawText)) return [];
      }
    }

    // ── Tìm tất cả leaf bubbles ──
    const searchRoot = messageRow || node;
    const isVisuallyHiddenScreenReaderNode = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.getAttribute?.('aria-hidden') === 'true' || el.getAttribute?.('data-crm-sr-hidden') === '1') return true;
      if (el.closest?.('[aria-hidden="true"], [data-crm-sr-hidden="1"]')) return true;
      if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
      if (el.isConnected === false) return false;
      let cur = el;
      let depth = 0;
      while (cur && cur !== searchRoot && cur !== document.body && depth < 8) {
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
    };
    const bubbleSearchRoot = (nativeIdEl && searchRoot !== nativeIdEl && hasChatInfoDrawerMarkers(searchRoot))
      ? nativeIdEl
      : searchRoot;
    const allBubbles = bubbleSearchRoot.querySelectorAll?.('div[dir="auto"], span[dir="auto"]');
    const visibleBubbles = [];
    if (allBubbles && allBubbles.length > 0) {
      for (const b of allBubbles) {
        if (b.closest(COMPOSER_EXCLUDE)) continue;
        if (isInsideChatInfoDrawer(b, inMain)) continue;
        if (nativeIdEl && b.closest?.('[data-message-id]') && b.closest('[data-message-id]') !== nativeIdEl) continue;
        if (isVisuallyHiddenScreenReaderNode(b)) continue;
        visibleBubbles.push(b);
      }
    }
    // An inline @mention or link (<a href><span dir="auto">@Name</span></a>)
    // inside a message <div dir="auto"> must not cause leafBubbles to discard
    // the outer message bubble and then drop the link span, erasing the message.
    const filteredVisibleBubbles = keepInlineText(visibleBubbles).filter((b) => {
      if (!b.closest('a[href]')) return true;
      return !visibleBubbles.some((other) => other !== b && other.contains(b) && !other.closest('a[href]'));
    });
    const leafBubbles = filteredVisibleBubbles.filter((b) => !filteredVisibleBubbles.some((other) => other !== b && b.contains(other)));

    if (leafBubbles.length === 0) {
      if (searchRoot.matches?.('div[dir="auto"], span[dir="auto"]') && !isVisuallyHiddenScreenReaderNode(searchRoot) && !searchRoot.querySelector('div[dir="auto"], span[dir="auto"]')) {
        if (!searchRoot.closest(COMPOSER_EXCLUDE)) {
          leafBubbles.push(searchRoot);
        }
      }
    }

    let finalBubbles = leafBubbles;
    if (finalBubbles.length > 1 && finalBubbles.some((b) => !b.closest('a[href]'))) {
      finalBubbles = finalBubbles.filter((b) => !b.closest('a[href]'));
    }
    if (isRealtime) {
      // Filter visual bubbles to avoid clones, hidden texts, or accessibility wrappers
      finalBubbles = finalBubbles.filter(b => {
        if (isVisuallyHiddenScreenReaderNode(b)) return false;
        const rects = b.getClientRects();
        if (!rects || rects.length === 0) return false;
        const rect = b.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = window.getComputedStyle(b);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        return true;
      });
    }

    // H2 (2026-11-09): KHÔNG return sớm khi finalBubbles rỗng — row bubble
    // phức tạp (nhiều dòng + unfurl link + file đính kèm) có thể không nhặt
    // được lá dir=auto nào; fallback aria-label phía dưới còn cứu được text.
    let sender_name = '';
    let labelSenderName = '';
    let is_outgoing = false;
    // Nguồn bằng chứng chiều: server chỉ chấp nhận heal/sửa chiều row cũ
    // khi quan sát đến từ geometry quyết đoán (bong bóng rõ trái/phải), không
    // nhận nhãn tên — 2 acc trùng tên làm nhãn "do Lê Văn Khang gửi" mơ hồ.
    let direction_evidence = '';

    const mainContainerEl = messageRow.closest?.('div[role="main"]') || document.querySelector('div[role="main"]');
    const contactNameEl = mainContainerEl?.querySelector?.('header h1, header h2, [aria-level="1"]')
      || document.querySelector('header h1, header h2');
    const rawContactHeader = contactNameEl ? String(contactNameEl.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim() : '';
    const cleanedHeaderName = globalThis.FbCrmTextFilter?.cleanContactName
      ? globalThis.FbCrmTextFilter.cleanContactName(rawContactHeader, '')
      : rawContactHeader.replace(/^(?:Active\s+now|Active\s+recently|Active\s+\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w)(?:\s+ago)?|Đang\s+hoạt\s+động)\s*(?=[\p{L}])/iu, '').trim();
    const contactNameStr = /^(?:Đoạn chat|Chats|Tin nhắn|Messages|Khách hàng)$/i.test(cleanedHeaderName) ? '' : cleanedHeaderName;
    const CALL_CARD_HEADER_RE = /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call(?:\s+\d{1,2}(?::\d{2}){1,2}\s*(?:am|pm)?)?$|^(?:missed\s+call|call\s+ended|no\s+answer)$|^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi(?:\s+(?:thoại|video|âm\s*thanh|nhỡ|bị\s*lỡ)){0,2}$/iu;

    const isMissedCallContent = /nhỡ|bỏ lỡ|missed/i.test(effectiveLabel || (node && node.textContent) || '');

    if (isMissedCallContent) {
      is_outgoing = false;
      sender_name = contactNameStr || 'Khách hàng';
      direction_evidence = 'call_label';
    } else if (/do Bạn gửi|Tin nhắn do Bạn gửi lúc|Bạn đã gửi|sent by you|You sent|Message sent by you/i.test(effectiveLabel)) {
      is_outgoing = true;
      sender_name = 'Bạn';
      direction_evidence = 'label_you';
    } else {
      // Nhãn EN mới của Messenger: "Message sent 12:10 PM by <Tên>: <nội dung>"
      // (thời gian TRƯỚC "by" — regex cũ "Message sent by X at" không khớp ->
      // tin khách rơi xuống đoán hình học và bị lật thành outgoing khi cửa sổ
      // ẩn, reproduce 2026-11-03 12:10).
      const nameMatch = effectiveLabel.match(/Tin nhắn do ([^]+?) gửi lúc/i)
        || effectiveLabel.match(/Message sent by ([^]+?) at/i)
        || effectiveLabel.match(/Message sent [^]*? by ([^:]+?):/i);
      if (nameMatch) {
        const rawSender = nameMatch[1].trim();
        if (/^(?:Bạn|You)$/i.test(rawSender)) {
          is_outgoing = true;
          sender_name = 'Bạn';
          direction_evidence = 'label_you';
        } else {
          is_outgoing = false;
          sender_name = rawSender;
          direction_evidence = 'label_name';
          // Tên giải từ aria-label của tin NHÓM - nhánh realtime bên dưới ghi
          // đè sender_name thành tên nhóm, nhưng bubble nhãn tên trần cạnh
          // bubble thật vẫn cần tên này để nhận diện (reproduce 2026-10-11:
          // nhóm Bi-aaaaaaa dính hàng loạt row tên trần "Tiến Quang"/"Linh").
          labelSenderName = rawSender;
        }
      } else {
        const mainEl = messageRow.closest?.('div[role="main"]')
          || document.querySelector('div[role="main"]');
        const logEl = messageRow.closest?.('[role="log"], [role="grid"]')
          || mainEl?.querySelector?.('[role="log"], [role="grid"]')
          || mainEl;
        const logRect = getChatColumnDirectionRect(mainEl, logEl);

        const contactLower = contactNameStr ? contactNameStr.toLowerCase() : '';
        const hasContactAvatar = (contactLower ? !!(
          Array.from(messageRow.querySelectorAll('img[alt], div[role="img"][aria-label], img[aria-label]')).some(el => {
            const alt = (el.getAttribute('alt') || el.getAttribute('aria-label') || '').trim();
            if (el.closest(COMPOSER_EXCLUDE)) return false;
            if (/đã xem|seen by/i.test(alt)) return false;
            const altLower = alt.toLowerCase();
            if (!altLower || altLower.length < 2) return false;
            const nameMatched = altLower.includes(contactLower) || (altLower.length >= 3 && contactLower.includes(altLower));
            if (!nameMatched) return false;
            const r = el.getBoundingClientRect?.();
            if (r && r.width > 0 && (r.width < 20 || r.width > 64 || r.height < 20 || r.height > 64)) return false;
            if (logRect?.width > 0 && r && r.width > 0) {
              const leftGap = r.left - logRect.left;
              const rightGap = logRect.right - r.right;
              return leftGap >= -8 && leftGap <= 96 && leftGap < rightGap;
            }
            return true;
          })
        ) : false) || Boolean(logRect?.width > 0 && Array.from(messageRow.querySelectorAll('img[src], svg image')).some((img) => {
          if (img.closest(COMPOSER_EXCLUDE)) return false;
          const alt = (img.getAttribute('alt') || '').trim();
          if (OPEN_PHOTO_ALT_PATTERN.test(alt) || /đã xem|seen by/i.test(alt)) return false;
          const measureEl = img.tagName?.toLowerCase() === 'image' ? (img.closest('svg') || img) : img;
          const r = measureEl.getBoundingClientRect?.();
          if (!r || r.width < 20 || r.width > 64 || r.height < 20 || r.height > 64) return false;
          const leftGap = r.left - logRect.left;
          const rightGap = logRect.right - r.right;
          return leftGap >= -8 && leftGap <= 96 && leftGap < rightGap;
        }));

        const fiberDirNode = (messageRow?.matches?.('[data-message-id]') ? messageRow : null) || nativeIdEl;
        const fiberOutgoingAttr = readMessageFiberAttribute(fiberDirNode, 'outgoing');
        if (fiberOutgoingAttr === '0' || fiberOutgoingAttr === '1') {
          is_outgoing = fiberOutgoingAttr === '1';
          sender_name = is_outgoing ? 'Bạn' : (readMessageFiberAttribute(fiberDirNode, 'sender') || contactNameStr);
          direction_evidence = 'fiber';
        } else if (hasContactAvatar) {
          is_outgoing = false;
          sender_name = contactNameStr;
          direction_evidence = 'avatar';
        } else {
          let targetNode = messageRow || node;
          if (isVideoMessage || isPhotoMessage) {
            const mediaEl = mediaItems[0]?.element || messageRow.querySelector?.('video');
            if (mediaEl) {
              const mediaRect = mediaEl.getBoundingClientRect?.();
              if (mediaRect && mediaRect.width > 0 && mediaRect.height > 0) targetNode = mediaEl;
            }
          } else if (finalBubbles.length > 0) {
            const textBubbleEl = finalBubbles.find((el) => {
              const r = el?.getBoundingClientRect?.();
              if (!r || r.width <= 0 || r.height <= 0) return false;
              const leafText = String(el.textContent || '').trim();
              if (!leafText) return false;
              if (/Enter,\s*(?:Message sent by|Tin nhắn do)/i.test(leafText) || /^(?:You sent|Message sent|Tin nhắn do|Enter,)/i.test(leafText)) return false;
              return !logRect?.width || r.width < logRect.width * 0.9;
            });
            if (textBubbleEl) targetNode = textBubbleEl;
          } else if (finalBubbles.length === 0) {
            const iconVisualEl = Array.from(messageRow.querySelectorAll?.('svg, img[alt], [role="img"]') || []).find((el) => {
              if (el.closest(COMPOSER_EXCLUDE) || el.closest('[role="button"], button, a, h3, h4, header, nav')) return false;
              if (el.tagName?.toLowerCase() === 'svg' && el.querySelector('image, img, mask, pattern, foreignObject')) return false;
              const r = el.getBoundingClientRect?.();
              return r && r.width >= 20 && r.width <= 140 && r.height >= 20 && r.height <= 140;
            });
            if (iconVisualEl) targetNode = iconVisualEl;
          }
          if (logRect && logRect.width > 0 && targetNode && typeof targetNode.getBoundingClientRect === 'function') {
            const nodeRect = targetNode.getBoundingClientRect();
            if (nodeRect.width > 0) {
              direction_evidence = 'geometry';
              const leftGap = Math.max(0, nodeRect.left - logRect.left);
              const rightGap = Math.max(0, logRect.right - nodeRect.right);
              const isCompactVisualTarget = isVideoMessage || isPhotoMessage || targetNode !== (messageRow || node);
              if (isCompactVisualTarget) {
                if (leftGap <= 96 && leftGap < rightGap) {
                  is_outgoing = false;
                } else if (rightGap <= Math.max(96, logRect.width * 0.22) && rightGap < leftGap) {
                  is_outgoing = true;
                } else {
                  const nodeCenter = nodeRect.left + nodeRect.width / 2;
                  const logCenter = logRect.left + logRect.width * 0.55;
                  is_outgoing = nodeCenter > logCenter;
                }
              } else {
                const nodeCenter = nodeRect.left + nodeRect.width / 2;
                const logCenter = logRect.left + logRect.width * 0.55;
                is_outgoing = nodeCenter > logCenter;
              }
            } else {
              is_outgoing = false;
            }
          } else {
            is_outgoing = false;
          }
          sender_name = is_outgoing ? 'Bạn' : contactNameStr;
        }
      }
    }

    let geometryConfirmedRight = false;
    if (finalBubbles.length > 0 && !isPhotoMessage && !isVideoMessage) {
      const mainEl = messageRow.closest?.('div[role="main"]')
        || document.querySelector('div[role="main"]');
      const logEl = messageRow.closest?.('[role="log"], [role="grid"]')
        || mainEl?.querySelector?.('[role="log"], [role="grid"]')
        || mainEl;
      const mainRect = getChatColumnDirectionRect(mainEl, logEl);
      if (mainRect?.width > 0) {
        let sawDecisiveLeft = false;
        let sawDecisiveRight = false;
        let sawStrongRightGap = false;
        const decisiveCenters = [];
        for (const candidate of finalBubbles) {
          const rect = candidate.getBoundingClientRect?.();
          if (!rect || rect.width <= 0 || rect.height <= 0) continue;
          if (rect.width >= mainRect.width * 0.92) continue;
          const leafText = String(candidate.textContent || '').trim();
          const ariaChrome = /Enter,\s*(?:Message sent by|Tin nhắn do)/i.test(leafText)
            || /^(?:You sent|Message sent|Tin nhắn do|Enter,)/i.test(leafText);
          if (ariaChrome) continue;
          const leftGap = Math.max(0, rect.left - mainRect.left);
          const rightGap = Math.max(0, mainRect.right - rect.right);
          const relativeCenter = (rect.left + rect.width / 2 - mainRect.left) / mainRect.width;
          if (relativeCenter <= 0.45 || (leftGap <= 96 && leftGap + 40 < rightGap)) {
            sawDecisiveLeft = true;
            decisiveCenters.push(Math.round(relativeCenter * 100) / 100);
          } else if (relativeCenter >= 0.55 || (rightGap <= Math.max(96, mainRect.width * 0.2) && rightGap + 40 < leftGap)) {
            sawDecisiveRight = true;
            if (rightGap <= Math.max(96, mainRect.width * 0.2) && leftGap - rightGap >= 40) {
              sawStrongRightGap = true;
            }
            decisiveCenters.push(Math.round(relativeCenter * 100) / 100);
          }
        }
        if (direction_evidence !== 'label_name') {
          if (sawDecisiveLeft && !sawDecisiveRight) {
            is_outgoing = false;
            sender_name = contactNameStr || 'Khách hàng';
            direction_evidence = 'geometry';
          } else if (sawDecisiveRight && !sawDecisiveLeft) {
            is_outgoing = true;
            sender_name = 'Bạn';
            direction_evidence = 'geometry';
            geometryConfirmedRight = true;
          }
        } else if (sawStrongRightGap && !sawDecisiveLeft) {
          // Messenger EN/VN đôi khi gắn aria-label bằng tên thật của chính acc
          // thay vì "You"/"Bạn". Nếu bong bóng nằm hẳn sát mép phải (không dính mép trái),
          // vẫn xác định đúng là tin gửi đi (outgoing).
          is_outgoing = true;
          sender_name = 'Bạn';
          labelSenderName = '';
          direction_evidence = 'geometry';
          geometryConfirmedRight = true;
        }
      }
    }
    const bubbleArticleEl = (finalBubbles.find(Boolean) || messageRow)?.closest?.('[data-message-id]')
      || (messageRow?.matches?.('[data-message-id]') ? messageRow : null)
      || messageRow?.querySelector?.('[data-message-id]')
      || null;
    const ownArticleLabel = bubbleArticleEl?.getAttribute?.('aria-label') || '';
    if (!effectiveLabel && ownArticleLabel) effectiveLabel = ownArticleLabel;
    const rowNativeIdForTs = nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null;
    const rowMidTs = extractMidTimestampMs(rowNativeIdForTs);
    const ownSenderMatch = ownArticleLabel.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::\s*([\s\S]*))?$/iu);
    if (ownSenderMatch && !/^(?:Bạn|You)$/i.test(ownSenderMatch[1].trim()) && !geometryConfirmedRight) {
      is_outgoing = false;
      sender_name = ownSenderMatch[1].trim();
      labelSenderName = ownSenderMatch[1].trim();
      direction_evidence = 'label_name';
    }

    const exactDirection = readMessageFiberAttribute(bubbleArticleEl, 'outgoing');
    if (exactDirection === '1' || exactDirection === '0') {
      is_outgoing = exactDirection === '1';
      labelSenderName = is_outgoing ? '' : (readMessageFiberAttribute(bubbleArticleEl, 'sender') || labelSenderName);
      sender_name = is_outgoing ? 'Bạn' : (labelSenderName || contactNameStr);
      direction_evidence = 'fiber';
    }
    // Tên thành viên thật trong tin NHÓM: chỉ nhận từ aria-label của tin
    // (labelSenderName). Override hình ảnh phía trên đổi sender_name thành tên
    // nhóm cho tin trái - không được lan vào member_name, vì client dùng
    // member_name để hiện tên + avatar riêng từng người trong nhóm.
    if (!is_outgoing && !labelSenderName) {
      const outerArt = bubbleArticleEl || messageRow;
      for (const sib of outerArt.querySelectorAll?.('[data-message-id][aria-label], [aria-label^="Lúc "], [aria-label*="Tin nhắn do"]') || []) {
        const sLbl = String(sib.getAttribute('aria-label') || '');
        const sMatch = sLbl.match(/^Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*([^,:\n]{1,60})(?::|$)/iu) || sLbl.match(/Tin nhắn do ([^]+?) gửi lúc/i);
        if (sMatch && !/^(?:Bạn|You)$/i.test(sMatch[1].trim())) {
          labelSenderName = sMatch[1].trim();
          sender_name = labelSenderName;
          break;
        }
      }
      if (!labelSenderName) {
        const h3Text = String(outerArt.querySelector?.('h3')?.textContent || '').trim();
        if (h3Text && h3Text.length <= 60 && !CALL_CARD_HEADER_RE.test(h3Text) && !/^(?:Bạn|You)$/i.test(h3Text) && !/đã trả lời|replied to/i.test(h3Text)) {
          labelSenderName = h3Text;
          sender_name = h3Text;
        }
      }
    }
    if (labelSenderName && CALL_CARD_HEADER_RE.test(labelSenderName)) {
      labelSenderName = '';
      sender_name = is_outgoing ? 'Bạn' : (contactNameStr || 'Khách hàng');
    }

    // Nếu article là thẻ Cuộc gọi (Audio call / Missed audio call / Video call...),
    // không tách lá '9 secs' hay 'One rich content attachment attached' thành bubble text
    // (Call Log Scanner xử lý riêng với media_type='call').
    if (!isPhotoMessage && !isVideoMessage) {
      const h3CallTitle = String((bubbleArticleEl || messageRow)?.querySelector?.('h3')?.textContent || '').trim();
      if (h3CallTitle && CALL_CARD_HEADER_RE.test(h3CallTitle)) {
        return [];
      }
    }
    const memberName = (!is_outgoing && labelSenderName) ? labelSenderName : '';
    const memberAvatarUrl = memberName ? extractRowSenderAvatar(messageRow, memberName) : '';
    const filter = globalThis.FbCrmTextFilter;

    // Tin TRẢ LỜI: article chứa khối trích dẫn tin gốc với aria-label
    // "Đi đến tin nhắn đã trả lời" (bản EN: "Go to replied-to message").
    // Text trong khối có tiền tố "Tin nhắn gốc:" — tách riêng để server lưu
    // reply_to_text, UI render quote như Messenger thay vì để text gốc chảy
    // thành tin ảo trùng (reproduce 2026-10-15 thread Hai Anh).
    let replyQuoteText = readMessageFiberAttribute(bubbleArticleEl, 'reply');
    const quoteContainerEls = bubbleArticleEl?.querySelectorAll?.('[aria-label]') || [];
    for (const quoteEl of quoteContainerEls) {
      const quoteAria = String(quoteEl.getAttribute('aria-label') || '');
      if (/tin nhắn (đã trả lời|gốc)|replied-to message|original message/i.test(quoteAria)) {
        // KHÔNG dùng cleanBubbleText: FbCrmTextFilter coi "Tin nhắn gốc:..."
        // là metadata và trả về rỗng -> quote biến mất (reproduce 2026-10-15).
        // Quote chỉ cần gộp khoảng trắng.
        const quoteRaw = String(quoteEl.textContent || '').replace(/\s+/g, ' ').trim();
        replyQuoteText = quoteRaw
          .replace(/^(?:Tin nhắn gốc|Original message|Replied[- ]to message)\s*:\s*/i, '')
          .trim()
          .slice(0, 500);
        break;
      }
    }

    let sawActualClockMinute = false;
    let hadFilteredSystemLeaf = false;
    const hasOnlyClockFragments = finalBubbles.length > 0 && finalBubbles.every((bubble) => {
      const rawLeaf = String(bubble.textContent || '').trim();
      const bubbleText = cleanBubbleText(rawLeaf);
      if (bubble.closest('h3')) return true;
      if (!bubbleText) {
        if (rawLeaf) hadFilteredSystemLeaf = true;
        return true;
      }
      if (filter?.isSystemOrMetadataText && filter.isSystemOrMetadataText(bubbleText)) {
        hadFilteredSystemLeaf = true;
        return true;
      }
      if (/^(?:Tôi|Bạn|You)$/i.test(bubbleText.trim())) return true;
      const lower = bubbleText.replace(/\s+/g, ' ').trim().toLowerCase();
      if (labelSenderName && lower === labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase()) return true;
      if (sender_name && lower === sender_name.replace(/\s+/g, ' ').trim().toLowerCase()) return true;
      if (contactNameStr && lower === contactNameStr.replace(/\s+/g, ' ').trim().toLowerCase()) return true;
      if (rowEmojiContent && /^\d{1,2}(?:\s*(?:sáng|chiều|tối|am|pm|sa|ch))?$/i.test(bubbleText.trim())) {
        sawActualClockMinute = true;
        return true;
      }
      if (isClockMinuteFragment(bubbleText, effectiveLabel || ownArticleLabel, rowMidTs)) {
        sawActualClockMinute = true;
        return true;
      }
      return false;
    });
    if (!rowEmojiContent && !isPhotoMessage && !isVideoMessage) {
      const fiberEmoji = readMessageFiberAttribute(bubbleArticleEl || nativeIdEl || messageRow, 'text');
      if (fiberEmoji && fiberEmoji.length <= 16 && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u20D0-\u20FF]*$/u.test(fiberEmoji)) {
        rowEmojiContent = fiberEmoji;
        if (!rowEmojiList.length) rowEmojiList.push(fiberEmoji);
      }
    }
    // Không bao giờ gán bừa messageRow.querySelector('svg') -> '👍' vì avatar khách
    // bên trái (<svg><mask/><g><image/></g></svg>) và icon cảnh báo E2EE đều là <svg>.
    if (!rowEmojiContent && !isPhotoMessage && !isVideoMessage && (finalBubbles.length === 0 || hasOnlyClockFragments)) {
      const familyUnit = messageRow.closest?.('[data-message-id], div[role="row"], div[role="article"]') || nativeIdEl || messageRow;
      const rawFamilyText = String(familyUnit?.textContent || '').trim();
      const hasUnrestoredOrCallBanner = /(?:not\s+restored|are\s+missing|is\s+missing|kh\u00f4i\s+ph\u1ee5c|thi\u1ebfu\s+tin\s+nh\u1eafn|thi\u1ebfu\s+l\u1ecbch\s+s\u1eed|end-to-end\s+encrypted|m\u00e3\s+h\u00f3a\s+\u0111\u1ea7u\s+cu\u1ed1i|missed\s+(?:audio|video|voice)?\s*call|cu\u1ed9c\s*g\u1ecdi\s*(?:tho\u1ea1i|video|nh\u1ee1|\u00e2m\s*thanh)|audio\s+call|video\s+call)/iu.test(rawFamilyText);
      const familyHasOtherText = !hasUnrestoredOrCallBanner && Array.from(familyUnit?.querySelectorAll?.('div[dir="auto"], span[dir="auto"]') || []).some((el) => {
        if (el.closest(COMPOSER_EXCLUDE) || el.closest('h3, h4')) return false;
        if (isVisuallyHiddenScreenReaderNode(el)) return false;
        const ct = cleanBubbleText(el.textContent || '');
        if (!ct || (filter?.isSystemOrMetadataText && filter.isSystemOrMetadataText(ct))) return false;
        if (/^(?:Tôi|Bạn|You)$/i.test(ct.trim())) return false;
        const ctLow = ct.replace(/\s+/g, ' ').trim().toLowerCase();
        if (labelSenderName && ctLow === labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase()) return false;
        if (sender_name && ctLow === sender_name.replace(/\s+/g, ' ').trim().toLowerCase()) return false;
        if (contactNameStr && (ctLow === contactNameStr.replace(/\s+/g, ' ').trim().toLowerCase() || (ctLow.length >= 3 && contactNameStr.toLowerCase().includes(ctLow)))) return false;
        return !isClockMinuteFragment(ct, effectiveLabel || ownArticleLabel, rowMidTs);
      });
      if (!hasUnrestoredOrCallBanner && !familyHasOtherText) {
        const standaloneLikeSvgs = Array.from(messageRow.querySelectorAll?.('svg') || []).filter((svg) => {
          if (svg.closest(COMPOSER_EXCLUDE)) return false;
          if (svg.closest('[role="button"], button, a, h3, h4, header, nav')) return false;
          if (svg.querySelector('image, img, mask, pattern, foreignObject')) return false;
          const paths = svg.querySelectorAll('path');
          if (paths.length < 1 || paths.length > 6) return false;
          const r = svg.getBoundingClientRect?.();
          const w = Number(r?.width || parseFloat(svg.getAttribute('width')) || parseFloat(svg.style?.width) || 0);
          const h = Number(r?.height || parseFloat(svg.getAttribute('height')) || parseFloat(svg.style?.height) || 0);
          return w >= 24 && w <= 130 && h >= 24 && h <= 130 && Math.abs(w - h) <= 18;
        });
        if (standaloneLikeSvgs.length > 0) {
          rowEmojiContent = '👍';
          rowEmojiList.length = 0;
          standaloneLikeSvgs.forEach(() => rowEmojiList.push('👍'));
        }
      }
    }
    if (rowEmojiContent && (finalBubbles.length === 0 || hasOnlyClockFragments) && !isPhotoMessage && !isVideoMessage) {
      // Messenger gộp NHIỀU like/sticker giống nhau gửi liên tiếp vào MỘT
      // article - phải phát MỘT message cho TỪNG emoji, nếu không nửa số
      // like biến mất ngay ở khâu parse (reproduce 2026-10-07 14:33: khách
      // gửi 8 like, CRM chỉ nhận 4 vì mỗi article chỉ xuất 1). Mỗi bubble
      // mang bubble_idx riêng -> mid thật + hậu tố __bubble_N vẫn distinct
      // cho UNIQUE(fb_message_id).
      const emojiList = rowEmojiList.length ? rowEmojiList : [rowEmojiContent];
      const rowNativeId = nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null;
      return emojiList.map((emoji, emojiIdx) => ({
        sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
        member_name: memberName,
        member_avatar: memberAvatarUrl || null,
        content: emoji,
        is_outgoing,
        direction_evidence,
        native_id: rowNativeId,
        effective_label: effectiveLabel,
        is_valid: true,
        bubble_idx: emojiIdx,
        media_type: 'text',
        media_url: null,
        dom_anchor: messageRow,
      }));
    }

    // ── Ảnh: trả về đúng 1 kết quả duy nhất cho cả row ──
    // Live DOM inspection found Facebook renders a sent photo+caption pair
    // as two SEPARATE message articles (an image-only one with no text
    // bubble, immediately followed by a text-only one for the caption) -
    // not one combined bubble. This branch only ever fires for the
    // image-only article (finalBubbles is empty there), so caption always
    // comes back '' here; the caption's own article runs through the normal
    // per-bubble loop below as its own independent text event, unaffected.
    if (isPhotoMessage || isVideoMessage) {
      let caption = '';
      const MEDIA_PLACEHOLDER_RE = /^\[?(?:Ảnh|Photo|Image|Video|Tệp|File|Mở ảnh|Xem ảnh|Open photo|View photo|Attachment)\]?$/i;
      for (const bubble of finalBubbles) {
        if (!bubble._crmPerNativeMap) {
          finalBubbles._crmPerNativeMap = finalBubbles._crmPerNativeMap || new Map();
        }
        const cleaned = cleanBubbleText((bubble.innerText && bubble.innerText.includes('\n')) ? bubble.innerText : bubble.textContent);
        if (!cleaned || cleaned.length > 1000) continue;
        if (isClockMinuteFragment(cleaned, effectiveLabel || ownArticleLabel, rowMidTs)) continue;
        if (MEDIA_PLACEHOLDER_RE.test(cleaned)) continue;
        if (filter?.isSystemOrMetadataText && filter.isSystemOrMetadataText(cleaned)) continue;
        if (!is_outgoing && labelSenderName
          && cleaned.replace(/\s+/g, ' ').trim().toLowerCase() === labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase()) continue;
        if (bubble.closest('h3') || bubble.closest('a[href]')) continue;
        if (/^(?:Tôi|Bạn|You)$/i.test(cleaned.trim())) continue;
        if (contactNameStr && cleaned.replace(/\s+/g, ' ').trim().toLowerCase() === contactNameStr.replace(/\s+/g, ' ').trim().toLowerCase()) continue;
        if (sender_name && cleaned.replace(/\s+/g, ' ').trim().toLowerCase() === sender_name.replace(/\s+/g, ' ').trim().toLowerCase()) continue;
        if (labelSenderName && cleaned.replace(/\s+/g, ' ').trim().toLowerCase() === labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase()) continue;
        caption = cleaned;
        break;
      }
      // H2: caption loop trượt hết các lá (bubble phức tạp) — aria-label
      // article vẫn mang preview đủ text ("Lúc 12:14 PM, Hà Anh: Báo cáo...").
      // (merge v1.0.22-26: giữ fallback này trên nhánh multi-media mới)
      if (!caption && ownSenderMatch) {
        const ariaCaption = cleanBubbleText(String(ownSenderMatch[2] || '').replace(/\s+/g, ' ').trim());
        const ariaCaptionNorm = ariaCaption.toLowerCase();
        const labelNorm = labelSenderName ? labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase() : '';
        if (ariaCaption && ariaCaption !== '👍' && ariaCaption.length <= 1000
          && ariaCaptionNorm !== labelNorm
          && !(filter?.isSystemOrMetadataText && filter.isSystemOrMetadataText(ariaCaption))) {
          caption = ariaCaption;
        }
      }
      const rowDefaultNativeId = nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null;
      const effectiveMediaItems = mediaItems.length > 0
        ? mediaItems
        : [{ mediaType: isVideoMessage ? 'video' : 'image', mediaUrl, blobUrl: videoBlobSource, element: null }];
      const perNativeCount = new Map();
      return effectiveMediaItems.map((item, idx) => {
        const itemNativeEl = item.element?.closest?.('[data-message-id], [data-id], [id^="mid."]');
        const itemNativeId = itemNativeEl?.getAttribute?.('data-message-id')
          || itemNativeEl?.getAttribute?.('data-id')
          || (String(itemNativeEl?.id || '').startsWith('mid.') ? itemNativeEl.id : null)
          || rowDefaultNativeId;
        const nativeKey = itemNativeId || '__no_native__';
        const bubbleIdx = perNativeCount.get(nativeKey) || 0;
        perNativeCount.set(nativeKey, bubbleIdx + 1);
        const fullHydrationId = itemNativeId
          ? (bubbleIdx > 0 ? `${itemNativeId}__bubble_${bubbleIdx}` : itemNativeId)
          : null;
        if (item.blobUrl) {
          scheduleVideoBlobHydration({
            blobUrl: item.blobUrl,
            nativeId: fullHydrationId,
            element: item.element || messageRow,
            mediaType: item.mediaType || (isVideoMessage ? 'video' : 'image'),
            isOutgoing: is_outgoing,
            directionEvidence: direction_evidence || null,
            senderName: sender_name || '',
            caption: idx === 0 ? (caption || '') : '',
            effectiveLabel
          });
        }
        return {
          sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
          member_name: memberName,
          member_avatar: memberAvatarUrl || null,
          content: idx === 0 ? (caption || '') : '',
          is_outgoing,
          direction_evidence,
          native_id: itemNativeId,
          effective_label: effectiveLabel,
          is_valid: true,
          bubble_idx: bubbleIdx,
          media_type: item.mediaType || (isVideoMessage ? 'video' : 'image'),
          media_url: item.mediaUrl || null,
          reply_quote_text: idx === 0 ? (replyQuoteText || null) : null,
          dom_anchor: item.element || messageRow,
        };
      });
    }

    const results = [];
    // Poll card ("cuộc thăm dò ý kiến" + question + options + "Bình chọn"):
    // collapse the card's leaf bubbles into a single __CRM_POLL__ payload
    // instead of emitting separate text bubbles for each option and button.
    const POLL_NOTICE_RE = /cuộc thăm dò ý kiến|in the poll|created a poll|đã tạo cuộc thăm dò|your poll/i;
    const POLL_VOTE_BTN_RE = /^(?:Bình chọn|Thay đổi bình chọn|Vote|Change vote)$/i;
    if (finalBubbles.length >= 3) {
      const bubbleTexts = finalBubbles.map((b) => cleanBubbleText((b.innerText && b.innerText.includes('\n')) ? b.innerText : b.textContent));
      const lastNonEmptyIdx = (() => {
        for (let i = bubbleTexts.length - 1; i >= 0; i--) {
          if (bubbleTexts[i]) return i;
        }
        return -1;
      })();
      const noticeIdx = bubbleTexts.findIndex((t) => POLL_NOTICE_RE.test(t));
      if (lastNonEmptyIdx >= 2 && POLL_VOTE_BTN_RE.test(bubbleTexts[lastNonEmptyIdx]) && (noticeIdx >= 0 || POLL_NOTICE_RE.test(effectiveLabel || ''))) {
        const pollNativeId = nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null;
        const cardStart = noticeIdx >= 0 ? noticeIdx + 1 : 0;
        const cardTexts = bubbleTexts.slice(cardStart, lastNonEmptyIdx).filter((t) => t && !/^(?:Xem cuộc thăm dò ý kiến|View poll)$/i.test(t));
        if (cardTexts.length >= 2) {
          if (noticeIdx >= 0 && bubbleTexts[noticeIdx]) {
            results.push({
              sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
              member_name: memberName,
              member_avatar: memberAvatarUrl || null,
              content: bubbleTexts[noticeIdx],
              is_outgoing,
              direction_evidence,
              native_id: pollNativeId,
              effective_label: effectiveLabel,
              is_valid: true,
              bubble_idx: 0,
              media_type: 'text',
              media_url: null,
              dom_anchor: messageRow
            });
          }
          results.push({
            sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
            member_name: memberName,
            member_avatar: memberAvatarUrl || null,
            content: '__CRM_POLL__' + JSON.stringify({
              question: cardTexts[0],
              options: cardTexts.slice(1).map((label) => ({ label, votes: null })),
              buttonLabel: bubbleTexts[lastNonEmptyIdx]
            }),
            is_outgoing,
            direction_evidence,
            native_id: pollNativeId,
            effective_label: effectiveLabel,
            is_valid: true,
            bubble_idx: noticeIdx >= 0 ? 1 : 0,
            media_type: 'text',
            media_url: null,
            dom_anchor: messageRow
          });
          return results;
        }
      }
    }

    // Header reply "X đã trả lời Y" / "X replied to Y": đa số render bằng h3
    // (đã skip phía trên) nhưng pass hydration nào đó render bằng div -> lọt
    // thành row ghost song song tin reply thật ("gộp 2 tin" 2026-10-15). Chặn
    // Ở MỌI pass (không gate theo khối quote: pass hydration đầu chưa render
    // quote mà header đã lộ -> ghost tái sinh sau khi DB đã dọn). Tin quảng
    // cáo "X đã trả lời một quảng cáo." là nội dung thật (isAdNotice) phải
    // giữ; câu thật "đã trả lời rồi ạ" được bảo vệ bằng lookahead giống
    // textFilter.
    const REPLY_HEADER_BUBBLE_RE = /^[^?！?\n]{1,48}\s(?:đã trả lời|replied to)\s(?!(?:.*\s)?(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|nhé|thôi|luôn|vậy|đấy|đó|ạ|nhá|rùi|nè|được|yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu;
    let bubble_idx = 0;
    for (const bubble of finalBubbles) {
      if (!bubble._crmPerNativeMap) {
        finalBubbles._crmPerNativeMap = finalBubbles._crmPerNativeMap || new Map();
      }
      const textContent = cleanBubbleText(inlineMessageText(bubble) || ((bubble.innerText && bubble.innerText.includes('\n')) ? bubble.innerText : bubble.textContent));
      // Keep icon ownership scoped to this exact bubble.
      const isMinFrag = isClockMinuteFragment(textContent, effectiveLabel || ownArticleLabel, rowMidTs);
      const emojiContent = extractBubbleEmoji(bubble) || (isMinFrag ? rowEmojiContent : '');
      let cleanText = emojiContent && (!textContent || isMinFrag)
        ? emojiContent
        : textContent;

      if (!emojiContent && isClockMinuteFragment(cleanText, effectiveLabel || ownArticleLabel, rowMidTs)) {
        bubble_idx++;
        continue;
      }
      if (!cleanText || cleanText.length < 1 || cleanText.length > 1000) {
        bubble_idx++;
        continue;
      }
      if (filter?.isSystemOrMetadataText && filter.isSystemOrMetadataText(cleanText)) {
        bubble_idx++;
        continue;
      }

      const PRESENCE_EXACT = /^(?:Đang hoạt động.*|Hoạt động(?:\s+\d+.*)?|Đã hoạt động.*|Active now|Active recently|Active \d+.*|Online|Offline|Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen|Typing|Đã gửi\s+\d+\s+(?:giây|phút|giờ|ngày|tuần|tháng|năm)\s+trước[.…]*|Đang nhập[.…]*|Đang gửi[.…]*|Đang tải[.…]*|Loading[.…]*|Sending[.…]*)$/i;
      const PRESENCE_CLEAN_RE = /^(?:\u0110ang ho\u1ea1t \u0111\u1ed9ng.*|Ho\u1ea1t \u0111\u1ed9ng(?:\s+\d+.*)?|\u0110\u00e3 ho\u1ea1t \u0111\u1ed9ng.*|Active now.*|Active recently.*|Active \d+.*|Online|Offline|\u0110\u00e3 g\u1eedi|\u0110\u00e3 nh\u1eadn|\u0110\u00e3 xem|Sent|Delivered|Seen|Typing|\u0110ang nh\u1eadp[.\u2026]*|\u0110ang g\u1eedi[.\u2026]*|\u0110ang t\u1ea3i[.\u2026]*|Loading[.\u2026]*|Sending[.\u2026]*)$/i;
      if (PRESENCE_EXACT.test(cleanText) || PRESENCE_CLEAN_RE.test(cleanText)) {
        bubble_idx++;
        continue;
      }

      // Header <h3> trong article = tên người gửi / "Bạn đã trả lời X" —
      // không bao giờ là nội dung tin nhắn.
      if (bubble.closest('h3')) { bubble_idx++; continue; }

      if (!/quảng cáo|replied to (?:an |your )?ad/i.test(cleanText)
        && REPLY_HEADER_BUBBLE_RE.test(cleanText)) {
        bubble_idx++;
        continue;
      }

      // Khối quote của tin reply ("Tin nhắn gốc:" + nội dung tin gốc) nằm
      // trong div[aria-label="Đi đến tin nhắn đã trả lời"] bên trong article
      // reply — không phải nội dung tin reply.
      let inReplyQuote = false;
      for (let qn = bubble.parentElement; qn && qn !== bubbleArticleEl; qn = qn.parentElement) {
        const qAria = qn.getAttribute ? (qn.getAttribute('aria-label') || '') : '';
        if (qAria && /tin nhắn (đã trả lời|gốc)|replied-to message|original message/i.test(qAria)) { inReplyQuote = true; break; }
      }
      if (inReplyQuote) { bubble_idx++; continue; }

      // Nhãn tên người gửi trong hội thoại NHÓM là leaf div[dir=auto] cạnh
      // bubble -> bị nhặt thành bubble riêng kèm mid thật của row. Text trùng
      // đúng tên giải từ aria-label là nhãn, không phải tin khách.
      if (!is_outgoing && labelSenderName
        && cleanText.replace(/\s+/g, ' ').trim().toLowerCase() === labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase()) {
        bubble_idx++;
        continue;
      }

      const bNatElForCheck = bubble.closest?.('[data-message-id], [data-id], [id^="mid."]') || nativeIdEl;
      const bNatIdForCheck = bNatElForCheck?.getAttribute?.('data-message-id') || bNatElForCheck?.getAttribute?.('data-id') || bNatElForCheck?.getAttribute?.('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null;
      const fiberTextVal = cleanBubbleText(readMessageFiberAttribute(bNatElForCheck, 'text'));
      // Keep the same per-bubble ID and text rules as the history parser.
      const hasFiberContent = finalBubbles.length === 1 && fiberTextVal && fiberTextVal.length <= 1000 && !filter?.isSystemOrMetadataText?.(fiberTextVal);
      if (hasFiberContent) {
        cleanText = preferCompleteText(cleanText, fiberTextVal);
      }
      if (/^(?:Gọi lại|Call again|Call back)$/i.test(cleanText.trim()) && bubble.closest?.('[role="button"], button, a')) {
        continue;
      }
      if (bNatIdForCheck && hasFiberContent) {
        const existingIdx = results.findIndex((r) => r.native_id === bNatIdForCheck);
        if (existingIdx >= 0) {
          const prevText = String(results[existingIdx].content || '');
          const prevHasUrl = /(?:https?:\/\/|drive\.google\.com|docs\.google\.com)/i.test(prevText);
          const curHasUrl = /(?:https?:\/\/|drive\.google\.com|docs\.google\.com)/i.test(cleanText);
          if ((curHasUrl && !prevHasUrl) || (!prevHasUrl && cleanText.length > prevText.length)) {
            results[existingIdx].content = cleanText;
          }
          continue;
        }
      }
      results.push({
        sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
        member_name: memberName,
        member_avatar: memberAvatarUrl || null,
        content: cleanText,
        is_outgoing,
        direction_evidence,
        native_id: (bubble.closest?.('[data-message-id], [data-id], [id^="mid."]') || nativeIdEl)?.getAttribute?.('data-message-id') || (bubble.closest?.('[data-message-id], [data-id], [id^="mid."]') || nativeIdEl)?.getAttribute?.('data-id') || (bubble.closest?.('[data-message-id], [data-id], [id^="mid."]') || nativeIdEl)?.getAttribute?.('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null,
        effective_label: effectiveLabel,
        is_valid: true,
        bubble_idx: (() => {
          const bNatEl = bubble.closest?.('[data-message-id], [data-id], [id^="mid."]') || nativeIdEl;
          const bNatId = bNatEl?.getAttribute?.('data-message-id') || bNatEl?.getAttribute?.('data-id') || bNatEl?.getAttribute?.('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || '__no_native__';
          const map = finalBubbles._crmPerNativeMap || (finalBubbles._crmPerNativeMap = new Map());
          const idx = map.get(bNatId) || 0;
          map.set(bNatId, idx + 1);
          return hasFiberContent ? 0 : idx;
        })(),
        reply_quote_text: replyQuoteText || null
      });
      bubble_idx++;
    }

    // H2 (2026-11-09): bubble phức tạp (nhiều dòng + unfurl link + file đính
    // kèm) có thể trượt qua toàn bộ lá dir=auto — article chỉ còn nhặt được
    // nhãn tên (hoặc không lá nào) rồi tin biến mất khỏi DB (reproduce:
    // 2 tin báo cáo 12:14 09/11 nhóm ORDER MEDIA, chỉ còn row tên "Hà Anh"/
    // "Văn" mang mid thật). aria-label của article luôn mang preview ĐỦ text
    // ("Lúc 12:14 PM, Hà Anh: Báo cáo 12h Media...") — dùng làm nội dung dự
    // phòng khi KHÔNG có lá text nào được emit cho row này.
    const ariaContent = ownSenderMatch ? cleanBubbleText(String(ownSenderMatch[2] || '').replace(/\s+/g, ' ').trim()) : '';
    if (ariaContent && ariaContent.length <= 1000) {
      const nameNorm = labelSenderName ? labelSenderName.replace(/\s+/g, ' ').trim().toLowerCase() : '';
      const ariaNorm = ariaContent.toLowerCase();
      const isNonTextRow = (row) => {
        const norm = String(row?.content || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return !norm || (nameNorm && norm === nameNorm);
      };
      const hasTextRow = results.some((row) => !isNonTextRow(row));
      if (!hasTextRow && ariaNorm !== nameNorm
        && !(filter?.isSystemOrMetadataText && filter.isSystemOrMetadataText(ariaContent))) {
        const fallbackResults = results.filter((row) => !isNonTextRow(row));
        fallbackResults.push({
          sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
          member_name: memberName,
          member_avatar: memberAvatarUrl || null,
          content: ariaContent,
          is_outgoing,
          direction_evidence,
          native_id: nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null,
          effective_label: effectiveLabel,
          is_valid: true,
          bubble_idx: 0,
          reply_quote_text: replyQuoteText || null
        });
        fallbackResults.forEach((parsed) => { parsed.dom_anchor = messageRow; });
        return fallbackResults;
      }
    }

    if (results.length === 0) {
      const extractSharedCardLink = (root) => {
        if (!root?.querySelectorAll) return '';
        const anchors = root.querySelectorAll('a[href]');
        for (const a of anchors) {
          if (a.closest('h3, h4, header, nav, [aria-label*="Đi đến tin nhắn" i], [aria-label*="Go to replied" i]')) continue;
          let href = String(a.getAttribute('href') || a.href || '').trim();
          if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
          if (href.startsWith('/')) href = 'https://www.facebook.com' + href;
          try {
            const parsed = new URL(href);
            if (/^l\.facebook\.com$/i.test(parsed.hostname) && parsed.searchParams.get('u')) {
              href = parsed.searchParams.get('u');
            }
            const finalUrl = new URL(href);
            if (!/^https?:$/i.test(finalUrl.protocol)) continue;
            if (/facebook\.com$/i.test(finalUrl.hostname.replace(/^www\./, '')) && /^\/messages\b/i.test(finalUrl.pathname)) continue;
            finalUrl.searchParams.delete('fbclid');
            finalUrl.searchParams.delete('__tn__');
            finalUrl.searchParams.delete('__cft__[0]');
            return finalUrl.toString();
          } catch (_) { }
        }
        return '';
      };
      const sharedUrl = extractSharedCardLink(bubbleArticleEl || messageRow);
      if (sharedUrl) {
        results.push({
          sender_name: sender_name || (is_outgoing ? 'Bạn' : ''),
          member_name: memberName,
          member_avatar: memberAvatarUrl || null,
          content: sharedUrl,
          is_outgoing,
          direction_evidence,
          native_id: nativeIdEl?.getAttribute('data-message-id') || nativeIdEl?.getAttribute('data-id') || nativeIdEl?.getAttribute('id') || messageRow.getAttribute?.('data-message-id') || messageRow.getAttribute?.('data-id') || null,
          effective_label: effectiveLabel,
          is_valid: true,
          bubble_idx: 0,
          reply_quote_text: replyQuoteText || null
        });
      }
    }

    // Preserve the exact physical row for stable fallback IDs. This property is
    // local to the parser and is never sent over the wire.
    results.forEach((parsed) => { parsed.dom_anchor = messageRow; });
    return results;
  }

  // Avatar extractor - search up to 8 levels up for profile pic img
  function extractContactAvatarFromNode(node) {
    let current = node, depth = 0;
    while (current && current !== document.body && depth < 8) {
      depth++;
      const allImgs = current.querySelectorAll?.('img');
      if (allImgs) {
        for (const img of allImgs) {
          const src = img.currentSrc || img.src || '';
          const label = (String(img.getAttribute?.('alt') || '') + ' ' + String(img.getAttribute?.('aria-label') || '')).toLowerCase();
          const rect = img.getBoundingClientRect?.();
          const width = Number(rect?.width || img.width || 0);
          const height = Number(rect?.height || img.height || 0);
          // Message photos/videos also live under the same ancestor and use
          // fbcdn URLs. Only accept profile-sized images; otherwise a customer
          // attachment can overwrite the contact avatar and later disappear.
          const isProfileSized = width > 0 && height > 0 && width <= 80 && height <= 80;
          const isMessageMedia = /open photo|view photo|mở ảnh|xem ảnh|video/.test(label);
          if (isProfileSized && !isMessageMedia && src && !src.includes('transparent') && !src.includes('blank') && (src.includes('fbcdn.net') || src.includes('scontent') || src.includes('platform.facebook.com')) && src.length > 50) return src;
        }
      }
      current = current.parentElement;
    }
    return null;
  }

  // Avatar thành viên trong tin NHÓM: chỉ quét img trong CHÍNH row tin (không
  // leo lên ancestor như extractContactAvatarFromNode - tránh bắt nhầm avatar
  // của row kề). Ưu tiên img có alt/aria-label trùng tên người gửi.
  function extractRowSenderAvatar(messageRow, senderName) {
    const rowWrapper = messageRow?.closest?.('div[role="row"], div[role="article"]');
    const scopes = [messageRow, (rowWrapper && rowWrapper !== messageRow) ? rowWrapper : null].filter(Boolean);
    const nameLower = String(senderName || '').trim().toLowerCase();
    let fallback = null;
    for (const scope of scopes) {
      const imgs = scope?.querySelectorAll?.('img, svg image');
      if (!imgs || !imgs.length) continue;
      for (const img of imgs) {
        const isSvgImage = String(img.tagName || '').toLowerCase() === 'image';
        const src = isSvgImage
          ? (img.getAttribute?.('xlink:href') || img.getAttribute?.('href') || '')
          : (img.currentSrc || img.src || '');
        if (!src || src.length < 50) continue;
        if (!/fbcdn\.net|scontent|platform\.facebook\.com/.test(src)) continue;
        if (/transparent|blank|\/emoji\.php|\/rsrc\.php|\/images\/emoji|\/stickers\/|\/reaction/i.test(src)) continue;
        if (img.closest?.('[dir="auto"], a[href], [role="link"], [aria-label*="cảm xúc" i], [aria-label*="reaction" i], [aria-label*="đã xem" i], [aria-label*="seen by" i]')) continue;
        const rectEl = isSvgImage ? (img.closest?.('svg') || img) : img;
        const rect = rectEl.getBoundingClientRect?.();
        const width = Number(rect?.width || img.getAttribute?.('width') || img.width?.baseVal?.value || img.width || 0);
        const height = Number(rect?.height || img.getAttribute?.('height') || img.height?.baseVal?.value || img.height || 0);
        if (!(width >= 20 && height >= 20 && width <= 44 && height <= 44 && Math.abs(width - height) <= 4)) continue;
        const altRaw = String(img.getAttribute?.('alt') || '').trim();
        if (altRaw && !/[\p{L}\p{N}]/u.test(altRaw)) continue;
        const altLower = altRaw.toLowerCase();
        const label = (altLower + ' ' + String(img.getAttribute?.('aria-label') || rectEl.getAttribute?.('aria-label') || '').toLowerCase()).trim();
        if (/open photo|view photo|mở ảnh|xem ảnh|video|đã xem|seen by|cảm xúc|reaction/.test(label)) continue;
        if (altRaw) {
          if (nameLower) {
            if (label.includes(nameLower) || (altLower.length >= 2 && nameLower.includes(altLower))) {
              return src;
            }
            continue;
          }
          return src;
        }
        if (!fallback) fallback = src;
      }
      if (fallback) break;
    }
    return fallback;
  }

  let currentBaselineThreadId = null;
  let observerPaused = false;
  // Thời điểm gắn baseline cho thread hiện tại. Các bubble render ngay sau
  // seedBaseline (đợt hydrate đầu khi mở/đổi thread) là lịch sử được mount
  // lại - server dùng cờ này để chặn row dom_ (mất native id) biến thành
  // tin nhắn nhân đôi.
  let lastThreadAttachAt = 0;

  // ── Link profile của khách (hội thoại cá nhân) ────────────────────────────
  // Thread id E2EE (/messages/e2ee/t/<id>) KHÔNG phải UID profile của khách,
  // nên client không được phịa profile.php?id=<thread id> (link sai - chết,
  // reproduce 2026-10-07). Chỉ gửi link khi tìm thấy anchor thật dạng
  // profile.php?id=<digits> trong DOM (right rail → header → vùng chat);
  // không đoán vanity link vì dễ trúng đường hệ thống.
  const CONTACT_PROFILE_HREF_ID_RE = /[?&]id=(\d{6,18})/;
  const CONTACT_PROFILE_USER_PATH_RE = /\/user\/(\d{6,18})(?:\/|$|\?)/i;
  const CONTACT_PROFILE_NUMERIC_PATH_RE = /^\/(\d{6,18})\/?$/;
  const sentThreadProfileUrls = new Map();
  let profileUrlScanTimer = null;
  // Đường hệ thống của facebook.com - trông như vanity link nhưng không phải
  // profile người dùng; chặn trước khi nhận vanity (chỉ xét 1 segment).
  const VANITY_BLOCKLIST_RE = /^(?:help|policies|privacy|policy|business|marketplace|watch|gaming|groups|pages|events|support|settings|login|recover|me|profile|photo|photos|stories|story|permalink|plugins|sharer|share|dialog|ajax|api|about|ads|advertise|careers|legal|terms|conditions|facebook|fb|meta|threads|reel|reels|memory|memories|friends|bookmarks|saved|feed|home|ntf|notification|notifications|help\.community|transparency|accessibility|fundraisers|donate|weather|local|gaming\.video|college|sports|movies|tv|quizzes|notes|messages|messenger|latest|inbox)$/i;
  const PROFILE_ANCHOR_LABEL_HINTS = [
    'trang cá nhân',
    'xem trang cá nhân',
    'mở trang cá nhân',
    'xem hồ sơ',
    'view profile',
    'open profile',
    'view facebook profile',
    'profile',
  ];
  const CONVERSATION_INFO_TOGGLE_HINTS = [
    'thông tin cuộc trò chuyện',
    'thông tin về đoạn chat',
    'chi tiết cuộc trò chuyện',
    'conversation information',
    'chat info',
    'chat details',
  ];
  function normalizeBarePersonalThreadId(rawId) {
    const s = String(rawId || '').trim();
    const m = s.match(/\/messages\/(?:e2ee\/)?t\/([^/?#]+)/i);
    if (m) return decodeURIComponent(m[1]);
    return s;
  }
  function normalizePersonalProfileHref(href, selfUid = null) {
    const raw = String(href || '').trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('javascript:')) return null;
    if (/\/messages\//i.test(raw)) return null;
    const selfUidStr = selfUid ? String(selfUid).trim() : '';
    const qMatch = raw.match(CONTACT_PROFILE_HREF_ID_RE);
    if (qMatch) {
      if (selfUidStr && qMatch[1] === selfUidStr) return null;
      return `https://www.facebook.com/profile.php?id=${qMatch[1]}`;
    }
    const userMatch = raw.match(CONTACT_PROFILE_USER_PATH_RE);
    if (userMatch) {
      if (selfUidStr && userMatch[1] === selfUidStr) return null;
      return `https://www.facebook.com/profile.php?id=${userMatch[1]}`;
    }
    try {
      const u = new URL(raw, 'https://www.facebook.com');
      if (u.hostname !== 'www.facebook.com' && u.hostname !== 'm.facebook.com' && u.hostname !== 'facebook.com' && !/^[a-z]{2}-[a-z]{2}\.facebook\.com$/.test(u.hostname)) {
        return null;
      }
      const numMatch = u.pathname.match(CONTACT_PROFILE_NUMERIC_PATH_RE);
      if (numMatch) {
        if (selfUidStr && numMatch[1] === selfUidStr) return null;
        return `https://www.facebook.com/profile.php?id=${numMatch[1]}`;
      }
      const segs = u.pathname.split('/').filter(Boolean);
      if (segs.length !== 1) return null;
      const vanity = segs[0];
      if (!/^[A-Za-z0-9._\-]{5,50}$/.test(vanity)) return null;
      if (/\.(?:php|html?|js|css|png|jpe?g|gif|svg|mp4)$/i.test(vanity)) return null;
      if (VANITY_BLOCKLIST_RE.test(vanity)) return null;
      if (selfUidStr && vanity === selfUidStr) return null;
      return `https://www.facebook.com/${vanity}`;
    } catch (_) {
      return null;
    }
  }
  function extractCustomerProfileUrlFromDom(selfUid = null) {
    const rail = document.querySelector('div[role="complementary"]');
    const mainHeader = document.querySelector('div[role="main"] header');
    const main = document.querySelector('div[role="main"]');
    // 0) Nút Profile / Trang cá nhân (hỗ trợ cả tiếng Việt & tiếng Anh, kể cả
    //    dạng "Trang cá nhân của <Tên>" hoặc "Xem trang cá nhân")
    for (const scope of [rail, mainHeader, main, document].filter(Boolean)) {
      for (const a of scope.querySelectorAll('a[href]')) {
        const label = [a.getAttribute('aria-label'), a.getAttribute('title'), a.textContent]
          .filter(Boolean)
          .join(' ')
          .trim()
          .toLowerCase();
        if (!label || !PROFILE_ANCHOR_LABEL_HINTS.some((h) => label.includes(h))) continue;
        const normalized = normalizePersonalProfileHref(a.getAttribute('href') || '', selfUid);
        if (normalized) return normalized;
      }
    }
    // 1) UID tường minh (profile.php?id=<digits>, /user/<digits>) trong vùng chat/rail/header
    for (const scope of [rail, mainHeader, main].filter(Boolean)) {
      for (const a of scope.querySelectorAll('a[href*="profile.php?id="], a[href*="/user/"]')) {
        const normalized = normalizePersonalProfileHref(a.getAttribute('href') || '', selfUid);
        if (normalized) return normalized;
      }
    }
    // 2) Link trên header hoặc cột phải (hoạt động NGAY CẢ KHI cột phải đang đóng)
    for (const scope of [rail, mainHeader].filter(Boolean)) {
      for (const a of scope.querySelectorAll('a[href]')) {
        const normalized = normalizePersonalProfileHref(a.getAttribute('href') || '', selfUid);
        if (normalized) return normalized;
      }
    }
    // 3) Fallback header đầu vùng main (khi Messenger không dùng thẻ <header>)
    if (main) {
      const mainTop = main.getBoundingClientRect ? main.getBoundingClientRect().top : 0;
      for (const a of main.querySelectorAll('a[href]')) {
        const rect = a.getBoundingClientRect ? a.getBoundingClientRect() : null;
        if (rect && rect.height > 0 && rect.top - mainTop <= 110) {
          const normalized = normalizePersonalProfileHref(a.getAttribute('href') || '', selfUid);
          if (normalized) return normalized;
        }
      }
    }
    return null;
  }
  function findConversationInfoToggle() {
    const main = document.querySelector('div[role="main"]') || document;
    for (const el of main.querySelectorAll('[aria-label], [title]')) {
      const label = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().toLowerCase();
      if (!label || !CONVERSATION_INFO_TOGGLE_HINTS.some((h) => label.includes(h))) continue;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!rect || (rect.width > 0 && rect.height > 0)) return el;
    }
    return null;
  }
  function isCurrentDomThread(thread_id) {
    const target = normalizeBarePersonalThreadId(thread_id);
    if (!target) return false;
    const fromUrl = normalizeBarePersonalThreadId(window.location.href);
    if (fromUrl && fromUrl === target) return true;
    return normalizeBarePersonalThreadId(currentBaselineThreadId) === target;
  }
  function maybeSendCustomerProfileUrl(thread_id, { force = false, selfUid = null } = {}) {
    if (!force && !isCurrentDomThread(thread_id)) return null;
    const profileUrl = extractCustomerProfileUrlFromDom(selfUid);
    if (!profileUrl) return null;
    if (!force && sentThreadProfileUrls.get(thread_id) === profileUrl) return profileUrl;
    sentThreadProfileUrls.set(thread_id, profileUrl);
    if (sentThreadProfileUrls.size > 400) sentThreadProfileUrls.delete(sentThreadProfileUrls.keys().next().value);
    try {
      if (chrome?.runtime?.id) {
        chrome.runtime.sendMessage({
          type: 'UPDATE_THREAD_METADATA',
          data: { thread_id, profile_url: profileUrl, source_type: 'personal_messenger' }
        });
        console.log(`[CRM] Đã gửi link profile của khách cho backend: ${profileUrl}`);
        if (profileUrlScanTimer) { clearInterval(profileUrlScanTimer); profileUrlScanTimer = null; }
      }
    } catch (_) { }
    return profileUrl;
  }
  function scheduleCustomerProfileUrlScan(thread_id) {
    // Quét vài nhịp đầu (DOM hydrate lệch) + quét định kỳ 12s tới khi tìm
    // thấy: hội thoại sync xong từ trước không có sự kiện đổi thread, và
    // tab Messenger có thể đã mở sẵn đúng thread này từ trước đó.
    if (profileUrlScanTimer) { clearInterval(profileUrlScanTimer); profileUrlScanTimer = null; }
    [600, 2000, 5000].forEach((delay) => setTimeout(() => {
      try { maybeSendCustomerProfileUrl(thread_id); } catch (_) { }
    }, delay));
    profileUrlScanTimer = setInterval(() => {
      if (!isCurrentDomThread(thread_id)) {
        clearInterval(profileUrlScanTimer);
        profileUrlScanTimer = null;
        return;
      }
      try { maybeSendCustomerProfileUrl(thread_id); } catch (_) { }
    }, 12000);
  }

  // Lệnh chủ động từ CRM/background khi người dùng bấm "Lấy link profile"
  try {
    if (chrome?.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== 'SCRAPE_PERSONAL_PROFILE_URL') return undefined;
        const reqData = msg.data || {};
        const reqThreadId = String(reqData.thread_id || '');
        const selfUid = reqData.self_uid || null;
        (async () => {
          try {
            let found = maybeSendCustomerProfileUrl(reqThreadId, { force: true, selfUid });
            if (!found) {
              // Nếu cột thông tin bên phải đang đóng, bấm nhẹ nút "Thông tin cuộc trò chuyện"
              const hasRail = Boolean(document.querySelector('div[role="complementary"]'));
              if (!hasRail) {
                const toggle = findConversationInfoToggle();
                if (toggle) {
                  toggle.click();
                  for (let i = 0; i < 6 && !found; i++) {
                    await new Promise((r) => setTimeout(r, 400));
                    found = maybeSendCustomerProfileUrl(reqThreadId, { force: true, selfUid });
                  }
                }
              }
            }
            sendResponse({ ok: Boolean(found), profile_url: found || null, reason: found ? 'ok' : 'not_found' });
          } catch (err) {
            sendResponse({ ok: false, profile_url: null, reason: err?.message || 'scrape_error' });
          }
        })();
        return true;
      });
    }
  } catch (_) { }

  function makeDomMessageId(thread_id, parsed) {
    // Real Facebook native id (data-message-id/data-id/mid.*) is always the
    // most stable identifier when present. Facebook can place several
    // consecutive bubbles inside one native message wrapper, though. Keep
    // the first bubble's legacy id for DB compatibility and give subsequent
    // bubbles a stable suffix so they are not silently deduplicated.
    if (parsed.native_id) {
      const nativeId = String(parsed.native_id);
      const bubbleIndex = Number(parsed.bubble_idx) || 0;
      return bubbleIndex > 0 ? `${nativeId}__bubble_${bubbleIndex}` : nativeId;
    }
    // Fallback hash for messages with no native id. is_outgoing/sender_name/
    // effective_label are deliberately excluded: all three are derived from
    // the message row's aria-label (see the sender/direction block above),
    // which React can hydrate a beat after MutationObserver's first pass
    // fires. Hashing them in meant a re-scan of the SAME physical message
    // that read a different (still-settling) label produced a DIFFERENT id -
    // so neither this dedup nor the server's UNIQUE(fb_message_id) ever saw
    // it as the same message, and it landed as a ghost duplicate row with a
    // flipped direction (spec 045). Only thread_id+content go into the hash
    // now - content is read straight off the bubble text node, not the
    // label, so it doesn't share this instability.
    let textHash = 0;
    const mediaIdentity = (parsed.media_type && parsed.media_type !== 'text')
      ? `|${parsed.media_type}|${String(parsed.media_url || '').slice(0, 180)}`
      : '';
    const strToHash = `${thread_id}|${parsed.content}${mediaIdentity}`;
    for (let i = 0; i < strToHash.length; i++) {
      textHash = Math.imul(31, textHash) + strToHash.charCodeAt(i) | 0;
    }
    const occurrence = parsed.dom_occurrence_id ? `_occ_${parsed.dom_occurrence_id}` : '';
    return `dom_${thread_id}_hash_${Math.abs(textHash)}_${parsed.bubble_idx}${occurrence}`;
  }

  function getDomMessagePosition(sourceNode, threadId, expectedMessageId) {
    try {
      const log = sourceNode.closest?.('[role="log"]') || document.querySelector('div[role="main"] [role="log"]');
      if (!log) return null;
      const rows = Array.from(log.querySelectorAll('[role="article"]'));
      const candidates = [];
      // Flatten every parsed bubble, not just every article. Messenger can put
      // several rapid messages inside one article and article-level neighbors
      // cannot express their real order.
      const flatEntries = [];
      for (const row of rows) {
        for (const item of parseMessagesFromDOMNode(row, true)) {
          markDomOccurrence(item, row);
          flatEntries.push({ id: makeDomMessageId(threadId, item), row });
        }
      }
      const flatIndex = flatEntries.findIndex((entry) => entry.id === expectedMessageId);
      if (flatIndex >= 0) {
        return {
          dom_previous_message_id: flatEntries[flatIndex - 1]?.id || null,
          dom_next_message_id: flatEntries[flatIndex + 1]?.id || null,
          dom_order_index: flatIndex,
          dom_order_total: flatEntries.length
        };
      }
      const closest = sourceNode.matches?.('[role="article"]') ? sourceNode : sourceNode.closest?.('[role="article"]');
      if (closest) candidates.push(closest);
      sourceNode.querySelectorAll?.('[role="article"]').forEach((candidate) => candidates.push(candidate));
      let row = candidates.find((candidate) => {
        const parsed = parseMessagesFromDOMNode(candidate, true);
        return parsed.some((item) => makeDomMessageId(threadId, item) === expectedMessageId);
      }) || closest || candidates[0];
      if (!row) return null;
      const index = rows.indexOf(row);
      if (index < 0) return null;
      const nearestMessageId = (rowIndex, step, fromEnd) => {
        for (let cursor = rowIndex; cursor >= 0 && cursor < rows.length; cursor += step) {
          const parsed = parseMessagesFromDOMNode(rows[cursor], true);
          if (!parsed.length) continue;
          const item = parsed[fromEnd ? parsed.length - 1 : 0];
          const id = makeDomMessageId(threadId, item);
          if (id && id !== expectedMessageId) return id;
        }
        return null;
      };
      return {
        dom_previous_message_id: nearestMessageId(index - 1, -1, true),
        dom_next_message_id: nearestMessageId(index + 1, 1, false),
        dom_order_index: index,
        dom_order_total: rows.length
      };
    } catch (_) {
      return null;
    }
  }
  function seedBaseline(thread_id) {
    const existingRows = document.querySelectorAll('div[role="row"], div[role="article"], div[data-scope="messages_table"] div[dir="auto"]');
    const baselineParsed = [];
    existingRows.forEach(row => {
      const parsedMessages = parseMessagesFromDOMNode(row);
      parsedMessages.forEach(p => {
        markDomOccurrence(p, row);
        lastObservedMessages.set(makeDomMessageId(thread_id, p), domObservationSignature(p));
        baselineParsed.push(p);
      });
    });
    // Baseline phải chốt cả slot family để lần quét sau đọc lại cùng bong bóng
    // với bubble_idx trôi (hydrate trễ) không thành tin ma __bubble_N.
    for (const verdict of bubbleFamilyTracker.resolveBatch(toTrackerItems(thread_id, baselineParsed))) {
      bubbleFamilyTracker.markSeen(verdict.key);
    }
    while (lastObservedMessages.size > 2000) lastObservedMessages.delete(lastObservedMessages.keys().next().value);
  }

  // If the app/extension reconnects while Facebook is already open, a customer
  // message can be mounted before MutationObserver is attached. Re-submit only
  // incoming rows carrying Facebook's durable native id. The server's unique
  // fb_message_id makes this safe for old rows, while the just-arrived row is no
  // longer swallowed by the startup baseline.
  function replayStableIncomingTail(thread_id) {
    const main = document.querySelector('div[role=main]');
    if (!main) return;
    const rows = Array.from(main.querySelectorAll('div[role=row], div[role=article]')).slice(-32);
    for (const row of rows) {
      const rowParsed = parseMessagesFromDOMNode(row, true);
      const rowVerdicts = bubbleFamilyTracker.resolveBatch(toTrackerItems(thread_id, rowParsed));
      for (let parsedIdx = 0; parsedIdx < rowParsed.length; parsedIdx++) {
        const parsed = rowParsed[parsedIdx];
        const verdict = rowVerdicts[parsedIdx];
        if (!parsed.native_id) continue;
        // This recovery pass is incoming-only. Never forward an outgoing DOM bubble as CONTACT.
        // The previous hard-coded is_outgoing:false here manufactured the ghost text.
        if (parsed.is_outgoing) {
          markObservedOutgoing(thread_id, parsed.content);
          continue;
        }
        // Row ở đây luôn mang native id nên không cần chống echo theo text:
        // server tự khớp theo fb_message_id (reconcile spec 019). Check cũ
        // nuốt tin thật của khách trùng text (hoa/thường) với tin operator.
        markDomOccurrence(parsed, row);
        const fbMessageId = verdict.id;
        const domPosition = getDomMessagePosition(row, thread_id, fbMessageId);
        const observationSignature = domObservationSignature(parsed);
        const needsQuoteForward = Boolean(parsed.reply_quote_text) && !quotedReplyForwarded.has(String(fbMessageId).replace(/__bubble_\d+$/, ''));
        if (verdict.duplicate && !needsQuoteForward) continue;
        if (lastObservedMessages.get(fbMessageId) === observationSignature && !needsQuoteForward) continue;
        lastObservedMessages.set(fbMessageId, observationSignature);
        bubbleFamilyTracker.markSeen(verdict.key);
        if (isChatScrolledAwayFromBottom()) return;
        bubbleFamilyTracker.markSeen(verdict.key);

        const timestampMs = extractMidTimestampMs(fbMessageId || parsed.native_id) || parseLabelTimestampMs(parsed.effective_label, resolveDividerDateMs(parsed.dom_anchor || row), false);

        try {
          chrome.runtime.sendMessage({
            type: 'NEW_MESSAGE_FROM_FB',
            data: {
              thread_id,
              sender_id: null,
              sender_name: parsed.sender_name,
              member_name: parsed.member_name || null,
              member_avatar: parsed.member_avatar || null,
              content: parsed.content,
              is_outgoing: false,
              sender_role: 'customer',
              fb_message_id: fbMessageId,
              media_type: parsed.media_type || 'text',
              media_url: parsed.media_url || null,
              reply_quote_text: parsed.reply_quote_text || null,
              timestamp_ms: timestampMs,
              timestamp_source: timestampMs ? 'facebook_label' : 'startup_catchup',
              created_at: new Date(timestampMs || Date.now()).toISOString(),
              source: 'dom_observer',
              ...(domPosition || {}),
              dom_position_confirmed: Boolean(domPosition),
              contact_avatar: extractContactAvatarFromNode(row) || ''
            }
          });
          if (parsed.reply_quote_text) quotedReplyForwarded.add(String(fbMessageId).replace(/__bubble_\d+$/, ''));
        } catch (_) { }
      }
    }
  }

  // Debounce: trang Messenger phát hàng trăm mutation/giây; xử lý mỗi batch
  // ngay lập tức làm 2 renderer Chrome chạy ~100% CPU (reproduced 2026-09-18).
  // Gom mutation lại, xử lý tối đa mỗi 250ms — độ trễ không đáng kể với sync.
  let crmChatObserverBatch = null;
  const pendingDeferredIncomingIds = new Set();
  const chatObserver = new MutationObserver((mutations) => {
    if (isDedicatedBackgroundTab) return;
    if (crmChatObserverBatch) {
      for (const m of mutations) crmChatObserverBatch.push(m);
      return;
    }
    crmChatObserverBatch = Array.from(mutations);
    setTimeout(() => {
      const batch = crmChatObserverBatch;
      crmChatObserverBatch = null;
      try { processChatMutations(batch); } catch (_) { }
    }, 80);
  });

  // Forward một quan sát bubble về background -> backend. Tách riêng để đường
  // tức thời và đường defer (chờ hydrate native id) dùng chung payload.

  // Ngày của tin KHÔNG có trong nhãn giờ ("9:36 AM") - nhãn chỉ mang giờ, ngày
  // nằm ở divider phía trên ("Oct 16, 2026, 10:49 AM" / "Hôm Nay"). Stamp theo
  // ngày máy khiến cả khối tin cũ trôi sang ngày mở thread (reproduce
  // 2026-10-25: khối tin 16/10 thread cá nhân bị đóng dấu 24/10 - ngày cào).
  function parseDateDividerText(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 64) return null;
    const lower = t.toLowerCase();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (/^(hôm nay|today)$/.test(lower)) return today.getTime();
    if (/^(hôm qua|yesterday)$/.test(lower)) return today.getTime() - 86400000;
    const weekdayMap = {
      sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
      'chủ nhật': 0, 'thứ hai': 1, 'thứ ba': 2, 'thứ tư': 3, 'thứ năm': 4, 'thứ sáu': 5, 'thứ bảy': 6
    };
    if (Object.prototype.hasOwnProperty.call(weekdayMap, lower)) {
      for (let back = 1; back <= 7; back += 1) {
        const day = new Date(today.getTime() - back * 86400000);
        if (day.getDay() === weekdayMap[lower]) return day.getTime();
      }
      return null;
    }
    const monthsEn = {
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
      january: 0, february: 1, march: 2, april: 3, june: 5, july: 6, august: 7,
      september: 8, october: 9, november: 10, december: 11
    };
    let m = lower.match(/^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (m && Object.prototype.hasOwnProperty.call(monthsEn, m[1])) {
      return new Date(Number(m[3]), monthsEn[m[1]], Number(m[2])).getTime();
    }
    m = lower.match(/^(\d{1,2})\s+thg\s+(\d{1,2}),?\s+(\d{4})/);
    if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])).getTime();
    return null;
  }

  // Tìm divider ngày gần nhất PHÍA TRÊN bubble (trong phần log đang render -
  // Messenger ảo hóa nên số row có hạn). Chỉ nhận row divider thuần (không có
  // article/bubble) để chữ của tin khách trùng kiểu ngày không bị nhận nhầm.
  function resolveDividerDateMs(anchorNode) {
    try {
      if (!anchorNode || !anchorNode.closest) return null;
      const log = anchorNode.closest('[role="log"]')
        || document.querySelector('div[role="main"] [role="log"]');
      if (!log) return null;
      const row = anchorNode.closest('div[role="row"], div[role="article"]') || anchorNode;
      const rows = Array.from(log.querySelectorAll('div[role="row"], div[role="article"]'));
      const idx = rows.indexOf(row);
      if (idx < 0) return null;
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (rows[i].querySelector('[role="article"]')) continue;
        const dividerMs = parseDateDividerText(rows[i].textContent);
        if (dividerMs) return dividerMs;
      }
    } catch (_) { }
    return null;
  }

  function parseLabelTimestampMs(labelText, dateContextMs = null, allowTodayFallback = true) {
    const timeMatch = String(labelText || '').match(/\b(\d{1,2}):(\d{2})(?:\s*(AM|PM|SA|CH))?/i);
    if (!timeMatch) return null;
    let hours = parseInt(timeMatch[1], 10);
    const minutes = parseInt(timeMatch[2], 10);
    const ampm = timeMatch[3] ? timeMatch[3].toUpperCase() : null;
    if (ampm === 'PM' || ampm === 'CH') {
      if (hours < 12) hours += 12;
    } else if (ampm === 'AM' || ampm === 'SA') {
      if (hours === 12) hours = 0;
    }
    // Đường QUÉT (recovery/tail pass): không có divider ngày phía trên thì
    // KHÔNG được dán ngày máy - tin cũ vẫn mount trong DOM sẽ bị đóng dấu
    // hôm nay và rơi xuống cuối thread (reproduce 2026-11-03: rác label
    // "58 AM by Khang" đậu vào 3/11). Trả null để server giữ giờ cũ.
    if (!dateContextMs && !allowTodayFallback) return null;
    const stamped = dateContextMs ? new Date(dateContextMs) : new Date();
    stamped.setHours(hours, minutes, 0, 0);
    // Tự vệ "trôi qua nửa đêm" chỉ dùng khi KHÔNG có ngày tham chiếu.
    if (!dateContextMs && stamped.getTime() > Date.now() + 60000) {
      stamped.setDate(stamped.getDate() - 1);
    }
    return stamped.getTime();
  }

  function forwardIncomingDomObservation(thread_id, parsed, fbMessageId, contactAvatar, domPosition) {
    // Chống echo CHỈ áp cho row KHÔNG có native id: row mang mid thật được
    // server tự khớp theo fb_message_id (reconcile/hysteresis spec 019).
    // Check cũ chạy cho mọi row + normalize lowercase + cửa sổ 10 phút đã
    // nuốt tin thật của khách ("alo" của operator vs "Alo" của khách -
    // reproduce 2026-10-07). MIỄN TRỪ emoji-thuần: khách trả lời 👍 ngay sau
    // khi operator gửi 👍 là bình thường, không được drop.
    // Label "Tin nhắn do <tên khách> gửi lúc" là bằng chứng chiều DÒNG: echo
    // bubble của chính mình khi hydrate trễ thì hoặc is_outgoing=true (không
    // bao giờ vào được đây) hoặc chưa có label. Row còn nhãn khách mà chưa kịp
    // có native id phải đi tiếp - window 90s từng nuốt tin thật của khách
    // trùng nội dung tin operator vừa gửi ("alo" -> khách "alo" lại).
    const labelProvesIncoming = /Tin nhắn do .+ gửi lúc/i.test(String(parsed.effective_label || ''))
      && !/Tin nhắn do (?:Bạn|You) gửi/i.test(String(parsed.effective_label || ''));
    if (!parsed.native_id && !parsed.is_outgoing && !labelProvesIncoming
      && !/^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(String(parsed.content || ''))
      && isRecentObservedOutgoing(thread_id, parsed.content)) {
      obsDebug({ stage: 'ECHO_SUPPRESSED', thread: String(thread_id), content: String(parsed.content || '').substring(0, 40) });
      return;
    }

    let tsMs = null;
    let tsSource = 'realtime_fallback';
    // Ngày lấy từ divider FB gần nhất phía trên bubble; không thấy divider
    // (hội thoại mới / tin vừa đến) mới fallback ngày máy.
    const midTsMs = extractMidTimestampMs(fbMessageId || parsed.native_id);
    const labelTsMs = midTsMs || parseLabelTimestampMs(parsed.effective_label, resolveDividerDateMs(parsed.dom_anchor || null), (Date.now() - lastThreadAttachAt) > 3000 && !isChatScrolledAwayFromBottom());
    if (labelTsMs) {
      tsMs = labelTsMs;
      tsSource = 'facebook_label';
    }

    try {
      if (chrome?.runtime?.id) {
        console.log(`[DOM Observer] matched message: thread_id=${thread_id} | id=${fbMessageId} | media_type=${parsed.media_type || 'text'} | content="${String(parsed.content || '').substring(0, 40)}" | tsMs=${tsMs}`);
        chrome.runtime.sendMessage({
          type: 'NEW_MESSAGE_FROM_FB',
          data: {
            thread_id: thread_id,
            sender_id: parsed.is_outgoing ? capturedUserId : null,
            sender_name: parsed.sender_name,
            member_name: parsed.member_name || null,
            member_avatar: parsed.member_avatar || null,
            content: parsed.content,
            is_outgoing: parsed.is_outgoing,
            direction_evidence: parsed.direction_evidence || null,
            sender_role: parsed.is_outgoing ? 'operator' : 'customer',
            fb_message_id: fbMessageId,
            media_type: parsed.media_type || 'text',
            media_url: parsed.media_url || null,
            reply_quote_text: parsed.reply_quote_text || null,
            timestamp_ms: tsMs,
            timestamp_source: tsSource,
            created_at: new Date(tsMs || Date.now()).toISOString(),
            source: 'dom_observer',
            // Bubble forward trong window ngắn sau khi gắn baseline gần
            // như luôn là DOM lịch sử hydrate trễ, không phải tin vừa đến.
            initial_burst: (Date.now() - lastThreadAttachAt) < 8000,
            ...(domPosition || {}),
            dom_position_confirmed: Boolean(domPosition),
            contact_avatar: contactAvatar || ''
          }
        });
        if (parsed.reply_quote_text) quotedReplyForwarded.add(String(fbMessageId).replace(/__bubble_\d+$/, ''));
      }
    } catch (err) { }
  }

  const processChatMutations = (mutations) => {
    const thread_id = extractThreadIdFromUrl();
    if (!thread_id || !/^\d+$/.test(thread_id)) return;

    // Kiểm tra DOM stale (URL update nhưng sidebar chưa update)
    const activeSidebarItem = document.querySelector('a[aria-current="page"][href*="/messages/"], a[aria-current="true"][href*="/messages/"]');
    if (activeSidebarItem) {
      const activeUrl = activeSidebarItem.getAttribute('href') || '';
      const activeMatch = activeUrl.match(/\/messages\/(?:e2ee\/)?t\/([^\/?#]+)/);
      const activeId = activeMatch ? decodeURIComponent(activeMatch[1]) : null;
      if (activeId && String(activeId) !== String(thread_id)) return; // Bỏ qua toàn bộ mutation vì DOM chưa đồng bộ với URL
    }

    // Phát hiện đổi thread NGAY TRONG TICK của MutationObserver, không dùng setInterval để tránh trễ
    if (thread_id !== currentBaselineThreadId) {
      currentBaselineThreadId = thread_id;
      observerPaused = true;
      // Seed only the DOM that already exists at the instant this thread is
      // selected, then listen immediately. The old second seed 1.5s later
      // marked customer messages arriving during navigation as historical;
      // they appeared in CRM only after our next outgoing send caused another
      // mutation. Server-side stable-id dedup safely handles late history
      // hydration, so keeping this blind window is both unnecessary and lossy.
      // The mounted DOM already contains historical bubbles when switching users.
      // Do not replay that tail through realtime: history sync owns these rows.
      seedBaseline(thread_id);
      lastThreadAttachAt = Date.now();
      scheduleCustomerProfileUrlScan(thread_id);
      observerPaused = false;
      // Báo background quét panel "Thành viên trong đoạn chat" cho dropdown @
      // (background tự dedup 10 phút/thread, thread 1-1 sẽ trả list rỗng).
      try {
        if (globalThis.__fbCrmThreadMemberNotifyTimer) clearTimeout(globalThis.__fbCrmThreadMemberNotifyTimer);
        globalThis.__fbCrmThreadMemberNotifyTimer = setTimeout(() => {
          const p = chrome.runtime.sendMessage({ type: 'CHAT_THREAD_CHANGED', data: { thread_id } });
          if (p?.catch) p.catch(() => { });
        }, 1200);
      } catch (_) { }
    }

    if (observerPaused) return;

    mutations.forEach(mutation => {
      const changedNodes = mutation.type === 'attributes'
        ? [mutation.target]
        : Array.from(mutation.addedNodes || []);
      changedNodes.forEach(node => {
        if (node.nodeType !== 1) return;

        const inMain = node.closest?.('div[role="main"]');
        const inComposerOrHeader = node.closest?.('form, [role="contentinfo"], [aria-label*="composer"], [aria-label*="Soạn"], header, nav');
        if (!inMain || inComposerOrHeader || isInsideChatInfoDrawer(node, inMain)) return;
        const activeLogInMain = inMain.querySelector?.('[role="log"]');
        if (
          activeLogInMain
          && activeLogInMain.querySelector?.('[data-message-id], div[role="row"], div[role="article"]')
          && node !== activeLogInMain
          && node.contains(activeLogInMain)
          && !node.closest?.('div[role="article"], div[role="row"], [data-message-id]')
        ) {
          node = activeLogInMain;
        }

        const parsedMessages = parseMessagesFromDOMNode(node, true);
        if (parsedMessages.length === 0) return;

        // Baseline rows were already added to lastObservedMessages before the
        // observer was unpaused. Do not suppress incoming bubbles here: the first
        // customer reply often arrives while Messenger is still hydrating after
        // our outgoing bubble, and suppressing all incoming rows in that window
        // made the customer have to send a second message. Stable DOM/native IDs
        // below remain the replay guard for old history.
        const activeParsed = parsedMessages;
        if (activeParsed.length === 0) return;

        const contactAvatar = extractContactAvatarFromNode(node);

        // markDomOccurrence trước khi tính id: dom_ hash id có hậu tố _occ_N,
        // idempotent theo anchor nên lần gọi trong vòng dưới vẫn như cũ.
        activeParsed.forEach((parsed) => markDomOccurrence(parsed, node));
        const batchVerdicts = bubbleFamilyTracker.resolveBatch(toTrackerItems(thread_id, activeParsed));
        activeParsed.forEach((parsed, parsedIdx) => {
          // Every physical bubble gets its own identity. Content/time based
          // cooldowns incorrectly collapsed rapid messages such as c, c, c.
          markDomOccurrence(parsed, node);

          const verdict = batchVerdicts[parsedIdx];
          const fbMessageId = verdict.id;
          const domPosition = getDomMessagePosition(node, thread_id, fbMessageId);

          // Skip only if THIS exact reading (same id, same direction) was already
          // forwarded - a re-scan that now disagrees on direction is deliberately
          // let through (with the same fbMessageId) so the server's existing
          // reconcile/hysteresis path (spec 019) can settle it, rather than a new
          // duplicate row being created or the correction being silently dropped.
          const observationSignature = domObservationSignature(parsed);
          const needsQuoteForward = Boolean(parsed.reply_quote_text) && !quotedReplyForwarded.has(String(fbMessageId).replace(/__bubble_\d+$/, ''));
          if (verdict.duplicate) {
            // Row CÓ quote chưa forward vẫn đi tiếp: server backfill theo
            // fb_message_id, drift guard phía server chặn id trôi thành ghost.
            if (!needsQuoteForward) {
              // Chỉ log khi tracker là lý do DUY NHẤT chặn tin (lastObserved chưa
              // ghi cùng chữ ký) - còn lại là re-scan bình thường của tin đã
              // forward, không đáng log.
              if (lastObservedMessages.get(fbMessageId) !== observationSignature) {
                obsDebug({
                  stage: 'TRACKER_DUPLICATE',
                  thread: String(thread_id),
                  id: String(fbMessageId || '').substring(0, 50),
                  content: String(parsed.content || '').substring(0, 30)
                });
              }
              return;
            }
          }
          if (lastObservedMessages.get(fbMessageId) === observationSignature && !needsQuoteForward) return;
          // Tin outgoing text: bubble CHƯA có native id thì nhường cho composer/
          // network confirmation (dom_hash trôi khi hydrate sẽ thành ghost nếu
          // forward sớm). Đã có native id thì forward - server tự khớp theo mid:
          // ghép vào row pending của composer hoặc nhận diện trùng mid rồi bỏ.
          // Nhắn tay ngay trong Messenger không có đường confirmation nào khác,
          // gate cũ nuốt sạch tin này (reproduce 2026-10-09: 5 tin "alo" nhắn tay
          // chỉ còn 1 vào CRM).
          // Gate phải đứng TRƯỚC lastObservedMessages.set/markSeen: mark trước
          // làm lần đọc lại sau khi mid thật hydrate bị nuốt theo chữ ký cũ —
          // tin của chính mình mất khỏi CRM (reproduce 2026-11-03: tin B không
          // có row đối ứng ở thread B).
          const isPlainOutgoingDomText = parsed.is_outgoing
            && !parsed.media_url
            && (!parsed.media_type || parsed.media_type === 'text');
          if (isPlainOutgoingDomText && !parsed.native_id) {
            markObservedOutgoing(thread_id, parsed.content);
            return;
          }
          if (parsed.is_outgoing) markObservedOutgoing(thread_id, parsed.content);

          // Row CHƯA có native id (React hydrate trễ): đợi ~200ms rồi đọc lại đúng
          // node đó - nếu mid thật đã gắn thì forward bằng mid (server tự khớp,
          // hết nhân đôi khi mở thread); vẫn không có thì forward bản dom_ ngay.
          // KHÔNG gọi lastObservedMessages.set(fbMessageId) trước khi defer vì sẽ
          // khiến điều kiện trong timeout thấy đã observed và drop mất tin khách!
          if (!parsed.is_outgoing && !parsed.native_id && !parsed.media_url
            && (!parsed.media_type || parsed.media_type === 'text')) {
            if (pendingDeferredIncomingIds.has(fbMessageId)) return;
            pendingDeferredIncomingIds.add(fbMessageId);
            setTimeout(() => {
              pendingDeferredIncomingIds.delete(fbMessageId);
              try {
                let toForward = parsed;
                let idToUse = fbMessageId;
                let positionToUse = domPosition;
                let deferredVerdict = null;
                const rereadScope = parsed.dom_anchor || node;
                const rereadAll = parseMessagesFromDOMNode(rereadScope, true);
                const rereadContentMatch = (item) => !item.is_outgoing
                  && String(item.content || '') === String(parsed.content || '');
                const reread = rereadAll.find((item) => rereadContentMatch(item)
                  && (Number(item.bubble_idx) || 0) === (Number(parsed.bubble_idx) || 0))
                  || rereadAll.find(rereadContentMatch);
                if (reread && reread.native_id) {
                  markDomOccurrence(reread, node);
                  toForward = reread;
                  deferredVerdict = bubbleFamilyTracker.resolveBatch(toTrackerItems(thread_id, [reread]))[0];
                  idToUse = deferredVerdict.id;
                  positionToUse = getDomMessagePosition(node, thread_id, idToUse);
                }
                obsDebug({
                  stage: deferredVerdict ? 'REREAD_NATIVE_ID' : 'REREAD_SYNTHETIC',
                  thread: String(thread_id),
                  id: String(idToUse || '').substring(0, 50)
                });
                const deferredSignature = domObservationSignature(toForward);
                if (deferredVerdict && deferredVerdict.duplicate) return;
                if (lastObservedMessages.get(idToUse) !== deferredSignature) {
                  lastObservedMessages.set(idToUse, deferredSignature);
                  lastObservedMessages.set(fbMessageId, observationSignature);
                  bubbleFamilyTracker.markSeen(verdict.key);
                  if (isChatScrolledAwayFromBottom()) return;
                  bubbleFamilyTracker.markSeen(deferredVerdict ? deferredVerdict.key : verdict.key);
                  forwardIncomingDomObservation(thread_id, toForward, idToUse, contactAvatar, positionToUse);
                }
              } catch (_) {
                try {
                  lastObservedMessages.set(fbMessageId, observationSignature);
                  bubbleFamilyTracker.markSeen(verdict.key);
                  if (isChatScrolledAwayFromBottom()) return;
                  forwardIncomingDomObservation(thread_id, parsed, fbMessageId, contactAvatar, domPosition);
                } catch (_) { }
              }
            }, 200);
            return;
          }
          lastObservedMessages.set(fbMessageId, observationSignature);
          bubbleFamilyTracker.markSeen(verdict.key);
          if (isChatScrolledAwayFromBottom()) return;
          bubbleFamilyTracker.markSeen(verdict.key);
          if (lastObservedMessages.size > 2000) lastObservedMessages.delete(lastObservedMessages.keys().next().value);
          forwardIncomingDomObservation(thread_id, parsed, fbMessageId, contactAvatar, domPosition);
        });
      });
    });
  };

  // React sometimes hydrates an already-mounted Messenger article by changing
  // text/attributes instead of adding a new element. Reconcile only the tail
  // of the active log and only confirmed incoming bubbles; the existing
  // baseline/dedupe map prevents old history from being replayed.
  function reconcileLatestIncomingMessages() {
    if (observerPaused || isDedicatedBackgroundTab || isChatScrolledAwayFromBottom()) return;
    if (observerPaused) return;
    const thread_id = extractThreadIdFromUrl();
    if (!thread_id || !/^\d+$/.test(thread_id) || thread_id !== currentBaselineThreadId) return;
    const candidateLog = document.querySelector('[role="log"][aria-label*="Tin nh\u1eafn trong cu\u1ed9c tr\u00f2 chuy\u1ec7n"], [role="log"][aria-label*="Messages in the conversation"], [role="log"][aria-label*="Messages in conversation"]')
      || document.querySelector('div[role="main"] [role="log"]');
    const log = (candidateLog && candidateLog.querySelector('div[role="row"], div[role="article"], [data-message-id]'))
      ? candidateLog
      : (document.querySelector('div[role="main"] [role="grid"]') || document.querySelector('div[role="main"]'));
    if (!log) return;
    const rows = Array.from(log.querySelectorAll('div[role="row"], div[role="article"]'))
      .filter((r) => isSingleMessageWrapper(r) && !isInsideChatInfoDrawer(r, log))
      .slice(-24);
    const tailThresholdIdx = Math.max(0, rows.length - 6);
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const row = rows[rowIdx];
      const isTailRow = rowIdx >= tailThresholdIdx;
      const rowParsed = parseMessagesFromDOMNode(row, true);
      const rowVerdicts = bubbleFamilyTracker.resolveBatch(toTrackerItems(thread_id, rowParsed));
      for (let parsedIdx = 0; parsedIdx < rowParsed.length; parsedIdx++) {
        const parsed = rowParsed[parsedIdx];
        const verdict = rowVerdicts[parsedIdx];
        markDomOccurrence(parsed, row);
        const allowSyntheticIncomingTail = !parsed.is_outgoing
          && isTailRow
          && (Date.now() - lastThreadAttachAt) > 2500
          && !pendingDeferredIncomingIds.has(verdict.id);
        if (!parsed.native_id && !allowSyntheticIncomingTail) continue;
        const parsedText = String(parsed.content || '').toLocaleLowerCase('vi-VN');
        const isCallRow = /(?:cu?c g?i|nh?|b? l?|audio call|video call|missed call|call ended)/i.test(parsedText);
        const isMediaRow = Boolean(parsed.media_url || (parsed.media_type && parsed.media_type !== 'text'));
        if (parsed.is_outgoing) markObservedOutgoing(thread_id, parsed.content);
        // native id đã được đảm bảo ở trên -> bỏ chống echo theo text (server
        // khớp theo mid), trước đây nuốt tin khách trùng text tin operator.
        // Outgoing media is required here: MutationObserver often sees the
        // video shell before Facebook hydrates its native id/media element.
        // The periodic tail pass then provides the confirmation that clears
        // the CRM pending spinner. Plain outgoing text vẫn bỏ qua KHI CHƯA có
        // mid thật: otid/dom_ là id tạm, đường realtime đảm nhiệm. Nhưng bubble
        // mang mid.$ mà realtime đã lỡ bỏ (tab đang điều hướng, xác nhận chậm)
        // phải được lượt quét đuôi này cứu - server khớp theo mid nên không thể
        // thành ghost (reproduce 2026-10-09 12:54: 3/4 tin "alo" mất vì echo
        // không bao giờ tới server).
        const hasDurableMidId = /^(?:mid\.|\d+@(?:msgr|g\.us)\.\d+)/.test(String(parsed.native_id || ''));
        if (parsed.is_outgoing && !isCallRow && !isMediaRow && !hasDurableMidId) continue;
        const fbMessageId = verdict.id;
        const domPosition = getDomMessagePosition(row, thread_id, fbMessageId);
        const observationSignature = domObservationSignature(parsed);
        const needsQuoteForward = Boolean(parsed.reply_quote_text) && !quotedReplyForwarded.has(String(fbMessageId).replace(/__bubble_\d+$/, ''));
        if (verdict.duplicate && !needsQuoteForward) continue;
        if (lastObservedMessages.get(fbMessageId) === observationSignature && !needsQuoteForward) continue;
        const tsMs = extractMidTimestampMs(fbMessageId || parsed.native_id) || parseLabelTimestampMs(parsed.effective_label, resolveDividerDateMs(parsed.dom_anchor || row), false);
        lastObservedMessages.set(fbMessageId, observationSignature);
        bubbleFamilyTracker.markSeen(verdict.key);
        if (isChatScrolledAwayFromBottom()) return;
        bubbleFamilyTracker.markSeen(verdict.key);
        try {
          if (chrome?.runtime?.id) chrome.runtime.sendMessage({
            type: 'NEW_MESSAGE_FROM_FB',
            data: {
              thread_id,
              sender_id: parsed.is_outgoing ? capturedUserId : null,
              sender_name: parsed.sender_name,
              member_name: parsed.member_name || null,
              member_avatar: parsed.member_avatar || null,
              content: parsed.content,
              is_outgoing: parsed.is_outgoing,
              direction_evidence: parsed.direction_evidence || null,
              sender_role: parsed.is_outgoing ? 'operator' : 'customer',
              fb_message_id: fbMessageId,
              media_type: parsed.media_type || 'text',
              media_url: parsed.media_url || null,
              reply_quote_text: parsed.reply_quote_text || null,
              timestamp_ms: tsMs,
              timestamp_source: tsMs ? 'facebook_label' : 'realtime_fallback',
              created_at: new Date(tsMs || Date.now()).toISOString(),
              source: 'dom_observer',
              ...(domPosition || {}),
              dom_position_confirmed: Boolean(domPosition),
              contact_avatar: extractContactAvatarFromNode(row) || ''
            }
          });
          if (parsed.reply_quote_text) quotedReplyForwarded.add(String(fbMessageId).replace(/__bubble_\d+$/, ''));
        } catch (_) { }
      }
    }
    while (lastObservedMessages.size > 2000) lastObservedMessages.delete(lastObservedMessages.keys().next().value);
    while (quotedReplyForwarded.size > 2000) quotedReplyForwarded.delete(quotedReplyForwarded.keys().next().value);
  }

  // Initialize everything
  patchXHR(); patchFetch(); patchWebSocket();
  extractFbTokensFromDOM(); setInterval(extractFbTokensFromDOM, 3000);

  // Seed the already-mounted history once and start observing immediately.
  // Delaying this by 1s and seeding again after another 3s swallowed any
  // customer message received during those four seconds.
  observerPaused = true;
  const initialThreadId = extractThreadIdFromUrl();
  if (initialThreadId && /^\d+$/.test(initialThreadId)) {
    currentBaselineThreadId = initialThreadId;
    // Already-mounted history is seeded, not replayed as realtime.
    seedBaseline(initialThreadId);
    lastThreadAttachAt = Date.now();
    scheduleCustomerProfileUrlScan(initialThreadId);
  }
  chatObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'poster', 'aria-label', 'data-message-id', 'data-id']
  });
  observerPaused = false;
  // 250ms đốt CPU liên tục trên trang đông mutation (reproduced 2026-09-18:
  // 2 renderer Chrome ~100%/lõi). 1500ms vẫn đủ nhanh cho việc đối chiếu.
  setInterval(reconcileLatestIncomingMessages, 700);

  // ── Call Log Scanner ──────────────────────────────────────────────────────
  // Quét span[dir="auto"] chứa text cuộc gọi mỗi 2 giây.
  // Facebook Messenger (www.facebook.com) dùng cấu trúc:
  //   <span dir="auto">Cuộc gọi thoại</span>
  //   <span dir="auto">Đã nhỡ cuộc gọi thoại</span>
  //   <span dir="auto">Cuộc gọi video</span>
  var _callSentIds = new Set();
  var _callSeenCounts = new Map();
  var _callPendingDirections = new Map();
  var _lastScannedThreadId = null;
  var _callBaselineReady = false;

  function callSignatureHash(value) {
    var hash = 0;
    var input = String(value || '');
    for (var index = 0; index < input.length; index++) {
      hash = ((hash << 5) - hash) + input.charCodeAt(index);
      hash |= 0;
    }
    return Math.abs(hash).toString(36);
  }

  function scanCallLogsNow() {
    try {
      var threadId = extractThreadIdFromUrl();
      if (!threadId || !/^\d+$/.test(threadId)) return;

      if (threadId !== _lastScannedThreadId) {
        _lastScannedThreadId = threadId;
        _callSentIds.clear();
        _callSeenCounts.clear();
        _callPendingDirections.clear();
        _callBaselineReady = false;
      }

      // Scan only the active conversation's message log. role="main" also
      // contains the Messenger sidebar, whose conversation previews include
      // call text and unrelated avatars (confirmed against the live DOM).
      var mainContainer = document.querySelector(
        '[role="log"][aria-label*="Tin nh\u1eafn trong cu\u1ed9c tr\u00f2 chuy\u1ec7n"], ' +
        '[role="log"][aria-label*="Messages in the conversation"]'
      ) || document.querySelector('div[role="main"] [role="log"]');
      if (!mainContainer) return;

      // DOM virtualization remounts historical call rows while the history
      // viewport is away from the latest messages. Those are not realtime
      // calls. Reset the baseline while away from the bottom so returning to
      // the latest viewport also establishes a fresh baseline without emits.
      var callScroller = mainContainer;
      var scrollProbe = mainContainer;
      while (scrollProbe && scrollProbe !== document.body) {
        if (scrollProbe.scrollHeight > scrollProbe.clientHeight + 8) {
          callScroller = scrollProbe;
          break;
        }
        scrollProbe = scrollProbe.parentElement;
      }
      var distanceFromBottom = Math.max(0, callScroller.scrollHeight - callScroller.clientHeight - callScroller.scrollTop);
      if (distanceFromBottom > 120) {
        _callSeenCounts.clear();
        _callPendingDirections.clear();
        _callBaselineReady = false;
        return;
      }

      var spans = mainContainer.querySelectorAll('span[dir="auto"], h3');
      var contactHeading = document.querySelector('header h1, header h2, [role="main"] h1, [role="main"] h2, span[aria-level="1"]');
      var rawHeadingText = (contactHeading ? contactHeading.textContent : '').replace(/\s+/g, ' ').trim();
      rawHeadingText = rawHeadingText.replace(/(?:Hoạt động|Active|Đang hoạt động).*$/i, '').trim();
      var expectedContactName = rawHeadingText.toLowerCase();
      var scanCounts = new Map();
      var scanCalls = [];
      var seenCallRows = new Set();
      for (var i = 0; i < spans.length; i++) {
        var spanEl = spans[i];
        var txt = (spanEl.textContent || '').trim();
        var lower = txt.toLowerCase();
        if (!txt) continue;
        var isUnicodeOrEnCall = /(?:cu\u1ed9c\s*g\u1ecdi|nh\u1ee1|b\u1ecf\s*l\u1ee1)/iu.test(txt)
          || /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call\b|^missed\s+call\b|^call\s+ended\b/i.test(txt);
        if (!isUnicodeOrEnCall) continue;
        if (!lower.includes('video')) lower = lower + ' video';
        if (!lower.includes('cuộc gọi') && !lower.includes('nhỡ') && !lower.includes('bỏ lỡ') && !lower.includes('video')) continue;

        var parentEl = spanEl.closest('[role="button"]') || spanEl.closest('div.x78zum5') || spanEl.parentElement;
        if (!parentEl || !mainContainer.contains(parentEl)) continue;
        // A real Messenger bubble is an article. Sidebar previews are not.
        var canonicalCallRow = spanEl.closest('[role="article"]');
        if (!canonicalCallRow || !mainContainer.contains(canonicalCallRow)) continue;
        if (seenCallRows.has(canonicalCallRow)) continue;
        seenCallRows.add(canonicalCallRow);
        var parentText = parentEl ? (parentEl.textContent || '').trim() : '';
        var timeMatch = parentText.match(/(\d{1,2}:\d{2}|\d+\s*(?:giây|phút|giờ|ngày))/i);
        var timeStr = timeMatch ? timeMatch[1].replace(/[:\s]/g, '') : 'notime';
        // Missed is an outcome, not a sender direction. Avatar/position below
        // must decide which side owns the call row.
        lower = lower.replace(/\u0111\u00e3\s+nh\u1ee1|\u0111\u00e3\s+b\u1ecf\s+l\u1ee1|b\u1ecf\s+l\u1ee1/g, '');
        var isOutgoing = false;
        if (lower.includes('của bạn') || lower.includes('bởi bạn') || lower.includes('do bạn')) {
          isOutgoing = true;
        } else if (lower.includes('đã nhỡ') || lower.includes('bỏ lỡ')) {
          isOutgoing = false;
        } else {
          var rowContainer = spanEl.parentElement;
          for (var d = 0; d < 15 && rowContainer; d++) {
            var tag = rowContainer.tagName ? rowContainer.tagName.toLowerCase() : '';
            if (tag === 'article' || rowContainer.getAttribute('role') === 'row' || rowContainer.getAttribute('role') === 'listitem') break;
            rowContainer = rowContainer.parentElement;
          }
          if (rowContainer) {
            var imgs = rowContainer.querySelectorAll('img[alt], img[aria-label]');
            var hasContactAvatar = false;
            for (var ii = 0; ii < imgs.length; ii++) {
              var candidateAlt = (imgs[ii].getAttribute('alt') || imgs[ii].getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
              if (expectedContactName && candidateAlt && (expectedContactName.includes(candidateAlt) || candidateAlt.includes(expectedContactName))) {
                hasContactAvatar = true;
                break;
              }
              if (!expectedContactName) {
                var altTxt = (imgs[ii].getAttribute('alt') || imgs[ii].getAttribute('aria-label') || '').trim();
                if (altTxt && !/^(bạn|you)$/i.test(altTxt)) {
                  hasContactAvatar = true;
                  break;
                }
              }
            }
            if (hasContactAvatar) {
              isOutgoing = false;
            } else {
              var containerEl2 = document.querySelector('div[role="main"]') || document.body;
              var cRect2 = containerEl2.getBoundingClientRect();
              var sRect2 = spanEl.getBoundingClientRect();
              if (cRect2.width > 0 && sRect2.width > 0) {
                isOutgoing = (sRect2.left - cRect2.left) > (cRect2.width * 0.45);
              } else {
                isOutgoing = true;
              }
            }
          }
        }

        var durationMatch = parentText.match(/(\d+\s*(?:giây|phút|giờ))/i);
        // The owner label can be on the article itself, a deep child, or a
        // wrapper above it (Facebook changes this during hydration). Inspect
        // all three instead of querySelector-only, which misses the row itself
        // and caused an A -> B call to be guessed from geometry on B's side.
        if (!durationMatch) {
          durationMatch = parentText.match(/(\d+\s*(?:gi\u00e2y|ph\u00fat|gi\u1edd|secs?|seconds?|mins?|minutes?|hrs?|hours?))/i);
        }
        var ownershipLabels = [];
        var labelCursor = canonicalCallRow;
        for (var labelDepth = 0; labelDepth < 4 && labelCursor && mainContainer.contains(labelCursor); labelDepth++) {
          var cursorLabel = labelCursor.getAttribute?.('aria-label');
          if (cursorLabel) ownershipLabels.push(cursorLabel);
          labelCursor = labelCursor.parentElement;
        }
        var ownershipNodes = canonicalCallRow.querySelectorAll?.('[aria-label]') || [];
        for (var labelIndex = 0; labelIndex < ownershipNodes.length; labelIndex++) {
          ownershipLabels.push(ownershipNodes[labelIndex].getAttribute('aria-label') || '');
        }
        for (var ownerIndex = 0; ownerIndex < ownershipLabels.length; ownerIndex++) {
          var authoritativeDirection = globalThis.FbCrmCallDirection?.directionFromAccessibilityLabel(ownershipLabels[ownerIndex]);
          if (authoritativeDirection !== null && authoritativeDirection !== undefined) {
            isOutgoing = authoritativeDirection;
            break;
          }
        }

        // Final authority for call bubbles: Messenger renders the contact's
        // avatar only on the contact-owned row. "You" rows have no avatar.
        // Scope this strictly to the canonical call article so header/sidebar
        // avatars cannot flip the result. Do not let aria labels or geometry
        // override this rule.
        var rowAvatarCandidates = canonicalCallRow.querySelectorAll?.('img') || [];
        var hasVisibleRowAvatar = false;
        for (var avatarIndex = 0; avatarIndex < rowAvatarCandidates.length; avatarIndex++) {
          var avatarEl = rowAvatarCandidates[avatarIndex];
          var avatarSrc = avatarEl.currentSrc || avatarEl.src || '';
          if (!avatarSrc || /transparent|blank|emoji|staticxx/i.test(avatarSrc)) continue;
          var avatarRect = avatarEl.getBoundingClientRect?.();
          if (!avatarRect || avatarRect.width < 16 || avatarRect.height < 16) continue;
          if (avatarRect.width > 80 || avatarRect.height > 80) continue;
          var avatarStyle = window.getComputedStyle?.(avatarEl);
          if (avatarStyle && (avatarStyle.display === 'none' || avatarStyle.visibility === 'hidden' || avatarStyle.opacity === '0')) continue;
          hasVisibleRowAvatar = true;
          break;
        }
        isOutgoing = !hasVisibleRowAvatar;

        var displayContent = txt;
        if (durationMatch && !txt.includes(durationMatch[1])) displayContent = txt + ' • ' + durationMatch[1];

        // Direction is deliberately NOT part of identity. Facebook hydrates
        // ownership labels after the call row first appears; including the
        // temporary side here turned one call into two bubbles (first A, then B).
        var signature = threadId + '|' + displayContent.toLowerCase().replace(/\s+/g, ' ').trim() + '|' + timeStr;
        var occurrence = (scanCounts.get(signature) || 0) + 1;
        scanCounts.set(signature, occurrence);
        scanCalls.push({ signature: signature, occurrence: occurrence, displayContent: displayContent, timeStr: timeStr, isOutgoing: isOutgoing, hasRowAvatar: hasVisibleRowAvatar });
      }

      if (!_callBaselineReady) {
        // First scan establishes baseline: seed all existing calls as "already seen"
        // so only genuinely NEW calls after this point will trigger emission.
        scanCounts.forEach(function (count, signature) {
          _callSeenCounts.set(signature, count);
        });
        _callPendingDirections.clear();
        _callBaselineReady = true;
        return; // Don't emit anything on the very first scan - it's all history
      }

      for (var c = 0; c < scanCalls.length; c++) {
        var call = scanCalls[c];
        var previouslySeen = _callSeenCounts.get(call.signature) || 0;
        if (call.occurrence <= previouslySeen) continue;

        // Require 2 consecutive scans with the same avatar result (was 4)
        // to give lazy-loaded avatars time to mount before committing direction.
        var pendingKey = call.signature + '|occ' + call.occurrence;
        var pendingDirection = _callPendingDirections.get(pendingKey);
        if (!pendingDirection || pendingDirection.isOutgoing !== call.isOutgoing) {
          _callPendingDirections.set(pendingKey, { isOutgoing: call.isOutgoing, confirmations: 1 });
          continue;
        }
        pendingDirection.confirmations += 1;
        if (pendingDirection.confirmations < 2) continue;
        _callPendingDirections.delete(pendingKey);
        _callSeenCounts.set(call.signature, call.occurrence);

        // Duration/text are not unique: two separate calls to the same person
        // can both be "Voice call - 2 seconds". Baseline/seen-counts already
        // prevent old DOM rows from being emitted again, so add this detection
        // instant to distinguish genuinely new calls across the same thread.
        // Prefer Facebook's real message id when the row carries one: the DOM
        // history scan persists this same row under that mid, so a synthetic
        // id here used to insert a second bubble for one call (nhân 2).
        var rowMid = canonicalCallRow.getAttribute('data-message-id');
        if (!rowMid) {
          var midCarrier = canonicalCallRow.querySelector('[data-message-id]');
          rowMid = midCarrier ? midCarrier.getAttribute('data-message-id') : null;
        }
        var callId = (rowMid && /^mid\./i.test(rowMid))
          ? rowMid
          : 'call_dom_' + callSignatureHash(call.signature + '|occ' + call.occurrence);
        if (_callSentIds.has(callId)) continue;
        _callSentIds.add(callId);

        console.log('[CALL_SCANNER] Tim thay cuoc goi MOI: "' + call.displayContent + '" (' + call.timeStr + ') | hasRowAvatar=' + call.hasRowAvatar + ' | isOutgoing=' + call.isOutgoing + ' | thread=' + threadId + ' | id=' + callId);
        try {
          if (chrome && chrome.runtime && chrome.runtime.id) {
            chrome.runtime.sendMessage({
              type: 'NEW_MESSAGE_FROM_FB',
              data: {
                thread_id: threadId,
                fb_message_id: callId,
                sender_id: call.isOutgoing ? capturedUserId : null,
                sender_name: call.isOutgoing ? 'Bạn' : '',
                content: call.displayContent,
                is_outgoing: call.isOutgoing,
                has_row_avatar: call.hasRowAvatar,
                direction_evidence: 'call_article_avatar',
                media_type: 'text',
                source: 'dom_observer',
                timestamp_ms: Date.now(),
                timestamp_source: 'realtime_fallback',
                created_at: new Date().toISOString()
              }
            });
          }
        } catch (e) { }
      }
    } catch (e) { }
  }

  // Messenger mounts the final call bubble asynchronously after its ringing
  // dialog disappears. Targeted short retries make that bubble realtime while
  // retaining scanCallLogsNow's existing baseline/direction/dedup guards.
  function scheduleFastCallLogSync() {
    [0, 60, 140, 300, 600, 1000, 1600, 2500].forEach(function (delay) {
      window.setTimeout(scanCallLogsNow, delay);
    });
  }

  // Call result rows can mount without another ringing-dialog transition
  // (especially outbound/rejected calls). Observe the chat log itself so the
  // canonical call scanner runs immediately instead of waiting for history.
  var callLogScanTimer = null;
  var callLogObserver = new MutationObserver(function (mutations) {
    if (!mutations.some(function (mutation) { return mutation.addedNodes && mutation.addedNodes.length; })) return;
    if (callLogScanTimer) window.clearTimeout(callLogScanTimer);
    callLogScanTimer = window.setTimeout(function () {
      callLogScanTimer = null;
      scanCallLogsNow();
    }, 35);
  });
  // Do not attach this scanner to arbitrary DOM mutations. Video/image hydration
  // remounts virtualized historical call rows and previously emitted fake
  // call_dom_* records. Real incoming-call lifecycle explicitly seeds/runs it.

  // Synthetic call scanning is deliberately disabled: virtualized historical
  // call rows can remount and look new. The canonical stable-id observer below
  // handles fresh calls without creating fake call_dom_* events.

  // Incoming-call detector. A candidate is valid only when Facebook exposes a
  // visible modal dialog containing BOTH call action buttons and an SVG icon in
  // each button. Never scan page text: call-log messages also contain call words.
  function normalizeCallText(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function isVisibleCallElement(element) {
    if (!element || !element.isConnected) return false;
    var style = window.getComputedStyle(element);
    var rect = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0 && rect.width > 0 && rect.height > 0;
  }

  function callButtonIntent(button) {
    if (!button) return null;
    var labels = [
      button.getAttribute('aria-label'),
      button.getAttribute('title'),
      button.getAttribute('data-tooltip-content'),
      button.textContent
    ];
    var labelled = button.querySelectorAll ? button.querySelectorAll('[aria-label], [title], svg title') : [];
    for (var i = 0; i < labelled.length; i++) {
      labels.push(labelled[i].getAttribute('aria-label'));
      labels.push(labelled[i].getAttribute('title'));
      labels.push(labelled[i].textContent);
    }
    var combined = normalizeCallText(labels.filter(Boolean).join(' '));

    if (/chap nhan|accept|answer|answer call|tra loi|nghe|nhac may|pick up/.test(combined)) return 'accept';
    if (/tu choi|decline|reject|decline call|dismiss|hang up|end call|ignore|ket thuc|bo qua|khong nghe|huy cuoc goi/.test(combined)) return 'decline';
    return null;
  }

  // Control lookup is intentionally independent from ringing detection. Once
  // the CRM popup exists, Facebook may re-render the two control columns at
  // different times. Requiring both buttons again here made either action miss.
  function findIncomingCallActionButton(action) {
    var targetLabel = action === 'accept' ? 'Ch\u1ea5p nh\u1eadn' : 'T\u1eeb ch\u1ed1i';
    var exact = document.querySelector('[aria-label="' + targetLabel + '"][role="button"]') ||
      document.querySelector('[aria-label="' + targetLabel + '"]');
    if (exact && isVisibleCallElement(exact)) return exact;

    var allButtons = document.querySelectorAll('[role="button"], button, a');
    for (var i = 0; i < allButtons.length; i++) {
      var target = allButtons[i];
      if (!isVisibleCallElement(target)) continue;
      if (callButtonIntent(target) === action) {
        return target;
      }
    }
    return null;
  }

  function findKnownMessengerDeclineButton() {
    var root = liveIncomingCallCandidate?.dialog || document;
    var selectors = [
      'div[role="button"][tabindex="0"][aria-label="T\u1eeb ch\u1ed1i"].x1i10hfl.x1ejq31n.x18oe1m7.x1sy0etr',
      'div[role="button"][tabindex="0"][aria-label="T\u1eeb ch\u1ed1i"]',
      '[role="button"][aria-label="T\u1eeb ch\u1ed1i"]'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var exact = root.querySelector(selectors[i]);
      if (exact && isVisibleCallElement(exact)) return exact;
    }

    // Stable icon fingerprint from the supplied Messenger DOM. Facebook's x*
    // classes are generated and can change, while this decline-X vector is the
    // actual control graphic. Always climb back to the clickable role=button.
    var paths = root.querySelectorAll('svg path');
    for (var j = 0; j < paths.length; j++) {
      var pathData = String(paths[j].getAttribute('d') || '').trim();
      if (!pathData.startsWith('m12.631 25.138 5.196-5.189')) continue;
      var button = paths[j].closest('[role="button"], button');
      if (button && isVisibleCallElement(button)) return button;
    }
    return null;
  }

  // Independent decline fallback: current Messenger builds may omit the
  // aria-label but retain a red circular phone-off control. This intentionally
  // never references or derives position from the Accept button.
  function findRedIncomingCallDeclineButton() {
    var candidate = liveIncomingCallCandidate || findIncomingCallCandidate();
    var root = candidate?.dialog || document;
    var controls = root.querySelectorAll('[role="button"], button');
    var best = null;
    var bestScore = -Infinity;
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      if (!isVisibleCallElement(control) || callButtonIntent(control) === 'accept') continue;
      var rect = control.getBoundingClientRect();
      if (rect.width < 32 || rect.height < 32 || rect.width > 110 || rect.height > 110) continue;
      var painted = [control].concat(Array.from(control.querySelectorAll('div, span, svg')));
      var redStrength = 0;
      for (var j = 0; j < painted.length; j++) {
        var color = window.getComputedStyle(painted[j]).backgroundColor || '';
        var rgb = color.match(/rgba?\(\s*(\d+)\D+(\d+)\D+(\d+)/i);
        if (!rgb) continue;
        var red = Number(rgb[1]);
        var green = Number(rgb[2]);
        var blue = Number(rgb[3]);
        redStrength = Math.max(redStrength, red - Math.max(green, blue));
      }
      if (redStrength < 45) continue;
      var roundness = Math.abs(rect.width - rect.height);
      var score = redStrength - roundness;
      if (score > bestScore) { best = control; bestScore = score; }
    }
    return best;
  }
  function findCallButtonFromRingingText(action) {
    var candidate = liveIncomingCallCandidate || findIncomingCallCandidate();
    var root = candidate?.dialog || null;
    if (!root || !isVisibleCallElement(root)) return null;
    var pattern = action === 'accept'
      ? /chap nhan|accept|answer|tra loi|nghe|nhac may|pick up/
      : /tu choi|decline|reject|dismiss|hang up|end call|ket thuc|bo qua|khong nghe|huy cuoc goi/;
    var nodes = root.querySelectorAll('[aria-label], [title], [role="button"], button, span, div');
    var best = null;
    var bestArea = Infinity;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!isVisibleCallElement(node)) continue;
      var ownLabel = normalizeCallText((node.getAttribute?.('aria-label') || '') + ' ' + (node.getAttribute?.('title') || ''));
      var ownText = normalizeCallText(node.textContent || '');
      if (!pattern.test(ownLabel) && !(ownText.length > 0 && ownText.length <= 80 && pattern.test(ownText))) continue;
      var clickable = node.matches?.('[role="button"], button')
        ? node
        : node.closest?.('[role="button"], button') || node.querySelector?.('[role="button"], button');
      if (!clickable || !root.contains(clickable) || !isVisibleCallElement(clickable)) continue;
      var rect = clickable.getBoundingClientRect();
      var area = rect.width * rect.height;
      if (area < bestArea) { best = clickable; bestArea = area; }
    }
    return best;
  }

  function findDeclineButtonBesideAccept() {
    var acceptButton = findIncomingCallActionButton('accept');
    if (!acceptButton) return null;
    var root = acceptButton.closest?.('[role="dialog"], [role="alertdialog"]');
    if (!root) {
      var candidate = findIncomingCallCandidate();
      root = candidate?.dialog || null;
    }
    if (!root) return null;

    var acceptRect = acceptButton.getBoundingClientRect();
    var acceptX = acceptRect.left + acceptRect.width / 2;
    var acceptY = acceptRect.top + acceptRect.height / 2;
    var controls = root.querySelectorAll('[role="button"], button');
    var best = null;
    var bestScore = Infinity;
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      if (control === acceptButton || control.contains(acceptButton) || acceptButton.contains(control)) continue;
      if (!isVisibleCallElement(control) || callButtonIntent(control) === 'accept') continue;
      var rect = control.getBoundingClientRect();
      var x = rect.left + rect.width / 2;
      var y = rect.top + rect.height / 2;
      var dx = Math.abs(x - acceptX);
      var dy = Math.abs(y - acceptY);
      if (dx < 20 || dx > 320 || dy > 70) continue;
      var score = dx + dy * 4;
      if (callButtonIntent(control) === 'decline') score -= 1000;
      if (score < bestScore) { best = control; bestScore = score; }
    }
    return best;
  }

  function extractCallerNameFromDialog(dialog) {
    var nodes = dialog.querySelectorAll('h1, h2, h3, span, div');
    for (var i = 0; i < nodes.length; i++) {
      var raw = (nodes[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (!raw || raw.length > 120) continue;
      var normalized = normalizeCallText(raw);
      var marker = normalized.indexOf(' dang goi cho ban');
      if (marker > 0) {
        var directMatch = raw.match(/^(.+?)\s+đang gọi cho bạn(?:\s|$)/i);
        return (directMatch ? directMatch[1] : raw.slice(0, marker)).trim().substring(0, 60);
      }
    }
    return '';
  }

  function findIncomingCallCandidate() {
    var isAudioRinging = false;
    try {
      var audioElements = document.querySelectorAll('audio, video');
      for (var a = 0; a < audioElements.length; a++) {
        var mediaEl = audioElements[a];
        if (!mediaEl.paused && mediaEl.currentTime > 0 && /ring|call|audio|voice/i.test(mediaEl.src || '')) {
          isAudioRinging = true;
          break;
        }
      }
    } catch (_) { }

    var candidateSelectors = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="banner"]',
      'div[aria-label*="gọi"]',
      'div[aria-label*="call"]',
      'div[aria-label*="GỌI"]',
      'div[class*="call"]',
      'div[class*="Call"]',
      'div[class*="ring"]',
      'div[class*="Ring"]'
    ];
    var candidates = document.querySelectorAll(candidateSelectors.join(', '));
    for (var i = 0; i < candidates.length; i++) {
      var dialog = candidates[i];
      if (!isVisibleCallElement(dialog)) continue;

      // Never match elements inside main chat transcript grid/feed
      if (dialog.closest && dialog.closest('[role="main"], [role="grid"], [role="feed"]')) {
        continue;
      }

      var rawAria = dialog.getAttribute('aria-label') || '';
      var rawText = dialog.textContent || '';
      var combinedText = normalizeCallText(rawAria + ' ' + rawText);

      // Must be an active incoming call indicator or active audio ringtone
      var isCallIndicator = isAudioRinging || /cuoc goi|incoming call|dang goi cho ban|is calling/.test(combinedText);
      if (!isCallIndicator) continue;

      // The supplied Facebook DOM exposes these exact aria-labels on the
      // clickable role=button nodes. Prefer them before fuzzy text matching.
      var acceptButton = dialog.querySelector(
        '[role="button"][aria-label="Ch\u1ea5p nh\u1eadn"], [role="button"][aria-label="Accept"], [role="button"][aria-label="Answer"]'
      );
      var declineButton = dialog.querySelector(
        '[role="button"][aria-label="T\u1eeb ch\u1ed1i"], [role="button"][aria-label="Decline"], [role="button"][aria-label="Reject"]'
      );
      var buttons = dialog.querySelectorAll('[role="button"], button, a');
      for (var j = 0; j < buttons.length; j++) {
        if (!isVisibleCallElement(buttons[j])) continue;
        var intent = callButtonIntent(buttons[j]);
        if (!acceptButton && intent === 'accept') acceptButton = buttons[j];
        if (!declineButton && intent === 'decline') declineButton = buttons[j];
      }

      // Do not return a nested half of the controls. The previous OR condition
      // commonly returned the Accept column before the Decline column existed
      // in that candidate, making Accept reliable and Decline a null target.
      if (acceptButton || declineButton) {
        return { dialog: dialog, acceptButton: acceptButton, declineButton: declineButton, callerName: extractCallerNameFromDialog(dialog) };
      }
    }
    return null;
  }

  var incomingCallState = { phase: 'IDLE', signature: null, stableScans: 0, callId: null, callerName: '' };
  var liveIncomingCallCandidate = null;
  function scanIncomingCallDialog() {
    try {
      var candidate = findIncomingCallCandidate();
      liveIncomingCallCandidate = candidate || null;
      if (!candidate) {
        if (incomingCallState.phase === 'RINGING') {
          stopAllRingtoneAudio();
          chrome.runtime.sendMessage({ type: 'INCOMING_CALL_ENDED', data: { call_id: incomingCallState.callId, timestamp: Date.now() } });
          scheduleFastCallLogSync();
        }
        incomingCallState = { phase: 'IDLE', signature: null, stableScans: 0, callId: null, callerName: '' };
        return;
      }

      var threadId = extractThreadIdFromUrl();
      // Do not include caller name: Facebook inserts it after the dialog shell,
      // and changing the signature here would restart detection mid-ring.
      var signature = (threadId || 'unknown') + '|incoming-dialog';
      if (incomingCallState.signature !== signature) {
        incomingCallState = { phase: 'CANDIDATE', signature: signature, stableScans: 1, callId: null, callerName: candidate.callerName || '' };
        return;
      }
      incomingCallState.stableScans += 1;
      if (incomingCallState.phase !== 'RINGING' && incomingCallState.stableScans >= 2) {
        incomingCallState.phase = 'RINGING';
        incomingCallState.callId = 'incoming_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        incomingCallState.callerName = candidate.callerName || '';
        chrome.runtime.sendMessage({
          type: 'INCOMING_CALL_RINGING',
          data: { call_id: incomingCallState.callId, thread_id: threadId || null, caller_name: incomingCallState.callerName, timestamp: Date.now() }
        });
        // Seed the existing call rows before the new final row is mounted.
        // This ensures the first post-call scan can recognize it as new.
        scanCallLogsNow();
      } else if (incomingCallState.phase === 'RINGING' && candidate.callerName && candidate.callerName !== incomingCallState.callerName) {
        // Update the existing CRM popup as soon as the delayed caller name is mounted.
        incomingCallState.callerName = candidate.callerName;
        chrome.runtime.sendMessage({
          type: 'INCOMING_CALL_RINGING',
          data: { call_id: incomingCallState.callId, thread_id: threadId || null, caller_name: incomingCallState.callerName, timestamp: Date.now(), update: true }
        });
      }
    } catch (error) {
      console.warn('[CALL_RINGING] Detector error:', error);
    }
  }

  // MutationObserver catches Facebook's short-lived mount transitions; the
  // interval remains as a fallback when React mutates attributes in place.
  var incomingCallScanQueued = false;
  var incomingCallObserver = new MutationObserver(function () {
    if (incomingCallScanQueued) return;
    incomingCallScanQueued = true;
    window.setTimeout(function () {
      incomingCallScanQueued = false;
      scanIncomingCallDialog();
    }, 50);
  });
  incomingCallObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label', 'aria-modal', 'role'] });
  setInterval(scanIncomingCallDialog, 1500);
  // ── End Call Log Scanner ──────────────────────────────────────────────────

  // ─── CRM operator profile capture (2026-09-18) ───────────────────────────
  // Chỉ hoạt động trên tab profile do background mở với marker
  // crm_own_profile=1 (trang profile của chính operator). Đọc tên + avatar sau
  // khi Facebook hydrate xong rồi gửi về background qua runtime message. Tab
  // nền bị Facebook chặn hydration nên background mở tab ở chế độ active.
  try {
    const crmLinkImageMatch = location.search.match(/[?&]crm_link_img=([0-9a-f]{40})/);
    const crmPageProfileMatch = location.search.match(/[?&]crm_page_profile=(\d+)/);
    // Link-preview fetch ngay trong trang Messenger (không mở tab): background
    // gửi link cần đọc og:image/og:title — fetch same-origin có cookie FB.
    if (/crm_fetch_link=1/.test('1') && false) { /* placeholder no-op */ }
    if (/crm_own_profile=1/.test(location.search) || crmPageProfileMatch || crmLinkImageMatch) {
      const crmTargetPageId = crmPageProfileMatch ? crmPageProfileMatch[1] : null;
      const crmLinkHash = crmLinkImageMatch ? crmLinkImageMatch[1] : null;
      let crmProfileTries = 0;
      const crmPickOperatorProfile = () => {
        const imgEl = document.querySelector('image') || document.querySelector('img[src*="scontent"]');
        const avatarHref = imgEl ? (imgEl.getAttribute('xlink:href') || imgEl.getAttribute('href') || imgEl.src || '') : '';
        const ogEl = document.querySelector('meta[property="og:title"]');
        let raw = ((ogEl && ogEl.content) || '').trim()
          || ((document.querySelector('h1') || {}).textContent || '').trim()
          || (document.title || '').replace(/\s*[|\-–]\s*Facebook\s*$/i, '').trim();
        let name = raw && !/^(?:facebook|log in|đăng nhập)/i.test(raw) ? raw : '';
        if (!name) {
          const descEl = document.querySelector('meta[name="description"]') || document.querySelector('meta[property="og:description"]');
          const desc = ((descEl && descEl.content) || '').trim();
          const mDesc = desc.match(/^([^.,!?]{2,80}?)\s+(?:is on Facebook|đang ở trên Facebook|đang trên Facebook)/i);
          if (mDesc) name = mDesc[1].trim();
        }
        return { name: name || null, avatar: /^https?:\/\//.test(avatarHref) ? avatarHref : null };
      };
      const crmProfileTimer = setInterval(() => {
        crmProfileTries += 1;
        const profile = crmPickOperatorProfile();
        const crmGotEnough = crmLinkHash ? Boolean(profile.avatar) : Boolean(profile.name || profile.avatar);
        if (crmGotEnough || crmProfileTries >= 30) {
          clearInterval(crmProfileTimer);
          try {
            if (crmTargetPageId) chrome.runtime.sendMessage({ type: 'CRM_PAGE_PROFILE', pageId: crmTargetPageId, data: profile });
            else if (crmLinkHash) chrome.runtime.sendMessage({ type: 'CRM_LINK_IMAGE', hash: crmLinkHash, image: profile.avatar });
            else chrome.runtime.sendMessage({ type: 'CRM_OPERATOR_PROFILE', data: profile });
          } catch (_) { }
        }
      }, 2000);
    }
  } catch (_) { }

})();

// ── Seen watcher v2: avatar mini nằm DƯỚI bubble outgoing ──
// UI Messenger mới không còn alt '<Tên> đã xem lúc HH:MM'. Cách bắt chuẩn:
// khi khách đã xem tin, avatar mini của khách (nhóm: các thành viên) hiện
// NGAY DƯỚI bubble outgoing đó. Quét ảnh avatar size nhỏ (10-36px) trong
// vùng chat, gán mỗi avatar cho bubble outgoing gần nhất PHÍA TRÊN nó (cùng
// cột phải, cách tối đa 60px) - avatar thuộc bubble nào thì tin đó đã xem.
// Avatar phải khớp với avatar khách (header hoặc avatar cột trái của tin
// đến) để tránh nhầm sticker/ảnh nhỏ khác.
(function () {
  const lastReportedAt = new Map();
  const REPORT_WINDOW_MS = 15000;
  const SEEN_EXCLUDE = 'form, [contenteditable="true"], [role="textbox"], header, nav, [role="contentinfo"], [role="complementary"], [aria-label*="composer"], [aria-label*="Soạn"]';
  // Thu thập avatar đã biết PHẢI thấy được avatar header (avatar khách 1:1).
  const KNOWN_AVATAR_EXCLUDE = 'form, [contenteditable="true"], [role="textbox"], nav, [role="contentinfo"], [role="complementary"], [aria-label*="composer"], [aria-label*="Soạn"]';

  function normalizeAvatarSrc(src) {
    return String(src || '').split('?')[0].split('#')[0].trim();
  }

  // Avatar 'người thật' đã biết trong hội thoại: avatar header + avatar cột
  // trái của các tin ĐẾN (khách 1:1, hoặc thành viên nhóm).
  function getKnownContactAvatarSrcs(main) {
    const known = new Set();
    try {
      const mainRect = main.getBoundingClientRect();
      const allImgs = [...main.querySelectorAll('img')];
      for (const img of allImgs) {
        try {
          if (img.closest(SEEN_EXCLUDE)) continue;
          const src = img.currentSrc || img.src || '';
          if (!/scontent|fbcdn|avatar/i.test(src)) continue;
          const r = img.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          // Avatar header (vùng trên cùng của cột chat, 28-56px)
          if (r.width >= 28 && r.height >= 28 && r.width <= 56 && r.height <= 56 && r.top < mainRect.top + 140) {
            known.add(normalizeAvatarSrc(src));
            continue;
          }
          // Avatar cột trái của tin đến (16-40px, nằm nửa trái)
          if (r.width >= 16 && r.height >= 16 && r.width <= 40 && r.height <= 40
            && (r.left + r.width / 2 - mainRect.left) / Math.max(1, mainRect.width) <= 0.4) {
            known.add(normalizeAvatarSrc(src));
          }
        } catch (_) { }
      }
    } catch (_) { }
    return known;
  }

  function rowIsOutgoing(row, main) {
    try {
      const al = String(row.getAttribute('aria-label') || '');
      if (/do Bạn gửi|Bạn đã gửi|sent by you|You sent/i.test(al)) return true;
      if (/tin nhắn do .+ gửi|sent by .+ at/i.test(al)) return false; // sender khác Bạn
      const bubbles = [...row.querySelectorAll('div[dir="auto"], span[dir="auto"]')]
        .filter((b) => !b.querySelector('div[dir="auto"], span[dir="auto"]'));
      if (!bubbles.length) return false;
      const mainRect = main.getBoundingClientRect();
      if (!mainRect.width) return false;
      const best = bubbles.reduce((bestEl, c) => {
        const r = c.getBoundingClientRect();
        const br = bestEl ? bestEl.getBoundingClientRect() : null;
        return !br || r.width * r.height > br.width * br.height ? c : bestEl;
      }, null);
      if (!best) return false;
      const r = best.getBoundingClientRect();
      return (r.left + r.width / 2 - mainRect.left) / mainRect.width >= 0.5;
    } catch (_) { return false; }
  }

  function scanSeenAvatars() {
    try {
      const m = location.pathname.match(/(?:\/messages(?:\/e2ee)?)?\/t\/([^\/?#]+)/);
      if (!m) return;
      const threadId = decodeURIComponent(m[1]);
      const main = document.querySelector('div[role="main"]');
      if (!main) return;
      const knownAvatars = getKnownContactAvatarSrcs(main);

      // Ứng viên: (a) avatar mini khớp avatar khách, (b) alt 'đã xem' kiểu UI cũ.
      const candidates = [...main.querySelectorAll('img')].filter((img) => {
        try {
          if (img.closest(SEEN_EXCLUDE)) return false;
          const alt = String(img.alt || '').trim();
          if (/đã xem/i.test(alt) && !/^bạn\s+đã xem/i.test(alt)) return true; // UI cũ
          const r = img.getBoundingClientRect();
          if (r.width < 10 || r.height < 10 || r.width > 36 || r.height > 36) return false;
          const style = window.getComputedStyle(img);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
          const src = img.currentSrc || img.src || '';
          if (!src || /emoji|staticxx|rsrc|transparent|blank|sprites/i.test(src)) return false;
          if (knownAvatars.size && !knownAvatars.has(normalizeAvatarSrc(src))) return false;
          return true;
        } catch (_) { return false; }
      });
      if (!candidates.length) return;

      const outRows = [...main.querySelectorAll('div[role="row"], div[role="article"]')]
        .map((row) => ({ row, rect: row.getBoundingClientRect() }))
        .filter(({ row, rect }) => rect.width >= 50 && rect.height >= 10 && rowIsOutgoing(row, main));

      for (const img of candidates) {
        const aRect = img.getBoundingClientRect();
        if (!aRect.width || !aRect.height) continue;
        let owner = null;
        // Avatar nằm TRONG row outgoing (cấu trúc mới: status ngay dưới bubble
        // cùng article) -> bubble chính là row chứa nó.
        const containing = img.closest('div[role="row"], div[role="article"]');
        if (containing && rowIsOutgoing(containing, main)) {
          owner = { row: containing, rect: containing.getBoundingClientRect() };
        } else {
          // Avatar trong status row riêng -> bubble outgoing gần nhất phía trên.
          for (const cand of outRows) {
            if (cand.rect.bottom > aRect.top + 4) continue;    // row nằm DƯỚI avatar
            if (aRect.left < cand.rect.left - 40 || aRect.right > cand.rect.right + 40) continue; // khác cột
            if (aRect.top - cand.rect.bottom > 60) continue;   // cách quá xa -> thuộc bubble khác
            if (!owner || cand.rect.bottom > owner.rect.bottom) owner = cand;
          }
        }
        if (!owner) continue;
        const rowText = String(owner.row.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!rowText) continue;
        const alt = String(img.alt || '').trim();
        const avatarSrc = img.currentSrc || img.src || '';
        const reportKey = `${threadId}:${rowText}:${normalizeAvatarSrc(avatarSrc) || alt}`;
        const now = Date.now();
        if ((lastReportedAt.get(reportKey) || 0) > now - REPORT_WINDOW_MS) continue;
        lastReportedAt.set(reportKey, now);
        console.log('[SEEN_SCAN] avatar dưới bubble outgoing:', { thread: threadId, bubble: rowText.slice(0, 50), alt, avatar: avatarSrc.slice(0, 90) });
        try {
          chrome.runtime.sendMessage({ type: 'CRM_THREAD_SEEN', thread_id: threadId, alt, bubble_text: rowText, avatar_src: avatarSrc });
        } catch (_) { }
      }
    } catch (_) { }
  }

  setInterval(scanSeenAvatars, 3000);
})();

// ── E2EE Messenger 6-digit PIN detector & React auto-fill ───────────────────
// Phát hiện chính xác cả 2 dạng đòi mã PIN 6 số trong Chrome Messenger:
// (1) Popup nhập 6 số: input#mw-numeric-code-input-prevent-composer-focus-steal
// (2) Banner Sidebar "Thiếu lịch sử chat" + nút [role="button"][aria-label="Nhập mã PIN"]
// Tự bấm mở popup & điền 6 số nếu khách đã lưu PIN trong CRM; chỉ báo cảnh báo & tạm dừng cào
// cho đúng nick đang hiện banner/popup PIN.
(function initE2eePinWatcher() {
  if (typeof document === 'undefined' || !/facebook\.com|messenger\.com/i.test(location.hostname || '')) return;
  const PIN_INPUT_SELECTOR = 'input#mw-numeric-code-input-prevent-composer-focus-steal, input[autocomplete="one-time-code"][maxlength="6"][aria-label*="PIN" i]';
  const PIN_BANNER_BTN_SELECTOR = '[role="button"][aria-label="Nhập mã PIN"], [role="button"][aria-label="Enter PIN"], [role="button"][aria-label*="Thiếu lịch sử chat" i], [role="button"][aria-label*="Missing chat history" i]';
  let lastReportedKey = null;
  let pendingPinFromCrm = null;
  const attemptedPins = new Set();
  let scanTimer = null;

  function isElementMountedAndNotHidden(el) {
    if (!el || !el.isConnected) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      const dialog = el.closest?.('[role="dialog"]');
      if (dialog) {
        const dStyle = window.getComputedStyle(dialog);
        if (dStyle && (dStyle.display === 'none' || dStyle.visibility === 'hidden')) return false;
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  function isOnMessengerPage() {
    return /\/messages\b/i.test(location.pathname || '') || /messenger\.com/i.test(location.hostname || '');
  }

  function findE2eePinInput() {
    try {
      if (!isOnMessengerPage()) return null;
      const el = document.querySelector(PIN_INPUT_SELECTOR);
      // Không kiểm tra opacity:0 hay rect=0 vì Facebook cố tình đặt opacity:0
      // lên input#mw-numeric-code-input-prevent-composer-focus-steal để đè lên 6 ô trang trí.
      return isElementMountedAndNotHidden(el) ? el : null;
    } catch (_) {
      return null;
    }
  }

  function findE2eePinBannerButton() {
    try {
      if (!isOnMessengerPage()) return null;
      const directBtn = document.querySelector('[role="button"][aria-label="Nhập mã PIN"], [role="button"][aria-label="Enter PIN"]');
      if (isElementMountedAndNotHidden(directBtn)) return directBtn;
      const dismissBtn = document.querySelector('[role="button"][aria-label*="Thiếu lịch sử chat" i], [role="button"][aria-label*="Missing chat history" i]');
      if (isElementMountedAndNotHidden(dismissBtn)) return dismissBtn;
      return null;
    } catch (_) {
      return null;
    }
  }

  function reportPinStatus(pinRequired, reason) {
    const req = Boolean(pinRequired);
    const normReason = req ? (reason || 'pin_prompt_visible') : null;
    const key = `${req ? '1' : '0'}:${normReason || ''}`;
    if (key === lastReportedKey) return;
    lastReportedKey = key;
    try {
      chrome.runtime.sendMessage({
        type: 'CRM_E2EE_PIN_STATUS',
        pin_required: req,
        reason: normReason,
      });
    } catch (_) {}
  }

  function fillPinIntoInput(input, cleanPin) {
    attemptedPins.add(cleanPin);
    pendingPinFromCrm = cleanPin;
    try {
      input.focus();
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeSetter) nativeSetter.call(input, cleanPin);
      else input.value = cleanPin;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cleanPin }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) {}
    setTimeout(() => {
      const stillInput = findE2eePinInput();
      const stillBanner = findE2eePinBannerButton();
      if (!stillInput && !stillBanner) {
        reportPinStatus(false, null);
      } else {
        reportPinStatus(true, 'invalid_pin');
      }
    }, 2500);
    return true;
  }

  function tryAutoFillPin(pin) {
    const cleanPin = String(pin || '').trim();
    if (!/^\d{6}$/.test(cleanPin)) return false;
    if (attemptedPins.has(cleanPin)) return false;
    const input = findE2eePinInput();
    if (input) {
      return fillPinIntoInput(input, cleanPin);
    }
    const bannerBtn = findE2eePinBannerButton();
    if (bannerBtn && /Nhập mã PIN|Enter PIN/i.test(String(bannerBtn.getAttribute('aria-label') || bannerBtn.textContent || ''))) {
      pendingPinFromCrm = cleanPin;
      try { bannerBtn.click(); } catch (_) {}
      let tries = 0;
      const waitPopup = setInterval(() => {
        tries += 1;
        const openedInput = findE2eePinInput();
        if (openedInput) {
          clearInterval(waitPopup);
          if (!attemptedPins.has(cleanPin)) fillPinIntoInput(openedInput, cleanPin);
        } else if (tries >= 10) {
          clearInterval(waitPopup);
        }
      }, 300);
      return true;
    }
    pendingPinFromCrm = cleanPin;
    return false;
  }

  function scanE2eePinDialog() {
    if (!isOnMessengerPage()) return;
    const input = findE2eePinInput();
    if (input) {
      const isInvalid = String(input.getAttribute('aria-invalid') || '').toLowerCase() === 'true';
      if (!isInvalid && pendingPinFromCrm && !attemptedPins.has(pendingPinFromCrm)) {
        tryAutoFillPin(pendingPinFromCrm);
        return;
      }
      const nextReason = isInvalid
        ? 'invalid_pin'
        : (pendingPinFromCrm && attemptedPins.has(pendingPinFromCrm) ? 'invalid_pin' : 'pin_prompt_visible');
      reportPinStatus(true, nextReason);
      return;
    }
    const bannerBtn = findE2eePinBannerButton();
    if (bannerBtn) {
      if (pendingPinFromCrm && !attemptedPins.has(pendingPinFromCrm)) {
        tryAutoFillPin(pendingPinFromCrm);
        return;
      }
      const nextReason = (pendingPinFromCrm && attemptedPins.has(pendingPinFromCrm)) ? 'invalid_pin' : 'pin_banner_visible';
      reportPinStatus(true, nextReason);
      return;
    }
    // Chỉ báo pin_required=false khi trang Messenger đã mount xong giao diện chính,
    // tránh tab đang load dở ghi đè tắt cảnh báo của tab Messenger chính.
    if (document.querySelector('[role="navigation"], [role="log"], [role="main"]')) {
      reportPinStatus(false, null);
    }
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanE2eePinDialog();
    }, 1500);
  }

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'CRM_AUTOFILL_MESSENGER_PIN' && msg.pin) {
        const cleanPin = String(msg.pin).trim();
        if (/^\d{6}$/.test(cleanPin)) {
          attemptedPins.delete(cleanPin);
          pendingPinFromCrm = cleanPin;
          tryAutoFillPin(cleanPin);
        }
      }
    });
  } catch (_) {}

  try {
    const obs = new MutationObserver(scheduleScan);
    obs.observe(document.documentElement || document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-invalid'] });
  } catch (_) {}

  setTimeout(scanE2eePinDialog, 1500);
  setInterval(scanE2eePinDialog, 4000);
  // Keep MV3 Service Worker awake every 20s so WebSocket never drops on idle Chrome
  setInterval(() => {
    try {
      if (chrome?.runtime?.id) {
        chrome.runtime.sendMessage({ type: 'SW_KEEPALIVE' }, () => { void chrome.runtime.lastError; });
      }
    } catch (_) {}
  }, 20000);
})();
