// Helpdesk write tool: loads under DOMAIN=helpdesk, validates priority, enforces roles,
// and runs propose → apply → undo through server/changes.js against a stubbed DB.
process.env.DOMAIN = 'helpdesk';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { config, tools } = require('../server/config');
const { app, reader } = require('../server/db');
const changes = require('../server/changes');

const ALLOWED = ['low', 'normal', 'high', 'urgent'];

function installStub() {
  const tickets = new Map([
    ['42', 'normal'],
    ['7', 'low'],
  ]);
  const log = [];
  const writes = [];
  let nextId = 1;

  const query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };

    if (s.startsWith('SELECT "priority"::text AS v FROM "helpdesk"."tickets"')) {
      const id = String(params[0]);
      if (!tickets.has(id)) return { rows: [], rowCount: 0 };
      return { rows: [{ v: tickets.get(id) }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE "helpdesk"."tickets" SET "priority"')) {
      const id = String(params[1]);
      const value = String(params[0]);
      if (!tickets.has(id)) return { rows: [], rowCount: 0 };
      tickets.set(id, value);
      writes.push({ id, value });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('INSERT INTO ai_change_log')) {
      const [domain, user_id, conversation_id, tool, target_table, target_key, field, before_value, after_value, reason] = params;
      const row = {
        id: nextId++, domain, user_id, conversation_id, tool, target_table, target_key, field,
        before_value, after_value, reason, status: 'proposed', status_note: null,
        applied_at: null, applied_by: null, undone_at: null,
      };
      log.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (s.startsWith('SELECT * FROM ai_change_log')) {
      const row = log.find(r => r.id === params[0] && r.domain === params[1]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith("UPDATE ai_change_log SET status = 'rejected'")) {
      const row = log.find(r => r.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'rejected';
      row.status_note = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE ai_change_log SET status='applied'")) {
      const row = log.find(r => r.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'applied';
      row.after_value = params[1];
      row.applied_by = params[2];
      row.applied_at = new Date().toISOString();
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith("UPDATE ai_change_log SET status='undone'")) {
      const row = log.find(r => r.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'undone';
      row.undone_at = new Date().toISOString();
      return { rows: [{ ...row }], rowCount: 1 };
    }
    throw new Error(`unexpected SQL: ${s}`);
  };

  app.query = query;
  app.connect = async () => ({ query, release() {} });
  return { tickets, log, writes };
}

const ctxFor = (role, id) => ({ user: { id, role }, proposals: [], conversationId: null });

(async () => {
  try {
    assert.equal(config.id, 'helpdesk');
    assert.equal(config.schema, 'helpdesk');

    const tool = tools.propose_ticket_priority;
    assert.ok(tool, 'propose_ticket_priority did not load under DOMAIN=helpdesk');
    assert.equal(tool.type, 'write');
    assert.equal(typeof tool.run, 'undefined');
    assert.deepEqual(tool.target, { table: 'tickets', key: 'id', field: 'priority' });
    assert.deepEqual(tool.roles, ['admin', 'manager']);
    assert.ok(!tool.roles.includes('staff'));
    assert.deepEqual(tool.input_schema.required, ['id', 'new_priority', 'reason']);

    const schema = fs.readFileSync(path.join(__dirname, '..', 'db', '20-helpdesk.sql'), 'utf8');
    assert.match(schema, /CREATE TABLE tickets \([\s\S]*?\bid\s+bigserial PRIMARY KEY/);
    assert.match(schema, /priority\s+text NOT NULL CHECK \(priority IN \('low', 'normal', 'high', 'urgent'\)\)/);
    assert.match(schema, /GRANT SELECT ON ALL TABLES IN SCHEMA helpdesk TO ai_reader/);
    assert.doesNotMatch(schema, /GRANT\s+(UPDATE|INSERT|DELETE)[\s\S]{0,80}TO ai_reader/i);

    for (const from of ALLOWED) {
      for (const to of ALLOWED) {
        const err = tool.validate({ new_priority: to }, from);
        if (from === to) assert.ok(err, `no-op ${from} → ${to} must be rejected`);
        else assert.equal(err, null, `valid ${from} → ${to}`);
      }
    }
    for (const bad of ['', 'critical', 'HIGH', 'medium', 'urgent ', null, 1]) {
      assert.ok(tool.validate({ new_priority: bad }, 'normal'), `invalid priority ${JSON.stringify(bad)} must be rejected`);
    }

    const sla = config.agents.find(a => a.handle === 'sla');
    assert.ok(sla.tools.includes('propose_ticket_priority'));
    const card = config.starterCards.find(c => c.en && /@sla/.test(c.text) && /priority/i.test(c.text));
    assert.ok(card, 'starter card that leads to a priority proposal');
    assert.match(card.en.text, /@sla/);
    assert.ok(card.roles.includes('admin') && card.roles.includes('manager'));
    assert.ok(!card.roles.includes('staff'));
    // Home shows the first 4 cards the role can use (server/index.js). Keep this one on that screen.
    const visibleTo = role => config.starterCards.filter(c => !c.roles || c.roles.includes(role)).slice(0, 4);
    assert.ok(visibleTo('admin').includes(card));
    assert.ok(visibleTo('manager').includes(card));
    assert.ok(!visibleTo('staff').includes(card));

    const db = installStub();
    const input = { id: 42, new_priority: 'high', reason: 'open ticket near SLA breach' };

    await assert.rejects(
      changes.propose(tool, input, ctxFor('staff', 3)),
      /not allowed to propose/,
    );
    assert.equal(db.log.length, 0);
    assert.equal(db.tickets.get('42'), 'normal');

    await assert.rejects(
      changes.propose(tool, { id: 42, new_priority: 'critical', reason: 'no' }, ctxFor('manager', 2)),
      /low, normal, high, urgent/,
    );
    await assert.rejects(
      changes.propose(tool, { id: 42, new_priority: 'normal', reason: 'same' }, ctxFor('admin', 1)),
      /current priority/,
    );
    assert.equal(db.log.length, 0, 'invalid proposals must not be logged');

    const manager = ctxFor('manager', 2);
    const proposedText = await changes.propose(tool, input, manager);
    assert.match(proposedText, /Proposal #1 created: priority of 42 normal → high/);
    assert.equal(manager.proposals.length, 1);
    const cardRow = manager.proposals[0];
    assert.equal(cardRow.tool, 'propose_ticket_priority');
    assert.equal(cardRow.field, 'priority');
    assert.equal(cardRow.before, 'normal');
    assert.equal(cardRow.after, 'high');
    assert.equal(cardRow.status, 'proposed');

    const logged = db.log[0];
    assert.equal(logged.domain, 'helpdesk');
    assert.equal(logged.target_table, 'tickets');
    assert.equal(logged.target_key, '42');
    assert.equal(logged.field, 'priority');
    assert.equal(logged.before_value, 'normal');
    assert.equal(logged.after_value, 'high');
    assert.equal(logged.status, 'proposed');
    assert.equal(logged.reason, input.reason);

    await assert.rejects(changes.apply(logged.id, { id: 3, role: 'staff' }), /not allowed/);
    assert.equal(db.tickets.get('42'), 'normal');
    assert.equal(db.writes.length, 0);
    assert.equal(db.log[0].status, 'proposed');

    const applied = await changes.apply(logged.id, manager.user);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.before_value, 'normal');
    assert.equal(applied.after_value, 'high');
    assert.equal(applied.field, 'priority');
    assert.equal(applied.target_table, 'tickets');
    assert.equal(db.tickets.get('42'), 'high');
    assert.equal(db.tickets.get('7'), 'low', 'Apply must change only the proposed row');
    assert.deepEqual(db.writes, [{ id: '42', value: 'high' }]);

    const undone = await changes.undo(logged.id, manager.user);
    assert.equal(undone.status, 'undone');
    assert.equal(undone.before_value, 'normal');
    assert.equal(undone.after_value, 'high');
    assert.equal(db.tickets.get('42'), 'normal');
    assert.equal(db.tickets.get('7'), 'low');
    assert.deepEqual(db.writes, [{ id: '42', value: 'high' }, { id: '42', value: 'normal' }]);

    const admin = ctxFor('admin', 1);
    await changes.propose(tool, { id: 7, new_priority: 'urgent', reason: 'billing SLA' }, admin);
    const adminRow = db.log[1];
    assert.equal(adminRow.before_value, 'low');
    assert.equal(adminRow.after_value, 'urgent');
    const adminApplied = await changes.apply(adminRow.id, admin.user);
    assert.equal(adminApplied.status, 'applied');
    assert.equal(db.tickets.get('7'), 'urgent');
    assert.equal(db.tickets.get('42'), 'normal');
    await changes.undo(adminRow.id, admin.user);
    assert.equal(db.tickets.get('7'), 'low');
    assert.equal(db.log[1].status, 'undone');

    console.log('helpdesk-write.check.js ok');
  } finally {
    await app.end();
    await reader.end();
  }
})().catch(e => { console.error(e); process.exit(1); });
