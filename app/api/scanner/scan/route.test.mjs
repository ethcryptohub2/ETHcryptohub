import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { POST } from './route.ts';

test('manual scanner execution rejects requests without valid CSRF before authentication or scanning', async () => {
  const request = new NextRequest('https://staging.example/api/scanner/scan', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://staging.example',
    },
    body: '{}',
  });

  const response = await POST(request);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    error: 'Your security token expired. Refresh the page and retry.',
  });
});
