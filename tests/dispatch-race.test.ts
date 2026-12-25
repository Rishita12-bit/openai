import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import {
  call,
  makeTestApp,
  NEAR,
  newEventId,
  sendWebhook,
  sleep,
  waitFor,
} from './helpers.js';

interface EvalActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

async function createActors(
  app: FastifyInstance,
  counts: { riders: number; restaurants?: number; customers: number; rider_capacity?: number },
): Promise<EvalActors> {
  const res = await call(app, {
    method: 'POST',
    url: '/api/eval/actors',
    body: {
      riders: counts.riders,
      restaurants: counts.restaurants ?? 1,
      customers: counts.customers,
      near: NEAR,
      rider_capacity: counts.rider_capacity ?? 2,
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as EvalActors;
}

async function createOrder(
  app: FastifyInstance,
  customerToken: string,
  restaurantId: string,
  key: string,
): Promise<any> {
  const res = await call(app, {
    method: 'POST',
    url: '/api/orders',
    token: customerToken,
    headers: { 'idempotency-key': key },
    body: {
      restaurant_id: restaurantId,
      items: [{ name: 'Margherita Pizza', quantity: 1, price: 12.5 }],
      delivery_location: { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01 },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function makeReadyOrder(
  app: FastifyInstance,
  actors: EvalActors,
  customerIndex: number,
  key: string,
): Promise<any> {
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[customerIndex];
  const order = await createOrder(app, customer.token, restaurant.id, key);

  const paid = await sendWebhook(app, {
    id: newEventId(),
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));

  const accepted = await call(app, {
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

  const ready = await call(app, {
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    token: restaurant.token,
    body: { status: 'READY' },
  });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return ready.body;
}

async function getOffers(app: FastifyInstance, riderId: string, token: string): Promise<Array<{ offer_id: string; order_id: string }>> {
  const res = await call(app, { url: `/api/riders/${riderId}/offers`, token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.offers;
}

test('G1: parallel accepts of the same offer produce exactly one assignment', async (t) => {
  const { app } = await makeTestApp({ OFFER_TTL_SECONDS: '5' });
  t.after(async () => app.close());

  const actors = await createActors(app, { riders: 1, customers: 1, rider_capacity: 2 });
  const rider = actors.riders[0];
  const order = await makeReadyOrder(app, actors, 0, 'race-same-offer');

  const offers = await waitFor(
    async () => {
      const current = await getOffers(app, rider.id, rider.token);
      return current.length > 0 ? current : null;
    },
    3000,
    'first offer',
  );
  assert.equal(offers.length, 1);
  const offer = offers[0];

  const attempts = await Promise.all(
    Array.from({ length: 6 }, () =>
      call(app, {
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
        token: rider.token,
      }),
    ),
  );
  const successes = attempts.filter((r) => r.status === 200);
  const conflicts = attempts.filter((r) => r.status === 409);
  assert.equal(successes.length, 1, `statuses: ${attempts.map((r) => r.status).join(',')}`);
  assert.equal(conflicts.length, 5);
  for (const conflict of conflicts) {
    assert.equal(conflict.body.error.code, 'OFFER_ALREADY_ACCEPTED');
  }
  assert.equal(successes[0].body.id, order.id);
  assert.equal(successes[0].body.rider_id, rider.id);
  assert.equal(successes[0].body.order.rider_id, rider.id);

  const finalOrder = await call(app, {
    url: `/api/orders/${order.id}`,
    token: actors.customers[0].token,
  });
  assert.equal(finalOrder.status, 200);
  assert.equal(finalOrder.body.rider_id, rider.id);

  const profile = await call(app, { url: `/api/riders/${rider.id}`, token: rider.token });
  assert.equal(profile.status, 200);
  assert.equal(profile.body.active_orders, 1);
  assert.equal(profile.body.capacity, 2);

  const after = await getOffers(app, rider.id, rider.token);
  assert.equal(after.length, 0);
});

test('G1: rider capacity is never exceeded by parallel accepts, and capacity frees on delivery', async (t) => {
  const { app, ctx } = await makeTestApp({ OFFER_TTL_SECONDS: '10' });
  t.after(async () => app.close());

  const actors = await createActors(app, { riders: 1, customers: 2, rider_capacity: 1 });
  const rider = actors.riders[0];
  const first = await makeReadyOrder(app, actors, 0, 'race-capacity-1');
  const second = await makeReadyOrder(app, actors, 1, 'race-capacity-2');

  // The dispatcher reserves a seat for each pending offer, so a capacity-1
  // rider gets only one live offer at a time.
  const firstOffer = await waitFor(
    async () => {
      const list = await getOffers(app, rider.id, rider.token);
      return list[0] ?? null;
    },
    3000,
    'the one reserved offer',
  );
  await sleep(120);
  const reservedOffers = await getOffers(app, rider.id, rider.token);
  assert.equal(reservedOffers.length, 1, 'dispatcher must not over-offer a rider');
  const offeredOrderId = firstOffer.order_id;
  const secondOrder = offeredOrderId === first.id ? second : first;

  // Adversarial setup for the race: inject a second pending offer for the
  // same rider, as a buggy or concurrent dispatcher could. The atomic accept
  // guard must still prevent a capacity overflow.
  const now = Date.now();
  const secondOffer = { offer_id: `off_extra_${now}`, order_id: secondOrder.id };
  ctx.db
    .prepare(
      `INSERT INTO offers (id, order_id, rider_id, status, expires_at, created_at, responded_at)
       VALUES (?, ?, ?, 'pending', ?, ?, NULL)`,
    )
    .run(secondOffer.offer_id, secondOrder.id, rider.id, now + 10000, now);

  const [a, b] = await Promise.all([
    call(app, {
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${firstOffer.offer_id}/accept`,
      token: rider.token,
    }),
    call(app, {
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${secondOffer.offer_id}/accept`,
      token: rider.token,
    }),
  ]);
  const results = [
    { res: a, orderId: firstOffer.order_id, offerId: firstOffer.offer_id },
    { res: b, orderId: secondOffer.order_id, offerId: secondOffer.offer_id },
  ];
  const won = results.filter((r) => r.res.status === 200);
  const lost = results.filter((r) => r.res.status === 409);
  assert.equal(won.length, 1, `statuses: ${a.status}, ${b.status}`);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].res.body.error.code, 'RIDER_AT_CAPACITY');

  const profileAtCapacity = await call(app, { url: `/api/riders/${rider.id}`, token: rider.token });
  assert.equal(profileAtCapacity.body.active_orders, 1);
  assert.equal(profileAtCapacity.body.capacity, 1);

  const orderStates = await Promise.all(
    [
      call(app, { url: `/api/orders/${first.id}`, token: actors.customers[0].token }).then((r) => r.body),
      call(app, { url: `/api/orders/${second.id}`, token: actors.customers[1].token }).then((r) => r.body),
    ],
  );
  assert.equal(orderStates.filter((o) => o.rider_id === rider.id).length, 1);
  assert.equal(orderStates.filter((o) => o.rider_id === null).length, 1);

  // Deliver the won order. The loser's offer is still pending and now fits.
  const wonOrderId = won[0].orderId;
  const picked = await call(app, {
    method: 'POST',
    url: `/api/orders/${wonOrderId}/status`,
    token: rider.token,
    body: { status: 'PICKED_UP' },
  });
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const delivered = await call(app, {
    method: 'POST',
    url: `/api/orders/${wonOrderId}/status`,
    token: rider.token,
    body: { status: 'DELIVERED' },
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));

  const profileFree = await call(app, { url: `/api/riders/${rider.id}`, token: rider.token });
  assert.equal(profileFree.body.active_orders, 0);

  const retry = await call(app, {
    method: 'POST',
    url: `/api/riders/${rider.id}/offers/${lost[0].offerId}/accept`,
    token: rider.token,
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.id, lost[0].orderId);
  assert.equal(retry.body.rider_id, rider.id);

  const profileAfter = await call(app, { url: `/api/riders/${rider.id}`, token: rider.token });
  assert.equal(profileAfter.body.active_orders, 1);
});

test('G1: an expired offer moves to the next nearest rider', async (t) => {
  const { app } = await makeTestApp({
    OFFER_TTL_SECONDS: '0.4',
    WORKER_TICK_MS: '10',
    DISPATCH_RETRY_MS: '30',
  });
  t.after(async () => app.close());

  const actors = await createActors(app, { riders: 2, customers: 1, rider_capacity: 2 });
  const riderA = actors.riders[0];
  const riderB = actors.riders[1];

  // Rider A is ~110 m from the restaurant, rider B is ~2.2 km away.
  const pingA = await call(app, {
    method: 'POST',
    url: `/api/riders/${riderA.id}/location`,
    token: riderA.token,
    body: { lat: NEAR.lat + 0.001, lng: NEAR.lng },
  });
  assert.equal(pingA.status, 200, JSON.stringify(pingA.body));
  const pingB = await call(app, {
    method: 'POST',
    url: `/api/riders/${riderB.id}/location`,
    token: riderB.token,
    body: { lat: NEAR.lat + 0.02, lng: NEAR.lng },
  });
  assert.equal(pingB.status, 200, JSON.stringify(pingB.body));

  const order = await makeReadyOrder(app, actors, 0, 'expiry-next-rider');

  const offerA = await waitFor(
    async () => {
      const list = await getOffers(app, riderA.id, riderA.token);
      return list.find((o) => o.order_id === order.id) ?? null;
    },
    3000,
    'offer for nearest rider A',
  );
  assert.ok(offerA);
  // Rider B must not receive a parallel offer for the same order.
  assert.equal((await getOffers(app, riderB.id, riderB.token)).length, 0);

  // Wait for the 400 ms offer to expire and be re-offered to rider B.
  const offerB = await waitFor(
    async () => {
      const list = await getOffers(app, riderB.id, riderB.token);
      return list.find((o) => o.order_id === order.id) ?? null;
    },
    4000,
    'offer for next rider B',
  );
  assert.ok(offerB);
  assert.notEqual(offerA.offer_id, offerB.offer_id);
  assert.equal((await getOffers(app, riderA.id, riderA.token)).length, 0);

  // The expired offer id must not be acceptable anymore.
  const lateAccept = await call(app, {
    method: 'POST',
    url: `/api/riders/${riderA.id}/offers/${offerA.offer_id}/accept`,
    token: riderA.token,
  });
  assert.equal(lateAccept.status, 409);
  assert.equal(lateAccept.body.error.code, 'OFFER_EXPIRED');

  const accepted = await call(app, {
    method: 'POST',
    url: `/api/riders/${riderB.id}/offers/${offerB.offer_id}/accept`,
    token: riderB.token,
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.id, order.id);
  assert.equal(accepted.body.rider_id, riderB.id);

  const profileA = await call(app, { url: `/api/riders/${riderA.id}`, token: riderA.token });
  const profileB = await call(app, { url: `/api/riders/${riderB.id}`, token: riderB.token });
  assert.equal(profileA.body.active_orders, 0);
  assert.equal(profileB.body.active_orders, 1);
});

test('G1: a stale offer fails accept atomically and is re-offered', async (t) => {
  const { app } = await makeTestApp({ OFFER_TTL_SECONDS: '0.3' });
  t.after(async () => app.close());

  const actors = await createActors(app, { riders: 2, customers: 1, rider_capacity: 1 });
  const riderA = actors.riders[0];
  await call(app, {
    method: 'POST',
    url: `/api/riders/${riderA.id}/location`,
    token: riderA.token,
    body: { lat: NEAR.lat + 0.001, lng: NEAR.lng },
  });
  const riderB = actors.riders[1];
  await call(app, {
    method: 'POST',
    url: `/api/riders/${riderB.id}/location`,
    token: riderB.token,
    body: { lat: NEAR.lat + 0.003, lng: NEAR.lng },
  });

  const order = await makeReadyOrder(app, actors, 0, 'stale-accept');
  const offerA = await waitFor(async () => {
    const list = await getOffers(app, riderA.id, riderA.token);
    return list.find((o) => o.order_id === order.id) ?? null;
  }, 3000, 'offer A');
  assert.ok(offerA);

  // Wait beyond the 300 ms TTL so the accept itself sees an expired offer.
  await sleep(380);
  const expired = await call(app, {
    method: 'POST',
    url: `/api/riders/${riderA.id}/offers/${offerA.offer_id}/accept`,
    token: riderA.token,
  });
  assert.equal(expired.status, 409);
  assert.ok(['OFFER_EXPIRED', 'OFFER_NOT_ACTIVE'].includes(expired.body.error.code), JSON.stringify(expired.body));

  const offerB = await waitFor(async () => {
    const list = await getOffers(app, riderB.id, riderB.token);
    return list.find((o) => o.order_id === order.id) ?? null;
  }, 4000, 'offer B');
  assert.ok(offerB);
  const accepted = await call(app, {
    method: 'POST',
    url: `/api/riders/${riderB.id}/offers/${offerB.offer_id}/accept`,
    token: riderB.token,
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
});

test('M2/M6: idempotent order creation, payment gate, signed webhook idempotency and role checks', async (t) => {
  const { app } = await makeTestApp();
  t.after(async () => app.close());

  const actors = await createActors(app, { riders: 2, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const body = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Pasta', quantity: 2, price: 8.25 }],
    delivery_location: { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01 },
  };

  const missingKey = await call(app, { method: 'POST', url: '/api/orders', token: customer.token, body });
  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.body.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal(typeof missingKey.body.error.message, 'string');

  const first = await call(app, {
    method: 'POST',
    url: '/api/orders',
    token: customer.token,
    headers: { 'idempotency-key': 'idem-key-1' },
    body,
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.status, 'PLACED');
  assert.equal(first.body.total, 16.5);
  assert.equal(first.body.payment_status, 'PENDING');

  const replay = await call(app, {
    method: 'POST',
    url: '/api/orders',
    token: customer.token,
    headers: { 'idempotency-key': 'idem-key-1' },
    body,
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.id, first.body.id);
  assert.equal(replay.headers['idempotency-replayed'], 'true');

  const conflict = await call(app, {
    method: 'POST',
    url: '/api/orders',
    token: customer.token,
    headers: { 'idempotency-key': 'idem-key-1' },
    body: { ...body, items: [{ name: 'Pasta', quantity: 1, price: 8.25 }] },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_KEY_REUSED');

  // Unpaid order cannot be accepted.
  const unpaidAccept = await call(app, {
    method: 'POST',
    url: `/api/orders/${first.body.id}/status`,
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(unpaidAccept.status, 409);
  assert.equal(unpaidAccept.body.error.code, 'PAYMENT_REQUIRED');

  const webhook = {
    id: newEventId(),
    type: 'payment.succeeded',
    data: { order_id: first.body.id, amount: first.body.total },
  };

  // Bad signature must not mark the order paid.
  const badSignature = await sendWebhook(app, webhook, 'wrong-secret');
  assert.equal(badSignature.status, 401);
  assert.equal(badSignature.body.error.code, 'INVALID_SIGNATURE');

  const paid = await sendWebhook(app, webhook);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.payment_status, 'PAID');
  assert.equal(paid.body.duplicate, false);

  // Same event id again is idempotent.
  const duplicate = await sendWebhook(app, webhook);
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.payment_status, 'PAID');

  const afterPay = await call(app, { url: `/api/orders/${first.body.id}`, token: customer.token });
  assert.equal(afterPay.body.payment_status, 'PAID');
  assert.equal(afterPay.body.payment_amount, first.body.total);

  // Wrong role cannot update a status.
  const customerAccept = await call(app, {
    method: 'POST',
    url: `/api/orders/${first.body.id}/status`,
    token: customer.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(customerAccept.status, 403);
  assert.equal(customerAccept.body.error.code, 'FORBIDDEN');

  // Illegal skip PLACED -> READY is rejected.
  const skip = await call(app, {
    method: 'POST',
    url: `/api/orders/${first.body.id}/status`,
    token: restaurant.token,
    body: { status: 'READY' },
  });
  assert.equal(skip.status, 409);
  assert.equal(skip.body.error.code, 'INVALID_TRANSITION');

  const accepted = await call(app, {
    method: 'POST',
    url: `/api/orders/${first.body.id}/status`,
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.status, 'ACCEPTED');

  const ready = await call(app, {
    method: 'POST',
    url: `/api/orders/${first.body.id}/status`,
    token: restaurant.token,
    body: { status: 'READY' },
  });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.equal(ready.body.status, 'READY');

  // Customers cannot cancel after READY.
  const lateCancel = await call(app, {
    method: 'POST',
    url: `/api/orders/${first.body.id}/status`,
    token: customer.token,
    body: { status: 'CANCELLED', reason: 'too late' },
  });
  assert.equal(lateCancel.status, 409);
  assert.equal(lateCancel.body.error.code, 'CANCELLATION_NOT_ALLOWED');

  // Another customer cannot read the order.
  const otherActors = await createActors(app, { riders: 0, restaurants: 0, customers: 1 });
  const forbidden = await call(app, {
    url: `/api/orders/${first.body.id}`,
    token: otherActors.customers[0].token,
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
});
