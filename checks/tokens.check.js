// Offline checks for the character-based token estimator. No DB, no API key.
const assert = require('assert/strict');
const { estimateTokens, countMessageTokens } = require('../server/tokens');

const isNonNegInt = n => Number.isInteger(n) && n >= 0;

// empty / null / undefined
assert.equal(estimateTokens(''), 0);
assert.equal(estimateTokens(null), 0);
assert.equal(estimateTokens(undefined), 0);
assert.equal(countMessageTokens(null, null), 0);
assert.equal(countMessageTokens(undefined, undefined), 0);
assert.equal(countMessageTokens('', []), 0);
assert.equal(countMessageTokens(null, []), 0);

// known English strings, integer, deterministic, grows with size
const hello = estimateTokens('hello');
assert.ok(isNonNegInt(hello));
assert.equal(hello, 2); // 5 ASCII chars → ceil(5/4)
assert.equal(estimateTokens('hello'), hello);
assert.equal(estimateTokens('hello world'), 3); // 11 chars → ceil(11/4)
assert.ok(estimateTokens('hello world') >= estimateTokens('hello'));
assert.ok(estimateTokens('hello world, this is a longer English sentence.') > estimateTokens('hello world'));

const growing = ['a', 'ab', 'abcd', 'abcdefgh', 'abcdefghijklmnop'];
for (let i = 1; i < growing.length; i++) {
  assert.ok(estimateTokens(growing[i]) >= estimateTokens(growing[i - 1]));
}
assert.ok(estimateTokens(growing[growing.length - 1]) > estimateTokens(growing[0]));

// Thai: more tokens per character than ASCII; multi-word sentence is not 0 or 1
const thaiShort = 'สวัสดี';
const thaiSentence = 'ยอดขายเดือนนี้เทียบเดือนก่อน ตกตรงไหน';
const thaiLong = thaiSentence + ' เพราะงบโฆษณาถูกตัดเหลือสี่สิบเปอร์เซ็นต์';
assert.ok(isNonNegInt(estimateTokens(thaiSentence)));
assert.ok(estimateTokens(thaiSentence) > 1);
assert.ok(estimateTokens(thaiSentence) > estimateTokens('sales this month vs last month'));
assert.ok(estimateTokens(thaiLong) > estimateTokens(thaiSentence));
assert.ok(estimateTokens(thaiSentence) > estimateTokens(thaiShort));
assert.equal(estimateTokens(thaiSentence), estimateTokens(thaiSentence));
// Thai range is counted at 1 token per character
assert.equal(estimateTokens(thaiShort), [...thaiShort].length);

// string messages
const stringMsgs = [
  { role: 'user', content: 'hello world' },
  { role: 'assistant', content: 'ok' },
];
const stringCount = countMessageTokens('You are a helper.', stringMsgs);
assert.ok(isNonNegInt(stringCount));
assert.equal(stringCount, estimateTokens('You are a helper.') + estimateTokens('hello world') + estimateTokens('ok'));
assert.equal(countMessageTokens('You are a helper.', stringMsgs), stringCount);

// system as content blocks
const systemBlocks = [{ type: 'text', text: 'You are a helper.', cache_control: { type: 'ephemeral' } }];
assert.equal(countMessageTokens(systemBlocks, stringMsgs), stringCount);

// block-shaped messages: text, tool_use (name + input), tool_result string and nested blocks
const toolInput = { sql: 'SELECT 1', purpose: 'probe' };
const blockMsgs = [
  { role: 'user', content: [{ type: 'text', text: 'run a query' }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'run_sql', input: toolInput }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '1 row' }] },
  {
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 't2',
      content: [{ type: 'text', text: 'nested result' }],
    }],
  },
];
const blockCount = countMessageTokens(systemBlocks, blockMsgs);
const expectedBlocks =
  estimateTokens('You are a helper.') +
  estimateTokens('run a query') +
  estimateTokens('run_sql') +
  estimateTokens(JSON.stringify(toolInput)) +
  estimateTokens('1 row') +
  estimateTokens('nested result');
assert.equal(blockCount, expectedBlocks);
assert.ok(blockCount > countMessageTokens(systemBlocks, blockMsgs.slice(0, 1)));

// system prompt contribution
assert.ok(countMessageTokens('system prompt here', stringMsgs) > countMessageTokens(null, stringMsgs));
assert.ok(countMessageTokens(systemBlocks, []) > 0);

console.log('tokens.check.js ok');
