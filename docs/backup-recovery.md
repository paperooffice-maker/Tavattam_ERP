# Backup and recovery

Before production launch, define retention and RPO/RTO. The minimum operating procedure is:

1. Export D1 before every production migration and at the agreed schedule.
2. Retain R2 object versions or immutable copies aligned with database backups.
3. Store backup manifests containing D1 export ID, R2 snapshot/version markers, migration version and checksum.
4. Restore into an isolated recovery environment, never directly over production.
5. Reconcile projects, ledger account balances, ledger entries and R2 metadata/object checksums.
6. Record drill duration, discrepancies and corrective actions.

A backup is not considered valid until a restore drill passes.
