/* global self */
// Pure spatial & label deduplication for staged attachment removal controls in
// Facebook Messenger's composer tray. Prevents nested [role="button"] wrappers
// on the same 'Remove attachment' icon from being double-counted while ensuring
// genuinely duplicated attachment cards (> expectedCount) are trimmed cleanly.
(function registerComposerAttachmentDedup(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FbCrmComposerAttachmentDedup = api;
})(typeof self !== 'undefined' ? self : globalThis, () => {
  const REMOVAL_LABEL_RE = /(?:gỡ|xóa|xoá|remove|delete|discard).*(?:file|tệp|ảnh|hình|video|attachment|photo|media)|(?:file|tệp|ảnh|hình|video|attachment|photo|media).*(?:gỡ|xóa|xoá|remove|delete|discard)/i;

  function isAttachmentRemovalLabel(label) {
    return REMOVAL_LABEL_RE.test(String(label || '').trim());
  }

  // descriptors: [{ id, cx, cy, label, isContainedInAnother }]
  function pickExcessRemovalDescriptors(descriptors = [], expectedCount = 1) {
    const targetCount = Math.max(1, Number(expectedCount) || 1);
    const distinct = [];
    const sorted = [...descriptors]
      .filter((d) => d && !d.isContainedInAnother && isAttachmentRemovalLabel(d.label))
      .sort((a, b) => (Number(a.cx) || 0) - (Number(b.cx) || 0) || (Number(a.cy) || 0) - (Number(b.cy) || 0));

    for (const cand of sorted) {
      const overlapsExisting = distinct.some((kept) => {
        const dx = (Number(cand.cx) || 0) - (Number(kept.cx) || 0);
        const dy = (Number(cand.cy) || 0) - (Number(kept.cy) || 0);
        return Math.hypot(dx, dy) <= 18;
      });
      if (!overlapsExisting) {
        distinct.push(cand);
      }
    }

    if (distinct.length <= targetCount) {
      return { distinctCount: distinct.length, excess: [] };
    }
    return {
      distinctCount: distinct.length,
      excess: distinct.slice(targetCount),
    };
  }

  return {
    REMOVAL_LABEL_RE,
    isAttachmentRemovalLabel,
    pickExcessRemovalDescriptors,
  };
});
