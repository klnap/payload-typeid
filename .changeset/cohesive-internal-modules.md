---
"@klnap/payload-typeid": patch
---

Serialize guard installation with a transaction-scoped PostgreSQL advisory lock, so concurrent startups on an empty schema no longer fail with duplicate-object errors. Installation now runs its catalog reads and DDL in one transaction on one connection, which also holds with transaction-mode connection poolers. Split the package internals into separate TypeID, collection, and PostgreSQL modules; the public API is unchanged and the package now ships several compiled modules.
