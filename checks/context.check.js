// Offline checks for the token-budget context window. No DB, no API key.
const assert = require('assert/strict');
const { fitHistory, historyBudget, DEFAULT_HISTORY_TOKENS } = require('../server/context');
const { countMessageTokens } = require('../server/tokens');

const turn = (q, a) => ([
  { role: 'user', content: q },
  { role: 'assistant', content: a },
]);

function assertAlternates(messages, { endsWithUser = false } = {}) {
  assert.ok(messages.length > 0);
  assert.equal(messages[0].role, 'user');
  for (let i = 1; i < messages.length; i++) {
    const expect = messages[i - 1].role === 'user' ? 'assistant' : 'user';
    assert.equal(messages[i].role, expect, `messages[${i}] should be ${expect}`);
  }
  if (endsWithUser) assert.equal(messages.at(-1).role, 'user');
}

// default budget
assert.equal(historyBudget(undefined), DEFAULT_HISTORY_TOKENS);
assert.equal(historyBudget(''), DEFAULT_HISTORY_TOKENS);
assert.equal(historyBudget('nope'), DEFAULT_HISTORY_TOKENS);
assert.equal(historyBudget(-1), DEFAULT_HISTORY_TOKENS);
assert.equal(historyBudget('1200'), 1200);
assert.equal(historyBudget(0), 0);

// empty history: current question is kept
{
  const current = 'ยอดขายวันนี้เท่าไหร่';
  const out = fitHistory([], { budget: 100, current });
  assert.deepEqual(out.history, []);
  assert.equal(out.keptMessages, 0);
  assert.equal(out.droppedMessages, 0);
  assert.equal(out.historyTokens, 0);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].role, 'user');
  assert.equal(out.messages[0].content, current);
}

// under budget: valid history is passed unchanged
{
  const history = [...turn('q1', 'a1'), ...turn('q2', 'a2')];
  const current = 'q3';
  const out = fitHistory(history, { budget: 10_000, current });
  assert.equal(out.history, history);
  assert.deepEqual(out.history, history);
  assert.equal(out.keptMessages, 4);
  assert.equal(out.droppedMessages, 0);
  assert.equal(out.historyTokens, countMessageTokens(null, history));
  assert.equal(out.messages.length, 5);
  assert.equal(out.messages.at(-1).content, current);
  assertAlternates(out.messages, { endsWithUser: true });
}

// over budget: drop oldest turns first, stay within budget, keep current question
{
  const history = [
    ...turn('old question one with extra words', 'old answer one with extra words'),
    ...turn('mid question two with extra words', 'mid answer two with extra words'),
    ...turn('new question three', 'new answer three'),
  ];
  const current = 'current question must stay';
  const recent = history.slice(-2);
  const budget = countMessageTokens(null, recent);
  assert.ok(countMessageTokens(null, history) > budget);

  const out = fitHistory(history, { budget, current });
  assert.deepEqual(out.history, recent);
  assert.equal(out.keptMessages, 2);
  assert.equal(out.droppedMessages, 4);
  assert.ok(out.historyTokens <= budget);
  assert.equal(out.historyTokens, countMessageTokens(null, recent));
  assert.equal(out.messages.at(-1).content, current);
  assert.ok(!out.messages.some(m => String(m.content).includes('old question')));
  assertAlternates(out.messages, { endsWithUser: true });
}

// budget 0 drops all history but never the current question
{
  const history = [...turn('q1', 'a1')];
  const current = 'still asked';
  const out = fitHistory(history, { budget: 0, current });
  assert.deepEqual(out.history, []);
  assert.equal(out.keptMessages, 0);
  assert.equal(out.droppedMessages, 2);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].content, current);
}

// leading assistant is dropped so the window starts with user
{
  const history = [
    { role: 'assistant', content: 'orphan reply' },
    { role: 'user', content: 'follow up' },
    { role: 'assistant', content: 'follow up answer' },
  ];
  const out = fitHistory(history, { budget: 10_000, current: 'next' });
  assert.equal(out.history[0].role, 'user');
  assert.equal(out.history[0].content, 'follow up');
  assert.equal(out.keptMessages, 2);
  assert.equal(out.droppedMessages, 1);
  assertAlternates(out.messages, { endsWithUser: true });
}

// consecutive same-role messages are repaired; newer message wins
{
  const history = [
    { role: 'user', content: 'first user' },
    { role: 'user', content: 'second user' },
    { role: 'assistant', content: 'reply' },
  ];
  const out = fitHistory(history, { budget: 10_000, current: 'next' });
  assert.deepEqual(out.history.map(m => m.content), ['second user', 'reply']);
  assert.equal(out.droppedMessages, 1);
  assertAlternates(out.messages, { endsWithUser: true });
}

// trailing user is dropped so the current question can follow an assistant turn
{
  const history = [
    ...turn('q1', 'a1'),
    { role: 'user', content: 'unanswered earlier question' },
  ];
  const current = 'the real current question';
  const out = fitHistory(history, { budget: 10_000, current });
  assert.deepEqual(out.history.map(m => m.content), ['q1', 'a1']);
  assert.equal(out.droppedMessages, 1);
  assert.equal(out.messages.at(-1).content, current);
  assert.equal(out.messages.filter(m => m.role === 'user').at(-1).content, current);
  assertAlternates(out.messages, { endsWithUser: true });
}

// after dropping an oldest user turn, a leftover leading assistant is also dropped
{
  const history = [
    { role: 'user', content: 'aaaa aaaa aaaa aaaa aaaa aaaa aaaa aaaa' },
    { role: 'assistant', content: 'bbbb bbbb bbbb bbbb bbbb bbbb bbbb bbbb' },
    { role: 'user', content: 'cccc' },
    { role: 'assistant', content: 'dddd' },
  ];
  const budget = countMessageTokens(null, history.slice(2));
  const out = fitHistory(history, { budget, current: 'now' });
  assert.equal(out.history[0].role, 'user');
  assert.ok(out.historyTokens <= budget);
  assertAlternates(out.messages, { endsWithUser: true });
  assert.equal(out.messages.at(-1).content, 'now');
}

console.log('context.check.js ok');
