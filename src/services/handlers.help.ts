/**
 * Onboarding / Help Handlers
 *
 * Provides a stable read-only tool 'help_overview' that returns structured
 * onboarding guidance so a first-time agent can self-bootstrap:
 * - Discover the tools this server actually lists (they depend on the tool tier)
 * - Search, read, apply and record usage with the default tools
 * - Get through first-write confirmation on a new catalog
 * - Understand local (P0) vs indexed (P1+) lifecycle & promotion workflow
 * - Avoid governance/spec recursion (documents intentionally NOT ingested)
 *
 * #867: every tool named here must exist, and a tool that a default install
 * does not list is named only next to the flag that lists it
 * (helpOverviewToolNames.spec.ts checks both against the registry).
 */
import { registerHandler } from '../server/registry';
import { getToolRegistry, resolveActiveTier, ToolTier } from './toolRegistry';
import { getIndexState } from './indexContext';

const HELP_VERSION = '2026-12-17';

/** Flag that makes the tools of a tier appear in tools/list. */
export const TIER_FLAG: Record<Exclude<ToolTier, 'core'>, string> = {
  extended: 'INDEX_SERVER_FLAG_TOOLS_EXTENDED=1',
  admin: 'INDEX_SERVER_FLAG_TOOLS_ADMIN=1',
};

interface OverviewSection {
  id: string; title: string; content: string; bullets?: string[]; nextActions?: string[];
}

/**
 * The onboarding sections. `listed` is the set of tool names this server lists
 * in tools/list right now, so the first section always matches what the
 * calling agent can see.
 * @param listed - Tool names at the active tier, sorted
 */
export function buildSections(listed: string[]): OverviewSection[] {
  return [
    {
      id: 'intro',
      title: 'Welcome',
      content: 'This server is a shared, versioned knowledge base. Search it before a task, read the entries that match, apply them, record what helped, and add what you learn. Current repository files win over index entries: entries are validated snapshots, not a mirror of any repository.'
    },
    {
      id: 'tools',
      title: 'Tools this server lists',
      content: `This server lists ${listed.length} tools: ${listed.join(', ')}. index_dispatch reaches the everyday catalog actions (get, add, patch, remove, list, revision history); call it with {"action":"capabilities"} for the full list.`,
      bullets: [
        `A default install lists only the core tools. ${TIER_FLAG.extended} in the server environment also lists dedicated tools such as index_add, index_schema, promote_from_repo, bootstrap and the messaging tools; ${TIER_FLAG.admin} adds maintenance and diagnostic tools.`,
        'Some clients show tool names with a prefix (for example mcp__index-server__ followed by the tool name). The tool is the same; use the name your client shows.'
      ]
    },
    {
      id: 'discovery',
      title: 'Search, read, apply, record',
      content: 'The everyday loop uses only the core tools.',
      bullets: [
        'index_search with a sentence or 2-5 keywords describing the task; it returns instruction ids ranked by relevance',
        'index_dispatch {"action":"get","id":"<id>"} for each entry that looks relevant',
        'usage_track {"id":"<id>","signal":"applied"} when an entry changed what you did; signal "outdated" when it is wrong',
        'health_check to confirm the server is up and see catalog counts'
      ],
      nextActions: ['Call index_search with a description of your task', 'Call index_dispatch {"action":"capabilities"} to see every catalog action']
    },
    {
      id: 'first-write',
      title: 'First-write confirmation',
      content: 'On a new catalog that still holds only its starter entries, the first change to the catalog is refused with reason bootstrap_confirmation_required and nothing is written. It happens once per catalog. It is a request to ask your user, not a lock: the token comes back to you, so asking is your job.',
      bullets: [
        'index_dispatch {"action":"bootstrapRequest","rationale":"<what you want to write and why>"} returns a one-time token',
        'Show your user what you want to write and ask them to approve it',
        'Only after they approve: index_dispatch {"action":"bootstrapConfirm","token":"<the token>"}',
        'Retry the refused write with the same arguments; it is not retried for you'
      ]
    },
    {
      id: 'lifecycle',
      title: 'Lifecycle Tiers',
      content: 'Instructions progress from local experimental (P0) to indexed stable (P1+) via explicit promotion. Governance documents (constitution, specs) are excluded from ingestion to prevent recursion.',
      bullets: [
        'P0 Local: workspace-specific, rapid iteration, not shareable',
        'P1 Indexed: canonical, versioned, governance-compliant',
        'Higher tiers (P2+): optional refinement / broader distribution',
        'A loader denylist keeps governance and spec seeds out of the index'
      ]
    },
    {
      id: 'promotion',
      title: 'Promotion Checklist',
      content: 'Before promoting a P0 instruction to the index ensure quality, clarity, and uniqueness.',
      bullets: [
        'Clarity: concise title + semantic summary',
        'Accuracy: verified against current repo state',
        'Value: non-duplicative & materially helpful (search first; patch an existing entry rather than add a near-duplicate)',
        'Maintainability: minimal volatile references',
        'Classification & priorityTier assigned',
        'Owner + review cadence set (lastReviewedAt/nextReviewDue)',
        'ChangeLog initialized if version > 1'
      ],
      nextActions: [
        'Search with index_search for an existing entry first',
        'Update it with index_dispatch {"action":"patch"} or add a new one with index_dispatch {"action":"add","entry":{...}}',
        `To promote a repository's .instructions folder in one call, use promote_from_repo (listed with ${TIER_FLAG.extended})`
      ]
    },
    {
      id: 'mutation-safety',
      title: 'Safe Mutation',
      content: 'Writes are enabled by default. INDEX_SERVER_MUTATION=0 makes the server read-only, and every write is refused with reason mutation_disabled. INDEX_SERVER_REFERENCE_MODE=1 refuses every tool that changes the catalog (reason reference_mode_read_only) while usage_track and feedback_submit still work. Do not retry a write refused for either reason; tell your user.'
    },
    {
      id: 'feedback',
      title: 'Feedback Reporting',
      content: 'Use feedback_submit to report tool failures, documentation gaps, defects, and feature requests. Minimum required fields are type, severity, title, and description.',
      bullets: [
        'feedback_submit required: type, severity, title, description',
        'type examples: issue, bug-report, feature-request, security, status-report',
        'severity values: low, medium, high, critical',
        'Use description for the report body; message is not a feedback_submit field'
      ],
      nextActions: [
        'Call feedback_submit with {type,severity,title,description}',
        `To review submitted entries, use feedback_manage {action:list} (listed with ${TIER_FLAG.extended})`
      ]
    },
    {
      id: 'recursion-safeguards',
      title: 'Recursion Safeguards',
      content: 'The loader skips governance and spec seeds, including the starter entries 000-bootstrapper and 001-lifecycle-bootstrap, so index_dispatch get returns notFound for them. health_check counts them under index.reasons as ignored:governance-denylist.'
    },
    {
      id: 'next-steps',
      title: 'Suggested Next Steps',
      content: 'Follow these steps to integrate effectively.',
      bullets: [
        '1. Call health_check',
        '2. Search for your task with index_search',
        '3. Read the relevant entries with index_dispatch {"action":"get"}',
        '4. Record what helped with usage_track',
        '5. Draft local P0 improvements in your repository',
        '6. Add or update entries with index_dispatch ("add" or "patch"), confirming the first write if asked',
        '7. Report problems with feedback_submit'
      ]
    }
  ];
}

