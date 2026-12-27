import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

const { URL_BASE, ARCHIVE_WRITER, ARCHIVE_READER, ARCHIVE_POLICY, LONG_ID, SHORT_ID } = process.env;
async function test(id, method, token, expected) {
  const path = id === 'clock' ? 'clock' : `objects/${id}.pg.enc`;
  const res = await fetch(`${URL_BASE}/${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    headers: {
      Authorization: `Bearer ${token}`,
      'If-None-Match': '*',
      'X-Archive-Lock': 'immutable',
      'X-Archive-Retain-Until': new Date(Date.now() + 86400000).toISOString(),
    },
    body: method === 'PUT' ? '替代内容' : method === 'POST' ? '3285' : undefined,
  });
  await res.body?.cancel();
  assert.equal(res.status, expected);
}
for (let n = 0; ; n++) {
  try {
    await test(LONG_ID, 'GET', ARCHIVE_READER, 200);
    break;
  } catch (error) {
    if (n >= 20) throw error;
    await wait(250);
  }
}
await test(LONG_ID, 'PUT', ARCHIVE_WRITER, 412);
await test(LONG_ID, 'PUT', ARCHIVE_READER, 403);
await test(SHORT_ID, 'DELETE', ARCHIVE_WRITER, 403);
await test(SHORT_ID, 'DELETE', ARCHIVE_POLICY, 423);
await test(LONG_ID, 'DELETE', ARCHIVE_POLICY, 423);
await test('clock', 'POST', ARCHIVE_POLICY, 204);
await test(SHORT_ID, 'DELETE', ARCHIVE_READER, 403);
await test(SHORT_ID, 'DELETE', ARCHIVE_POLICY, 204);
await test(SHORT_ID, 'GET', ARCHIVE_READER, 404);
await test(LONG_ID, 'DELETE', ARCHIVE_POLICY, 423);
await test(LONG_ID, 'GET', ARCHIVE_READER, 200);
