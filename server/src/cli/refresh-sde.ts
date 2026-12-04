import { dataDir, loadConfig } from "../config.js";
import { runCliSdeRefresh } from "../jobs/scheduler.js";
import { purgeMissionsAgentsEdge } from "../lib/cloudflare-purge.js";
import { runCliJob } from "./run-cli-job.js";

await runCliJob("refresh-sde", async (db) => {
  // Under refresh.lock (runCliJob) and the sde-refresh job's own lock, waiting up to 60 s for the
  // 12:03 run or its hourly catch-up to finish; see runCliSdeRefresh. Recorded in kv
  // sde_refresh_status like the scheduled job: a manual run that succeeds clears
  // sde_refresh_failed in /api/health and counts as today's check for the hourly catch-up.
  const result = await runCliSdeRefresh(db, { lockRoot: dataDir, waitMs: 60_000 });
  // Nothing changed: no new build, so no edge state to invalidate.
  if (!result.imported) return { ...result, cloudflare_purge: null };
  // A new build touched agent/system/type data behind /api/agents and /api/missions (24h backstop
  // TTL). Purge the /api/ prefix so a manual refresh goes live without a deploy; the subsequent
  // compute separately purges /lp/api/. Mirrors the import-sde CLI.
  const cloudflare_purge = await purgeMissionsAgentsEdge(db, loadConfig().appUrl);
  return { ...result, cloudflare_purge };
});
