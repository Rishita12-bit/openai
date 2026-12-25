import { Type } from '@sinclair/typebox';

export const NullableString = Type.Union([Type.String(), Type.Null()]);
export const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

export const ErrorSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.Any()),
  }),
});

export const IdParam = Type.Object({ id: Type.String({ minLength: 1, maxLength: 200 }) });
export const RiderOfferParams = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200 }),
  offerId: Type.String({ minLength: 1, maxLength: 200 }),
});
export const OrderParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 200 }) });

export const HealthResponse = Type.Object({
  ok: Type.Boolean(),
  service: Type.String(),
  time: Type.String(),
});

export const RegisterBody = Type.Object({
  role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
  name: Type.String({ minLength: 1, maxLength: 100 }),
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 8, maxLength: 200 }),
  capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
  lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
});

export const LoginBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 1, maxLength: 200 }),
});

export const ActorSchema = Type.Object({
  id: Type.String(),
  role: Type.String(),
  name: Type.String(),
  capacity: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
});

export const AuthResponse = Type.Object({
  token: Type.String(),
  actor: ActorSchema,
});

export const EvalActorsBody = Type.Object({
  riders: Type.Integer({ minimum: 0, maximum: 1000 }),
  restaurants: Type.Integer({ minimum: 0, maximum: 1000 }),
  customers: Type.Integer({ minimum: 0, maximum: 3000 }),
  near: Type.Object({
    lat: Type.Number({ minimum: -90, maximum: 90 }),
    lng: Type.Number({ minimum: -180, maximum: 180 }),
  }),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
});

export const EvalActorsResponse = Type.Object({
  riders: Type.Array(Type.Object({ id: Type.String(), token: Type.String(), capacity: Type.Number() })),
  restaurants: Type.Array(Type.Object({ id: Type.String(), token: Type.String() })),
  customers: Type.Array(Type.Object({ id: Type.String(), token: Type.String() })),
});

const LocationInput = Type.Object(
  {
    lat: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    lng: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    latitude: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    longitude: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    address: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: true },
);

const OrderItemInput = Type.Object(
  {
    menu_item_id: Type.Optional(Type.String()),
    menuItemId: Type.Optional(Type.String()),
    item_id: Type.Optional(Type.String()),
    name: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    quantity: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    qty: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    price: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    unit_price: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    unitPrice: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    amount: Type.Optional(Type.Union([Type.Number(), Type.String()])),
  },
  { additionalProperties: true },
);

export const CreateOrderBody = Type.Object(
  {
    restaurant_id: Type.Optional(Type.String()),
    restaurantId: Type.Optional(Type.String()),
    items: Type.Optional(Type.Array(OrderItemInput, { maxItems: 100 })),
    total: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    amount: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    delivery_location: Type.Optional(LocationInput),
    deliveryLocation: Type.Optional(LocationInput),
    dropoff: Type.Optional(LocationInput),
    dropoff_location: Type.Optional(LocationInput),
    dropoffLocation: Type.Optional(LocationInput),
    destination: Type.Optional(LocationInput),
    delivery_lat: Type.Optional(Type.Number()),
    delivery_lng: Type.Optional(Type.Number()),
    lat: Type.Optional(Type.Number()),
    lng: Type.Optional(Type.Number()),
    delivery_address: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), LocationInput])),
    address: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), LocationInput])),
    notes: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: true },
);

export const UpdateOrderStatusBody = Type.Object({
  status: Type.Union([
    Type.Literal('PLACED'),
    Type.Literal('ACCEPTED'),
    Type.Literal('READY'),
    Type.Literal('PICKED_UP'),
    Type.Literal('DELIVERED'),
    Type.Literal('CANCELLED'),
  ]),
  reason: Type.Optional(Type.String({ maxLength: 500 })),
  cancel_reason: Type.Optional(Type.String({ maxLength: 500 })),
});

export const RiderLocationBody = Type.Object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
  heading: Type.Optional(Type.Number({ minimum: -360, maximum: 360 })),
  speed_kmh: Type.Optional(Type.Number({ minimum: 0, maximum: 200 })),
});

export const RiderLocationResponse = Type.Object({
  rider_id: Type.String(),
  lat: Type.Number(),
  lng: Type.Number(),
  heading: NullableNumber,
  speed_kmh: NullableNumber,
  online: Type.Boolean(),
  last_seen_at: Type.String(),
  active_orders: Type.Number(),
  capacity: Type.Number(),
});

