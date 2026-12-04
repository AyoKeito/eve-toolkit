import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db.js";
import { dataDir, loadConfig } from "../config.js";
import { recomputeAndPersist } from "../calc/ratio.js";
import { clearComputeDirtyIfUnchanged, readComputeDirty } from "../lib/compute-generation.js";
import { RefreshLockBusyError, RefreshLockLostError, tryAcquireRefreshLock, withRefreshLock } from "../lib/refresh-lock.js";
import { computeLockDir } from "../jobs/recompute.js";
import type { SchedulerRecompute } from "../jobs/scheduler.js";

export function tokenMatches(header: string | string[] | undefined, expected: string): boolean {
  if (typeof header !== "string") return false;
  const received = Buffer.from(header);
  const configured = Buffer.from(expected);
  return received.length === configured.length && timingSafeEqual(received, configured);
}

export interface RefreshRouteOptions {
  /** How to recompute: index.ts passes RecomputeRunner.run (a worker thread). Default in-process. */
  recompute?: SchedulerRecompute;
  /** Directory holding refresh.lock and the compute lock (computeLockDir); default dataDir. Tests pass a temp dir. */
  lockRoot?: string;
}

/**
 * POST /api/refresh recomputes the leaderboard now and answers once the result is published:
 * `{ status: "ok", rows }`. It holds data/refresh.lock (shared with the CLI data commands) and the
 * compute lock, and answers 409 refresh_busy at once when either is held, by a CLI job or by a
 * scheduled recompute. With the worker runner the request waits for the run (about 5 s) without
 * blocking other requests.
 */
export async function registerRefreshRoutes(app: FastifyInstance, db: Db, options: RefreshRouteOptions = {}): Promise<void> {
  const recompute: SchedulerRecompute = options.recompute ?? ((target, context) => recomputeAndPersist(target, { trigger: context.trigger }));
  const lockRoot = options.lockRoot ?? dataDir;
  app.post("/api/refresh", async (request, reply) => {
    const config = loadConfig({ requireAdminToken: true });
    if (!tokenMatches(request.headers["x-admin-token"], config.adminToken)) {
      reply.status(401);
      return { error: "unauthorized" };
    }
    try {
      const rows = await withRefreshLock({ job: "api:refresh", waitMs: 0, lockDir: path.join(lockRoot, "refresh.lock") }, async () => {
        const compute = await tryAcquireRefreshLock({ job: "api:refresh", lockDir: computeLockDir(lockRoot) });
        if (!compute.acquired) throw new RefreshLockBusyError("api:refresh", compute.owner);
        try {
          const observedDirty = readComputeDirty(db);
          const count = await recompute(db, { trigger: "api:refresh", lock: compute.lock });
          if (compute.lock.lost) throw new RefreshLockLostError("api:refresh");
          if (observedDirty) clearComputeDirtyIfUnchanged(db, observedDirty.seq);
          return count;
        } finally {
          compute.lock.release();
        }
      });
      return { status: "ok", rows };
    } catch (error) {
      if (error instanceof RefreshLockBusyError) {
        reply.status(409);
        return {
          error: "refresh_busy",
          lock_owner: error.owner
            ? {
                acquired_at: error.owner.acquired_at,
                hostname: error.owner.hostname,
                job: error.owner.job,
                pid: error.owner.pid
              }
            : null
        };
      }
      throw error;
    }
  });
}
