// Offline checks for deterministic routing rules, ROUTER_MAX_TIER, and locked agents.
// No DB queries, no API key, no network.
process.env.CLAUDE_FALLBACKS = 'off';
delete process.env.OPENAI_API_KEY;
delete process.env.ROUTER_MAX_TIER;
delete process.env.ROUTER_RULES;

const assert = require('assert/strict');
const { app, reader } = require('../server/db');
const { route } = require('../server/router');
const { chooseModel } = require('../server/chat');
const { matchRule } = require('../server/router-rules');

const fakeOpenAI = reply => {
  const calls = [];
  return {
    calls,
    chat: { completions: { create: async (...args) => { calls.push(args); return reply(); } } },
  };
};
const oa = c => ({ choices: [{ message: { content: c } }], usage: { prompt_tokens: 50, completion_tokens: 10 } });
const boom = () => { throw new Error('router model should not be called'); };

(async () => {
  try {
    // built-in greeting skips the router model call
    {
      const openai = fakeOpenAI(boom);
      const out = await route('@analyst สวัสดีครับ', { deps: { openai } });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.model, 'haiku');
      assert.equal(out.by, 'greeting');
      assert.equal(out.reason, 'greeting or thanks');
      assert.equal(typeof out.ms, 'number');
    }
    {
      const openai = fakeOpenAI(boom);
      const out = await route('hello!', { deps: { openai } });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.by, 'greeting');
      assert.equal(out.model, 'haiku');
    }

    // built-in short lookup skips the router model call
    {
      const openai = fakeOpenAI(boom);
      const out = await route('GMV เมื่อวานเท่าไหร่', { deps: { openai } });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.model, 'haiku');
      assert.equal(out.by, 'short-lookup');
      assert.equal(out.reason, 'very short lookup');
    }

    // injected keyword/pattern rules skip the router model call
    {
      const openai = fakeOpenAI(boom);
      const out = await route('please forecast next month GMV', {
        deps: { openai },
        rules: [{ name: 'forecast', pattern: 'forecast|พยากรณ์', model: 'opus', reason: 'forecasting' }],
      });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.model, 'opus');
      assert.equal(out.by, 'forecast');
      assert.equal(out.reason, 'forecasting');
    }
    {
      const openai = fakeOpenAI(boom);
      const out = await route('ปรับราคา KMB-001', {
        deps: { openai },
        rules: [{ name: 'price-change', keywords: ['ปรับราคา'], model: 'sonnet', reason: 'pricing question' }],
      });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.model, 'sonnet');
      assert.equal(out.by, 'price-change');
      assert.equal(out.reason, 'pricing question');
    }

    // env ROUTER_RULES
    {
      process.env.ROUTER_RULES = JSON.stringify([
        { name: 'env-why', keywords: ['root-cause-env'], model: 'opus', reason: 'env keyword' },
      ]);
      const openai = fakeOpenAI(boom);
      const out = await route('need a root-cause-env writeup', { deps: { openai } });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.by, 'env-why');
      assert.equal(out.model, 'opus');
      delete process.env.ROUTER_RULES;
    }

    // domain config rules are used by chooseModel for auto agents
    {
      const openai = fakeOpenAI(boom);
      const out = await chooseModel({ model: 'auto', handle: 'analyst' }, 'SKU ไหนของหมด', async () => {}, { openai });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.model, 'haiku');
      assert.equal(out.by, 'stock-lookup');
      assert.equal(out.reason, 'stock lookup');
    }

    // no rule match → current model router
    {
      const openai = fakeOpenAI(() => oa('{"model":"opus","reason":"root cause"}'));
      const out = await route('ทำไมยอดขายตกบน Shopee และควรทำอย่างไรต่อ', { deps: { openai } });
      assert.equal(openai.calls.length, 1);
      assert.equal(out.model, 'opus');
      assert.equal(out.reason, 'root cause');
      assert.equal(out.by, process.env.OPENAI_ROUTER_MODEL || 'gpt-5-mini');
    }
    {
      const openai = fakeOpenAI(() => oa('{"model":"gpt"}'));
      const out = await route('ทำไมยอดตก', { deps: { openai } });
      assert.equal(openai.calls.length, 1);
      assert.equal(out.model, 'sonnet');
      assert.equal(out.by, 'fallback');
      assert.match(out.reason, /fallback/);
    }

    // ROUTER_MAX_TIER caps rule, router, and fallback tiers
    {
      process.env.ROUTER_MAX_TIER = 'sonnet';
      const openai = fakeOpenAI(() => oa('{"model":"opus","reason":"root cause"}'));
      const out = await route('ทำไมยอดขายตกบน Shopee และควรทำอย่างไรต่อ', { deps: { openai } });
      assert.equal(openai.calls.length, 1);
      assert.equal(out.model, 'sonnet');
      assert.equal(out.by, process.env.OPENAI_ROUTER_MODEL || 'gpt-5-mini');
      assert.match(out.reason, /capped to sonnet by ROUTER_MAX_TIER/);
    }
    {
      process.env.ROUTER_MAX_TIER = 'haiku';
      const openai = fakeOpenAI(boom);
      const out = await route('please forecast next month GMV', {
        deps: { openai },
        rules: [{ name: 'forecast', pattern: 'forecast', model: 'opus', reason: 'forecasting' }],
      });
      assert.equal(openai.calls.length, 0);
      assert.equal(out.model, 'haiku');
      assert.equal(out.by, 'forecast');
      assert.match(out.reason, /capped to haiku by ROUTER_MAX_TIER/);
    }
    {
      process.env.ROUTER_MAX_TIER = 'haiku';
      const openai = fakeOpenAI(() => { throw new Error('down'); });
      const out = await route('ทำไมยอดตก', { deps: { openai } });
      assert.equal(out.model, 'haiku');
      assert.equal(out.by, 'fallback');
      assert.match(out.reason, /capped to haiku by ROUTER_MAX_TIER/);
    }
    {
      process.env.ROUTER_MAX_TIER = 'opus';
      const openai = fakeOpenAI(() => oa('{"model":"haiku","reason":"one lookup"}'));
      const out = await route('ทำไมยอดตก', { deps: { openai } });
      assert.equal(out.model, 'haiku');
      assert.equal(out.reason, 'one lookup');
    }
    {
      process.env.ROUTER_MAX_TIER = 'not-a-tier';
      const openai = fakeOpenAI(() => oa('{"model":"opus","reason":"root cause"}'));
      const out = await route('ทำไมยอดตก', { deps: { openai } });
      assert.equal(out.model, 'opus');
      delete process.env.ROUTER_MAX_TIER;
    }

    // locked agent model wins over rules, router, and ceiling
    {
      process.env.ROUTER_MAX_TIER = 'haiku';
      const openai = fakeOpenAI(boom);
      const locked = await chooseModel(
        { model: 'opus', handle: 'analyst' },
        'hello',
        async () => {},
        { openai },
      );
      assert.equal(openai.calls.length, 0);
      assert.equal(locked.model, 'opus');
      assert.equal(locked.by, 'agent');
      assert.equal(locked.reason, 'locked by agent settings');
      delete process.env.ROUTER_MAX_TIER;
    }
    {
      const openai = fakeOpenAI(() => oa('{"model":"haiku","reason":"one lookup"}'));
      const locked = await chooseModel(
        { model: 'sonnet', handle: 'pricing' },
        'ทำไมยอดขายตกบน Shopee และควรทำอย่างไรต่อ',
        async () => {},
        { openai },
      );
      assert.equal(openai.calls.length, 0);
      assert.equal(locked.model, 'sonnet');
      assert.equal(locked.by, 'agent');
      assert.equal(locked.reason, 'locked by agent settings');
    }

    // existing fallback / timeout behaviour still holds when no rule matches
    {
      const openai = fakeOpenAI(() => { throw new Error('down'); });
      const out = await route('x', { deps: { openai } });
      assert.equal(out.model, 'sonnet');
      assert.equal(out.by, 'fallback');
    }
    {
      const openai = fakeOpenAI(() => new Promise(r => setTimeout(() => r(oa('{"model":"haiku"}')), 3500)));
      const slow = await route('x', { deps: { openai } });
      assert.equal(slow.model, 'sonnet');
      assert.equal(slow.by, 'fallback');
      assert.match(slow.reason, /timeout/);
    }

    // matchRule first-hit order: injected rules before built-ins
    {
      const hit = matchRule('hello', [{ name: 'hello-opus', keywords: ['hello'], model: 'opus', reason: 'custom hello' }]);
      assert.equal(hit.name, 'hello-opus');
      assert.equal(hit.model, 'opus');
    }

    console.log('router.check.js ok');
  } finally {
    delete process.env.ROUTER_MAX_TIER;
    delete process.env.ROUTER_RULES;
    await app.end();
    await reader.end();
  }
})().catch(e => { console.error(e); process.exit(1); });
