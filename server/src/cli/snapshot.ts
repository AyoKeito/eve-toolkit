import { loadConfig } from "../config.js";
import { runSnapshot } from "../jobs/snapshot.js";
import { runCliJob } from "./run-cli-job.js";

const config = loadConfig();

await runCliJob("snapshot", (db) => runSnapshot(db, config.dbPath), { dbPath: config.dbPath });
