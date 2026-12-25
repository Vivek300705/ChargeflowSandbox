# Chargeflow sandbox (unofficial sample)

A local stand-in for the platform part of the [Chargeflow API](https://docs.chargeflow.io/docs/platforms/overview): merchants, disputes, Evidence-as-a-Service and its webhooks. Your integration can be built and tested without touching live data. No dependencies, Node 18 or later. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with Chargeflow.

```
npx github:Vivek300705/ChargeflowSandbox
```

It listens on `http://127.0.0.1:4010`. The merchant and the dispute that Chargeflow's docs use in their examples are already there, so those examples work after you change the address and the key:

```bash
curl -X POST http://127.0.0.1:4010/public/2025-04-01/webhooks \
  -H "x-api-key: sandbox_platform_key" -H "Content-Type: application/json" \
  -d '{"event": "*", "url": "http://localhost:3000/webhooks/chargeflow"}'

curl -X POST http://127.0.0.1:4010/public/2025-04-01/evidence \
  -H "x-api-key: sandbox_platform_key" -H "Content-Type: application/json" \
  -d '{"account_id": "00000000d0c5000000000003", "dispute": {"dispute_id": "00000000d0c5000000000004"}}'
```

Three seconds later your webhook gets a signed `evidence.ready` with a link to a sample PDF.

## What you can test

| Chargeflow's list for its own sandbox | Here |
| --- | --- |
| Authentication with `x-api-key` | `sandbox_platform_key` works. `sandbox_merchant_key` gets `user_not_platform` on platform calls. Any other key gets 403. Start with `HMAC=1` to require signed requests. |
| Onboard accounts | `POST /accounts`, `GET /accounts/{id}` |
| Submit platform disputes | `POST /platform/disputes`, `GET /disputes`, `GET /disputes/{id}` with `expand` |
| Generate evidence | `POST /evidence` by id or with inline data, `GET /evidence/{id}`, new versions, `Idempotency-Key`, and the 404, 409 and 422 refusals |
| Webhooks for `evidence.ready` and `evidence.error` | Signed with `sandbox_secret`. A failed delivery is tried again with the same base id. A 410 turns the webhook off. |

Bodies are checked against Chargeflow's published API file. When one is refused, the `x-sandbox-hint` header names the field.

Two starts of `source_id` cause trouble on purpose:

- `fail_...`: the first generation ends in `evidence.error`, the next one works.
- `twice_...`: `evidence.ready` is delivered twice, to check that you handle it once.

## In a test suite

```js
import { startSandbox } from "chargeflow-sandbox";

const sandbox = await startSandbox({ generationMs: 50 });
console.log(sandbox.url);
await sandbox.close();
```

Other options: `port`, `hmac`, `retryMs` (waits between deliveries), `linkMs` (life of a PDF link, 7 days) and `log`.

## What it doesn't do

- Everything is in memory and gone after a restart. It listens on this computer only.
- No alerts, order or customer endpoints, no PATCH, no `v3`, no `dispute.created` event, no rate limit.
- It follows the public docs and has not been compared with the live API. The docs don't show the body of the 404, 409 and 422 answers for evidence, or the times between deliveries, so those are guesses. The page shows `file_url` as null while evidence is being made, the API file says it is always text; the sandbox gives null.
- The API file requires `account_id` inside `transaction` and `order`, the docs page says it is optional. The sandbox follows the page.
