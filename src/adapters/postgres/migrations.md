# Fresh database baseline

`001_baseline.sql` creates the entire supported schema and its fixed admission limits. The runtime
applies it to an empty database and pairs it with a new protocol directory. Existing SQL or protocol
state is outside this direct signed-edge refactor; there is no migration or compatibility path from
the prior deployment.

While the project is unreleased, a change to the schema may edit the baseline itself. An edited
baseline has a new checksum, so a database that recorded the old one fails closed at startup
(`Migration checksum mismatch`): it is replaced, never migrated.

Other later schema changes follow it as numbered migrations, listed in order in `MIGRATIONS`
(`src/adapters/postgres/migrations.ts`); `migrateAll()` applies them at startup and in test
fixtures.

`PostgresStore.migrate(name, source)` atomically records a SHA-256 receipt with its SQL changes
under an advisory lock. Concurrent startup serializes, identical bytes skip repeat execution, and
changed bytes under the same migration name fail closed. Replacing a database is a separate,
reviewed operation.
