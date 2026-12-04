import { waitForPendingCloudflarePurge } from "../calc/ratio.js";
import { dataDir } from "../config.js";
import { runCliRecompute } from "../jobs/recompute.js";
import { runCliJob } from "./run-cli-job.js";

// In this process, under refresh.lock (runCliJob) and the compute lock, waiting up to 60 s for a
// scheduled recompute to finish; see runCliRecompute.
await runCliJob("compute", (db) => runCliRecompute(db, { lockRoot: dataDir, waitMs: 60_000 }), {
  postLock: waitForPendingCloudflarePurge
});
