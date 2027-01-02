// spawn_subagent: scoped child runs with a fake Claude client. No DB queries for the loop tests.
process.env.CLAUDE_FALLBACKS = 'off';
delete process.env.OPENAI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;

const assert = require('assert/strict');
const { runAgent, newBudget, spawnSubagent, MAX_DEPTH, MAX_SPAWNS } = require('../server/agent');
const { GuardError } = require('../server/guard');
const { config, tools } = require('../server/config');
const { MODELS } = require('../server/usage');
const { app, reader } = require('../server/db');
const chat = require('../server/chat');

assert.equal(tools.spawn_subagent.type, 'read');
assert.ok(!config.agents.some(a => (a.tools || []).includes('spawn_subagent')));

const usage = { input_tokens: 10, output_tokens: 5 };
const text = t => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }], usage });
const spawnCall = (id, input) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name: 'spawn_subagent', input }],
  usage,
});
const sqlCall = (id, sql) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name: 'run_sql', input: { sql, purpose: 'p' } }],
  usage,
});

function fakeClient(script) {
  const calls = [];
  const create = async params => {
    calls.push(JSON.parse(JSON.stringify(params)));
    const step = script.shift();
    if (!step) throw new Error('fake Claude script exhausted');
    return typeof step === 'function' ? step(params) : step;
  };
  return { calls, messages: { create }, beta: { messages: { create } } };
}

const parentAgent = {
  handle: 'analyst', name: 'Analyst', is_default: true, model: 'sonnet',
  tools: ['run_sql', 'table_list', 'spawn_subagent', 'propose_price_change'],
  instructions: 'parent-role',
};

function makeCtx(client, over = {}) {
  const records = [];
  const ctx = {
    config, agents: [parentAgent], budget: newBudget(), user: { id: 1, role: 'admin' },
    depth: 0, agentHandle: 'analyst', agent: parentAgent, modelKey: 'sonnet',
    queries: [], notes: [], proposals: [], delegations: [], spawns: [], records, tagHints: [],
    record: async r => records.push(r), anthropic: client,
    runGuarded: async sql => {
      if (/cost_price/.test(sql)) throw new GuardError('column "cost_price" is not available');
      return { columns: ['platform', 'gmv'], rows: [['Shopee', 1000]], truncated: false };
    },
    propose: async () => 'Proposal #1',
    ...over,
  };
  ctx.spawnSubagent = input => spawnSubagent(input, ctx);
  ctx.cloneForChild = (childAgent, childDepth, childModel, task) => {
    const child = makeCtx(client, {
      ...over,
      budget: ctx.budget, queries: ctx.queries, notes: ctx.notes, proposals: ctx.proposals,
      delegations: ctx.delegations, spawns: ctx.spawns, records: ctx.records,
      record: ctx.record, runGuarded: ctx.runGuarded, user: ctx.user,
      depth: childDepth, agent: childAgent, agentHandle: childAgent.handle, modelKey: childModel,
    });
    child.subagentTask = task;
    child.anthropic = ctx.anthropic;
    return child;
  };
  return ctx;
}

