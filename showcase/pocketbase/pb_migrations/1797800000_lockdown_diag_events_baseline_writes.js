/// <reference path="../pb_data/types.d.ts" />
// Restrict diag_events/baseline writes to authenticated writers.
//
// diag_events was created with createRule/updateRule = "" and baseline with
// createRule = "", so any unauthenticated client could add or edit rows.
// Setting these rules to null makes the operations superuser-only.
//
// No legitimate writer is affected:
//   - diag_events is written only by the harness (storage/diag-sink.ts) via
//     its pb-client, which authenticates as a superuser
//     (POCKETBASE_SUPERUSER_EMAIL/PASSWORD). Superusers bypass collection
//     rules. The harness already needs that login for the locked status,
//     probe_runs, workers and probe_jobs writes.
//   - baseline is edited from the dashboard behind PbAuthPrompt, which signs
//     in as a superuser first (see 1779989200_lockdown_baseline_updateRule).
//
// Public list/view on both collections stay unchanged.
migrate(
  (db) => {
    const dao = new Dao(db);
    const diag = dao.findCollectionByNameOrId("diag_events");
    diag.createRule = null;
    diag.updateRule = null;
    dao.saveCollection(diag);
    const baseline = dao.findCollectionByNameOrId("baseline");
    baseline.createRule = null;
    dao.saveCollection(baseline);
  },
  (db) => {
    const dao = new Dao(db);
    const diag = dao.findCollectionByNameOrId("diag_events");
    diag.createRule = "";
    diag.updateRule = "";
    dao.saveCollection(diag);
    const baseline = dao.findCollectionByNameOrId("baseline");
    baseline.createRule = "";
    dao.saveCollection(baseline);
  },
);
