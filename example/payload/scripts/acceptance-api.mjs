import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { generateTypeId, isTypeId } from "@klnap/payload-typeid";

const baseURL = new URL(process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:4300");
assert.equal(baseURL.protocol, "http:", "Acceptance requests must use local HTTP");
assert.ok(
  new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(baseURL.hostname),
  "Refusing to mutate a non-loopback acceptance host",
);
const strategy = process.env.TYPEID_STRATEGY;
const email = process.env.PLAYGROUND_ADMIN_EMAIL;
const password = process.env.PLAYGROUND_ADMIN_PASSWORD;
const stateFile = process.env.ACCEPTANCE_STATE_FILE;
assert.ok(
  strategy === "primary" || strategy === "secondary",
  "Set TYPEID_STRATEGY to primary or secondary",
);
assert.ok(
  email && password,
  "Set synthetic PLAYGROUND_ADMIN_EMAIL and PLAYGROUND_ADMIN_PASSWORD values",
);

const apiURL = (path) => new URL(`/api${path}`, baseURL);
const request = async (path, { method = "GET", body, token } = {}) => {
  const response = await fetch(apiURL(path), {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `JWT ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { response, json, text };
};
const expectStatus = (result, expected, label) => {
  assert.equal(result.response.status, expected, `${label}: ${result.text.slice(0, 500)}`);
  assert.doesNotMatch(
    result.text,
    /\bstack\b|node_modules\//i,
    `${label}: response leaked internals`,
  );
};
const documentFrom = (result) => result.json?.doc ?? result.json;
const assertNoGraphQLErrors = (result, label) => {
  assert.equal(result.response.status, 200, `${label}: ${result.text.slice(0, 500)}`);
  assert.deepEqual(
    result.json?.errors,
    undefined,
    `${label}: ${JSON.stringify(result.json?.errors)}`,
  );
};
const graphql = (query, token) =>
  request("/graphql", {
    method: "POST",
    body: { query },
    token,
  });
const graphqlID = (value) => (typeof value === "number" ? String(value) : JSON.stringify(value));
const filterURL = (field, value) => {
  const query = new URLSearchParams({
    [`where[${field}][equals]`]: String(value),
    limit: "1",
    depth: "1",
  });
  return `/articles?${query}`;
};

const login = await request("/users/login", {
  method: "POST",
  body: { email, password },
});
expectStatus(login, 200, "admin login");
assert.equal(typeof login.json?.token, "string", "Payload login should return a token");
const token = login.json.token;
const suffix = randomUUID();
const created = [];
let author;
let category;
let adminArticleID;
let preserveAdminTarget = false;

try {
  const authorResult = await request("/authors", {
    method: "POST",
    token,
    body: { name: `Acceptance author ${suffix}`, bio: "Synthetic acceptance fixture." },
  });
  expectStatus(authorResult, 201, "create author");
  author = authorResult.json.doc;
  const categoryResult = await request("/categories", {
    method: "POST",
    token,
    body: { title: `Acceptance category ${suffix}`, description: "Synthetic acceptance fixture." },
  });
  expectStatus(categoryResult, 201, "create category");
  category = categoryResult.json.doc;
  assert.ok(
    author?.id !== undefined && category?.id !== undefined,
    "relationship fixtures need native IDs",
  );

  const articleData = (label) => ({
    title: `Acceptance ${label} ${suffix}`,
    slug: `acceptance-${label}-${suffix}`,
    summary: "Synthetic acceptance fixture.",
    author: author.id,
    category: category.id,
    _status: "published",
  });
  const anonymousCreate = await request("/articles", {
    method: "POST",
    body: articleData("anonymous"),
  });
  expectStatus(anonymousCreate, 403, "anonymous article create must follow Payload access policy");

  const identityField = strategy === "primary" ? "id" : "type_id";
  const supplied = {
    ...articleData("caller-identity"),
    [identityField]: generateTypeId("article"),
  };
  const callerIdentity = await request("/articles", { method: "POST", token, body: supplied });
  expectStatus(callerIdentity, 400, "caller-supplied managed identity on create");

  const create = await request("/articles?depth=0", {
    method: "POST",
    token,
    body: articleData("rest"),
  });
  expectStatus(create, 201, "REST create");
  const article = create.json.doc;
  adminArticleID = article.id;
  created.push(article.id);
  const identity = strategy === "primary" ? article.id : article.type_id;
  assert.equal(isTypeId(identity, "article"), true, "generated identity must use article prefix");
  if (strategy === "secondary")
    assert.equal(typeof article.id, "number", "secondary keeps serial native IDs");

  const unchanged = await request(`/articles/${encodeURIComponent(article.id)}`, {
    method: "PATCH",
    token,
    body: { [identityField]: identity, summary: "Unchanged identity accepted." },
  });
  expectStatus(unchanged, 200, "unchanged identity resubmission");

  const changedValues = [generateTypeId("article"), null, ""];
  for (const value of changedValues) {
    const mutation = await request(`/articles/${encodeURIComponent(article.id)}`, {
      method: "PATCH",
      token,
      body: { [identityField]: value },
    });
    expectStatus(mutation, 400, `reject ${identityField} mutation (${String(value)})`);
    const after = await request(`/articles/${encodeURIComponent(article.id)}?depth=1`, { token });
    expectStatus(after, 200, "read after rejected identity mutation");
    const persisted = documentFrom(after);
    assert.equal(strategy === "primary" ? persisted.id : persisted.type_id, identity);
    assert.equal(persisted.author?.id, author.id, "relationship remains intact");
    assert.equal(persisted.category?.id, category.id, "relationship remains intact");
  }

  const bulkUpdate = await request(
    `/articles?${new URLSearchParams({ "where[id][equals]": String(article.id) })}`,
    { method: "PATCH", token, body: { summary: "Bulk update preserves identity." } },
  );
  expectStatus(bulkUpdate, 200, "bulk metadata update");
  const bulkMutation = await request(
    `/articles?${new URLSearchParams({ "where[id][equals]": String(article.id) })}`,
    { method: "PATCH", token, body: { [identityField]: generateTypeId("article") } },
  );
  expectStatus(bulkMutation, 400, "bulk identity mutation");

  const nativeLookup = await request(`/articles/${encodeURIComponent(article.id)}?depth=1`, {
    token,
  });
  expectStatus(nativeLookup, 200, "native document lookup");
  const nativeDocument = documentFrom(nativeLookup);
  assert.equal(nativeDocument.id, article.id);
  assert.equal(nativeDocument.author?.id, author.id);
  assert.equal(nativeDocument.category?.id, category.id);
  assert.equal(nativeDocument[identityField], identity);
  if (strategy === "secondary") {
    const typeIdLookup = await request(filterURL("type_id", identity), { token });
    expectStatus(typeIdLookup, 200, "secondary TypeID lookup");
    assert.equal(typeIdLookup.json.docs?.[0]?.id, article.id);
  }

  const graphqlField = strategy === "primary" ? "id" : "type_id";
  const graphqlLookup = await graphql(
    `query { Articles(where: { ${graphqlField}: { equals: ${JSON.stringify(identity)} } }, limit: 1) { docs { id title${strategy === "secondary" ? " type_id" : ""} } } }`,
    token,
  );
  assertNoGraphQLErrors(graphqlLookup, "GraphQL identity lookup");
  assert.equal(graphqlLookup.json.data.Articles.docs[0].id, article.id);
  if (strategy === "secondary")
    assert.equal(graphqlLookup.json.data.Articles.docs[0].type_id, identity);

  const graphqlMutation = await graphql(
    `mutation { updateArticle(id: ${JSON.stringify(String(article.id))}, data: { ${identityField}: ${JSON.stringify(generateTypeId("article"))} }) { id } }`,
    token,
  );
  assert.ok(graphqlMutation.json?.errors?.length, "GraphQL must reject managed identity mutation");
  const afterGraphQLMutation = await request(`/articles/${encodeURIComponent(article.id)}`, {
    token,
  });
  assert.equal(documentFrom(afterGraphQLMutation)[identityField], identity);

  const graphqlCreate = await graphql(
    `mutation { createArticle(data: { title: "Acceptance GraphQL ${suffix}", slug: "acceptance-graphql-${suffix}", author: ${graphqlID(author.id)}, category: ${graphqlID(category.id)} }) { id title${strategy === "secondary" ? " type_id" : ""} } }`,
    token,
  );
  assertNoGraphQLErrors(graphqlCreate, "GraphQL create");
  const graphqlArticle = graphqlCreate.json.data.createArticle;
  created.push(graphqlArticle.id);
  const graphqlIdentity = strategy === "primary" ? graphqlArticle.id : graphqlArticle.type_id;
  assert.equal(
    isTypeId(graphqlIdentity, "article"),
    true,
    "GraphQL creation should generate identity",
  );

  const anonymousGraphQL = await graphql(
    `mutation { createArticle(data: { title: "Denied", slug: "denied-${suffix}", author: ${JSON.stringify(String(author.id))}, category: ${JSON.stringify(String(category.id))} }) { id } }`,
  );
  assert.ok(anonymousGraphQL.json?.errors?.length, "GraphQL must enforce Payload create access");

  const duplicateResult = await request(
    `/articles/${encodeURIComponent(article.id)}/duplicate?depth=0`,
    { method: "POST", token, body: {} },
  );
  expectStatus(duplicateResult, 200, "duplicate document");
  const duplicate = duplicateResult.json.doc;
  created.push(duplicate.id);
  assert.notEqual(strategy === "primary" ? duplicate.id : duplicate.type_id, identity);
  assert.equal(String(duplicate.author), String(author.id));
  assert.equal(String(duplicate.category), String(category.id));

  const draftResult = await request("/articles?draft=true", {
    method: "POST",
    token,
    body: articleData("draft"),
  });
  expectStatus(draftResult, 201, "create draft");
  const draft = draftResult.json.doc;
  created.push(draft.id);
  const draftIdentity = strategy === "primary" ? draft.id : draft.type_id;
  assert.equal(isTypeId(draftIdentity, "article"), true, "draft needs stable identity");
  const anonymousDraftLookup = await request(filterURL("id", draft.id));
  expectStatus(anonymousDraftLookup, 200, "anonymous draft lookup");
  assert.equal(anonymousDraftLookup.json.docs?.length, 0, "anonymous readers cannot see drafts");
  const publish = await request(`/articles/${encodeURIComponent(draft.id)}`, {
    method: "PATCH",
    token,
    body: { _status: "published" },
  });
  expectStatus(publish, 200, "publish draft");
  const published = await request(`/articles/${encodeURIComponent(draft.id)}`, { token });
  const publishedDocument = documentFrom(published);
  assert.equal(
    strategy === "primary" ? publishedDocument.id : publishedDocument.type_id,
    draftIdentity,
  );

  const versionsQuery = new URLSearchParams({
    "where[parent][equals]": String(article.id),
    limit: "20",
    depth: "0",
  });
  const versions = await request(`/articles/versions?${versionsQuery}`, { token });
  expectStatus(versions, 200, "find article versions");
  const originalVersion = versions.json.docs?.find(
    (version) => version.version?.title === article.title,
  );
  assert.ok(originalVersion, "the original article version should be available for restoration");
  const restore = await request(`/articles/versions/${encodeURIComponent(originalVersion.id)}`, {
    method: "POST",
    token,
    body: {},
  });
  expectStatus(restore, 200, "restore article version");
  const restored = await request(`/articles/${encodeURIComponent(article.id)}`, { token });
  expectStatus(restored, 200, "read after version restoration");
  const restoredDocument = documentFrom(restored);
  assert.equal(restoredDocument.title, article.title);
  assert.equal(restoredDocument[identityField], identity, "restoration must preserve identity");

  const state = { strategy, documentId: article.id, identity, identityField };
  if (stateFile) await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  else console.log(`Admin acceptance target: ${JSON.stringify(state)}`);
  preserveAdminTarget = Boolean(stateFile);
  console.log(`REST/GraphQL acceptance passed for ${strategy}.`);
} finally {
  for (const id of created) {
    if (preserveAdminTarget && String(id) === String(adminArticleID)) continue;
    await request(`/articles/${encodeURIComponent(id)}`, { method: "DELETE", token }).catch(
      () => {},
    );
  }
  if (!preserveAdminTarget && category?.id !== undefined)
    await request(`/categories/${encodeURIComponent(category.id)}`, {
      method: "DELETE",
      token,
    }).catch(() => {});
  if (!preserveAdminTarget && author?.id !== undefined)
    await request(`/authors/${encodeURIComponent(author.id)}`, { method: "DELETE", token }).catch(
      () => {},
    );
}
