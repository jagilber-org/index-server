import { registerHandler } from '../server/registry';
import { PromptReviewService, summarizeIssues } from './promptReviewService';

// Built on first use, not at import: a missing criteria file is the normal
// state of an npm install and must not cost every server start a log line.
let promptService: PromptReviewService | undefined;
function service(): PromptReviewService {
  if (!promptService) promptService = new PromptReviewService();
  return promptService;
}

const NOT_REVIEWED_MESSAGE = 'The prompt was NOT reviewed: no review criteria are installed (no PROMPT-CRITERIA.json was found), so this tool has no rules to apply. The empty issue list does not mean the prompt is safe; review it by other means.';

registerHandler('prompt_review', (p: { prompt: string }) => {
  const raw = p.prompt || '';
  const MAX = 10_000;
  if (raw.length > MAX) return { truncated: true, message: 'prompt too large', max: MAX };
  const sanitized = raw.replace(/\0/g, '');
  const svc = service();
  if (svc.ruleCount === 0) {
    // issues/summary stay for shape compatibility; reviewed:false and error say they mean nothing.
    return { reviewed: false, error: 'no_review_criteria', message: NOT_REVIEWED_MESSAGE, issues: [], summary: summarizeIssues([]), length: sanitized.length };
  }
  const issues = svc.review(sanitized);
  const summary = summarizeIssues(issues);
  return { reviewed: true, issues, summary, length: sanitized.length };
});

export {};
