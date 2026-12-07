---
"@klnap/payload-typeid": patch
---

Serialize primary guard installation with a PostgreSQL advisory lock, so concurrent startups on an empty schema no longer fail with duplicate-object errors. Split the package internals into separate TypeID, collection, and PostgreSQL modules; the public API is unchanged and the package now ships several compiled modules.
