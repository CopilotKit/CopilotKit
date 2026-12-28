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
//
// Why raw SQL and not dao.saveCollection(): in PocketBase 0.22 every save of
// an existing collection drops and rebuilds all indexes of its record table,
// even when only a rule changed. diag_events has millions of rows, and the
// server does not listen until migrations finish. Rules live only in
// _collections (SQL NULL = superuser-only), so update just those columns.
migrate(
  (db) => {
    const update = (sql, name) => {
      const result = db.newQuery(sql).bind({ name }).execute();
      if (result.rowsAffected() !== 1) {
        throw new Error(`collection ${name} not found`);
      }
    };
    update(
      "UPDATE _collections SET createRule = NULL, updateRule = NULL WHERE name = {:name}",
      "diag_events",
    );
    update(
      "UPDATE _collections SET createRule = NULL WHERE name = {:name}",
      "baseline",
    );
  },
  (db) => {
    const update = (sql, name) => {
      const result = db.newQuery(sql).bind({ name }).execute();
      if (result.rowsAffected() !== 1) {
        throw new Error(`collection ${name} not found`);
      }
    };
    update(
      "UPDATE _collections SET createRule = '', updateRule = '' WHERE name = {:name}",
      "diag_events",
    );
    update(
      "UPDATE _collections SET createRule = '' WHERE name = {:name}",
      "baseline",
    );
  },
);
