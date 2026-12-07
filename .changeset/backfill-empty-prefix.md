---
"@klnap/payload-typeid": patch
---

Reject an empty collection prefix in the Secondary backfill script before any database query or write. Previously a `prefix: ""` collection could be assigned prefixless identities and committed before final validation failed. The public TypeID utilities still support empty prefixes.
