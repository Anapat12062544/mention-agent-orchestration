module.exports = {
  name: 'spawn_subagent',
  type: 'read',
  description: 'Spawn a scoped helper run of yourself with a self-contained task, optional tool allow-list, and optional model tier. The helper starts with a fresh context and returns its answer as data.',
  input_schema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Self-contained task including the period and filters' },
      tools: { type: 'array', items: { type: 'string' }, description: 'Optional allow-list of tool names the helper may use' },
      model: { type: 'string', enum: ['haiku', 'sonnet', 'opus'], description: 'Optional model tier for the helper' },
    },
    required: ['task'],
    additionalProperties: false,
  },
  run: (input, ctx) => ctx.spawnSubagent(input),
};
