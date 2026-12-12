# Decisions

Keep original goal as the acceptance baseline. Prefer a generated, deterministic comic for the first path. Use explicit source eligibility and independent library checks before any availability event. Never infer that an offline volume is empty.

Use portable tools on SSD with loopback nondefault ports and random local secrets. [EDB](https://www.enterprisedb.com/download-postgresql-binaries) and [Redis Windows options](https://redis.io/docs/latest/operate/oss_and_stack/install/install-redis/install-redis-on-windows/). Avoid system services and reboot. Initial local review suggested consumer crash and post-write corruption tests. PostgreSQL does not expose partial uncommitted writes, contrary to its race suggestion.
