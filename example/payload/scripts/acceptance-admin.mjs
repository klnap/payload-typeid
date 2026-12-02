import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isTypeId } from "@klnap/payload-typeid";
import { chromium } from "playwright";

const baseURL = new URL(process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:4300");
assert.equal(baseURL.protocol, "http:", "Acceptance browser must use local HTTP");
assert.ok(
  new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(baseURL.hostname),
  "Refusing to open a non-loopback acceptance host",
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
assert.ok(stateFile, "Set ACCEPTANCE_STATE_FILE to the API acceptance result");

const { documentId, identity } = JSON.parse(await readFile(stateFile, "utf8"));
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
const checkResponse = (result, expected, label) => {
  assert.equal(result.response.status, expected, `${label}: ${result.text.slice(0, 400)}`);
  assert.doesNotMatch(result.text, /\bstack\b|node_modules\//i, `${label}: internal error leaked`);
};
const documentFrom = (result) => result.json?.doc ?? result.json;
const identityOf = (doc) => (strategy === "primary" ? doc.id : doc.type_id);
const readArticle = async (id, token, { draft = false, depth = 1 } = {}) => {
  const query = new URLSearchParams({ depth: String(depth), ...(draft ? { draft: "true" } : {}) });
  const result = await request(`/articles/${encodeURIComponent(String(id))}?${query}`, { token });
  checkResponse(result, 200, "read article from Admin acceptance");
  return documentFrom(result);
};
const pathForID = (id) =>
  new URL(`/admin/collections/articles/${encodeURIComponent(String(id))}`, baseURL).href;
const waitForMutation = async (page, selector, { method, path }) => {
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === method && new URL(response.url()).pathname === `/api${path}`;
  });
  await page.locator(selector).click();
  const response = await responsePromise;
  assert.ok(response.ok(), `${method} ${path} failed with ${response.status()}`);
  return response;
};
const chooseRelationship = async (page, field, label) => {
  const input = page.locator(`#field-${field}`).getByRole("combobox");
  await input.click();
  await input.fill(label);
  const option = page.getByRole("option", { name: label, exact: true });
  await option.waitFor({ state: "visible" });
  await option.click();
};
const assertIdentity = (doc, expected, label) => {
  const actual = identityOf(doc);
  assert.equal(isTypeId(actual, "article"), true, `${label}: article TypeID is valid`);
  assert.equal(actual, expected, `${label}: TypeID is stable`);
  if (strategy === "secondary")
    assert.equal(typeof doc.id, "number", `${label}: native serial ID remains`);
};

const login = await request("/users/login", {
  method: "POST",
  body: { email, password },
});
checkResponse(login, 200, "Admin acceptance login");
assert.equal(typeof login.json?.token, "string", "Payload login should return a token");
const token = login.json.token;
const suffix = randomUUID();
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.route("https://www.gravatar.com/**", (route) =>
  route.fulfill({
    status: 200,
    contentType: "image/gif",
    body: Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64"),
  }),
);
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("requestfailed", (request) => {
  const canceledNavigationRequest = request.failure()?.errorText === "net::ERR_ABORTED";
  if (!canceledNavigationRequest) {
    failedRequests.push(
      `${request.method()} ${request.url()} (${request.failure()?.errorText ?? "unknown"})`,
    );
  }
});
page.on("response", (response) => {
  if (response.status() >= 500) failedRequests.push(`${response.status()} ${response.url()}`);
});

const createdIDs = [];
let syntheticAuthorID;
let target;
let categoryID;
let createdArticleID;

try {
  await page.goto(new URL("/admin/login", baseURL).href, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(/\/admin(?:\/)?$/);

  const initial = await readArticle(documentId, token);
  target = initial;
  categoryID = typeof initial.category === "object" ? initial.category.id : initial.category;
  assertIdentity(initial, identity, "API-created Admin target");
  const authorResult = await request("/authors", {
    method: "POST",
    token,
    body: { name: `Admin relationship ${suffix}`, bio: "Synthetic browser acceptance record." },
  });
  checkResponse(authorResult, 201, "create Admin relationship option");
  syntheticAuthorID = authorResult.json.doc.id;

  await page.goto(pathForID(documentId), { waitUntil: "domcontentloaded" });
  const title = page.locator('input[name="title"]');
  await title.waitFor({ state: "visible" });
  assert.equal(await title.inputValue(), initial.title, "existing document reopens in Admin");
  await page.getByLabel("Author").waitFor({ state: "visible" });
  await page.getByLabel("Category").waitFor({ state: "visible" });
  const typeIdInput = page.locator('[name="type_id"]');
  if (strategy === "secondary") {
    await typeIdInput.waitFor({ state: "visible" });
    assert.equal(await typeIdInput.inputValue(), identity);
    assert.ok(
      (await typeIdInput.isDisabled()) || (await typeIdInput.getAttribute("readonly")) !== null,
      "Secondary type_id must be read-only on an existing document",
    );
  } else {
    assert.equal(await typeIdInput.count(), 0, "Primary does not add a type_id field");
    assert.match(
      new URL(page.url()).pathname,
      new RegExp(`/${encodeURIComponent(String(identity))}$`),
    );
  }

  const editedTitle = `Admin edited ${suffix}`;
  await title.fill(editedTitle);
  await chooseRelationship(page, "author", `Admin relationship ${suffix}`);
  await waitForMutation(page, "#action-save", {
    method: "PATCH",
    path: `/articles/${encodeURIComponent(String(documentId))}`,
  });
  const edited = await readArticle(documentId, token);
  assert.equal(edited.title, editedTitle, "Admin edit is persisted");
  assertIdentity(edited, identity, "Admin edit");
  assert.equal(
    String(edited.id),
    String(initial.id),
    "Admin edit preserves the native document ID",
  );
  assert.equal(
    String(typeof edited.author === "object" ? edited.author.id : edited.author),
    String(syntheticAuthorID),
  );
  assert.equal(
    String(typeof edited.category === "object" ? edited.category.id : edited.category),
    String(categoryID),
  );

  await page.goto(pathForID(documentId), { waitUntil: "domcontentloaded" });
  await page.locator('input[name="title"]').waitFor({ state: "visible" });
  assert.equal(
    await page.locator('input[name="title"]').inputValue(),
    editedTitle,
    "saved document reopens",
  );
  const duplicatePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith(
        `/articles/${encodeURIComponent(String(documentId))}/duplicate`,
      ),
  );
  await page.locator(".doc-controls__popup").getByRole("button").click();
  await page.locator("#action-duplicate").waitFor({ state: "visible" });
  await page.locator("#action-duplicate").click();
  const duplicateResponse = await duplicatePromise;
  assert.ok(duplicateResponse.ok(), `Admin duplicate failed with ${duplicateResponse.status()}`);
  const duplicateBody = await duplicateResponse.json();
  const duplicate = duplicateBody.doc ?? duplicateBody;
  assert.ok(duplicate.id !== undefined, "Admin duplicate response contains a document");
  createdIDs.push(duplicate.id);
  const duplicated = await readArticle(duplicate.id, token);
  assert.notEqual(identityOf(duplicated), identity, "duplicate receives a fresh identity");
  assert.notEqual(
    String(duplicated.id),
    String(initial.id),
    "duplicate receives a fresh native ID",
  );
  assert.equal(isTypeId(identityOf(duplicated), "article"), true, "duplicate identity is valid");
  assert.equal(
    String(typeof duplicated.author === "object" ? duplicated.author.id : duplicated.author),
    String(syntheticAuthorID),
  );
  assert.equal(
    String(typeof duplicated.category === "object" ? duplicated.category.id : duplicated.category),
    String(categoryID),
  );

  await page.goto(new URL("/admin/collections/articles/create", baseURL).href, {
    waitUntil: "domcontentloaded",
  });
  const createTitle = page.locator('input[name="title"]');
  await createTitle.waitFor({ state: "visible" });
  if (strategy === "secondary") {
    assert.equal(
      await page.locator('[name="type_id"]').count(),
      0,
      "Secondary identity is hidden on create",
    );
  }
  const draftTitle = `Admin draft ${suffix}`;
  await createTitle.fill(draftTitle);
  await page.locator('input[name="slug"]').fill(`admin-draft-${suffix}`);
  await page.locator('textarea[name="summary"]').fill("Created through the Payload Admin browser.");
  await chooseRelationship(page, "author", `Admin relationship ${suffix}`);
  const authorName = authorResult.json.doc.name;
  assert.equal(authorName, `Admin relationship ${suffix}`);
  const categoriesResult = await request(`/categories/${encodeURIComponent(String(categoryID))}`, {
    token,
  });
  checkResponse(categoriesResult, 200, "read relationship category");
  await chooseRelationship(page, "category", documentFrom(categoriesResult).title);
  await waitForMutation(page, "#action-save-draft", {
    method: "POST",
    path: "/articles",
  });
  await page.waitForURL(
    (url) =>
      !url.pathname.endsWith("/create") &&
      /\/admin\/collections\/articles\/[^/]+$/.test(url.pathname),
  );
  createdArticleID = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1));
  createdIDs.push(createdArticleID);
  let draft = await readArticle(createdArticleID, token, { draft: true });
  const draftIdentity = identityOf(draft);
  assert.equal(isTypeId(draftIdentity, "article"), true, "Admin draft receives a valid identity");
  if (strategy === "secondary") {
    const draftTypeID = page.locator('[name="type_id"]');
    await draftTypeID.waitFor({ state: "visible" });
    assert.equal(await draftTypeID.inputValue(), draftIdentity);
    assert.ok(
      (await draftTypeID.isDisabled()) || (await draftTypeID.getAttribute("readonly")) !== null,
    );
  }
  assert.equal(draft.title, draftTitle, "Admin draft is persisted");
  assert.equal(
    String(draft.id),
    String(createdArticleID),
    "Admin draft retains its native document ID",
  );
  assert.equal(
    String(typeof draft.author === "object" ? draft.author.id : draft.author),
    String(syntheticAuthorID),
  );
  assert.equal(
    String(typeof draft.category === "object" ? draft.category.id : draft.category),
    String(categoryID),
  );

  const updatedDraftTitle = `Admin draft updated ${suffix}`;
  await page.locator('input[name="title"]').fill(updatedDraftTitle);
  await waitForMutation(page, "#action-save-draft", {
    method: "PATCH",
    path: `/articles/${encodeURIComponent(String(createdArticleID))}`,
  });
  draft = await readArticle(createdArticleID, token, { draft: true });
  assert.equal(draft.title, updatedDraftTitle, "Admin draft update is persisted");
  assert.equal(identityOf(draft), draftIdentity, "draft update keeps identity stable");
  assert.equal(String(draft.id), String(createdArticleID), "draft update keeps native ID stable");

  const versionsQuery = new URLSearchParams({
    "where[parent][equals]": String(createdArticleID),
    limit: "50",
    depth: "0",
  });
  const versionsResult = await request(`/articles/versions?${versionsQuery}`, { token });
  checkResponse(versionsResult, 200, "find Admin-created document versions");
  const originalVersion = versionsResult.json.docs?.find(
    (version) => version.version?.title === draftTitle,
  );
  assert.ok(originalVersion, "Admin draft version is available for restoration");

  await waitForMutation(page, "#action-save", {
    method: "PATCH",
    path: `/articles/${encodeURIComponent(String(createdArticleID))}`,
  });
  const published = await readArticle(createdArticleID, token);
  assert.equal(published._status, "published", "Admin publish action publishes the draft");
  assertIdentity(published, draftIdentity, "Admin publication");

  await page.goto(
    new URL(
      `/admin/collections/articles/${encodeURIComponent(String(createdArticleID))}/versions/${encodeURIComponent(String(originalVersion.id))}`,
      baseURL,
    ).href,
    { waitUntil: "domcontentloaded" },
  );
  const restorePath = `/articles/versions/${encodeURIComponent(String(originalVersion.id))}`;
  const restoreResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api${restorePath}`,
  );
  await page.getByRole("button", { name: /restore/i }).click();
  const restoreDialog = page.getByRole("dialog");
  await restoreDialog.waitFor({ state: "visible" });
  await restoreDialog.getByRole("button", { name: /confirm/i }).click();
  const restoreResult = await restoreResponse;
  assert.ok(restoreResult.ok(), `Admin version restore failed with ${restoreResult.status()}`);
  await page.waitForURL(
    new RegExp(`/admin/collections/articles/${encodeURIComponent(String(createdArticleID))}$`),
  );
  const restored = await readArticle(createdArticleID, token, { draft: true });
  assert.equal(
    restored.title,
    draftTitle,
    "Admin version restoration restores prior document data",
  );
  assert.equal(
    identityOf(restored),
    draftIdentity,
    "Admin version restoration preserves logical identity",
  );
  assert.equal(
    String(restored.id),
    String(createdArticleID),
    "version restore preserves native ID",
  );

  assert.deepEqual(pageErrors, [], "Payload Admin should not produce uncaught browser errors");
  assert.deepEqual(consoleErrors, [], "Payload Admin should not produce console errors");
  assert.deepEqual(
    failedRequests,
    [],
    "Payload Admin acceptance should not fail requests or return 5xx",
  );
  console.log(
    `Payload Admin workflows passed for ${strategy}: edit/save/reopen, relationship selection, duplicate, draft, publish, and version restore.`,
  );
} finally {
  await browser.close();
  for (const id of createdIDs) {
    await request(`/articles/${encodeURIComponent(String(id))}`, { method: "DELETE", token }).catch(
      () => {},
    );
  }
  if (createdArticleID && !createdIDs.some((id) => String(id) === String(createdArticleID))) {
    await request(`/articles/${encodeURIComponent(String(createdArticleID))}`, {
      method: "DELETE",
      token,
    }).catch(() => {});
  }
  if (documentId !== undefined)
    await request(`/articles/${encodeURIComponent(String(documentId))}`, {
      method: "DELETE",
      token,
    }).catch(() => {});
  if (syntheticAuthorID !== undefined)
    await request(`/authors/${encodeURIComponent(String(syntheticAuthorID))}`, {
      method: "DELETE",
      token,
    }).catch(() => {});
  if (target?.author !== undefined) {
    const id = typeof target.author === "object" ? target.author.id : target.author;
    await request(`/authors/${encodeURIComponent(String(id))}`, { method: "DELETE", token }).catch(
      () => {},
    );
  }
  if (categoryID !== undefined)
    await request(`/categories/${encodeURIComponent(String(categoryID))}`, {
      method: "DELETE",
      token,
    }).catch(() => {});
}
