// Write tool: never writes. It records a proposal; a human clicks Apply (server/changes.js does the write).
module.exports = {
  name: 'propose_ticket_priority',
  type: 'write',
  roles: ['admin', 'manager'],
  target: { table: 'tickets', key: 'id', field: 'priority' }, // the only thing Apply may touch
  maxPerQuestion: 10,
  description: 'Propose a new priority for one ticket. Creates a pending proposal that a human must Apply. Does NOT change data. Priority must be low, normal, high, or urgent.',
  input_schema: {
    type: 'object',
    properties: {
      id: { type: 'integer', description: 'Ticket id' },
      new_priority: { type: 'string', description: 'New priority: low, normal, high, or urgent' },
      reason: { type: 'string', description: 'Short justification shown to the approver' },
    },
    required: ['id', 'new_priority', 'reason'],
    additionalProperties: false,
  },
  validate({ new_priority }, before) {
    const allowed = ['low', 'normal', 'high', 'urgent'];
    if (!allowed.includes(new_priority)) return 'new_priority must be one of: low, normal, high, urgent';
    if (new_priority === before) return 'new priority equals the current priority';
    return null;
  },
};
