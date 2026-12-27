// Deterministic routing rules and ROUTER_MAX_TIER ceiling. No model call.
const TIERS = ['haiku', 'sonnet', 'opus'];

const stripMentions = text => String(text || '').replace(/@[a-z0-9_-]+/gi, ' ').replace(/\s+/g, ' ').trim();

const BUILTIN_RULES = [
  {
    name: 'greeting',
    model: 'haiku',
    reason: 'greeting or thanks',
    test: text => /^(hi|hello|hey|thanks|thank you|สวัสดี(?:ครับ|ค่ะ|คะ)?|ขอบคุณ(?:ครับ|ค่ะ|คะ)?)[\s!.?]*$/i.test(stripMentions(text)),
  },
  {
    name: 'short-lookup',
    model: 'haiku',
    reason: 'very short lookup',
    test: text => {
      const t = stripMentions(text);
      if (!t || t.length > 40) return false;
      if (/ทำไม|เพราะอะไร|\bwhy\b|root cause|forecast|พยากรณ์/i.test(t)) return false;
      return /เท่าไหร่|กี่(?:บาท|ชิ้น|อัน|รายการ|คน)?|how many|how much|what(?:'s| is)\b/i.test(t);
    },
  },
];

function compileRule(raw) {
  if (!raw || !TIERS.includes(raw.model)) return null;
  const name = String(raw.name || 'custom').slice(0, 60);
  const reason = String(raw.reason || `matched ${name}`).slice(0, 120);
  let test;
  if (raw.pattern instanceof RegExp) {
    const re = new RegExp(raw.pattern.source, raw.pattern.flags.replace('g', ''));
    test = text => re.test(text);
  } else if (raw.pattern) {
    try {
      const re = new RegExp(String(raw.pattern), String(raw.flags || 'i').replace('g', ''));
      test = text => re.test(text);
    } catch {
      return null;
    }
  } else if (Array.isArray(raw.keywords) && raw.keywords.length) {
    const keys = raw.keywords.map(k => String(k).toLowerCase()).filter(Boolean);
    if (!keys.length) return null;
    test = text => {
      const t = String(text || '').toLowerCase();
      return keys.some(k => t.includes(k));
    };
  } else {
    return null;
  }
  return { name, model: raw.model, reason, test };
}

function envRules() {
  const raw = process.env.ROUTER_RULES;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return (Array.isArray(parsed) ? parsed : []).map(compileRule).filter(Boolean);
  } catch {
    return [];
  }
}

function matchRule(text, extraRules = []) {
  const rules = [
    ...(Array.isArray(extraRules) ? extraRules : []).map(compileRule).filter(Boolean),
    ...envRules(),
    ...BUILTIN_RULES,
  ];
  for (const rule of rules) {
    if (rule.test(text)) return rule;
  }
  return null;
}

function maxTier() {
  const v = String(process.env.ROUTER_MAX_TIER || '').toLowerCase();
  return TIERS.includes(v) ? v : null;
}

function capTier(model) {
  const max = maxTier();
  if (!max || !TIERS.includes(model)) return model;
  return TIERS.indexOf(model) > TIERS.indexOf(max) ? max : model;
}

function applyCeiling(decision) {
  const capped = capTier(decision.model);
  if (capped === decision.model) return decision;
  return {
    ...decision,
    model: capped,
    reason: `${decision.reason} (capped to ${capped} by ROUTER_MAX_TIER)`.slice(0, 120),
  };
}

module.exports = { TIERS, BUILTIN_RULES, stripMentions, compileRule, matchRule, maxTier, capTier, applyCeiling };
