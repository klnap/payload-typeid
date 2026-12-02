import { generateTypeId, fromUUID, isTypeId, parseTypeId, toUUID } from "@klnap/payload-typeid";
export const dynamic = "force-dynamic";
export default function IDs() {
  const id = generateTypeId("demo");
  const uuid = toUUID(id);
  return (
    <main>
      <h1>TypeID utilities</h1>
      <p>
        Generated on render: <code>{id}</code>
      </p>
      <dl>
        <dt>Valid</dt>
        <dd>{String(isTypeId(id))}</dd>
        <dt>Parsed prefix</dt>
        <dd>{parseTypeId(id)?.prefix}</dd>
        <dt>UUID</dt>
        <dd>
          <code>{uuid}</code>
        </dd>
        <dt>Round trip</dt>
        <dd>
          <code>{fromUUID("demo", uuid)}</code>
        </dd>
      </dl>
      <a href="/">Back to records</a>
    </main>
  );
}
