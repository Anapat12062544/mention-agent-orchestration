// chat.answer() end to end with an in-memory DB and scripted Claude/router clients.
// No Postgres, no API key, no network.
process.env.CLAUDE_FALLBACKS = 'off';
delete process.env.OPENAI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;

const assert = require('assert/strict');
const { app, reader } = require('../server/db');
const { config } = require('../server/config');
const chat = require('../server/chat');
const { MODELS } = require('../server/usage');
const { countMessageTokens } = require('../server/tokens');

const user = { id: 2, username: 'manager', display_name: 'Brand Manager', role: 'manager' };
const usageTokens = { input_tokens: 10, output_tokens: 5 };
const textReply = t => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }], usage: usageTokens });
const askCall = (id, handle, question) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name: 'ask_agent', input: { handle, question } }],
  usage: usageTokens,
});

function fakeClaude(script) {
  const calls = [];
  const create = async params => {
    calls.push(JSON.parse(JSON.stringify(params)));
    const step = script.shift();
    if (!step) throw new Error('fake Claude script exhausted');
    return step(params);
  };
  return { calls, messages: { create }, beta: { messages: { create } } };
}

function fakeRouter(reply) {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push(params);
        const body = typeof reply === 'function' ? reply(params) : reply;
        return {
          content: [{ type: 'text', text: JSON.stringify(body) }],
          usage: { input_tokens: 20, output_tokens: 8 },
        };
      },
    },
  };
}

