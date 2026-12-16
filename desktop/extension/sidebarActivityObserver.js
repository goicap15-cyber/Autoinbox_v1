// Additive realtime fallback for Messenger's conversation list.
(function installSidebarActivityObserver() {
  const previous = globalThis.__FB_CRM_SIDEBAR_ACTIVITY_OBSERVER__;
  if (previous?.disconnect) {
    try { previous.disconnect(); } catch (_) {}
  }

  let lastFingerprint = '';
  let lastEmitAt = 0;
  let trailingTimer = null;
  let debounceTimer = null;
  const userReadThreads = new Map();

  function markUserReadThread(threadId) {
    if (!threadId) return;
    userReadThreads.set(String(threadId), Date.now());
  }

  function isUserReadRecently(threadId) {
    if (!threadId) return false;
    const at = userReadThreads.get(String(threadId));
    if (!at) return false;
    if (Date.now() - at > 15000) {
      userReadThreads.delete(String(threadId));
      return false;
    }
    return true;
  }

  function obsDebug(info) {
    try {
      if (!chrome?.runtime?.id) return;
      chrome.runtime.sendMessage({ type: 'CONTENT_DEBUG', data: { kind: 'obs', ...info } }).catch(() => {});
    } catch (_) {}
  }

  function normalize(value) {
    return String(value || '')
      .replace(/^[\s\u00b7\u2022.\-|•·]+|[\s\u00b7\u2022.\-|•·]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function hash(value) {
    let result = 2166136261;
    const input = String(value || '');
    for (let index = 0; index < input.length; index += 1) {
      result ^= input.charCodeAt(index);
      result = Math.imul(result, 16777619);
    }
    return (result >>> 0).toString(36);
  }

  const isMessengerHost = /(^|\.)messenger\.com$/i.test(location.hostname);

  const TIME_LINE_RE = /^(?:bây giờ|just now|vừa xong|vài giây|a few seconds ago|hôm qua|yesterday|thứ\s+[a-zà-ỹ]+|chủ\s+nhật|mon|tue|wed|thu|fri|sat|sun|\d{1,2}:\d{2}|\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y|min|mins|hr|hrs|wk|yr)(?:\s*(?:trước|ago))?)$/iu;
  const SIDEBAR_CHROME_RE = /^(?:trả\s*lời\s*\??|reply\s*\??|trao\s+đổi\s+thêm\s*\??|follow\s*-?\s*up\s*\??|đang gõ(?: tin nhắn)?|typing[.…]*|đã xem(?: tin nhắn)?|seen|đã nhìn(?: tin nhắn)?|xem tin nhắn|tin nhắn mới|new\s+messages?|gửi tin nhắn|hủy bỏ|cancel|đang gọi\W*|tin nhắn chưa đọc\s*:?|unread(?:\s+messages?)?\s*:?|chưa\s+đọc\s*:?)$/iu;
  const PRESENCE_LINE_RE = /^(?:đang|đang hoạt động.*|hoạt động(?:\s+\d+.*)?|đã hoạt động.*|active now|active recently|active \d+.*|online|offline)$/iu;
  const UNREAD_SUMMARY_RE = /^(?:Unread\s*|Chưa\s+đọc\s*)?([^\n:]{2,70}?)\s+(?:sent\s+you\s+a\s+message|sent\s+a\s+message|đã\s+gửi\s+(?:một\s+)?tin\s+nhắn(?:\s+cho\s+bạn)?)(?:\s*:\s*["“]([\s\S]+?)["”])?\.?(?:\s*\d+\s*(?:s|m|h|d|w|y|min|mins|hr|hrs|wk|yr))?$/iu;
  const dedupeDoubledTitle = (s) => {
    const str = String(s || '').trim();
    if (str.length >= 6 && str.length % 2 === 0) {
      const half = str.slice(0, str.length / 2);
      if (half === str.slice(str.length / 2)) return half;
    }
    return str;
  };

  const CLEAN_SIDEBAR_NAME = (raw) => dedupeDoubledTitle(String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .replace(/(?:Tin nhắn chưa đọc|Unread messages?)\s*:[\s\S]*$/iu, '')
    .replace(/^(?:Unread(?=\p{Lu}|\s|:)\s*:?\s*|Chưa\s+đọc(?=\p{Lu}|\s|:)\s*:?\s*)/u, '')
    .replace(/^(?:Active\s+now|Active\s+recently|Active\s+\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w)(?:\s+ago)?|Đang\s+hoạt\s+động|Đã\s+hoạt\s+động(?:\s+\d+\s*(?:giây|phút|giờ|ngày|tuần)(?:\s+trước)?)?)\s*(?=[\p{L}])/iu, '')
    .replace(/\s+(?:sent\s+(?:you\s+)?(?:a\s+|an\s+|\d+\s+)?(?:messages?|photos?|images?|videos?|attachments?|stickers?|gifs?|voice\s+messages?|audio|files?|links?)|shared\s+(?:a\s+|an\s+)?(?:post|reel|link|photo|video|attachment)|reacted\s+[\s\S]*|called\s+you|missed\s+(?:your\s+|a\s+)?call|đã\s+gửi(?:\s+cho\s+bạn)?\s+[\s\S]*)[\s\S]*$/iu, '')
    .replace(/\.\d{1,3}\s*(?:s|m|h|d|w|y|min|mins|hr|hrs|wk|yr)\s*$/iu, '')
    .trim());

  function extractThreadId(href) {
    const raw = String(href || '');
    const m = raw.match(/\/messages\/(?:(?:requests(?:\/spam)?|spam)\/)?(?:e2ee\/)?t\/([^\/?#]+)/i)
      || (isMessengerHost ? raw.match(/\/t\/([^\/?#]+)/i) : null);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function detectRowUnread(row, threadId) {
    if (isUserReadRecently(threadId)) {
      return false;
    }

    const activePathThreadId = extractThreadId(location.pathname);
    const isCurrentOpenThread = Boolean(
      (activePathThreadId && activePathThreadId === threadId)
      || row.getAttribute?.('aria-current') === 'page'
      || row.querySelector?.('[aria-current="page"]')
    );

    if (row.querySelector('[data-testid="unread-count"], .unread')) return true;
    if (!isCurrentOpenThread && /(?:Tin nhắn chưa đọc|Unread messages?)\s*:/iu.test(String(row.innerText || row.textContent || ''))) {
      return true;
    }

    for (const el of row.querySelectorAll('[aria-label]')) {
      const label = (el.getAttribute('aria-label') || '').trim();
      if (!label) continue;
      if (/^(?:đánh dấu(?: là)? chưa đọc|mark as unread)$/i.test(label)) return false;
      if (/^(?:đánh dấu(?: là)? đã đọc|mark as read)$/i.test(label)) return true;
      if (!isCurrentOpenThread && !/đánh dấu|mark as/i.test(label) && /chưa đọc|unread|tin nhắn mới|new message/i.test(label)) {
        return true;
      }
    }

    // Hội thoại đang mở trực tiếp trên tab này có nền/chấm highlight xanh của
    // Messenger cho dòng active — không được nhận nhầm thành chấm chưa đọc.
    if (isCurrentOpenThread) return false;

    const rowRect = row.getBoundingClientRect ? row.getBoundingClientRect() : null;
    for (const el of row.querySelectorAll('div, span, i')) {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w < 6 || w > 16 || h < 6 || h > 16 || Math.abs(w - h) > 3) continue;
      if (el.children.length > 0 || (el.textContent || '').trim()) continue;
      if (el.closest('svg, img')) continue;
      if (rowRect && rowRect.width > 0) {
        const elRect = el.getBoundingClientRect();
        if (elRect.left < rowRect.left + rowRect.width * 0.45) continue;
      }
      const st = getComputedStyle(el);
      const radius = parseFloat(st.borderTopLeftRadius);
      if (!(Number.isFinite(radius) && radius >= Math.min(w, h) / 2)) continue;
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(st.backgroundColor);
      if (!m) continue;
      const alpha = m[4] === undefined ? 1 : Number(m[4]);
      if (alpha < 0.2) continue;
      if (+m[3] >= 175 && +m[1] <= 100 && +m[2] >= 40 && +m[2] <= 185) return true;
    }
    return false;
  }

  function readSidebarActivity() {
    if ((!isMessengerHost && !/\/messages(?:\/|$|\?)/i.test(location.pathname + location.search)) || /\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)/i.test(location.pathname) || /[?&]crm_tab_role=requests\b/i.test(location.search)) {
      return { fingerprint: '', threads: [] };
    }
    const selectors = [
      'a[href*="/messages/t/"]',
      'a[href*="/messages/e2ee/t/"]',
      ...(isMessengerHost ? ['a[href*="/t/"]'] : [])
    ].join(',');
    const seen = new Set();
    const rows = [];
    const threads = [];
    for (const link of document.querySelectorAll(selectors)) {
      if (link.hasAttribute('data-crm-href-spoof')) continue;
      const href = link.getAttribute('href') || link.href || '';
      if (/\/messages\/(?:(?:e2ee\/)?(?:requests|spam|filtered)|(?:requests|spam|filtered)\/e2ee)(?:\/|$|\?)/i.test(href)) continue;
      if (link.closest('[role="main"], [role="complementary"], [role="dialog"], [role="log"], [role="banner"], [data-pagelet*="ChatTab"]')) continue;
      const threadId = extractThreadId(href);
      if (!threadId || seen.has(threadId)) continue;
      const row = link.closest('[role="row"], [role="listitem"], li') || link.parentElement || link;
      const rawRowPreviewText = String(row.innerText || row.textContent || '');
      if (/(?:^|\n)\s*(?:message\s+requests?|tin\s+nhắn\s+(?:đang\s+)?chờ|yêu\s+cầu\s+tin\s+nhắn)(?:\s|$|[·•:]|(?=\p{Lu}))/iu.test(rawRowPreviewText)) continue;

      // Đọc TỪNG span lá riêng biệt TRƯỚC (tuyệt đối không đẩy nguyên khối row.innerText lên đầu
      // vì khi Chrome chạy ẩn, innerText mất xuống dòng và dán liền "UnreadLê Văn Khang sent you a message.2w").
      const rawChunks = [];
      for (const sp of row.querySelectorAll('h2, h3, [role="heading"], [dir="auto"], span')) {
        if (sp.querySelector('[dir="auto"]')) continue;
        const t = String(sp.innerText || sp.textContent || '').trim();
        if (t) rawChunks.push(t);
      }
      if (rawChunks.length === 0) {
        const rawInnerText = String(row.innerText || row.textContent || '').trim();
        if (rawInnerText) rawChunks.push(rawInnerText);
      }

      const expandedText = rawChunks.join('\n')
        .replace(/((?:Tin nhắn chưa đọc|Unread messages?)\s*:)/giu, '\n$1\n')
        .replace(/\s*[·•]\s*(trả\s*lời\s*\??|reply\s*\??|follow\s*-?\s*up\s*\??)/giu, '\n$1\n')
        .replace(/\s*[·•]\s*((?:\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y|min|mins|hr|hrs|wk|yr)(?:\s*(?:trước|ago))?|bây giờ|just now|vừa xong|vài giây|a few seconds ago|hôm qua|yesterday|thứ\s+[a-zà-ỹ]+|chủ\s+nhật|\d{1,2}:\d{2}))(?=\s|$|\n|[·•])/giu, '\n$1\n')
        .replace(/\.\s*((?:\d{1,2}\s*(?:giây|phút|giờ|ngày|tuần|s|m|h|d|w|min|mins|hr|hrs|wk)(?:\s*(?:trước|ago))?|bây\s+giờ|just\s+now|vừa\s+xong))(?=\s|$|\n)/giu, '.\n$1\n');

      const lines = [];
      let summaryNameHint = '';
      let summaryQuotedSnippet = '';
      for (const rawLine of expandedText.split(/\n+/)) {
        const cleaned = normalize(rawLine);
        if (!cleaned) continue;
        if (/^(?:Tin nhắn chưa đọc|Unread(?:\s+messages?)?|Chưa\s+đọc)\s*:?$/iu.test(cleaned)) continue;
        const sumMatch = cleaned.match(UNREAD_SUMMARY_RE);
        if (sumMatch) {
          const hintName = CLEAN_SIDEBAR_NAME(sumMatch[1]);
          if (hintName && !summaryNameHint) summaryNameHint = hintName;
          if (sumMatch[2] && !summaryQuotedSnippet) summaryQuotedSnippet = normalize(sumMatch[2]);
          continue;
        }
        if (lines[lines.length - 1] !== cleaned) lines.push(cleaned);
      }
      if (!lines.length && !summaryNameHint) continue;
      seen.add(threadId);
      const unread = detectRowUnread(row, threadId);
      const userReadOnFb = isUserReadRecently(threadId);

      const rawNameCandidate = lines.find((l) => !TIME_LINE_RE.test(l) && !SIDEBAR_CHROME_RE.test(l) && !PRESENCE_LINE_RE.test(l) && !/^(?:Bạn|Tôi|You)\s*:?$/iu.test(l)) || summaryNameHint || lines[0] || '';
      const cleanedName = CLEAN_SIDEBAR_NAME(rawNameCandidate) || summaryNameHint;
      const name = (cleanedName && cleanedName.length >= 2 && !SIDEBAR_CHROME_RE.test(cleanedName) && !TIME_LINE_RE.test(cleanedName) && !/^(?:Bạn|Tôi|You)\s*:?$/iu.test(cleanedName))
        ? cleanedName
        : `Khách hàng (${threadId.slice(0, 8)})`;

      const MEDIA_SUMMARY_LINE_RE = /(?:sent|shared|đã\s+gửi|đã\s+chia\s+sẻ)\s+(?:you\s+)?(?:a\s+|an\s+|one\s+|một\s+|\d+\s+)?(?:photos?|images?|videos?|attachments?|stickers?|gifs?|voice\s+messages?|audio|files?|ảnh|bức\s+ảnh|tệp|tập\s+tin|nhãn\s+dán|tin\s+nhắn\s+thoại|file)/iu;
      const timeLine = [...lines].reverse().find((line) => TIME_LINE_RE.test(line)) || '';
      let lastMessage = [...lines].reverse().find((line) => (
        line !== name
        && (MEDIA_SUMMARY_LINE_RE.test(line) || CLEAN_SIDEBAR_NAME(line) !== name)
        && line.length >= 1
        && line.length < 200
        && !TIME_LINE_RE.test(line)
        && !SIDEBAR_CHROME_RE.test(line)
        && !PRESENCE_LINE_RE.test(line)
        && !UNREAD_SUMMARY_RE.test(line)
      )) || summaryQuotedSnippet || '';
      if (lastMessage && name && lastMessage.startsWith(name) && lastMessage.length > name.length) {
        const stripped = normalize(lastMessage.slice(name.length));
        if (stripped && !TIME_LINE_RE.test(stripped) && !SIDEBAR_CHROME_RE.test(stripped)) {
          lastMessage = stripped;
        }
      }
      const isBareOutgoingPrefix = /^(?:Bạn|Tôi|You)\s*:?$/iu.test(lastMessage);
      let isSidebarLike = false;
      if (!lastMessage || isBareOutgoingPrefix) {
        const hasSemanticLike = Array.from(row.querySelectorAll('svg, img, [aria-label], [title]')).some((el) => {
          if (el.matches?.('[role="button"], button') || el.closest?.('[role="button"], button')) return false;
          const labelVal = String(
            (String(el.tagName || '').toUpperCase() === 'TITLE' ? el.textContent : '')
            || el.getAttribute?.('alt')
            || el.getAttribute?.('aria-label')
            || el.getAttribute?.('title')
            || ''
          ).trim();
          return /(?:giơ ngón tay cái|thumbs?\s*up|like,\s*thumbs?\s*up|biểu tượng thích|👍)/iu.test(labelVal);
        });
        const hasInlinePreviewLikeSvg = !hasSemanticLike && Array.from(row.querySelectorAll('svg')).some((svg) => {
          if (svg.matches?.('[role="button"], button') || svg.closest?.('[role="button"], button, h2, h3, [role="heading"]')) return false;
          if (svg.querySelector('image, img, mask, pattern, foreignObject')) return false;
          const paths = svg.querySelectorAll('path');
          if (paths.length < 1 || paths.length > 4) return false;
          const r = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
          const w = Number(r?.width || parseFloat(svg.getAttribute('width')) || 0);
          const h = Number(r?.height || parseFloat(svg.getAttribute('height')) || 0);
          return w >= 12 && w <= 26 && h >= 12 && h <= 26 && Math.abs(w - h) <= 4;
        });
        if (hasSemanticLike || hasInlinePreviewLikeSvg) {
          isSidebarLike = true;
          lastMessage = isBareOutgoingPrefix ? 'You: 👍' : '👍';
        }
      }

      let rowMediaThumb = '';
      for (const imgEl of row.querySelectorAll('img[src]')) {
        if (imgEl.closest('svg')) continue;
        const ir = imgEl.getBoundingClientRect ? imgEl.getBoundingClientRect() : null;
        const iw = Number(ir?.width || imgEl.width || 0);
        const ih = Number(ir?.height || imgEl.height || 0);
        if (iw > 0 && ih > 0 && iw >= 14 && iw <= 44 && ih >= 14 && ih <= 44) {
          const isrc = String(imgEl.currentSrc || imgEl.getAttribute('src') || '');
          if (isrc && !isrc.includes('/emoji.php') && !isrc.includes('/rsrc.php')) {
            rowMediaThumb = hash(isrc);
          }
        }
      }
      const fpPreview = String(lastMessage || '').replace(/(?:đang soạn|đang nhập|typing)\S*/gi, '').slice(0, 120);
      rows.push(`${threadId}|${unread ? 1 : 0}|${userReadOnFb ? 1 : 0}|${name.slice(0, 48)}|${fpPreview}|${timeLine.slice(0, 16)}|${rowMediaThumb}`);
      threads.push({
        thread_id: threadId,
        name: name.slice(0, 80),
        last_message: lastMessage,
        is_like: isSidebarLike,
        is_unread: unread,
        user_read_on_fb: userReadOnFb,
        preview_is_outgoing: /(?:^|[^\p{L}])(?:Bạn|Tôi|You)\s*:/iu.test(lastMessage) || /^(?:Bạn đã gửi|You (?:sent|shared))/iu.test(lastMessage),
        row_time_text: timeLine.slice(0, 24),
        row_media_thumb: rowMediaThumb,
        thread_url: (() => { try { return new URL(href, location.origin).toString(); } catch (_) { return href; } })(),
        is_e2ee: /\/messages\/(?:e2ee\/)?t\//i.test(href)
      });
      if (rows.length >= 100) break;
    }
    return { fingerprint: rows.length ? hash(rows.join('\n')) : '', threads };
  }

  function emitIfChanged() {
    debounceTimer = null;
    const activity = readSidebarActivity();
    const fingerprint = activity.fingerprint;
    if (!fingerprint) {
      if (!emitIfChanged.warnedPath) {
        emitIfChanged.warnedPath = true;
        obsDebug({ stage: 'OBS_NO_ROWS', path: String(location.pathname).substring(0, 60) });
      }
      return;
    }
    if (fingerprint === lastFingerprint) return;
    const now = Date.now();
    const waitMs = 180 - (now - lastEmitAt);
    if (waitMs > 0) {
      if (!trailingTimer) {
        trailingTimer = setTimeout(() => { trailingTimer = null; emitIfChanged(); }, waitMs);
      }
      return;
    }
    lastFingerprint = fingerprint;
    lastEmitAt = now;
    obsDebug({ stage: 'HINT_SENT', threads: activity.threads.length, unread: activity.threads.filter((t) => t.is_unread).length, fp: fingerprint.substring(0, 10) });
    try {
      if (!chrome?.runtime?.id) return;
      chrome.runtime.sendMessage({
        type: 'SIDEBAR_ACTIVITY_HINT',
        data: { fingerprint, threads: activity.threads, observed_at: Date.now(), url: location.href }
      }).catch((err) => {
        const failText = String((err && err.message) || err);
        if (/Extension context invalidated|Receiving end does not exist/i.test(failText)) {
          try { globalThis.__FB_CRM_SIDEBAR_ACTIVITY_OBSERVER__?.disconnect(); } catch (_) {}
          return;
        }
        obsDebug({ stage: 'HINT_SEND_FAIL', error: failText.substring(0, 90) });
      });
    } catch (_) {}
  }

  function schedule() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(emitIfChanged, 30);
  }

  function onPointerDown(e) {
    if (!e || !e.isTrusted) return;
    const link = e.target?.closest?.('a[href*="/t/"]');
    const clickedThreadId = link ? extractThreadId(link.getAttribute('href') || link.href || '') : '';
    const activeUrlThreadId = extractThreadId(location.pathname);
    if (clickedThreadId) markUserReadThread(clickedThreadId);
    else if (activeUrlThreadId) markUserReadThread(activeUrlThreadId);
    schedule();
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-label', 'aria-current', 'class', 'href']
  });
  window.addEventListener('focus', schedule);
  document.addEventListener('visibilitychange', schedule);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('click', schedule, true);
  const fallbackTimer = setInterval(emitIfChanged, 250);
  globalThis.__FB_CRM_SIDEBAR_ACTIVITY_OBSERVER__ = {
    disconnect() {
      observer.disconnect();
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('click', schedule, true);
      clearInterval(fallbackTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (trailingTimer) clearTimeout(trailingTimer);
    }
  };
  obsDebug({ stage: 'OBS_INSTALLED', href: String(location.href).substring(0, 90) });
  schedule();
})();
