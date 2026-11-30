// JSON Schemas for the agent's final answer (`claude -p --json-schema`). The orchestrator acts on
// these fields only, never on free text.
const status = { type: 'string', enum: ['done', 'blocked', 'failed'] };
const summary = { type: 'string', description: 'What was done, in a few sentences' };
const question = { type: 'string', description: 'With status "blocked": the exact question a human must answer' };

export const WORK = {
  type: 'object',
  properties: { status, summary, question },
  required: ['status', 'summary'],
};

export const REVIEW = {
  type: 'object',
  properties: {
    status,
    summary,
    question,
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          axis: { type: 'string', enum: ['spec', 'standards', 'security'] },
          severity: { type: 'string', enum: ['blocking', 'minor'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['axis', 'severity', 'message'],
      },
    },
  },
  required: ['status', 'summary', 'findings'],
};

export const schemaFor = (kind) => (kind === 'review' ? REVIEW : WORK);
