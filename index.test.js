import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, afterEach, beforeEach, test } from "node:test";
import { MERCHANT_KEY, PLATFORM_KEY, sign, startSandbox } from "./index.js";

const ACCOUNT = "00000000d0c5000000000003";
const DISPUTE = "00000000d0c5000000000004";
const BASE = "/public/2025-04-01";
const dispute = { account_id: ACCOUNT, source_id: "du_1", created_at: "2026-12-01T08:30:00Z", reason: "fraud", due_by: "2027-01-15T23:59:00Z", amount: 249.99, currency: "USD", status: "needs_response" };

// The integration under test: it takes webhooks, checks the signature and answers what the test tells it to
let sandbox, replies;
let events = [];
const receiver = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  events.push({ ...JSON.parse(raw), signed: req.headers["x-chargeflow-hmac-sha256"] === sign("POST", req.url, raw) });
  receiver.emit("event");
  const [status, headers] = replies.shift() ?? [200];
  res.writeHead(status, headers).end();
});
receiver.listen(0, "127.0.0.1");
await once(receiver, "listening");
const hookUrl = `http://127.0.0.1:${receiver.address().port}/hooks?from=chargeflow`;
after(() => receiver.close());

beforeEach(async () => {
  events = [];
  replies = [];
  sandbox = await startSandbox({ generationMs: 40, retryMs: [20, 20] });
});
afterEach(() => sandbox.close());

