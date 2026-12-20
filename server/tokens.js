// Offline token estimate for prompts and messages. No network, no tokenizer.
// ASCII/Latin: ~4 chars per token. Thai (\u0E00-\u0E7F): 1 token per char,
// because Thai typically consumes more tokens per character.

const THAI_START = 0x0E00;
const THAI_END = 0x0E7F;
const LATIN_CHARS_PER_TOKEN = 4;

function estimateTokens(text) {
  if (text == null) return 0;
  const s = String(text);
  if (!s) return 0;

  let thai = 0;
  let other = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code >= THAI_START && code <= THAI_END) thai++;
    else other++;
  }
  return thai + Math.ceil(other / LATIN_CHARS_PER_TOKEN);
}

function serializeInput(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function countBlock(block) {
  if (block == null) return 0;
  if (typeof block === 'string') return estimateTokens(block);
  if (typeof block !== 'object') return estimateTokens(String(block));

  if (block.type === 'text') return estimateTokens(block.text);
  if (block.type === 'tool_use') {
    return estimateTokens(block.name) + estimateTokens(serializeInput(block.input));
  }
  if (block.type === 'tool_result') return countContent(block.content);
  if (typeof block.text === 'string') return estimateTokens(block.text);
  return 0;
}

function countContent(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return estimateTokens(content);
  if (Array.isArray(content)) {
    let n = 0;
    for (const block of content) n += countBlock(block);
    return n;
  }
  if (typeof content === 'object') return countBlock(content);
  return estimateTokens(String(content));
}

function countMessageTokens(system, messages) {
  let n = countContent(system);
  if (!Array.isArray(messages)) return n;
  for (const msg of messages) {
    if (msg == null) continue;
    n += countContent(msg.content);
  }
  return n;
}

module.exports = { estimateTokens, countMessageTokens };
