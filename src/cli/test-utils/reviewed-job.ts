/** ABOUTME: A reviewed web save projected into a linked job, shared by the web and CLI contract tests. */
export const reviewedJob = {
  id: 'b1000000-0000-4000-8000-000000000004',
  slug: 'job-reminders',
  kind: 'own',
  common_job: null,
  name: 'Add appointment reminders',
  snapshot_digest:
    'f1510c8df42eee0d00379d8042b47a6e794cb5c0622c1feae36c04e9098212e2',
  requests: {
    add: 'Send a reminder before a scheduled appointment.',
    recommend: 'Which reminder service should I use? Pick one and set it up.',
    hosted: 'Send appointment reminders through a hosted service.',
    improve: null,
    use: 'Use Lantern for reminders and verify a single alert arrives an hour before the booking.',
  },
  tools: [
    {
      tool_key: 'courier',
      display_name: 'Courier',
      brand_domain: 'courier.com',
      signals: {
        packages: {},
        configNames: [],
        importPatterns: [],
        brandDomains: ['courier.com'],
      },
    },
    {
      tool_key: 'lantern',
      display_name: 'Lantern',
      brand_domain: 'lantern.dev',
      signals: {
        packages: { npm: ['@lantern/messages'] },
        configNames: ['LANTERN_TOKEN'],
        importPatterns: [],
        brandDomains: ['lantern.dev'],
      },
    },
  ],
  own_tool_key: 'lantern',
  competitor_tool_keys: ['courier'],
  environments: [
    { id: 'e0000000-0000-4000-8000-000000000001', slug: 'nextjs' },
  ],
  agent_models: [{ agent: 'codex', model: 'gpt-6.2-sol' }],
  building_blocks: { packages: {}, codePatterns: [] },
};
