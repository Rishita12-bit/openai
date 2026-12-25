export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export const ROLES: readonly Role[] = ['customer', 'restaurant', 'rider', 'admin'];

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export const ORDER_STATUSES: readonly OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

export type PaymentStatus = 'PENDING' | 'PAID';
export type DispatchStatus =
  | 'NOT_READY'
  | 'SEARCHING'
  | 'OFFERED'
  | 'ASSIGNED'
  | 'CANCELLED'
  | 'DELIVERED';

export interface UserRow {
  id: string;
  role: Role;
  name: string;
  email: string;
  password_hash: string | null;
  capacity: number | null;
  lat: number | null;
  lng: number | null;
  is_online: number;
  last_seen_at: number | null;
  heading: number | null;
  speed_kmh: number | null;
  active_orders: number;
  created_at: number;
  geo_id?: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  payment_amount: number | null;
  paid_at: number | null;
  total: number;
  currency: string;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  notes: string | null;
  rider_id: string | null;
  dispatch_status: DispatchStatus;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'pending' | 'accepted' | 'expired' | 'superseded';
  expires_at: number;
  created_at: number;
  responded_at: number | null;
}

export interface DispatchJobRow {
  id: number;
  type: string;
  order_id: string | null;
  run_at: number;
  status: 'queued' | 'processing';
  attempts: number;
  locked_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StoredOrderItem {
  name: string;
  quantity: number;
  price: number;
  menu_item_id?: string;
}

export interface OfferView {
  offer_id: string;
  order_id: string;
}
