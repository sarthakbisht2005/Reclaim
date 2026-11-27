// FRONTEND_URL may contain a comma-separated CORS allowlist. Links must point
// to one origin; use the first configured entry as the canonical frontend.
function getPrimaryFrontendUrl(value) {
  const first = (value || '').split(',').map((url) => url.trim()).find(Boolean);
  return (first || 'http://localhost:5173').replace(/\/+$/, '');
}

module.exports = { getPrimaryFrontendUrl };
