import type { AuthUser } from '../auth.js';
import { AppError } from '../errors.js';
import { getOrderRow } from '../serializers.js';
import type { AppContext } from '../orders.js';
import type { OrderRow } from '../types.js';

export function canViewOrder(order: OrderRow, user: AuthUser): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return order.customer_id === user.id;
  if (user.role === 'restaurant') return order.restaurant_id === user.id;
  if (user.role === 'rider') return order.rider_id === user.id;
  return false;
}

export function requireVisibleOrder(ctx: AppContext, orderId: string, user: AuthUser): OrderRow {
  const order = getOrderRow(ctx.db, orderId);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'The order does not exist.');
  if (!canViewOrder(order, user)) {
    throw new AppError(403, 'FORBIDDEN', 'You are not allowed to view this order.');
  }
  return order;
}

export function truthy(value: unknown): boolean {
  return value === true || value === 'true' || value === '1' || value === 1 || value === 'yes';
}