function memoryDb() {
  const agents = config.agents.map((a, i) => ({
    id: i + 1, domain: config.id, handle: a.handle, name: a.name, description: a.description || '',
    instructions: a.instructions, model: a.model || 'auto', tools: a.tools, is_default: !!a.isDefault,
    deleted_at: null,
  }));
  const conversations = [];
  const messages = [];
  const usageRows = [];
  let nextConv = 1;
  let nextMsg = 1;
  let nextUsage = 1;

  const norm = sql => String(sql).replace(/\s+/g, ' ').trim();

  const query = async (sql, params = []) => {
    const s = norm(sql);

    if (s === 'SELECT * FROM ai_conversations WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL') {
      const row = conversations.find(c => c.id === params[0] && c.user_id === params[1] && !c.deleted_at);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (s === 'INSERT INTO ai_conversations (domain, user_id, title, source) VALUES ($1,$2,$3,$4) RETURNING *') {
      const row = {
        id: `conv-${nextConv++}`, domain: params[0], user_id: params[1], title: params[2], source: params[3],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(), deleted_at: null,
      };
      conversations.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s === 'SELECT role, content FROM ai_messages WHERE conversation_id = $1 ORDER BY id') {
      const rows = messages.filter(m => m.conversation_id === params[0])
        .sort((a, b) => a.id - b.id)
        .map(m => ({ role: m.role, content: m.content }));
      return { rows, rowCount: rows.length };
    }
    if (s === 'SELECT * FROM ai_agents WHERE domain = $1 AND deleted_at IS NULL ORDER BY is_default DESC, handle') {
      const rows = agents.filter(a => a.domain === params[0] && !a.deleted_at)
        .sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.handle.localeCompare(b.handle))
        .map(a => ({ ...a, tools: [...a.tools] }));
      return { rows, rowCount: rows.length };
    }
    if (s === 'INSERT INTO ai_messages (conversation_id, role, content, meta) VALUES ($1, $2, $3, $4)') {
      messages.push({
        id: nextMsg++, conversation_id: params[0], role: params[1], content: params[2],
        agent_handle: null, model: null, meta: params[3],
      });
      return { rows: [], rowCount: 1 };
    }
    if (s === "INSERT INTO ai_messages (conversation_id, role, content, agent_handle, model, meta) VALUES ($1,'assistant',$2,$3,$4,$5) RETURNING *") {
      const row = {
        id: nextMsg++, conversation_id: params[0], role: 'assistant', content: params[1],
        agent_handle: params[2], model: params[3], meta: params[4],
      };
      messages.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s === 'UPDATE ai_conversations SET updated_at = now() WHERE id = $1') {
      const row = conversations.find(c => c.id === params[0]);
      if (row) row.updated_at = new Date().toISOString();
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO ai_usage')) {
      usageRows.push({
        id: nextUsage++, user_id: params[0], conversation_id: params[1], agent_handle: params[2],
        purpose: params[3], provider: params[4], model: params[5],
        input_tokens: params[6], output_tokens: params[7], cache_read_tokens: params[8],
        cache_write_tokens: params[9], cost_usd: params[10],
      });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected SQL: ${s}`);
  };

  const seedConversation = ({ id = `conv-${nextConv++}`, title = 'seed' } = {}) => {
    const row = {
      id, domain: config.id, user_id: user.id, title, source: 'chat',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(), deleted_at: null,
    };
    conversations.push(row);
    return row;
  };
  const seedMessage = (conversationId, role, content) => {
    messages.push({
      id: nextMsg++, conversation_id: conversationId, role, content,
      agent_handle: role === 'assistant' ? 'analyst' : null, model: null, meta: {},
    });
  };

  return { query, agents, conversations, messages, usageRows, seedConversation, seedMessage };
}

(async () => {
  try {
    const db = memoryDb();
    const conv = db.seedConversation({ id: 'conv-history' });
    for (let i = 1; i <= 24; i++) {
      db.seedMessage(conv.id, i % 2 ? 'user' : 'assistant', `hist-${i}`);
    }

    const question = '@analyst ทำไมยอดตก ถาม @ads ด้วย';
    const claude = fakeClaude([
      () => askCall('d1', 'ads', 'งบโฆษณาเดือนนี้ลดไหม'),
      p => {
        assert.equal(p.model, MODELS.haiku);
        assert.match(JSON.stringify(p.messages), /งบโฆษณาเดือนนี้ลดไหม/);
        return textReply('งบโฆษณาลด 40%');
      },
      p => {
        const result = p.messages.at(-1).content[0].content;
        assert.match(result, /<agent_answer from="@ads">/);
        assert.match(result, /งบโฆษณาลด 40%/);
        return textReply('ยอดตกเพราะงบโฆษณาถูกตัด');
      },
    ]);
    const router = fakeRouter(params => {
      const q = params.messages[0].content;
      if (q === question) return { model: 'opus', reason: 'root cause' };
      return { model: 'haiku', reason: 'one lookup' };
    });

    const out = await chat.answer({
      user, conversationId: conv.id, text: question, client: claude, db, deps: { anthropic: router },
    });

    // history under the default token budget is passed unchanged, then the new question
    const first = claude.calls[0];
    assert.equal(first.messages.length, 25);
    assert.deepEqual(first.messages.slice(0, 24).map(m => m.content), Array.from({ length: 24 }, (_, i) => `hist-${i + 1}`));
    assert.equal(first.messages[0].role, 'user');
    assert.equal(first.messages[23].role, 'assistant');
    assert.equal(first.messages[24].role, 'user');
    assert.equal(first.messages[24].content, question);
    assert.equal(out.message.meta.context.keptMessages, 24);
    assert.equal(out.message.meta.context.droppedMessages, 0);
    assert.equal(out.message.meta.context.historyTokens, countMessageTokens(null, first.messages.slice(0, 24)));

    // pickAgent: first mentioned agent answers
    assert.equal(out.message.agent_handle, 'analyst');
    assert.equal(out.message.role, 'assistant');
    assert.equal(out.message.content, 'ยอดตกเพราะงบโฆษณาถูกตัด');
    assert.equal(out.message.model, MODELS.opus);

    // router decision lands in meta.router
    assert.equal(out.message.meta.router.model, 'opus');
    assert.equal(out.message.meta.router.reason, 'root cause');
    assert.equal(out.message.meta.router.by, MODELS.haiku);
    assert.equal(out.message.meta.router.model_id, MODELS.opus);
    assert.equal(router.calls.length, 2);

    // ask_agent delegation is recorded
    assert.equal(out.message.meta.delegations.length, 1);
    assert.deepEqual(out.message.meta.delegations[0], {
      from: 'analyst', to: 'ads', question: 'งบโฆษณาเดือนนี้ลดไหม',
      model: MODELS.haiku, answer: 'งบโฆษณาลด 40%',
    });

    // user + assistant messages persisted (history stays, two new rows)
    const stored = db.messages.filter(m => m.conversation_id === conv.id);
    assert.equal(stored.length, 26);
    assert.equal(stored[24].role, 'user');
    assert.equal(stored[24].content, question);
    assert.deepEqual(stored[24].meta, { tags: [] });
    assert.equal(stored[25].role, 'assistant');
    assert.equal(stored[25].content, 'ยอดตกเพราะงบโฆษณาถูกตัด');
    assert.equal(stored[25].agent_handle, 'analyst');
    assert.equal(stored[25].meta.router.model, 'opus');
    assert.equal(stored[25].meta.delegations[0].to, 'ads');
    assert.equal(out.conversationId, conv.id);
    assert.equal(out.message.id, stored[25].id);

    // usage recording went through the injected store
    assert.ok(db.usageRows.length >= 4);
    assert.ok(db.usageRows.every(r => r.conversation_id === conv.id && r.user_id === user.id));
    assert.equal(db.usageRows.filter(r => r.purpose === 'router').length, 2);

    // default responder when the question names no agent
    const plain = fakeClaude([() => textReply('GMV เมื่อวาน 1,000')]);
    const plainRouter = fakeRouter({ model: 'haiku', reason: 'one number' });
    const plainOut = await chat.answer({
      user, text: 'GMV เมื่อวานเท่าไหร่', client: plain, db, deps: { anthropic: plainRouter },
    });
    assert.equal(plainOut.message.agent_handle, 'analyst');
    assert.equal(plainOut.message.meta.router.model, 'haiku');
    assert.equal(plain.calls[0].messages.length, 1);
    assert.equal(plain.calls[0].messages[0].role, 'user');
    assert.deepEqual(plainOut.message.meta.context, { historyTokens: 0, keptMessages: 0, droppedMessages: 0 });
    const created = db.conversations.find(c => c.id === plainOut.conversationId);
    assert.ok(created);
    assert.equal(created.title, 'GMV เมื่อวานเท่าไหร่');
    const plainMsgs = db.messages.filter(m => m.conversation_id === plainOut.conversationId);
    assert.deepEqual(plainMsgs.map(m => m.role), ['user', 'assistant']);
    assert.equal(plainMsgs[1].agent_handle, 'analyst');

    // explicit @ads mention selects that responder
    const ads = fakeClaude([() => textReply('ROAS 3.2')]);
    const adsOut = await chat.answer({
      user, text: '@ads ROAS ล่าสุด', client: ads, db, deps: { anthropic: fakeRouter({ model: 'sonnet', reason: 'compare' }) },
    });
    assert.equal(adsOut.message.agent_handle, 'ads');
    assert.equal(ads.calls[0].model, MODELS.sonnet);

    // greeting rule skips the router model and records by/reason in meta.router
    const greet = fakeClaude([() => textReply('สวัสดีครับ')]);
    const greetRouter = fakeRouter(() => { throw new Error('router model should not be called'); });
    const greetOut = await chat.answer({
      user, text: 'สวัสดีครับ', client: greet, db, deps: { anthropic: greetRouter },
    });
    assert.equal(greetRouter.calls.length, 0);
    assert.equal(greetOut.message.meta.router.model, 'haiku');
    assert.equal(greetOut.message.meta.router.by, 'greeting');
    assert.equal(greetOut.message.meta.router.reason, 'greeting or thanks');
    assert.equal(greet.calls[0].model, MODELS.haiku);

    // over-budget history drops oldest turns and still sends the current question
    const longConv = db.seedConversation({ id: 'conv-budget' });
    const long = (label) => `${label} ${'token '.repeat(40)}`.trim();
    db.seedMessage(longConv.id, 'user', long('old-q'));
    db.seedMessage(longConv.id, 'assistant', long('old-a'));
    db.seedMessage(longConv.id, 'user', long('new-q'));
    db.seedMessage(longConv.id, 'assistant', long('new-a'));
    const recentHistory = [
      { role: 'user', content: long('new-q') },
      { role: 'assistant', content: long('new-a') },
    ];
    const prevBudget = process.env.CONTEXT_HISTORY_TOKENS;
    process.env.CONTEXT_HISTORY_TOKENS = String(countMessageTokens(null, recentHistory));
    try {
      const budgetClaude = fakeClaude([() => textReply('kept recent turn')]);
      const budgetOut = await chat.answer({
        user, conversationId: longConv.id, text: 'current budget question',
        client: budgetClaude, db, deps: { anthropic: fakeRouter({ model: 'haiku', reason: 'one number' }) },
      });
      const sent = budgetClaude.calls[0].messages;
      assert.equal(sent[0].role, 'user');
      assert.equal(sent[0].content, long('new-q'));
      assert.equal(sent[1].role, 'assistant');
      assert.equal(sent[1].content, long('new-a'));
      assert.equal(sent[2].role, 'user');
      assert.equal(sent[2].content, 'current budget question');
      assert.equal(sent.length, 3);
      assert.ok(!sent.some(m => String(m.content).startsWith('old-')));
      assert.equal(budgetOut.message.meta.context.keptMessages, 2);
      assert.equal(budgetOut.message.meta.context.droppedMessages, 2);
      assert.equal(budgetOut.message.meta.context.historyTokens, countMessageTokens(null, recentHistory));
    } finally {
      if (prevBudget == null) delete process.env.CONTEXT_HISTORY_TOKENS;
      else process.env.CONTEXT_HISTORY_TOKENS = prevBudget;
    }

    console.log('chat.check.js ok');
  } finally {
    await app.end();
    await reader.end();
  }
})().catch(e => { console.error(e); process.exit(1); });
