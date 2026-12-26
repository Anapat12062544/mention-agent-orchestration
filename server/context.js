// Fit stored conversation history into a token budget for the Messages API.
// Keeps the most recent turns, drops oldest first, and never drops the current question.

const { countMessageTokens } = require('./tokens');

const DEFAULT_HISTORY_TOKENS = 8000;

function historyBudget(value = process.env.CONTEXT_HISTORY_TOKENS) {
  if (value == null || value === '') return DEFAULT_HISTORY_TOKENS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_HISTORY_TOKENS;
  return Math.floor(n);
}

function asMessage(raw) {
  if (!raw || (raw.role !== 'user' && raw.role !== 'assistant')) return null;
  return { role: raw.role, content: raw.content };
}

function asCurrent(current) {
  if (current == null) return null;
  if (typeof current === 'string') return { role: 'user', content: current };
  return asMessage(current) || { role: 'user', content: String(current.content ?? current) };
}

function sameHistory(a, b) {
  if (a.length !== b.length) return false;
  return a.every((m, i) => m && m.role === b[i].role && m.content === b[i].content);
}

// Messages API: first message is user, then strict user/assistant alternation.
// When a current user question will follow, history must end on assistant.
function normalizeHistory(history, { endsWithAssistant = false } = {}) {
  const cleaned = [];
  for (const raw of Array.isArray(history) ? history : []) {
    const msg = asMessage(raw);
    if (!msg) continue;
    if (!cleaned.length) {
      if (msg.role !== 'user') continue;
      cleaned.push(msg);
      continue;
    }
    if (cleaned[cleaned.length - 1].role === msg.role) {
      cleaned[cleaned.length - 1] = msg; // keep the more recent of a same-role pair
      continue;
    }
    cleaned.push(msg);
  }
  if (endsWithAssistant && cleaned.length && cleaned[cleaned.length - 1].role === 'user') {
    cleaned.pop();
  }
  return cleaned;
}

function dropOldestTurn(messages) {
  if (!messages.length) return messages;
  let next = messages.slice(1);
  while (next.length && next[0].role !== 'user') next = next.slice(1);
  return next;
}

function fitHistory(history, options = {}) {
  const loaded = Array.isArray(history) ? history : [];
  const budget = options.budget == null ? historyBudget() : historyBudget(options.budget);
  const current = asCurrent(options.current);
  const endsWithAssistant = !!current;

  let kept = normalizeHistory(loaded, { endsWithAssistant });
  while (kept.length && countMessageTokens(null, kept) > budget) {
    kept = dropOldestTurn(kept);
    kept = normalizeHistory(kept, { endsWithAssistant });
  }

  const unchanged = sameHistory(loaded, kept);
  const historyOut = unchanged ? loaded : kept;
  const historyTokens = countMessageTokens(null, historyOut);
  const messages = current ? [...historyOut, current] : historyOut;

  return {
    messages,
    history: historyOut,
    historyTokens,
    keptMessages: historyOut.length,
    droppedMessages: Math.max(0, loaded.length - historyOut.length),
  };
}

module.exports = { fitHistory, historyBudget, DEFAULT_HISTORY_TOKENS };
