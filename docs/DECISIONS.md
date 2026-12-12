# Decisions

Keep original goal as the acceptance baseline. Prefer a generated, deterministic comic for the first path. Use explicit source eligibility and independent library checks before any availability event. Never infer that an offline volume is empty.

Use portable tools on SSD with loopback nondefault ports and random local secrets. [EDB](https://www.enterprisedb.com/download-postgresql-binaries) and [Redis Windows options](https://redis.io/docs/latest/operate/oss_and_stack/install/install-redis/install-redis-on-windows/). Avoid system services and reboot. Initial local review suggested consumer crash and post-write corruption tests. PostgreSQL does not expose partial uncommitted writes, contrary to its race suggestion.

Use [pg_trgm](https://www.postgresql.org/docs/current/pgtrgm.html) to shortlist aliases and deterministic distance to reject unrelated matches. Asset rows are the outbox. A worker must recheck PostgreSQL even for a duplicate queue job. Use [BullMQ schedulers](https://docs.bullmq.io/guide/job-schedulers/) plus reconciliation. Fresh service setup uses scripts/services.ps1 then scripts/infra.ps1 in PowerShell 7.

Use actor-scoped message IDs and a locked conversation row. Confirmation always required. PostgreSQL tracks globally unique units and separate requested, downloaded and watched sets. Seeded non-fixture titles always wait for a source. Treat the season-zero edge from local review as out of scope for default sampling.
