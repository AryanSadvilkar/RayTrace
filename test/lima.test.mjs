import test from 'node:test';
import assert from 'node:assert/strict';
import { readLimaArchive } from '../src/lima.mjs';

test('a successful Lima response returns its archive bytes', async () => {
  const response = new Response('test archive');

  const archive = await readLimaArchive(response);

  assert.equal(archive.toString(), 'test archive');
});

test('an interrupted Lima download produces a helpful error', async () => {
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    }),
  );

  await assert.rejects(
    readLimaArchive(response),
    error =>
      error.message.includes('Could not download Lima') &&
      error.message.includes('connection reset') &&
      error.cause?.message === 'connection reset',
  );
});
