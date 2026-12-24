/**
 * Express middleware that calls ensureLoaded() once per request and attaches
 * the IndexState to res.locals.indexState. This eliminates redundant filesystem
 * I/O from repeated ensureLoaded() calls within a single request cycle.
 *
 * Route handlers that only need a read-consistent snapshot should use
 * res.locals.indexState instead of calling ensureLoaded() directly.
 * Mutation handlers that call invalidate() must still call ensureLoaded()
 * explicitly after invalidation to pick up their own changes.
 *
 * It is also the dashboard's catalog preparation gate (#867, catalogGate.ts):
 * mounted once on the `/api` router, before every route module, so no route
 * can miss it.
 *
 * See internal tracker #45.
 */

import { Request, Response, NextFunction } from 'express';
import { ensureLoadedAsync, IndexState } from '../../../services/indexContext.js';
import { CatalogPreparingError, catalogReadiness, isCatalogReady, waitForCatalogReady } from '../../../services/storage/catalogPreparation.js';
import { catalogFreeApiRoute } from './catalogGate.js';

/**
 * Augment Express res.locals with the pre-loaded index state.
 */
export interface IndexLocals {
  indexState: IndexState;
}

/**
 * Middleware that eagerly loads the instruction index once per request.
 * Attach to any router whose handlers need index state.
 */
export async function ensureLoadedMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // #867 round 4 (review R3-1): while the catalog is prepared, wait a moment; then only the
    // routes that never touch the catalog or its database run (catalogGate.ts). Every other
    // route, including those that open the database themselves (backup, restore, reset, groom,
    // the SQL console, admin maintenance), gets 503 "still preparing" (ApiRoutes.ts error handler).
    if (!isCatalogReady() && !(await waitForCatalogReady())) {
      if (catalogFreeApiRoute(req.method, req.path)) { next(); return; }
      next(new CatalogPreparingError(catalogReadiness()));
      return;
    }
    res.locals.indexState = await ensureLoadedAsync();
    next();
  } catch (error) {
    next(error);
  }
}
