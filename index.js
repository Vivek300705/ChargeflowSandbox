import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const SCHEMAS = JSON.parse(readFileSync(new URL("./schemas.json", import.meta.url), "utf8"));
const BASE = "/public/2025-04-01";
const WEEK = 7 * 24 * 60 * 60 * 1000;
const newId = () => randomBytes(12).toString("hex");
const now = () => new Date().toISOString();

export const PLATFORM_KEY = "sandbox_platform_key";
export const MERCHANT_KEY = "sandbox_merchant_key";
export const SECRET = "sandbox_secret";

export function sign(method, path, body, secret = SECRET) {
  return createHmac("sha256", secret).update(`${method}\n${path}\n`).update(body).digest("hex");
}

class Refusal extends Error {
  constructor(status, body, hint) {
    super(hint);
    Object.assign(this, { status, body, hint });
  }
}
const refuse = (status, type, code, message, hint) => new Refusal(status, { error: { type, code, message, request_id: `req_${newId()}` } }, hint);
const forbidden = (hint) => new Refusal(403, { message: "Forbidden" }, hint);

/** Gives the first problem as text, or undefined. Knows the JSON Schema words that Chargeflow's API file uses. */
export function problem(schema, value, path = "body") {
  if (schema.anyOf) {
    const all = schema.anyOf.map((option) => problem(option, value, path));
    return all.includes(undefined) ? undefined : all.join(", or ");
  }
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  const types = [schema.type ?? kind].flat();
  if (!types.includes(kind) && !(kind === "integer" && types.includes("number"))) return `${path} must be ${types.join(" or ")}`;
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of: ${schema.enum.join(", ")}`;
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${path} must match ${schema.pattern}`;
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return `${path} has a wrong length`;
    if (schema.format === "date-time" && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(Z|[+-]\d\d:\d\d)$/.test(value) && !Number.isNaN(Date.parse(value)))) return `${path} must be an ISO 8601 time`;
    if (schema.format === "email" && !/^[^\s@]+@[^\s@]+$/.test(value)) return `${path} must be an email address`;
    if (schema.format === "uri" && !/^[a-z][a-z\d+.-]*:\S+$/i.test(value)) return `${path} must be a full URL`;
  }
  if (typeof value === "number" && (value < schema.minimum || value > schema.maximum || value <= schema.exclusiveMinimum)) return `${path} is out of range`;
  if (kind === "array") {
    if (value.length < schema.minItems) return `${path} needs at least ${schema.minItems}`;
    for (const [i, item] of value.entries()) {
      const wrong = schema.items && problem(schema.items, item, `${path}[${i}]`);
      if (wrong) return wrong;
    }
  }
  if (kind === "object") {
    const missing = schema.required?.find((key) => !Object.hasOwn(value, key));
    if (missing) return `${path}.${missing} is required`;
    for (const [key, item] of Object.entries(value)) {
      const known = schema.properties && Object.hasOwn(schema.properties, key);
      if (!known && schema.additionalProperties === false) return `${path}.${key} is not a known field`;
      const wrong = known && problem(schema.properties[key], item, `${path}.${key}`);
      if (wrong) return wrong;
    }
  }
}

function check(schema, body) {
  const wrong = problem(schema, body);
  if (wrong) throw refuse(400, "invalid_request_error", wrong.endsWith("is required") ? "missing_parameter" : "invalid_parameter", "Invalid request parameters", wrong);
}

