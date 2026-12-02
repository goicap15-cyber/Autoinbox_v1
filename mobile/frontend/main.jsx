import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

// Same-origin API nhưng giữ nguyên thói quen của desktop client: luôn gửi kèm
// cookie session cho mọi fetch (crm_session là HttpOnly, không đọc được từ JS).
const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  const sameOrigin = url.startsWith('/') || url.startsWith(window.location.origin);
  if (sameOrigin && !init.credentials) init = { ...init, credentials: 'include' };
  return nativeFetch(input, init);
};

createRoot(document.getElementById('root')).render(<App />);
