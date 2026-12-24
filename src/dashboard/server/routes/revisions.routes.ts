/**
 * Revisions Routes (#842) — the catalog-wide read behind the dashboard Revisions tab.
 * Route: GET /revisions/catalog?recent=N
 *
 * Every index_dispatch revision action (listRevisions, revisionStatus with an
 * id, ...) answers for one id, so "which ids have history, and what changed
 * recently" had no answer. This route is that one read; everything else the
 * tab shows or does goes through the existing actions on POST /tools/index_dispatch.
 *
 * Read-only: metadata, never a snapshot. Admin-gated like the tools bridge
 * the per-entry history reads through.
 */

import { Router, Request, Response } from 'express';
import { revisionCatalog } from '../../../services/handlers/instructions.revisions.js';
import { dashboardAdminAuth } from './adminAuth.js';

export function createRevisionsRoutes(): Router {
  const router = Router();

  router.get('/revisions/catalog', dashboardAdminAuth, (req: Request, res: Response) => { // lgtm[js/missing-rate-limiting] — parent router applies rate-limit
    const raw = req.query.recent;
    let recent: number | undefined;
    if (raw !== undefined) {
      const n = typeof raw === 'string' && /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 1) {
        res.status(400).json({ error: 'invalid_params', reason: 'recent must be an integer >= 1 (at most 200 are returned)' });
        return;
      }
      recent = n;
    }
    const result = revisionCatalog({ recent });
    if (result.error === 'catalog_store_unavailable') { res.status(503).json(result); return; }
    if (result.error) { res.status(500).json(result); return; }
    res.json(result);
  });

  return router;
}
