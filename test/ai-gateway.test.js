import test from 'node:test';
import assert from 'node:assert/strict';
import { usageOf } from '../src/routes/ai-gateway.js';

test('passerelle IA : consommation lue en JSON et en flux SSE', () => {
  assert.deepEqual(usageOf(JSON.stringify({ usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 } }), false), { input: 15, output: 7 });
  const sse = [
    'event: message_start',
    `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 200, output_tokens: 1 } } })}`,
    '',
    'event: message_delta',
    `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 77 } })}`,
    '',
  ].join('\n');
  assert.deepEqual(usageOf(sse, true), { input: 200, output: 77 });
  assert.deepEqual(usageOf('pas du json', false), { input: 0, output: 0 });
});
