// Offline checks for token normalisation and USD cost. No DB, no API key.
const assert = require('assert/strict');
const { cost, label, fromAnthropic, fromOpenAI } = require('../server/usage');

const none = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };

// Known model, a longer id that matches a price-table prefix, and an unknown model.
assert.equal(cost('claude-sonnet-5-5', { ...none, input_tokens: 1_000_000, output_tokens: 500_000 }), 7);
assert.equal(cost('claude-opus-5-5-20261001', { ...none, input_tokens: 250_000 }), 1);
assert.equal(cost('not-a-model', { ...none, input_tokens: 1_000_000, output_tokens: 1_000_000 }), 0);

const anth = fromAnthropic('claude-haiku-5-5', {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_input_tokens: 30,
  cache_creation_input_tokens: 40,
});
assert.equal(anth.provider, 'anthropic');
assert.equal(anth.input_tokens, 100);
assert.equal(anth.output_tokens, 20);
assert.equal(anth.cache_read_tokens, 30);
assert.equal(anth.cache_write_tokens, 40);
assert.equal(anth.cost_usd, cost(anth.model, anth));

// cached_tokens are removed from input and counted as cache reads.
const oa = fromOpenAI('gpt-5-mini', {
  prompt_tokens: 100,
  completion_tokens: 10,
  prompt_tokens_details: { cached_tokens: 40 },
});
assert.equal(oa.provider, 'openai');
assert.equal(oa.input_tokens, 60);
assert.equal(oa.output_tokens, 10);
assert.equal(oa.cache_read_tokens, 40);
assert.equal(oa.cache_write_tokens, 0);
assert.equal(oa.cost_usd, cost(oa.model, oa));

assert.equal(label('claude-sonnet-5-5'), 'Sonnet 5.5');
assert.equal(label('gpt-5-mini'), 'gpt-5-mini');

console.log('usage.check.js ok');