async function call(method, path, body, headers) {
  const res = await fetch(sandbox.url + BASE + path, { method, headers: { "x-api-key": PLATFORM_KEY, ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, hint: res.headers.get("x-sandbox-hint"), body: await res.json() };
}
const until = async (count) => {
  while (events.length < count) await once(receiver, "event", { signal: AbortSignal.timeout(3000) });
};
const generate = (dispute_id, headers) => call("POST", "/evidence", { account_id: ACCOUNT, dispute: { dispute_id } }, headers);

test("keys are refused the way the docs say", async () => {
  assert.deepEqual((await call("GET", "/health-check", undefined, { "x-api-key": "" })).body, "OK");
  const refused = await call("GET", "/health-check/access-key", undefined, { "x-api-key": "wrong" });
  assert.deepEqual([refused.status, refused.body], [403, { message: "Forbidden" }]);
  assert.equal((await call("GET", "/health-check/access-key")).body, "OK");
  const merchant = await call("GET", `/accounts/${ACCOUNT}`, undefined, { "x-api-key": MERCHANT_KEY });
  assert.deepEqual([merchant.status, merchant.body.error.code], [403, "user_not_platform"]);
});

test("the whole flow: merchant, dispute, evidence, signed webhook, PDF, new version", async () => {
  assert.equal((await call("POST", "/webhooks", { event: "evidence.ready", url: hookUrl })).body.success, true);
  const account = (await call("POST", "/accounts", { owner_name: "Sam", business_name: "Shop", business_url: "https://shop.example.com", email: "sam@example.com", ext_account_id: "77" })).body;
  assert.deepEqual((await call("GET", `/accounts/${account.id}`)).body, account);
  const transaction = { source_id: "tx_1", created_at: "2026-11-20T10:00:00Z", type: "paid", amount: 249.99, currency: "USD" };
  const made = (await call("POST", "/platform/disputes", { ...dispute, account_id: account.id, transaction })).body;
  assert.match(made.transaction, /^[0-9a-f]{24}$/);
  assert.equal((await call("GET", `/disputes/${made.id}?expand=transaction`)).body.transaction.source_id, "tx_1");

  const started = (await call("POST", "/evidence", { account_id: account.id, dispute: { dispute_id: made.id } })).body;
  assert.deepEqual([started.status, started.file_url, started.file_version, started.dispute], ["in_progress", null, 1, made.id]);
  await until(1);
  const { signed, type, webhookId, data } = events[0];
  assert.deepEqual([signed, type, data.evidenceId, data.accountId, data.vendorAccountId, data.version], [true, "evidence.ready", started.id, account.id, 77, 1]);
  assert.match(webhookId, /-retry-0$/);
  const file = await fetch(data.fileUrl);
  assert.equal(file.headers.get("content-type"), "application/pdf");
  assert.match(await file.text(), /^%PDF-1\.4[^]*%%EOF\n$/);
  assert.equal((await fetch(data.fileUrl.replace(/expires=\d+/, "expires=1"))).status, 403);
  assert.equal((await call("GET", `/evidence/${started.id}?expand=dispute`)).body.dispute.id, made.id);

  assert.equal((await call("POST", "/evidence", { account_id: account.id, dispute: { dispute_id: made.id } })).body.file_version, 2);
  await until(2);
  assert.deepEqual([events[1].data.evidenceId, events[1].data.version], [started.id, 2]);
});

test("the ready-made dispute, inline data, and the idempotency key", async () => {
  const first = await generate(DISPUTE, { "idempotency-key": "k1" });
  assert.deepEqual((await generate(DISPUTE, { "idempotency-key": "k1" })).body, first.body);
  const busy = await generate(DISPUTE);
  assert.deepEqual([busy.status, busy.body.error.code], [409, "409_generation_in_progress"]);
  const { account_id, ...dispute_data } = dispute;
  const inline = await call("POST", "/evidence", { account_id, dispute: { dispute_data } });
  assert.deepEqual([inline.status, inline.body.status], [200, "in_progress"]);
});

test("disputes come newest first, and offset is a page number", async () => {
  for (const day of [1, 2]) await call("POST", "/platform/disputes", { ...dispute, source_id: `du_${day}`, created_at: `2020-01-0${day}T00:00:00Z` });
  const { disputes, pagination } = (await call("GET", "/disputes?offset=2&limit=1")).body;
  assert.deepEqual([disputes.map((one) => one.source_id), pagination], [["du_2"], { totalCount: 3, offset: 2, limit: 1, totalPages: 3 }]);
  assert.equal((await call("GET", "/disputes?limit=many")).status, 400);
});

test("evidence is refused for a closed or unknown dispute, and for an unknown account", async () => {
  const closed = (await call("POST", "/platform/disputes", { ...dispute, status: "won" })).body;
  const codes = [await generate(closed.id), await generate("0".repeat(24)), await call("POST", "/evidence", { account_id: "0".repeat(24), dispute: { dispute_id: DISPUTE } })];
  assert.deepEqual(codes.map(({ status, body }) => [status, body.error.code]), [
    [422, "422_dispute_invalid_state"],
    [404, "404_dispute_not_found"],
    [403, "unauthorized_resource_access"],
  ]);
});

test("a wrong body gets a 400, and the hint names the field", async () => {
  const transaction = { source_id: "t", created_at: dispute.created_at, type: "paid", amount: 10, currency: "USD" };
  const cases = [
    ["/accounts", { name: "Merchant name", email: "ops@example.com" }, /body\.owner_name is required/],
    ["/platform/disputes", { ...dispute, reason: "theft" }, /body\.reason must be one of/],
    ["/platform/disputes", { ...dispute, currency: "usd" }, /body\.currency must match/],
    ["/platform/disputes", { ...dispute, amount: -1 }, /body\.amount is out of range/],
    ["/platform/disputes", { ...dispute, amount: "249.99" }, /body\.amount must be number/],
    ["/platform/disputes", { ...dispute, due_by: "tomorrow" }, /body\.due_by must be an ISO 8601 time/],
    ["/accounts", { owner_name: "a", business_name: "b", business_url: "https://c.example.com", email: "d@example.com", colour: "red" }, /body\.colour is not a known field/],
    ["/platform/disputes", { ...dispute, transaction }, /must not be more than/],
    ["/evidence", { account_id: ACCOUNT, dispute: {} }, /dispute_id is required, or .*dispute_data is required/],
  ];
  for (const [path, body, hint] of cases) {
    const res = await call("POST", path, body);
    assert.equal(res.status, 400, path);
    assert.match(res.hint, hint);
    assert.equal(res.body.error.type, "invalid_request_error");
  }
  const other = await call("POST", "/platform/disputes", { ...dispute, transaction: { ...transaction, amount: 300, account_id: "0".repeat(24) } });
  assert.equal(other.body.error.message, "transaction.account_id must match account_id");
});

test("fail_ sends evidence.error once and then works, twice_ delivers the same event twice", async () => {
  await call("POST", "/webhooks", { event: "*", url: hookUrl });
  const failing = (await call("POST", "/platform/disputes", { ...dispute, source_id: "fail_1" })).body;
  await generate(failing.id);
  await until(1);
  assert.deepEqual([events[0].type, events[0].data.errorCode], ["evidence.error", "504_generation_timeout"]);
  await generate(failing.id);
  await until(2);
  assert.equal(events[1].type, "evidence.ready");

  const double = (await call("POST", "/platform/disputes", { ...dispute, source_id: "twice_1" })).body;
  await generate(double.id);
  await until(4);
  assert.equal(events[2].webhookId, events[3].webhookId);
});

test("a failed delivery is repeated with the same base id, and 410 turns the webhook off", async () => {
  await call("POST", "/webhooks", { event: "evidence.ready", url: hookUrl });
  assert.equal((await call("POST", "/webhooks", { event: "evidence.ready", url: hookUrl })).body, "Webhook registration already exists");
  replies = [[500], [410]];
  await generate(DISPUTE);
  await until(2);
  assert.deepEqual(events.map((event) => event.webhookId.split("-retry-")[1]), ["0", "1"]);
  assert.equal(events[0].webhookId.split("-retry-")[0], events[1].webhookId.split("-retry-")[0]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(events.length, 2);
  assert.deepEqual((await call("GET", "/webhooks")).body.data, []);
  const { id } = (await call("POST", "/webhooks", { event: "evidence.error", url: hookUrl })).body;
  assert.equal((await call("DELETE", `/webhooks/${id}`)).body.success, true);
  assert.equal((await call("DELETE", `/webhooks/${id}`)).status, 404);
});

test("with hmac on, only signed requests pass", async () => {
  await sandbox.close();
  sandbox = await startSandbox({ hmac: true });
  const path = `/accounts/${ACCOUNT}`;
  assert.equal((await call("GET", path)).status, 403);
  assert.equal((await call("GET", path, undefined, { "x-chargeflow-hmac-sha256": sign("GET", BASE + path, "") })).status, 200);
  assert.equal((await call("GET", path, undefined, { "x-chargeflow-hmac-sha256": sign("POST", BASE + path, "") })).status, 403);
});