export const RiderProfileResponse = Type.Object({
  id: Type.String(),
  name: Type.String(),
  role: Type.String(),
  capacity: Type.Number(),
  active_orders: Type.Number(),
  online: Type.Boolean(),
  last_seen_at: NullableString,
  seconds_since_ping: NullableNumber,
  location: Type.Union([
    Type.Object({
      lat: Type.Number(),
      lng: Type.Number(),
      heading: NullableNumber,
      speed_kmh: NullableNumber,
    }),
    Type.Null(),
  ]),
});

export const OffersResponse = Type.Object({
  offers: Type.Array(
    Type.Object({
      offer_id: Type.String(),
      order_id: Type.String(),
    }),
  ),
});

const orderProperties = {
  id: Type.String(),
  status: Type.String(),
  total: Type.Number(),
  currency: Type.String(),
  payment_status: Type.String(),
  payment_amount: NullableNumber,
  paid_at: NullableString,
  customer_id: Type.String(),
  restaurant_id: Type.String(),
  rider_id: NullableString,
  items: Type.Array(
    Type.Object({
      name: Type.String(),
      quantity: Type.Number(),
      price: Type.Number(),
      menu_item_id: Type.Optional(Type.String()),
    }),
  ),
  pickup_location: Type.Object({ lat: Type.Number(), lng: Type.Number() }),
  delivery_location: Type.Object({
    lat: Type.Number(),
    lng: Type.Number(),
    address: NullableString,
  }),
  notes: NullableString,
  dispatch_status: Type.String(),
  created_at: Type.String(),
  updated_at: Type.String(),
  accepted_at: NullableString,
  ready_at: NullableString,
  picked_up_at: NullableString,
  delivered_at: NullableString,
  cancelled_at: NullableString,
  cancel_reason: NullableString,
};

export const OrderSchema = Type.Object(orderProperties);

export const AcceptOfferResponse = Type.Object({
  ...orderProperties,
  accepted: Type.Boolean(),
  offer_id: Type.String(),
  order: OrderSchema,
});

export const TrackQuery = Type.Object(
  {
    token: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

export const WebhookBody = Type.Object(
  {
    id: Type.Optional(Type.String()),
    type: Type.Optional(Type.String()),
    data: Type.Optional(
      Type.Object(
        {
          order_id: Type.Optional(Type.String()),
          amount: Type.Optional(Type.Union([Type.Number(), Type.String()])),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);

export const WebhookResponse = Type.Object({
  received: Type.Boolean(),
  event_id: Type.String(),
  type: Type.String(),
  order_id: NullableString,
  payment_status: NullableString,
  duplicate: Type.Boolean(),
  ignored: Type.Optional(Type.Boolean()),
});

export const SupportBody = Type.Object(
  {
    question: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    query: Type.Optional(Type.String()),
    text: Type.Optional(Type.String()),
    prompt: Type.Optional(Type.String()),
    order_id: Type.Optional(Type.String()),
    orderId: Type.Optional(Type.String()),
    orderID: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

export const SupportResponse = Type.Object({
  answer: Type.String(),
  intent: Type.String(),
  order_id: NullableString,
  status: NullableString,
  order: Type.Union([OrderSchema, Type.Null()]),
  rider: Type.Union([Type.Any(), Type.Null()]),
  rider_location: Type.Union([Type.Any(), Type.Null()]),
  eta_seconds: NullableNumber,
  eta_minutes: NullableNumber,
  eta_at: NullableString,
  late: Type.Union([Type.Boolean(), Type.Null()]),
  classification: Type.Union([Type.Any(), Type.Null()]),
  delay_reasons: Type.Array(Type.Any()),
  tools_used: Type.Array(Type.String()),
  tool_calls: Type.Array(Type.Any()),
});

export const OpsDelaysQuery = Type.Object(
  {
    late_only: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
    include_all: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
    limit: Type.Optional(Type.Union([Type.Integer(), Type.String()])),
  },
  { additionalProperties: true },
);

export const OpsClassifyBody = Type.Object(
  {
    order_ids: Type.Optional(Type.Array(Type.String())),
    late_only: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: true },
);
