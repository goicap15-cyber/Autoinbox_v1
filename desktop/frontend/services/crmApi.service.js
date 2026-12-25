// Desktop CRM Frontend HTTP API Service (MVCS Service layer)

export const crmApi = {
  async createLeadStatus(name, color) {
    const res = await fetch('/api/lead-statuses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, color }),
    });
    const created = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(created?.error || 'Không thể tạo trạng thái mới.');
    }
    return created;
  },

  async deleteLeadStatus(id) {
    await fetch(`/api/lead-statuses/${id}`, { method: 'DELETE' });
  },

  async fetchAccounts() {
    const res = await fetch('/api/accounts');
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  },

  async setThreadPinned(threadId, pinned) {
    const res = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned }),
    });
    if (!res.ok) throw new Error('fail');
  },

  async setThreadUnread(threadId, unread) {
    const res = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/unread', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unread }),
    });
    if (!res.ok) throw new Error('fail');
  },

  async stageOutboundAttachment(threadId, file) {
    const formData = new FormData();
    formData.append('file', file, file.name);
    formData.append('client_upload_id', 'upload_' + Date.now());
    const response = await fetch(
      '/api/threads/' + encodeURIComponent(String(threadId)) + '/outbound-attachments',
      { method: 'POST', body: formData }
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || 'Không tải được file đính kèm.');
      error.code = data.code;
      throw error;
    }
    return data.attachment;
  },

  async discardOutboundAttachment(threadId, attachmentId) {
    const response = await fetch(
      '/api/threads/' + encodeURIComponent(String(threadId)) + '/outbound-attachments/' + encodeURIComponent(attachmentId),
      { method: 'DELETE' }
    );
    if (response.status === 204) return;
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || 'Không gỡ được file đính kèm.');
    error.code = data.code;
    throw error;
  },

  async assignThread(threadId) {
    await fetch(`/api/threads/${String(threadId)}/assign`, { method: 'POST' });
  },

  async completeThread(threadId) {
    await fetch(`/api/threads/${String(threadId)}/complete`, { method: 'POST' });
  },

  async pauseThreadAi(threadId) {
    const res = await fetch(`/api/threads/${String(threadId)}/ai/pause`, { method: 'POST' });
    return res.json();
  },

  async resumeThreadAi(threadId) {
    await fetch(`/api/threads/${String(threadId)}/ai/resume`, { method: 'POST' });
  },

  async resyncThread(threadId) {
    const res = await fetch(`/api/threads/${encodeURIComponent(String(threadId))}/resync`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  },

  async setReminder(threadId, dueAt, note) {
    const res = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/reminder', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ due_at: dueAt, note }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Không thể lưu nhắc.');
    return data;
  },

  async completeReminder(threadId) {
    const res = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/reminder/complete', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Không thể hoàn thành nhắc.');
    return data;
  },

  async cancelReminder(threadId) {
    const res = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/reminder', { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Không thể hủy nhắc.');
    return data;
  },

  async archiveThread(threadId, restore = false) {
    const res = await fetch('/api/threads/' + encodeURIComponent(threadId) + (restore ? '/restore' : '/archive'), { method: 'POST' });
    if (!res.ok) throw new Error('Không thể cập nhật lưu trữ.');
  },

  async updateContact(threadId, updatedContact) {
    const res = await fetch(`/api/contacts/${String(threadId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updatedContact),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload?.error || `Lưu liên hệ thất bại (${res.status})`);
    }
    return payload;
  },

  async exportLeads(format = 'excel') {
    const res = await fetch(`/api/leads/export/${format}`, { method: 'POST' });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `leads.${format === 'excel' ? 'xlsx' : 'csv'}`;
    a.click();
    URL.revokeObjectURL(url);
  },

  async logout() {
    const response = await fetch('/api/auth/logout', { method: 'POST' });
    if (!response.ok || !(await response.json()).success) throw new Error('Không thể đăng xuất. Vui lòng thử lại.');
  },
};
