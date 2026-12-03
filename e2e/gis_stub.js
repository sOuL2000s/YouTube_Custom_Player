// Stand-in for Google Identity Services (accounts.google.com/gsi/client) so the sign-in flow can be tested offline.
// tests steer it with window.__gisMode ('ok' | 'cancel' | 'no_scope' | 'silent_fail'), set before the script loads
window.__gis = { calls: [], revoked: null };
window.google = { accounts: { oauth2: {
  initTokenClient(cfg) {
    return { requestAccessToken() {
      window.__gis.calls.push({ client_id: cfg.client_id, scope: cfg.scope, prompt: cfg.prompt, hint: cfg.hint });
      setTimeout(() => {
        const m = window.__gisMode || 'ok';
        if (m === 'cancel') return cfg.error_callback && cfg.error_callback({ type: 'popup_closed' });
        if (m === 'silent_fail' && cfg.prompt === 'none') return cfg.callback({ error: 'interaction_required' });
        if (m === 'no_scope') return cfg.callback({ access_token: 'tok-ns', expires_in: 3600, scope: 'profile' });
        window.__gis.n = (window.__gis.n || 0) + 1;
        cfg.callback({ access_token: 'tok' + window.__gis.n, expires_in: 3600, scope: cfg.scope });
      }, 30);
    } };
  },
  revoke(token, cb) { window.__gis.revoked = token; cb && cb({ successful: true }); },
} } };
