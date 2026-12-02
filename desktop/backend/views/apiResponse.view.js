const { AuthError } = require('../services/AuthService');
const { CentralAuthError } = require('../services/CentralAuthClient');

function sendAuthError(res, error) {
  const status = error instanceof AuthError || error instanceof CentralAuthError ? error.status : (error?.status || 500);
  if (status === 500) console.error('[Auth Error]', error);
  return res.status(status).json({
    success: false,
    code: error?.code || 'AUTH_ERROR',
    message: error?.message || 'Không thể xử lý yêu cầu đăng nhập.',
  });
}

function sendCampaignError(res, error) {
  const statusByCode = {
    CAMPAIGN_NOT_FOUND: 404,
    CAMPAIGN_STATE_CONFLICT: 409,
    RECIPIENT_ALREADY_SENT: 409,
    ATTACHMENT_TOO_LARGE: 413,
  };
  const status = statusByCode[error?.code] || 400;
  return res.status(status).json({
    error: {
      code: error?.code || 'CAMPAIGN_ERROR',
      message: error?.message || 'Campaign request failed',
      details: error?.details || null,
    },
  });
}

function sendCsvAttachment(res, filename, headers, rows) {
  const escapeCsv = (value) => {
    const s = value == null ? '' : String(value);
    return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsv(row[h])).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send('\uFEFF' + lines.join('\r\n'));
}

function renderGoogleAuthExternalPage() {
  return `
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Xác thực Google - EasyChat</title>
      <script src="https://accounts.google.com/gsi/client" async defer onload="initGoogle()"></script>
      <style>
        body { font-family: system-ui, -apple-system, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f8fafc; color: #0f172a; }
        .card { background: white; padding: 2.5rem; border-radius: 1rem; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.1); text-align: center; max-width: 400px; width: 90%; }
        h2 { margin-top: 0; color: #1e293b; font-size: 1.5rem; }
        p { color: #64748b; font-size: 0.95rem; margin-bottom: 1.5rem; line-height: 1.5; }
        .success { color: #16a34a; font-weight: 600; display: none; margin-top: 1.5rem; padding: 0.75rem; background: #f0fdf4; border-radius: 0.5rem; border: 1px solid #bbf7d0; }
        .error { color: #dc2626; font-weight: 500; display: none; margin-top: 1.5rem; padding: 0.75rem; background: #fef2f2; border-radius: 0.5rem; border: 1px solid #fecaca; font-size: 0.9rem; }
        .btn-container { display: flex; justify-content: center; margin-top: 1rem; min-height: 50px; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>EasyChat</h2>
        <p>Vui lòng chọn tài khoản Google để tiếp tục sử dụng ứng dụng Desktop.</p>
        <div class="btn-container">
          <div id="googleBtn"></div>
        </div>
        <div id="msg-success" class="success">✓ Đăng nhập thành công! Cửa sổ này sẽ tự động đóng...</div>
        <div id="msg-error" class="error"></div>
      </div>
      <script>
        function initGoogle() {
          if (!window.google?.accounts?.id) return;
          google.accounts.id.initialize({
            client_id: '436041288370-9v5egma47gmsbi2pgalj77un535j15r7.apps.googleusercontent.com',
            callback: handleCredentialResponse,
            ux_mode: 'popup',
            auto_select: false
          });
          google.accounts.id.renderButton(
            document.getElementById("googleBtn"),
            { theme: "outline", size: "large", width: 320, text: "signin_with", shape: "rectangular" }
          );
        }
        window.addEventListener('load', () => {
          if (window.google?.accounts?.id) initGoogle();
        });
        async function handleCredentialResponse(response) {
          const errDiv = document.getElementById('msg-error');
          const succDiv = document.getElementById('msg-success');
          errDiv.style.display = 'none';
          try {
            const res = await fetch('/api/auth/google', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ credential: response.credential })
            });
            const result = await res.json();
            if (result.success) {
              succDiv.style.display = 'block';
              setTimeout(() => { try { window.close(); } catch(_) {} }, 1500);
            } else {
              errDiv.textContent = result.message || 'Đăng nhập bằng Google thất bại.';
              errDiv.style.display = 'block';
            }
          } catch(e) {
            errDiv.textContent = 'Không thể kết nối đến máy chủ.';
            errDiv.style.display = 'block';
          }
        }
      </script>
    </body>
    </html>
  `;
}

module.exports = {
  sendAuthError,
  sendCampaignError,
  sendCsvAttachment,
  renderGoogleAuthExternalPage,
};
