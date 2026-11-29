export function installAlertProxyRoutes(app, { backendBaseUrl, backendFetch }) {
  function alertProxyGet(routeSuffix) {
    return async (req, res) => {
      try {
        const url = new URL(`${backendBaseUrl}/api/alerts${routeSuffix.replace(':id', encodeURIComponent(req.params.id || ''))}`);
        for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);
        const r = await backendFetch(url);
        const data = await r.json().catch(() => ({ error: `backend status ${r.status}` }));
        res.status(r.status).json(data);
      } catch (e) { res.status(502).json({ error: 'backend unreachable', detail: e.message }); }
    };
  }
  function alertProxyMutate(routeSuffix, method) {
    return async (req, res) => {
      try {
        const path = routeSuffix.replace(':id', encodeURIComponent(req.params.id || ''));
        const r = await backendFetch(`${backendBaseUrl}/api/alerts${path}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: method === 'DELETE' ? undefined : JSON.stringify(req.body || {}),
        });
        const data = await r.json().catch(() => ({ error: `backend status ${r.status}` }));
        res.status(r.status).json(data);
      } catch (e) { res.status(502).json({ error: 'backend unreachable', detail: e.message }); }
    };
  }
  app.get('/api/alerts', alertProxyGet(''));
  app.get('/api/alerts/stats', alertProxyGet('/stats'));
  app.get('/api/alerts/:id', alertProxyGet('/:id'));
  app.post('/api/alerts/:id/transition', alertProxyMutate('/:id/transition', 'POST'));
  app.post('/api/alerts/:id/notes', alertProxyMutate('/:id/notes', 'POST'));
  app.patch('/api/alerts/:id', alertProxyMutate('/:id', 'PATCH'));
  app.delete('/api/alerts/:id', alertProxyMutate('/:id', 'DELETE'));
}
