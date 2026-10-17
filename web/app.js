import { S } from './state.js';
import { $, esc } from './ui.js';
import { api, setSessionExpiredHandler } from './api.js';
import { navigate } from './router.js';
import { renderAuth } from './views/auth.js';
import { registerEvents } from './actions.js';
import { registerBrowserTools } from './browser-tools.js';
import { startNotificationPolling } from './notification-polling.js';
import { startOnboarding } from './onboarding.js';

registerEvents();
setSessionExpiredHandler(renderAuth);
registerBrowserTools();
window.addEventListener('hashchange', () => {
  if (S.me) navigate();
});
async function init() {
  try {
    S.config = await api('/api/config');
    S.auth = S.config.setupRequired ? 'setup' : 'login';
    try {
      S.me = await api('/api/me');
    } catch (e) {
      if (!e.message.includes('登录')) throw e;
    }
    if (S.me) {
      await navigate();
      startNotificationPolling();
      startOnboarding({ automatic: true });
    } else renderAuth();
  } catch (e) {
    $('#app').innerHTML =
      `<div class="loading"><h2>暂时无法连接协作台</h2><p>${esc(e.message)}</p><button data-action="restart">重新连接</button></div>`;
  }
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-action="restart"]')) init();
});
init();
