let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
}

export async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  if (res.status === 401 && !path.startsWith('/api/auth/login')) {
    unauthorizedHandler?.();
    const err = new Error('Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.');
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  return res;
}

export async function apiJson(path, options = {}) {
  const res = await apiFetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || data.message || `Lỗi máy chủ (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Upload FormData: KHÔNG đặt Content-Type — trình duyệt tự gắn boundary multipart.
export async function apiUpload(path, formData) {
  const res = await fetch(path, {
    method: 'POST',
    body: formData,
    credentials: 'include'
  });
  if (res.status === 401) {
    unauthorizedHandler?.();
    const err = new Error('Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.');
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || data.message || `Lỗi máy chủ (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
