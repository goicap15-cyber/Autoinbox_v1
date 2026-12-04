/**
 * pageProfileUrlExtractor.js
 * Module chuyên biệt trích xuất đường dẫn trang cá nhân Facebook của khách hàng
 * từ giao diện Meta Business Suite (cột chi tiết khách hàng / right rail).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FbPageProfileUrlExtractor = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  const NON_PROFILE_ROUTES = new Set([
    'messages', 'messenger', 'pages', 'groups', 'events', 'watch', 'gaming', 'marketplace',
    'latest', 'inbox', 'photo', 'photos', 'video', 'videos', 'reel', 'reels', 'story', 'stories',
    'sharer', 'share', 'dialog', 'login', 'recover', 'help', 'about', 'privacy', 'policies',
    'terms', 'settings', 'ads', 'business', 'notifications', 'checkpoint', 'home.php', 'all',
    'feed', 'home', 'me', 'profile', 'permalink', 'plugins', 'friends', 'saved', 'bookmarks'
  ]);

  /**
   * Chuẩn hóa và làm sạch link Facebook, loại bỏ các tham số tracking
   * @param {string} rawUrl 
   * @returns {string|null}
   */
  function cleanFacebookProfileUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('javascript:')) return null;

    // Không chấp nhận link nội bộ Business Suite; chấp nhận đường dẫn tương đối (/...) hoặc facebook.com/fb.com
    if (trimmed.includes('business.facebook.com')) return null;
    const isRelative = trimmed.startsWith('/') && !trimmed.startsWith('//');
    if (!isRelative && !/(?:facebook\.com|fb\.com)/i.test(trimmed)) {
      return null;
    }

    try {
      // Đảm bảo URL có protocol hợp lệ
      const normalizedUrl = trimmed.startsWith('//')
        ? 'https:' + trimmed
        : (trimmed.startsWith('http') ? trimmed : 'https://www.facebook.com' + (trimmed.startsWith('/') ? '' : '/') + trimmed);
      
      const parsed = new URL(normalizedUrl);
      if (parsed.hostname.includes('business.facebook.com')) return null;
      const pathname = parsed.pathname || '';

      // 1. Dạng numeric UID: profile.php?id=1000...
      if (pathname.includes('profile.php')) {
        const uid = parsed.searchParams.get('id');
        if (uid && /^\d{6,18}$/.test(uid)) {
          return `https://www.facebook.com/profile.php?id=${uid}`;
        }
        return null;
      }

      // 2. Dạng user ID: /user/<id>/
      const userMatch = pathname.match(/\/user\/(\d{6,18})/i);
      if (userMatch) {
        return `https://www.facebook.com/profile.php?id=${userMatch[1]}`;
      }

      // 3. Dạng numeric UID trực tiếp: /<digits>
      const numericMatch = pathname.match(/^\/(\d{6,18})\/?$/);
      if (numericMatch) {
        return `https://www.facebook.com/profile.php?id=${numericMatch[1]}`;
      }

      // 4. Dạng vanity username: /<username> (hỗ trợ cả dấu gạch dưới _)
      const segments = pathname.split('/').filter(Boolean);
      if (segments.length === 1) {
        const candidate = segments[0];
        if (
          !NON_PROFILE_ROUTES.has(candidate.toLowerCase()) &&
          !/\.(?:php|html?|js|css|png|jpe?g|gif|svg|mp4)$/i.test(candidate) &&
          /^[a-zA-Z0-9._-]{3,60}$/.test(candidate)
        ) {
          return `https://www.facebook.com/${candidate}`;
        }
      }

      return null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Kiểm tra xem một thẻ hoặc URL có biểu thị trang cá nhân Facebook hay không
   * @param {string} href 
   * @param {string} labelText 
   * @returns {boolean}
   */
  function isProfileLinkIndicator(href, labelText = '') {
    const text = String(labelText || '').toLowerCase();
    if (
      text.includes('xem trang cá nhân') ||
      text.includes('trang cá nhân trên facebook') ||
      text.includes('view profile on facebook') ||
      text.includes('view facebook profile') ||
      text.includes('view profile') ||
      text.includes('xem hồ sơ')
    ) {
      return true;
    }
    if (href && (href.includes('profile.php?id=') || /\/user\/\d+/i.test(href))) {
      return true;
    }
    return false;
  }

  /**
   * Trích xuất liên kết trang cá nhân Facebook từ phần tử DOM (cột chi tiết)
   * @param {Element} container - DOM node của cột chi tiết (right rail)
   * @returns {string|null}
   */
  function extractProfileUrlFromElement(container) {
    if (container) {
      try {
        // Tìm tất cả các thẻ <a> trỏ tới facebook.com
        const links = Array.from(container.querySelectorAll('a[href*="facebook.com"], a[href^="/"]'));
        
        // Vòng 1: Tìm link có chỉ dấu rõ ràng (nút "Xem trang cá nhân" hoặc profile.php)
        for (const a of links) {
          const href = a.getAttribute('href') || a.href || '';
          if (href.includes('business.facebook.com')) continue;
          
          const label = [
            a.textContent,
            a.getAttribute('aria-label'),
            a.getAttribute('title')
          ].filter(Boolean).join(' ');

          if (isProfileLinkIndicator(href, label)) {
            const cleaned = cleanFacebookProfileUrl(href);
            if (cleaned) return cleaned;
          }
        }

        // Vòng 2: Duyệt các link facebook.com khác trong container
        for (const a of links) {
          const href = a.getAttribute('href') || a.href || '';
          if (href.includes('business.facebook.com')) continue;

          const cleaned = cleanFacebookProfileUrl(href);
          if (cleaned) return cleaned;
        }
      } catch (_) {}
    }

    // Không phịa profile.php?id=<threadId> khi không có link DOM: thread id
    // Page (selected_item_id/PSID) không phải UID toàn cục của khách, phịa ra
    // là link chết trang trắng (reproduce 2026-10-19).
    return null;
  }

  return {
    cleanFacebookProfileUrl,
    isProfileLinkIndicator,
    extractProfileUrlFromElement
  };
});