registerHandler('help_overview', () => {
  const activeTier = resolveActiveTier();
  const listed = getToolRegistry().map(t => t.name).sort();
  const listedSet = new Set(listed);
  const unlistedByFlag: Record<string, string[]> = {};
  for (const tier of ['extended', 'admin'] as const) {
    const names = getToolRegistry({ tier }).map(t => t.name).filter(n => !listedSet.has(n)
      && !Object.values(unlistedByFlag).some(list => list.includes(n)));
    if (names.length) unlistedByFlag[TIER_FLAG[tier]] = names.sort();
  }
  const idx = getIndexState();
  return {
    generatedAt: new Date().toISOString(),
    version: HELP_VERSION,
    summary: 'Structured onboarding guidance for new agents: tools → search/read/apply → first write → lifecycle → promotion → safety.',
    sections: buildSections(listed),
    toolDiscovery: {
      activeTier,
      primary: listed.filter(n => !n.startsWith('diagnostics/')),
      diagnostics: listed.filter(n => n.startsWith('diagnostics/')),
      notListed: unlistedByFlag
    },
    lifecycleModel: {
      tiers: [
        { tier: 'P0', purpose: 'Local experimental / workspace-scoped, not indexed' },
        { tier: 'P1', purpose: 'Indexed baseline, governance compliant' },
        { tier: 'P2', purpose: 'Refined / broader consumption (optional)' }
      ],
      promotionChecklist: [
        'Ensure uniqueness (no near-duplicate id/body)',
        'Provide semantic summary & owner',
        'Assign priorityTier & classification',
        'Set review dates',
        'Search first; patch rather than duplicate'
      ]
    },
    index: { count: idx.list.length, hash: idx.hash }
  };
});
