let mode = 'offline';
export async function handle(request, { one, two, token, control }) {
  const path = new URL(request.url).pathname;
  if (
    path === '/lab' &&
    request.method === 'POST' &&
    request.headers.get('authorization') === `Bearer ${control}`
  ) {
    mode = await request.text();
    return Response.json({ ok: true });
  }
  if (
    path !== '/v1/secret/data/accthub/prod' ||
    request.method !== 'GET' ||
    request.headers.get('x-vault-token') !== token ||
    request.headers.get('x-vault-namespace') !== 'commerce'
  )
    return new Response(null, { status: 403 });
  if (mode === 'offline') return new Response(null, { status: 503 });
  if (mode === 'redirect') return Response.redirect('https://vault.lab.test/other', 307);
  const data = Object.fromEntries(
    Object.keys(one).map((k) => [
      k,
      mode === 'initial' ? { 1: one[k] } : mode === 'retire' ? { 2: two[k] } : { 1: one[k], 2: two[k] },
    ])
  );
  if (mode === 'duplicate') data.mfa[2] = two.mail;
  if (mode === 'changed') {
    data.card[1] = one.mfa;
    data.mfa[1] = one.card;
  }
  if (mode === 'invalid') delete data.mail;
  const metadata = {
    version: mode === 'initial' ? 1 : mode === 'stage' ? 2 : 3,
    destroyed: false,
    deletion_time: '',
  };
  return Response.json({ data: { data, metadata } });
}
