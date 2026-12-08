#!/usr/bin/env node
// Used as $BROWSER by compat tests: opens the OAuth authorize URL, "types" the pairing code and approves.
const [url] = process.argv.slice(2);
const { BASE, SESSION_ID, EDITOR_KEY } = process.env;
(async () => {
  const q = new URL(url).searchParams;
  const pc = (await (await fetch(`${BASE}/api/relay/paircode`, { method: 'POST', headers: { 'X-Session-Id': SESSION_ID, Authorization: `Bearer ${EDITOR_KEY}`, 'Content-Type': 'application/json' }, body: '{}' })).json()).code;
  const body = new URLSearchParams({ client_id: q.get('client_id'), redirect_uri: q.get('redirect_uri'), state: q.get('state') || '', code_challenge: q.get('code_challenge'), resource: q.get('resource') || '', scope: q.get('scope') || '', pair_code: pc, decision: 'approve', perm_read: 'on', perm_create: 'on', perm_modify: 'on', perm_export: 'on' });
  const r = await fetch(`${BASE}/api/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const loc = r.headers.get('location');
  if (!loc) { console.error('approve failed', r.status); process.exit(1); }
  await fetch(loc).catch(() => undefined); // deliver code to the client's local callback
})();