export async function startSandbox({ port = 0, hmac = false, generationMs = 3000, retryMs = [1000, 5000, 25000], linkMs = WEEK, log = () => {} } = {}) {
  const accounts = new Map();
  const disputes = new Map();
  const evidence = new Map(); // by dispute id: regenerating keeps the evidence id and raises the version
  const repeats = new Map();
  const webhooks = new Map();
  const timers = new Set();
  let url;

  const later = (ms, job) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      job();
    }, ms);
    timers.add(timer);
  };

  accounts.set("00000000d0c5000000000003", {
    id: "00000000d0c5000000000003",
    ext_account_id: "1001",
    created_at: now(),
    owner_name: "Jane Doe",
    business_name: "Example Store",
    business_url: "https://store.example.com",
    email: "jane.doe@example.com",
    status: "active",
    enrichments: null,
  });
  addDispute(
    {
      account_id: "00000000d0c5000000000003",
      source_id: "du_d0c5000001",
      created_at: now(),
      reason: "fraud",
      due_by: new Date(Date.now() + 2 * WEEK).toISOString(),
      amount: 249.99,
      currency: "USD",
      status: "needs_response",
    },
    "00000000d0c5000000000004",
  );

  function owned(accountId) {
    if (!accounts.has(accountId)) throw refuse(403, "permission_error", "unauthorized_resource_access", "Unauthorized access to resource", `there is no account ${accountId} in this sandbox`);
    return accounts.get(accountId);
  }

  function addDispute(body, id = newId()) {
    const account = owned(body.account_id);
    for (const part of ["transaction", "subscription", "order"]) {
      const other = body[part]?.account_id;
      if (other && other !== body.account_id) throw refuse(400, "invalid_request_error", "invalid_parameter", `${part}.account_id must match account_id`);
    }
    if (body.amount > body.transaction?.amount) throw refuse(400, "invalid_request_error", "invalid_parameter", "Invalid request parameters", "body.amount must not be more than body.transaction.amount");
    const dispute = { id, source: "publicApi", ext_account_id: account.ext_account_id, stage: "Chargeback", closed_at: null, ...body };
    for (const part of ["transaction", "subscription", "order"]) if (body[part]) dispute[part] = { ...body[part], id: newId(), account_id: body.account_id };
    disputes.set(id, dispute);
    return dispute;
  }

  // Without expand, linked parts are given as ids
  function show(dispute, expand = []) {
    const shown = { ...dispute };
    for (const part of ["transaction", "subscription", "order"]) shown[part] = dispute[part] ? (expand.includes(part) ? dispute[part] : dispute[part].id) : null;
    return shown;
  }

  const fileUrl = (item) => `${url}/files/${item.id}/${item.file_version}.pdf?expires=${Date.now() + linkMs}`;

  function showEvidence(item, expand = []) {
    const dispute = disputes.get(item.dispute);
    const parts = expand.filter((name) => name.startsWith("dispute.")).map((name) => name.slice(8));
    return { ...item, file_url: item.status === "completed" ? fileUrl(item) : null, dispute: expand.includes("dispute") || parts.length ? show(dispute, parts) : dispute.id };
  }

  function generate({ account_id, dispute: given }) {
    const account = owned(account_id);
    if (given.dispute_data) given = { dispute_id: addDispute({ ...given.dispute_data, account_id }).id };
    const dispute = disputes.get(given.dispute_id);
    if (dispute?.account_id !== account_id) throw refuse(404, "invalid_request_error", "404_dispute_not_found", "Dispute not found", `no dispute ${given.dispute_id} for account ${account_id}`);
    if (dispute.status !== "needs_response") throw refuse(422, "invalid_request_error", "422_dispute_invalid_state", "Dispute status must be needs_response");
    const before = evidence.get(dispute.id);
    if (before?.status === "in_progress") throw refuse(409, "invalid_request_error", "409_generation_in_progress", "Evidence generation already in progress");

    const item = { id: before?.id ?? newId(), account_id, ext_account_id: account.ext_account_id, dispute: dispute.id, created_at: now(), status: "in_progress", file_version: (before?.file_version ?? 0) + 1 };
    evidence.set(dispute.id, item);
    later(generationMs, () => {
      const fails = dispute.source_id.startsWith("fail_") && !before;
      item.status = fails ? "error" : "completed";
      const data = { chargeflowId: account_id, disputeId: dispute.id, evidenceId: item.id, version: item.file_version, createdAt: now() };
      const owner = { vendorAccountId: /^\d+$/.test(account.ext_account_id ?? "") ? Number(account.ext_account_id) : null, accountId: account_id };
      if (fails) emit("evidence.error", { ...data, errorCode: "504_generation_timeout", errorMessage: "The generation operation timed out", ...owner });
      else emit("evidence.ready", { ...data, fileUrl: fileUrl(item), ...owner }, dispute.source_id.startsWith("twice_"));
    });
    return showEvidence(item);
  }

  function emit(type, data, twice = false) {
    for (const hook of webhooks.values()) {
      if (hook.event !== type && hook.event !== "*") continue;
      const id = newId() + newId().slice(16);
      const event = { creationDate: now(), type, data };
      deliver(hook, id, event);
      if (twice) deliver(hook, id, event);
    }
  }

  async function deliver(hook, id, event, attempt = 0) {
    const body = JSON.stringify({ webhookId: `${id}-retry-${attempt}`, ...event });
    const target = new URL(hook.url);
    let status = 0;
    let wait = retryMs[attempt];
    try {
      const res = await fetch(target, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", "x-chargeflow-hmac-sha256": sign("POST", target.pathname + target.search, body) },
        body,
        signal: AbortSignal.timeout(5000),
      });
      status = res.status;
      const after = Number(res.headers.get("retry-after"));
      if ((status === 429 || status === 503) && after) wait = after * 1000;
      await res.body?.cancel();
    } catch {}
    log(`${event.type} to ${hook.url}, attempt ${attempt}: ${status || "no answer"}`);
    if (status >= 200 && status < 300) return;
    if (status === 410) webhooks.delete(hook.id);
    else if (attempt < retryMs.length && server.listening && webhooks.has(hook.id)) later(wait, () => deliver(hook, id, event, attempt + 1));
  }

  function route(method, path, query, raw, headers) {
    const json = () => {
      try {
        return JSON.parse(raw);
      } catch {
        throw refuse(400, "invalid_request_error", "invalid_format", "Bad Request", "the body is not JSON");
      }
    };
    const platformOnly = () => {
      if (headers["x-api-key"] !== PLATFORM_KEY) throw refuse(403, "permission_error", "user_not_platform", "User is not a platform");
    };
    const expand = query.getAll("expand").concat(query.getAll("expand[]"));
    const [, resource, id] = path.split("/");
    switch (`${method} ${path.replace(/^(\/(?:accounts|evidence|disputes|webhooks))\/[^/]+$/, "$1/:id")}`) {
      case "GET /health-check/access-key":
        return "OK";
      case "POST /accounts": {
        platformOnly();
        const body = json();
        check(SCHEMAS.account, body);
        const account = { id: newId(), ext_account_id: null, created_at: now(), status: "active", enrichments: null, ...body };
        accounts.set(account.id, account);
        return account;
      }
      case "GET /accounts/:id":
        platformOnly();
        if (!accounts.has(id)) throw refuse(404, "invalid_request_error", "account_not_found", "Account not found");
        return accounts.get(id);
      case "POST /platform/disputes": {
        platformOnly();
        const body = json();
        check(SCHEMAS.dispute, body);
        return show(addDispute(body));
      }
      case "GET /disputes": {
        for (const name of ["offset", "limit"]) if (query.has(name) && !/^\d+$/.test(query.get(name))) throw refuse(400, "invalid_request_error", "invalid_parameter", "Invalid request parameters", `${name} must be a whole number`);
        const limit = Math.min(Math.max(Number(query.get("limit") ?? 25), 1), 100);
        const page = Math.max(Number(query.get("offset") ?? 1), 1); // on disputes, "offset" is a page number
        const all = [...disputes.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        return {
          disputes: all.slice((page - 1) * limit, page * limit).map((dispute) => show(dispute)),
          pagination: { totalCount: all.length, offset: page, limit, totalPages: Math.ceil(all.length / limit) },
        };
      }
      case "GET /disputes/:id":
        if (!disputes.has(id)) throw refuse(404, "invalid_request_error", "dispute_not_found", "Dispute not found");
        return show(disputes.get(id), expand);
      case "POST /evidence": {
        platformOnly();
        const key = headers["idempotency-key"];
        if (key && repeats.has(key)) return showEvidence(repeats.get(key));
        const body = json();
        check(SCHEMAS.evidence, body);
        const answer = generate(body);
        if (key) repeats.set(key, evidence.get(answer.dispute));
        return answer;
      }
      case "GET /evidence/:id": {
        platformOnly();
        const item = [...evidence.values()].find((one) => one.id === id);
        if (!item) throw refuse(404, "invalid_request_error", "404_evidence_not_found", "Evidence not found");
        return showEvidence(item, expand);
      }
      case "GET /webhooks":
        return { success: true, data: [...webhooks.values()] };
      case "POST /webhooks": {
        const body = json();
        const wrong = problem(SCHEMAS.webhook, body);
        if (wrong || !/^https?:/.test(body.url)) throw new Refusal(400, "Bad Request", wrong ?? "body.url must be an http or https address");
        if ([...webhooks.values()].some((hook) => hook.event === body.event && hook.url === body.url)) throw new Refusal(400, "Webhook registration already exists");
        const hook = { id: newId(), event: body.event, url: body.url };
        webhooks.set(hook.id, hook);
        return { success: true, id: hook.id };
      }
      case "DELETE /webhooks/:id":
        if (!webhooks.delete(id)) throw new Refusal(404, "Webhook registration not found");
        return { success: true };
      default:
        throw new Refusal(404, { message: "Not Found" }, `the sandbox has no ${method} ${resource ? path : "/"}`);
    }
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const { pathname, searchParams } = new URL(req.url, "http://sandbox");
    const send = (status, body, hint) => {
      log(`${req.method} ${req.url} ${status}${hint ? ` (${hint})` : ""}`);
      res.writeHead(status, { "content-type": "application/json", ...(hint && { "x-sandbox-hint": hint.replace(/[^\x20-\x7e]/g, "?") }) }).end(JSON.stringify(body));
    };
    try {
      const file = /^\/files\/(\w+)\/(\d+)\.pdf$/.exec(pathname);
      if (file) {
        if (!(Number(searchParams.get("expires")) > Date.now())) throw forbidden("this link has expired, ask for the evidence again to get a new one");
        return res.writeHead(200, { "content-type": "application/pdf" }).end(pdf(`Sandbox evidence ${file[1]}, version ${file[2]}`));
      }
      const path = pathname.startsWith(`${BASE}/`) ? pathname.slice(BASE.length) : "";
      if (req.method === "GET" && path === "/health-check") return send(200, "OK");
      if (![PLATFORM_KEY, MERCHANT_KEY].includes(req.headers["x-api-key"])) throw forbidden(`x-api-key must be ${PLATFORM_KEY} or ${MERCHANT_KEY}`);
      if (hmac) {
        const given = Buffer.from(req.headers["x-chargeflow-hmac-sha256"] ?? "", "hex");
        // The docs sign the "request path" and don't say if a query belongs to it, so both are taken
        const good = [req.url, pathname].some((signed) => {
          const expected = Buffer.from(sign(req.method, signed, raw), "hex");
          return given.length === expected.length && timingSafeEqual(given, expected);
        });
        if (!good) throw forbidden("the x-chargeflow-hmac-sha256 signature is wrong or missing");
      }
      send(200, route(req.method, path, searchParams, raw, req.headers));
    } catch (error) {
      if (error instanceof Refusal) return send(error.status, error.body, error.hint);
      log(error.stack);
      send(500, { error: { type: "api_error", code: "internal_error", message: "Internal server error" } });
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    close: () => {
      for (const timer of timers) clearTimeout(timer);
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

function pdf(text) {
  const stream = `BT /F1 14 Tf 50 740 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
