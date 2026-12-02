const PALETTE = ['#0284c7', '#059669', '#d97706', '#db2777', '#7c3aed', '#0d9488', '#ea580c', '#4f46e5'];

export function pageColor(pageId) {
  const key = String(pageId || '');
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
