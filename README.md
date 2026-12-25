# Tomato Dispatch Backend

Order API, signed payment webhook, async dispatch worker, rider location ingestion, live SSE tracking and tool-calling support for a city food delivery service.

- **Public base URL:** `https://tomato-dispatch-api-nssuhk.freebuff.site`
- **OpenAPI / Swagger UI:** `/docs` (JSON at `/openapi.json`)
- **Health:** `/health`

The public API is hosted on **Freebuff Sites** (Cloudflare Worker + D1) and stays up after the development session ends. The same service also runs locally with `npm run dev` or `npm start` on Node.js.

## What is implemented

| Module | Responsibility |
| --- | --- |
| `src/routes/*.ts` | HTTP endpoints, JWT auth, input validation, OpenAPI schemas |
| `src/orders.ts` | Order creation, idempotency, state machine, cancellation rules |
| `src/dispatch.ts` | Atomic offer creation, nearest-rider search, atomic accept, offer expiry |
| `src/worker.ts` | Background queue consumer. The only code that selects riders and creates offers |
| `src/db.ts` | SQLite schema (WAL), R*Tree rider geospatial index, durable job queue |
| `src/geo.ts` | Haversine distance, bounding boxes, ETA rounding |
| `src/realtime.ts` | SSE pub/sub hub for order tracking |
| `src/tracking.ts` | Tracking payloads and live ETA calculation |
| `src/payments.ts` | Raw-body HMAC verification and idempotent webhook processing |
| `src/support.ts` | Read-only support tools and answer generation from real order data |
| `src/delay.ts` | Delay-reason classifier for support and operations |
| `tests/dispatch-race.test.ts` | G1 integration tests for dispatch races |
| `scripts/simulator.ts` | G2 simulator: 200 orders and 100 moving riders |

### Request flow

```
POST /api/orders                         -> PLACED, payment PENDING
POST /api/payments/webhook (signed)      -> PAID (idempotent by event id)
POST /api/orders/:id/status ACCEPTED     -> only allowed when PAID
POST /api/orders/:id/status READY        -> writes a durable dispatch job, returns
                                             immediately; no rider selection here
Background dispatch worker               -> picks nearest available rider in radius,
                                             creates 30 s offer
POST /api/riders/:id/offers/:offerId/accept -> atomic offer + capacity + order assignment
POST /api/riders/:id/location            -> R*Tree update, SSE rider_location + new ETA
POST /api/orders/:id/status PICKED_UP    -> assigned rider only
POST /api/orders/:id/status DELIVERED    -> assigned rider only, frees capacity
GET  /api/orders/:id/track               -> SSE snapshot, order updates, location, ETA
```

## Run locally

Requires Node.js 22 or newer (tested on Node 24).

```bash
npm install
cp .env.example .env
npm run dev            # tsx watch
# or
npm run build && npm start
```

Useful commands:

```bash
npm run typecheck
npm test               # G1 race tests and core contract tests
BASE_URL=http://127.0.0.1:3000 WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
```

The simulator defaults to 100 riders, 20 restaurants, 200 orders and 100 moving riders pinged every 5 seconds. See `SIM_*` variables at the top of `scripts/simulator.ts`.

## Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port (the public tunnel forwards to `3001`) |
| `HOST` | `0.0.0.0` | Bind address |
| `DATABASE_PATH` | `./data/tomato.db` | SQLite database path (`:memory:` is supported for tests) |
| `JWT_SECRET` | dev default | HS256 JWT signing secret. Set a long random value in production |
| `JWT_TTL` | `7d` | JWT lifetime |
| `EVAL_MODE` | `true` | Enables `POST /api/eval/actors`. Set `false`, `0`, `no` or `off` to disable |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for `X-Signature` verification |
| `WEBHOOK_TOLERANCE_SECONDS` | `0` | Optional replay window check for the webhook timestamp. `0` disables it |
| `OFFER_TTL_SECONDS` | `30` | Offer acceptance deadline. Over expired offers move to the next rider |
| `RIDER_OFFLINE_SECONDS` | `60` | A rider with no ping for this long goes offline |
| `DISPATCH_RADIUS_KM` | `10` | Maximum rider-to-restaurant pickup radius |
| `RIDER_SPEED_KMH` | `25` | Default speed used for ETA when a ping has no speed |
| `WORKER_TICK_MS` | `25` | Worker poll interval |
| `DISPATCH_RETRY_MS` | `1000` | Retry interval when no rider is currently available |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@tomato.local` / `tomato-admin` | Seeded admin login for `/api/ops/*` |

`EVAL_MODE=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test` are the defaults on the public deployment.

## Hosted deployment (Freebuff Sites)

The production Worker is at `https://tomato-dispatch-api-nssuhk.freebuff.site` and its isolated preview is at `https://tomato-dispatch-api-nssuhk-preview.freebuff.site`. The site ID and URLs are in `site.json`. In a browser, the home page shows an HTML overview, `/docs` is a self-contained endpoint reference, and `/README.md` downloads this file.

- `cloudflare/worker.ts` and `cloudflare/src/*` are the Worker implementation. It uses Hono for routing, D1 (`env.DB`) for all durable state, and the same JWT, signed webhook, idempotency, dispatch, support and delay rules as the Node build.
- D1 does not allow R*Tree virtual tables. The hosted `rider_geo` table stores a bounding box per rider with indexes on latitude and longitude; rider selection still uses the bounding box plus exact haversine distance.
- Cloudflare Workers have no always-on daemon. `dispatch_jobs` is still the durable queue: the queue consumer runs after API requests with `ctx.waitUntil`, catches up on `GET /offers`, and keeps running inside open SSE tracking streams. SSE tracking polls D1 for changes instead of using an in-process pub/sub hub.
- Build the Worker bundle with `npm run build:worker` (output `cloudflare/dist/worker.js`) and typecheck it with `npm run typecheck:worker`. The deploy manifest is `freebuff-site.json`. Local Workers testing uses `wrangler dev --config cloudflare/wrangler.jsonc --local`.
- The D1 schema and seeded admin are created on the first request in a fresh environment.

## Authentication and errors

Every protected route takes `Authorization: Bearer <JWT>`. The SSE route also accepts `?token=<JWT>` because browser `EventSource` cannot set headers.

- `POST /api/auth/register` creates a `customer`, `restaurant` (requires `lat`, `lng`) or `rider` (optional `capacity`, `lat`, `lng`).
- `POST /api/auth/login` returns a token for registered actors and the seeded admin.
- `POST /api/eval/actors` returns ready-to-use tokens for test actors.
- `GET /api/auth/me` returns the current actor.

Roles: `customer`, `restaurant`, `rider`, `admin`.

All errors use one shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request is invalid.",
    "details": [{ "path": "/items/0/price", "message": "must be >= 0" }]
  }
}
```

`details` is optional. Typical status codes are `400` validation, `401` auth/signature, `403` role/ownership, `404` missing resource, `409` state/idempotency/capacity/expiry conflicts.

## Required contract

### 1. `POST /api/orders`

Requires customer JWT and `Idempotency-Key` header.

```bash
curl -X POST "$BASE/api/orders" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: order-123" \
  -H "Content-Type: application/json" \
  -d '{
    "restaurant_id": "rst_...",
    "items": [{"name": "Margherita Pizza", "quantity": 2, "price": 12.5}],
    "delivery_location": {"lat": 12.9816, "lng": 77.6046},
    "delivery_address": "12 Main Street"
  }'
```

- `total` is computed from `price * quantity` and rounded to 2 decimals. `menu_item_id` is optional.
- If `items` is omitted, a positive top-level `total` is accepted as a single item.
- `delivery_location` is optional. If omitted, a deterministic drop-off about 1.5 km from the restaurant is used so tracking/ETA still has a target. `deliveryLocation`, `dropoff`, `destination`, `delivery_lat`/`delivery_lng` are also accepted.
- Response: `201` with the Order JSON. The same customer + same `Idempotency-Key` + same body returns `200` with the same order and `Idempotency-Replayed: true`. The same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`. A missing key returns `400 IDEMPOTENCY_KEY_REQUIRED`.
- New orders start `PLACED` with `payment_status: "PENDING"`.

### 2. `POST /api/orders/:id/status`

Body: `{"status": "ACCEPTED"}` (optional `reason` for cancellation).

Legal transitions:

| From | To | Who |
| --- | --- | --- |
| `PLACED` | `ACCEPTED` | Restaurant owner or admin, **only if `payment_status` is `PAID`** |
| `ACCEPTED` | `READY` | Restaurant owner or admin. Enqueues a dispatch job only |
| `READY` | `PICKED_UP` | Assigned rider or admin |
| `PICKED_UP` | `DELIVERED` | Assigned rider or admin. Frees rider capacity |
| `PLACED`, `ACCEPTED` | `CANCELLED` | Customer owner, restaurant owner or admin |
| `READY`, `PICKED_UP` | `CANCELLED` | Admin only. Frees rider capacity |

Other transitions return `409 INVALID_TRANSITION` (or `409 CANCELLATION_NOT_ALLOWED`). Unpaid acceptance returns `409 PAYMENT_REQUIRED`. A repeated same-status call is treated as an illegal transition (strict state machine), not as a silent success.

### 3. `POST /api/riders/:id/location`

Rider's own JWT (or admin). Body `{"lat": 12.97, "lng": 77.59, "heading": 45, "speed_kmh": 22}`. `heading` and `speed_kmh` are optional.

- Updates the latest rider position in the SQLite **R*Tree** spatial index and `users` row on the Node build (indexed bounding-box table on the hosted D1 build).
- Sets the rider online and refreshes `last_seen_at`.
- The worker marks riders offline if their last ping is older than `RIDER_OFFLINE_SECONDS` (60 s default). Offline riders get no offers; their pending offers are expired and re-dispatched.
- After commit, any active order assigned to the rider gets an SSE `rider_location` event with a fresh ETA, and the worker is woken to check waiting orders.

### 4. `GET /api/riders/:id/offers`

Rider's own JWT (or admin). Exact response shape:

```json
{ "offers": [{ "offer_id": "off_...", "order_id": "ord_..." }] }
```

Only unexpired pending offers for orders that are still `READY` and unassigned are listed.

### 5. `POST /api/riders/:id/offers/:offerId/accept`

Rider's own JWT (or admin). Returns `200` with the assigned order as top-level fields **and** under `order`, plus `accepted: true`, `offer_id`:

```json
{
  "id": "ord_...", "status": "READY", "total": 25, "rider_id": "rid_...",
  "accepted": true, "offer_id": "off_...",
  "order": { "id": "ord_...", "status": "READY", "total": 25, "rider_id": "rid_..." }
}
```

Failures: `409 OFFER_EXPIRED`, `409 OFFER_ALREADY_ACCEPTED`, `409 ORDER_NOT_AVAILABLE`, `409 RIDER_OFFLINE`, `409 RIDER_AT_CAPACITY`, `404 OFFER_NOT_FOUND`, `403 FORBIDDEN`. The order stays `READY` with `dispatch_status: "ASSIGNED"` and `rider_id` set until pickup.

### 6. `GET /api/orders/:id`

Any authenticated actor who can see the order: customer owner, restaurant owner, assigned rider, or admin. Order JSON includes at least:

```json
{
  "id": "ord_...",
  "status": "READY",
  "total": 25,
  "currency": "USD",
  "payment_status": "PAID",
  "customer_id": "cus_...",
  "restaurant_id": "rst_...",
  "rider_id": null,
  "items": [{ "name": "Margherita Pizza", "quantity": 2, "price": 12.5 }],
  "pickup_location": {"lat": 12.9716, "lng": 77.5946},
  "delivery_location": {"lat": 12.9816, "lng": 77.6046, "address": "12 Main Street"},
  "dispatch_status": "OFFERED",
  "created_at": "...", "updated_at": "...",
  "accepted_at": "...", "ready_at": "...", "picked_up_at": null,
  "delivered_at": null, "cancelled_at": null, "cancel_reason": null
}
```

### 7. `GET /api/orders/:id/track` — live tracking over SSE

Same visibility rules as `GET /api/orders/:id`. Auth via `Authorization` header or `?token=`. Response is `text/event-stream`.

```bash
curl -N "$BASE/api/orders/$ORDER_ID/track?token=$CUSTOMER_TOKEN"
```

- The first event is immediately sent with `type: "snapshot"`.
- Every unnamed SSE `data:` message is one JSON object. Event types are `snapshot`, `order_update` and `rider_location`.
- `rider_location` is sent on every location ping for an order assigned to that rider.
- Order status changes, payment, offer/assignment changes and expiry updates send `order_update`.
- A `: ping` comment is sent every 15 seconds to keep proxies open.
- No named SSE `event:` field is used, so `EventSource.onmessage` receives all events.

Payload shape:

```json
{
  "type": "rider_location",
  "order_id": "ord_...",
  "status": "PICKED_UP",
  "order": { "...": "Order JSON" },
  "rider": {"id": "rid_...", "lat": 12.9796, "lng": 77.6006, "heading": 0, "speed_kmh": 20, "last_seen_at": "...", "online": true},
  "rider_location": {"lat": 12.9796, "lng": 77.6006, "heading": 0, "speed_kmh": 20, "updated_at": "..."},
  "eta": {"eta_seconds": 88, "eta_minutes": 1.5, "eta_at": "2026-12-24T07:00:37.315Z"},
  "eta_seconds": 88,
  "eta_minutes": 1.5,
  "eta_at": "2026-12-24T07:00:37.315Z",
  "timestamp": "..."
}
```

ETA is travel time, not a promise with prep time: before pickup it is rider → restaurant → customer; after pickup it is rider → customer. It uses the ping's `speed_kmh` when present, otherwise `RIDER_SPEED_KMH`. Each new ping recalculates it and pushes a new event. ETA and rider fields are `null` while no rider is assigned.

## Payment webhook

`POST /api/payments/webhook`

Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

Body:

```json
{
  "id": "evt_123",
  "type": "payment.succeeded",
  "data": { "order_id": "ord_...", "amount": 25 }
}
```

Signing example:

```js
import { createHmac } from 'node:crypto';

const secret = process.env.WEBHOOK_SECRET; // whsec_aiopen_r2_test in tests
const raw = JSON.stringify(event);
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
await fetch(`${BASE}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` },
  body: raw,
});
```

- The raw bytes are captured before JSON parsing and HMAC is verified with timing-safe comparison. Missing/bad signatures return `401 INVALID_SIGNATURE`.
- Processing is idempotent by event `id` and also by order payment state. A repeated event returns `200` with `duplicate: true`; it never applies twice.
- `payment.succeeded` sets `payment_status = "PAID"`, `paid_at` and `payment_amount`. The order remains `PLACED` until the restaurant accepts it. Acceptance (`PLACED → ACCEPTED`) is rejected until payment is `PAID`.
- Non-`payment.succeeded` events are verified, recorded and ignored (`ignored: true`).
- The webhook accepts the amount sent by the provider. The order total is always computed by the order API, never by the webhook.

## Dispatch design and safety

### Queue

- `POST .../status READY` inserts a row into `dispatch_jobs` inside the same SQLite transaction as the status change. It never picks a rider in the HTTP request.
- The worker polls the durable queue, claims jobs with `UPDATE ... RETURNING`, and deletes completed jobs. Jobs left in `processing` at startup are recovered to `queued`.
- If an order is `READY` but no rider is available, the worker marks it `SEARCHING`, requeues a retry after `DISPATCH_RETRY_MS`, and only republishes SSE when the dispatch state changes.
- A periodic recovery sweep re-enqueues any orphaned `READY` order that has no pending offer and no queued job.
- `POST .../accept` performs only the acceptance mutation; it is not a dispatch path. It wakes the worker for other waiting orders.

### Offer selection

1. Expire a pending offer if its 30 s deadline passed or its rider is offline.
2. Exclude every rider already offered this order.
3. Use the R*Tree bounding box for `DISPATCH_RADIUS_KM` around the restaurant, then exact haversine distance in JavaScript.
4. Keep riders that are online, have pinged within 60 s, and satisfy `active_orders + pending_offers < capacity`. Pending offers reserve seats.
5. Sort by distance, then reserved orders, then active orders, then rider id. Ties spread across equally near riders rather than piling every order on one rider.
6. Insert one pending offer with `expires_at = now + 30 s`.

### Why an order never goes to two riders

- Partial unique index `idx_offers_one_pending_per_order` on `offers(order_id) WHERE status = 'pending'`.
- Dispatch only runs in the single background worker; each attempt is an `IMMEDIATE` SQLite transaction.
- Accept is an `IMMEDIATE` transaction that checks the offer is pending, belongs to the rider, the rider is online, and the order is still `READY` with `rider_id IS NULL`, then updates offer + rider + order together. Any failure rolls back all of it.
- A second accept of the same offer gets `409 OFFER_ALREADY_ACCEPTED`.

### Why a rider never exceeds capacity

- The accept transaction increments capacity with a guarded predicate:
  `UPDATE users SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity AND online...`.
- If zero rows change, accept returns `409 RIDER_AT_CAPACITY`; the order is not assigned.
- Dispatch also reserves capacity for pending offers, so the normal path never over-offers a rider.
- `DELIVERED` and admin cancellation decrement `active_orders` in the same transaction as the status change.

### Rider locations and offline detection

The local Node build uses SQLite with an R*Tree spatial index. The hosted Freebuff Sites build uses D1 with an indexed `rider_geo` bounding-box table instead (D1 rejects R*Tree virtual tables). Rider pings update one `users` row and one `rider_geo` entry. A rider with `last_seen_at < now - 60 s` is marked offline by the worker; dispatch and offer listing also check freshness before the worker sweep runs.

For horizontal scale-out, the same module boundaries map directly to Redis GEO + Pub/Sub for locations/SSE and Postgres or Redis for the queue/atomic accept logic. The invariants are enforced in the database, not in process memory.

## Support AI and delay classification

### `POST /api/support/ask`

Any authenticated role. Body: `{"question": "Where is my order?", "order_id": "ord_..."}`. `question`, `message`, `query`, `text` or `prompt` is accepted for the question; `order_id` is optional (an `ord_...` id in the question is also detected). If no order id is given, the latest active order for that actor is used.

The support agent is a deterministic tool-calling orchestrator. It does not call an external LLM and cannot invent a status. It records each tool call and builds the answer from the results:

| Tool | Real data returned |
| --- | --- |
| `get_order_status` | Order status, payment status, rider id, dispatch state and timestamps |
| `get_rider_location` | Latest rider coordinates, online flag, speed and ping time |
| `classify_delay_reason` | Delay classification with reason codes, labels, detail and ETA |

Both "where is my order?" and "why is it late?" read the real order first. For example, a `READY` order with no rider answers "Order `ord_...` is READY. The food is ready, and we are still finding a rider for it." A `PICKED_UP` order includes the rider's real latitude/longitude and ETA. An unknown explicit order id returns `404 ORDER_NOT_FOUND`; an order owned by someone else returns `403 FORBIDDEN`.

Response fields: `answer`, `intent` (`where_is_my_order` or `why_is_it_late`), `order_id`, `status` (actual DB status or null), `order`, `rider`, `rider_location`, `eta_seconds`, `eta_minutes`, `eta_at`, `late`, `classification`, `delay_reasons`, `tools_used`, `tool_calls`.

### `GET /api/ops/delays` and `POST /api/ops/delays/classify` (admin only)

Classifies active orders for operations. The classifier uses real timestamps and offer records, never free text.

Delay reason codes: `PAYMENT_PENDING`, `RESTAURANT_NOT_ACCEPTED`, `RESTAURANT_PREPARING`, `SEARCHING_FOR_RIDER`, `OFFER_PENDING`, `NO_RIDER_ACCEPTED`, `AWAITING_PICKUP`, `RIDER_EN_ROUTE`, `DELIVERED`, `CANCELLED`.

Lateness windows: accept 2 min, prepare 15 min, pickup 3 min (or one expired offer timer when no rider accepted), delivery 30 min or ETA over 20 min. Each order gets a `primary_reason`, `primary_label`, `summary`, all `reasons`, `is_late` and `delay_minutes`. The ops response also includes `summary.by_reason` counts.

`GET /api/ops/delays` query options: `late_only=true`, `include_all=true` (include terminal orders), `limit=500`. `POST /api/ops/delays/classify` accepts `{"order_ids": [...]}` and/or `{"late_only": true}`.

Log in as the seeded admin:

```bash
curl -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"admin@tomato.local","password":"tomato-admin"}'
```

## Test hooks

### `POST /api/eval/actors`

Enabled by `EVAL_MODE` (set to `true` on the public deployment). Request:

```json
{
  "riders": 100,
  "restaurants": 20,
  "customers": 200,
  "near": {"lat": 12.9716, "lng": 77.5946},
  "rider_capacity": 2
}
```

Response (exact keys):

```json
{
  "riders": [{"id": "rid_...", "token": "eyJ...", "capacity": 2}],
  "restaurants": [{"id": "rst_...", "token": "eyJ..."}],
  "customers": [{"id": "cus_...", "token": "eyJ..."}]
}
```

Riders are created online at `near` with `last_seen_at = now`, so dispatch can find them immediately. Restaurants are at `near`. Tokens are normal JWTs valid for `JWT_TTL`. When `EVAL_MODE=false` the route returns `404 EVAL_DISABLED`.

### Faster local staff tests

`OFFER_TTL_SECONDS`, `RIDER_OFFLINE_SECONDS`, `WORKER_TICK_MS` and `DISPATCH_RETRY_MS` are configurable so tests can shorten timers. Defaults satisfy the required 30 s offer and 60 s offline rules.

## Tests

`npm test` runs Node's built-in test runner with `tsx` against in-memory SQLite databases and the real Fastify app + background worker.

Covered in `tests/dispatch-race.test.ts`:

1. Six parallel accepts of the same offer → exactly one `200`, five `409 OFFER_ALREADY_ACCEPTED`, one rider assignment.
2. One capacity-1 rider, two simultaneous accept calls against two live offers (the second offer is injected to adversarially create the race) → exactly one assignment and one `409 RIDER_AT_CAPACITY`. The worker also refuses to over-offer, and capacity frees after delivery.
3. Two riders at different distances → nearest gets the first offer, it is not offered in parallel to the second rider, expiry moves it to the next rider, the expired offer id is rejected, and the second rider can accept.
4. An accept that arrives after the offer deadline fails atomically and the order is re-offered.
5. Idempotent order creation, payload conflict on key reuse, payment gate before acceptance, invalid webhook signature, duplicate webhook idempotency, role checks, illegal state skip and late-cancellation rules.

## Simulator (G2)

With the server running:

```bash
BASE_URL=http://127.0.0.1:3000 WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
```

The script:

- creates 100 riders, 20 restaurants and 200 customers through `/api/eval/actors`;
- places 200 orders with unique idempotency keys;
- pays every order through signed webhooks;
- accepts and marks every order `READY`;
- pings all 100 riders every 5 seconds, moving idle riders around the city and assigned riders toward their drop-offs;
- polls rider offers, accepts, then drives `PICKED_UP` and `DELIVERED`;
- prints progress and a final delivered/assigned/picked-up/ping summary, and exits non-zero if any order is not delivered before the timeout.

A real run over the public tunnel delivered 200/200 orders with 100 riders in about 50 seconds; the same run against localhost finishes in about 9 seconds. The difference is tunnel latency. The simulator shortens pickup/delivery waits; production timers are not changed.

## Scaling notes

At 50,000 orders/day the order rate is about 0.6 orders/second, well within one process. The heavier load is rider pings: thousands of riders pinging every 5 seconds are hundreds to thousands of single-row R*Tree updates per second. This deployment uses one SQLite writer so it is simple, durable and race-safe, but a multi-replica production deployment should move locations and pub/sub to Redis and atomic assignment/queue coordination to Postgres or Redis. The HTTP modules, worker boundaries, idempotency, signatures and SSE payload contract do not depend on SQLite and can stay unchanged.