function memoryDb() {
  const agents = config.agents.map((a, i) => ({
    id: i + 1, domain: config.id, handle: a.handle, name: a.name, description: a.description || '',
    instructions: a.instructions, model: a.model || 'auto', tools: [...a.tools], is_default: !!a.isDefault,
    deleted_at: null,
  }));
  const analyst = agents.find(a => a.handle === 'analyst');
  analyst.tools = [...analyst.tools, 'spawn_subagent'];
  analyst.model = 'sonnet';

  const conversations = [];
  const messages = [];
  const usageRows = [];
  let nextConv = 1;
  let nextMsg = 1;
  let nextUsage = 1;
  const userId = 2;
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
      usageRows.push({ id: nextUsage++, user_id: params[0], conversation_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected SQL: ${s}`);
  };

  const seedConversation = ({ id = `conv-${nextConv++}`, title = 'seed' } = {}) => {
    const row = {
      id, domain: config.id, user_id: userId, title, source: 'chat',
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
    // 1. fresh context + allowed tools only; child answer wrapped and redacted
    {
      const history = [
        { role: 'user', content: 'PARENT_HISTORY_SHOULD_NOT_LEAK' },
        { role: 'assistant', content: 'previous answer' },
      ];
      const c = fakeClient([
        () => spawnCall('s1', { task: 'GMV ของ Shopee เมื่อวาน', tools: ['run_sql'] }),
        p => {
          assert.equal(p.messages.length, 1);
          assert.equal(p.messages[0].role, 'user');
          assert.match(p.messages[0].content, /GMV ของ Shopee เมื่อวาน/);
          assert.match(p.messages[0].content, /<selected_filters>/);
          assert.doesNotMatch(JSON.stringify(p.messages), /PARENT_HISTORY_SHOULD_NOT_LEAK/);
          assert.match(p.system[0].text, /parent-role/);
          assert.match(p.system[0].text, /Scoped helper task/);
          assert.match(p.system[0].text, /GMV ของ Shopee เมื่อวาน/);
          assert.deepEqual(p.tools.map(t => t.name), ['run_sql']);
          return text('child GMV 1,000 sk-ant-api03-aaaaaaaaaaaaaaaaaaaa');
        },
        p => {
          const result = p.messages.at(-1).content[0].content;
          assert.match(result, /<agent_answer from="@analyst">/);
          assert.match(result, /child GMV 1,000 \[redacted\]/);
          assert.doesNotMatch(result, /sk-ant-api03/);
          return text('parent done');
        },
      ]);
      const ctx = makeCtx(c);
      const out = await runAgent({
        agent: parentAgent, modelKey: 'sonnet', text: 'parent question', history,
        tagHints: ['@platform Shopee → platform = \'Shopee\''], ctx,
      });
      assert.equal(out, 'parent done');
      assert.equal(c.calls[0].messages.length, 3);
      assert.equal(ctx.spawns.length, 1);
      assert.equal(ctx.spawns[0].parent, 'analyst');
      assert.equal(ctx.spawns[0].task, 'GMV ของ Shopee เมื่อวาน');
      assert.deepEqual(ctx.spawns[0].tools, ['run_sql']);
      assert.equal(ctx.spawns[0].model, MODELS.sonnet);
      assert.equal(ctx.spawns[0].status, 'ok');
    }

    // 2. allow-list cannot grant tools the parent lacks, or any write / nested spawn-ask tool the parent lacks
    {
      const c = fakeClient([
        () => spawnCall('s2', {
          task: 'narrow helper',
          tools: ['run_sql', 'describe_table', 'ask_agent', 'propose_price_change', 'spawn_subagent'],
          model: 'haiku',
        }),
        p => {
          assert.equal(p.model, MODELS.haiku);
          assert.deepEqual(p.tools.map(t => t.name).sort(), ['run_sql', 'spawn_subagent']);
          assert.ok(!p.tools.some(t => t.name === 'describe_table'));
          assert.ok(!p.tools.some(t => t.name === 'ask_agent'));
          assert.ok(!p.tools.some(t => t.name === 'propose_price_change'));
          return text('narrow ok');
        },
        () => text('parent saw narrow'),
      ]);
      const ctx = makeCtx(c);
      await runAgent({ agent: parentAgent, modelKey: 'sonnet', text: 'q', ctx });
      assert.deepEqual(ctx.spawns[0].tools.sort(), ['run_sql', 'spawn_subagent']);
      assert.equal(ctx.spawns[0].model, MODELS.haiku);
    }

    // 3. depth cap: at MAX_DEPTH the spawn is refused with a clear tool error
    {
      const c = fakeClient([
        () => spawnCall('d1', { task: 'too deep' }),
        p => {
          const result = p.messages.at(-1).content[0];
          assert.equal(result.is_error, true);
          assert.match(result.content, /spawn depth limit reached/);
          return text('stopped');
        },
      ]);
      const ctx = makeCtx(c, { depth: MAX_DEPTH });
      const out = await runAgent({ agent: parentAgent, modelKey: 'sonnet', text: 'q', ctx });
      assert.equal(out, 'stopped');
      assert.equal(ctx.spawns.length, 0);
    }

    // 4. fan-out cap
    {
      const script = [];
      for (let i = 0; i < MAX_SPAWNS; i++) {
        script.push(() => spawnCall('f' + i, { task: 'helper ' + i, tools: ['run_sql'] }));
        script.push(() => text('child ' + i));
      }
      script.push(() => spawnCall('fX', { task: 'one too many' }));
      script.push(p => {
        const result = p.messages.at(-1).content[0];
        assert.equal(result.is_error, true);
        assert.match(result.content, /spawn fan-out limit reached/);
        return text('fan-out stopped');
      });
      const c = fakeClient(script);
      const ctx = makeCtx(c);
      const out = await runAgent({ agent: parentAgent, modelKey: 'sonnet', text: 'q', ctx });
      assert.equal(out, 'fan-out stopped');
      assert.equal(ctx.spawns.length, MAX_SPAWNS);
      assert.ok(ctx.spawns.every(s => s.status === 'ok'));
    }

    // 5. children share the question budget
    {
      const c = fakeClient([
        () => spawnCall('b1', { task: 'use sql', tools: ['run_sql'] }),
        () => sqlCall('c1', 'SELECT 1'),
        p => {
          const result = p.messages.at(-1).content[0];
          assert.equal(result.is_error, true);
          assert.match(result.content, /SQL budget for this question is used up/);
          return text('child used the sql budget');
        },
        () => sqlCall('p1', 'SELECT 2'),
        p => {
          const result = p.messages.at(-1).content[0];
          assert.equal(result.is_error, true);
          assert.match(result.content, /SQL budget for this question is used up/);
          return text('parent saw shared budget');
        },
      ]);
      const ctx = makeCtx(c, { budget: newBudget({ sql: 1, toolCalls: 12 }) });
      const out = await runAgent({ agent: parentAgent, modelKey: 'sonnet', text: 'q', ctx });
      assert.equal(out, 'parent saw shared budget');
      assert.equal(ctx.budget.sql, 0);
      assert.equal(ctx.queries.length, 1);
    }

    // 6. tool budget is shared: spawn consumes a call, child cannot exceed the remainder
    {
      const c = fakeClient([
        () => spawnCall('tb1', { task: 'use tools', tools: ['run_sql'] }),
        () => sqlCall('tb2', 'SELECT 1'),
        p => {
          assert.equal(p.tool_choice.type, 'none');
          return text('child forced to answer');
        },
        p => {
          assert.equal(p.tool_choice.type, 'none');
          return text('parent forced to answer');
        },
      ]);
      const ctx = makeCtx(c, { budget: newBudget({ toolCalls: 2 }) });
      const out = await runAgent({ agent: parentAgent, modelKey: 'sonnet', text: 'q', ctx });
      assert.equal(out, 'parent forced to answer');
      assert.ok(ctx.budget.toolCalls <= 0);
    }

    // 7. nested spawn at depth 1 still allowed; grandchild at MAX_DEPTH does not receive spawn_subagent
    {
      const c = fakeClient([
        () => spawnCall('n1', { task: 'child task', tools: ['run_sql', 'spawn_subagent'] }),
        p => {
          assert.deepEqual(p.tools.map(t => t.name).sort(), ['run_sql', 'spawn_subagent']);
          return spawnCall('n2', { task: 'grandchild task', tools: ['run_sql', 'spawn_subagent'] });
        },
        p => {
          assert.deepEqual(p.tools.map(t => t.name), ['run_sql']);
          return text('grandchild ok');
        },
        () => text('child ok'),
        () => text('parent ok'),
      ]);
      const ctx = makeCtx(c);
      const out = await runAgent({ agent: parentAgent, modelKey: 'sonnet', text: 'q', ctx });
      assert.equal(out, 'parent ok');
      assert.equal(ctx.spawns.length, 2);
      assert.deepEqual(ctx.spawns[1].tools, ['run_sql']);
    }

    // 8. chat.answer records spawns in message meta
    {
      const db = memoryDb();
      const conv = db.seedConversation({ id: 'conv-spawn' });
      db.seedMessage(conv.id, 'user', 'old q');
      db.seedMessage(conv.id, 'assistant', 'old a');
      const user = { id: 2, username: 'manager', display_name: 'Brand Manager', role: 'manager' };
      const claude = fakeClient([
        () => spawnCall('m1', { task: 'lookup GMV', tools: ['run_sql'] }),
        p => {
          assert.equal(p.messages.length, 1);
          assert.doesNotMatch(JSON.stringify(p.messages), /old q/);
          assert.deepEqual(p.tools.map(t => t.name), ['run_sql']);
          return text('GMV 1,000');
        },
        () => text('สรุปแล้ว'),
      ]);
      const out = await chat.answer({
        user, conversationId: conv.id, text: '@analyst ช่วยดูยอด', client: claude, db,
      });
      assert.equal(out.message.content, 'สรุปแล้ว');
      assert.equal(out.message.meta.spawns.length, 1);
      assert.equal(out.message.meta.spawns[0].parent, 'analyst');
      assert.equal(out.message.meta.spawns[0].task, 'lookup GMV');
      assert.deepEqual(out.message.meta.spawns[0].tools, ['run_sql']);
      assert.equal(out.message.meta.spawns[0].model, MODELS.sonnet);
      assert.equal(out.message.meta.spawns[0].status, 'ok');
    }

    console.log('subagent.check.js ok');
  } finally {
    await app.end();
    await reader.end();
  }
})().catch(e => { console.error(e); process.exit(1); });
