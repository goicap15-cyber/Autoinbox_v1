(function initIdleTabReaper(root) {
  const AUXILIARY_ROLE_SUFFIXES = [':history', ':requests', ':discovery', ':campaign', ':request_action'];
  const DEFAULT_AUX_IDLE_MS = 90 * 1000; // 90s rảnh -> đóng tab phụ
  const DEFAULT_MARKER_IDLE_MS = 45 * 1000; // 45s -> đóng tab marker/profile ghim mồ côi
  const DEFAULT_BIZ_IDLE_MS = 90 * 1000; // 90s -> đóng tab business.facebook.com nền thừa

  function isMessengerUrl(url) {
    const u = String(url || '').toLowerCase();
    return u.includes('facebook.com/messages') || u.includes('messenger.com/');
  }

  function isBusinessSuiteUrl(url) {
    const u = String(url || '').toLowerCase();
    return u.includes('business.facebook.com/');
  }

  function isMarkerOrOrphanProfileTab(tab) {
    const u = String(tab?.url || '');
    if (/crm_link_img=|crm_page_profile=|crm_own_profile=/i.test(u)) return true;
    if (tab?.pinned && !tab?.active && /facebook\.com\/profile\.php\?id=/i.test(u)) return true;
    return false;
  }

  /**
   * Tính toán danh sách tab phụ/mồ côi an toàn để đóng, luôn giữ đúng 1 tab chat chính
   * và bảo vệ tab cuối cùng của cửa sổ hoặc tab nhân viên đang mở xem trực tiếp.
   */
  function selectTabsToReap({
    tabs = [],
    registryEntries = [],
    tabLastUsedAt = new Map(),
    protectedRoleSuffixes = [],
    focusedWindowId = null,
    now = Date.now(),
    auxIdleMs = DEFAULT_AUX_IDLE_MS,
    markerIdleMs = DEFAULT_MARKER_IDLE_MS,
    bizIdleMs = DEFAULT_BIZ_IDLE_MS,
  } = {}) {
    const busyRoleSuffixes = Array.isArray(protectedRoleSuffixes)
      ? protectedRoleSuffixes.map((s) => String(s || '')).filter(Boolean)
      : [];
    const allTabs = Array.isArray(tabs) ? tabs.filter((t) => t && t.id != null) : [];
    if (allTabs.length <= 1) return { tabIdsToClose: [], rolesToUnregister: [] };

    // Đếm số tab trên mỗi cửa sổ để không bao giờ đóng tab cuối cùng của 1 window
    const windowTabCounts = new Map();
    for (const t of allTabs) {
      const wid = t.windowId ?? 'default';
      windowTabCounts.set(wid, (windowTabCounts.get(wid) || 0) + 1);
    }

    // Xác định các tab chính được bảo vệ (chat / interaction)
    const protectedTabIds = new Set();
    const roleKeysByTabId = new Map();
    for (const [roleKey, tabIdVal] of Array.isArray(registryEntries) ? registryEntries : []) {
      const tid = Number(tabIdVal);
      if (!Number.isFinite(tid)) continue;
      const keyStr = String(roleKey || '');
      if (!roleKeysByTabId.has(tid)) roleKeysByTabId.set(tid, []);
      roleKeysByTabId.get(tid).push(keyStr);
      if (keyStr.endsWith(':chat') || keyStr.endsWith(':interaction') || /^personal:[^:]+$/.test(keyStr)) {
        protectedTabIds.add(tid);
      }
    }

    // Nếu chưa có tab chat nào được đăng ký, bảo vệ tab Messenger đầu tiên
    if (protectedTabIds.size === 0) {
      const firstMsgTab = allTabs.find((t) => isMessengerUrl(t.url));
      if (firstMsgTab) protectedTabIds.add(Number(firstMsgTab.id));
    }

    const tabIdsToClose = [];
    const rolesToUnregister = [];

    for (const tab of allTabs) {
      const tid = Number(tab.id);
      const wid = tab.windowId ?? 'default';
      const remainingInWindow = windowTabCounts.get(wid) || 0;
      if (remainingInWindow <= 1) continue; // Tuyệt đối không đóng tab cuối của cửa sổ
      if (protectedTabIds.has(tid)) continue; // Tuyệt đối không đóng tab chat chính

      // Bỏ qua tab mà nhân viên đang mở xem trực tiếp trong cửa sổ đang focus
      if (tab.active && focusedWindowId != null && tab.windowId === focusedWindowId) continue;

      const lastUsed = Number(tabLastUsedAt instanceof Map ? tabLastUsedAt.get(tid) : tabLastUsedAt?.[tid]) || 0;
      const idleMs = lastUsed > 0 ? Math.max(0, now - lastUsed) : Number.MAX_SAFE_INTEGER;
      const tabRoles = roleKeysByTabId.get(tid) || [];
      if (busyRoleSuffixes.length > 0 && tabRoles.some((rk) => busyRoleSuffixes.some((sfx) => rk.endsWith(sfx)))) {
        continue; // Không đóng tab đang chạy quét sidebar / kéo lịch sử dài
      }

      let shouldClose = false;
      if (isMarkerOrOrphanProfileTab(tab)) {
        shouldClose = idleMs >= markerIdleMs;
      } else if (isBusinessSuiteUrl(tab.url)) {
        shouldClose = !tab.active && idleMs >= bizIdleMs;
      } else if (tabRoles.some((rk) => AUXILIARY_ROLE_SUFFIXES.some((sfx) => rk.endsWith(sfx)))) {
        shouldClose = idleMs >= auxIdleMs;
      } else if (isMessengerUrl(tab.url) && !tab.active) {
        // Tab Messenger trùng lặp thừa ngoài tab chat chính
        shouldClose = idleMs >= auxIdleMs;
      }

      if (shouldClose) {
        tabIdsToClose.push(tid);
        windowTabCounts.set(wid, remainingInWindow - 1);
        for (const rk of tabRoles) {
          rolesToUnregister.push(rk);
        }
      }
    }

    return { tabIdsToClose, rolesToUnregister };
  }

  const api = {
    DEFAULT_AUX_IDLE_MS,
    DEFAULT_MARKER_IDLE_MS,
    DEFAULT_BIZ_IDLE_MS,
    selectTabsToReap,
  };
  root.FbCrmIdleTabReaper = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
