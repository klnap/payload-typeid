import { parseTypeId } from "@klnap/payload-typeid";
import config from "@payload-config";
import Link from "next/link";
import { getPayload } from "payload";

export const dynamic = "force-dynamic";

const slugs = ["articles", "authors", "categories", "notes", "legacy-records"] as const;
type CollectionSlug = (typeof slugs)[number];
type RecordSummary = { id: string | number; label: string; typeId?: string | null };
type CollectionSummary = { collection: CollectionSlug; docs: RecordSummary[] };
const prefixes = { articles: "article", authors: "writer", categories: "category", notes: "note" };
const secondaryIdentity = (record: object): string | null => {
  if (!("type_id" in record)) return null;
  return typeof record.type_id === "string" ? record.type_id : null;
};

export default async function Home() {
  const payload = await getPayload({ config });
  const strategy = process.env.TYPEID_STRATEGY ?? "primary";
  const options = {
    limit: 20,
    depth: 0,
    pagination: false,
    overrideAccess: false,
  } as const;
  const identityFor = (id: string | number, secondaryTypeId?: string | null) => {
    if (strategy === "secondary") return secondaryTypeId;
    return typeof id === "string" ? id : undefined;
  };
  const listCollection = async (collection: CollectionSlug): Promise<CollectionSummary> => {
    switch (collection) {
      case "articles": {
        const { docs } = await payload.find({
          collection,
          ...options,
          select: {
            id: true,
            title: true,
            ...(strategy === "secondary" ? { type_id: true } : {}),
          },
        });
        return {
          collection,
          docs: docs.map((doc) => ({
            id: doc.id,
            label: doc.title,
            typeId: identityFor(doc.id, secondaryIdentity(doc)),
          })),
        };
      }
      case "authors": {
        const { docs } = await payload.find({
          collection,
          ...options,
          select: {
            id: true,
            name: true,
            ...(strategy === "secondary" ? { type_id: true } : {}),
          },
        });
        return {
          collection,
          docs: docs.map((doc) => ({
            id: doc.id,
            label: doc.name,
            typeId: identityFor(doc.id, secondaryIdentity(doc)),
          })),
        };
      }
      case "categories": {
        const { docs } = await payload.find({
          collection,
          ...options,
          select: {
            id: true,
            title: true,
            ...(strategy === "secondary" ? { type_id: true } : {}),
          },
        });
        return {
          collection,
          docs: docs.map((doc) => ({
            id: doc.id,
            label: doc.title,
            typeId: identityFor(doc.id, secondaryIdentity(doc)),
          })),
        };
      }
      case "notes": {
        const { docs } = await payload.find({
          collection,
          ...options,
          select: {
            id: true,
            title: true,
            ...(strategy === "secondary" ? { type_id: true } : {}),
          },
        });
        return {
          collection,
          docs: docs.map((doc) => ({
            id: doc.id,
            label: doc.title,
            typeId: identityFor(doc.id, secondaryIdentity(doc)),
          })),
        };
      }
      case "legacy-records": {
        const { docs } = await payload.find({
          collection,
          ...options,
          select: { id: true, label: true },
        });
        return { collection, docs: docs.map(({ id, label }) => ({ id, label })) };
      }
      default: {
        const exhaustive: never = collection;
        throw new TypeError(`Unsupported playground collection: ${exhaustive}`);
      }
    }
  };
  const lists = await Promise.all(slugs.map(listCollection));
  return (
    <main>
      <h1>Payload TypeID playground</h1>
      <p>
        {strategy === "secondary"
          ? "Secondary mode preserves native Payload IDs and displays the additional type_id identity."
          : "Primary mode uses TypeID as the native Payload ID and protects it with PostgreSQL guards."}
      </p>
      <nav>
        <Link href="/admin">Open Payload Admin</Link> · <Link href="/ids">ID utilities</Link>
      </nav>
      {lists.map(({ collection, docs }) => (
        <section key={collection}>
          <h2>
            {collection} (showing {docs.length})
          </h2>
          <ul>
            {docs.map((doc) => {
              const { id, label, typeId } = doc;
              const expectedPrefix =
                collection === "legacy-records" ? undefined : prefixes[collection];
              let typeIdDetails: { value: string; prefix: string; uuid: string } | null = null;
              if (typeof typeId === "string" && expectedPrefix) {
                try {
                  const parsed = parseTypeId(typeId, expectedPrefix);
                  typeIdDetails = { value: typeId, prefix: parsed.prefix, uuid: parsed.uuid };
                } catch {
                  // Keep rendering the document if stored data violates the TypeID contract.
                }
              }
              return (
                <li key={String(id)}>
                  <strong>{label}</strong> — native ID <code>{String(id)}</code>
                  {typeIdDetails && (
                    <span>
                      {" · "}TypeID <code>{typeIdDetails.value}</code>
                    </span>
                  )}
                  {typeIdDetails && (
                    <small>
                      {" "}
                      ({typeIdDetails.prefix}; UUID {typeIdDetails.uuid})
                    </small>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </main>
  );
}
