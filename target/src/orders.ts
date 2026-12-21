import { AuditLog } from "./audit.js";
import { InventoryLedger } from "./inventory.js";
import { calculateOrderPricing, type PricedLineInput, type PricingBreakdown } from "./pricing.js";
import { validateEntityId, validateSku } from "./validators.js";

export type OrderStatus = "PENDING" | "CONFIRMED" | "CANCELLED";

export interface OrderRecord {
  readonly orderId: string;
  readonly customerId: string;
  readonly lines: readonly PricedLineInput[];
  readonly pricing: PricingBreakdown;
  readonly status: OrderStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateOrderInput {
  readonly orderId: string;
  readonly customerId: string;
  readonly lines: readonly PricedLineInput[];
  readonly promoCode?: string;
  readonly taxRateBps?: number;
}

export class OrderService {
  private readonly orders = new Map<string, OrderRecord>();

  constructor(
    private readonly inventory: InventoryLedger,
    private readonly auditLog: AuditLog,
  ) {}

  createOrder(input: CreateOrderInput, now = new Date().toISOString()): OrderRecord {
    const orderRes = validateEntityId(input.orderId, "orderId");
    if (!orderRes.ok) throw new Error(orderRes.error);
    const customerRes = validateEntityId(input.customerId, "customerId");
    if (!customerRes.ok) throw new Error(customerRes.error);
    if (this.orders.has(orderRes.value)) {
      throw new Error(`Order ${orderRes.value} already exists`);
    }

    const normalizedLines: PricedLineInput[] = input.lines.map((line) => {
      const skuRes = validateSku(line.sku);
      if (!skuRes.ok) throw new Error(skuRes.error);
      return {
        sku: skuRes.value,
        quantity: line.quantity,
        unitPriceCents: line.unitPriceCents,
      };
    });

    const pricing = calculateOrderPricing(normalizedLines, {
      promoCode: input.promoCode,
      taxRateBps: input.taxRateBps,
    });

    this.inventory.reserveStock(
      orderRes.value,
      normalizedLines.map((line) => ({ sku: line.sku, quantity: line.quantity })),
    );

    const record: OrderRecord = {
      orderId: orderRes.value,
      customerId: customerRes.value,
      lines: normalizedLines,
      pricing,
      status: "PENDING",
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(record.orderId, record);
    this.auditLog.append(
      "ORDER_CREATED",
      record.orderId,
      { customerId: record.customerId, totalCents: pricing.totalCents, lineCount: normalizedLines.length },
      now,
    );
    return record;
  }

  confirmOrder(rawOrderId: string, now = new Date().toISOString()): OrderRecord {
    const existing = this.requireOrder(rawOrderId);
    if (existing.status !== "PENDING") {
      throw new Error(`Cannot confirm order ${existing.orderId} from status ${existing.status}`);
    }
    this.inventory.commitReservation(existing.orderId);
    const updated: OrderRecord = { ...existing, status: "CONFIRMED", updatedAt: now };
    this.orders.set(updated.orderId, updated);
    this.auditLog.append("ORDER_CONFIRMED", updated.orderId, { totalCents: updated.pricing.totalCents }, now);
    return updated;
  }

  cancelOrder(rawOrderId: string, reason: string, now = new Date().toISOString()): OrderRecord {
    const existing = this.requireOrder(rawOrderId);
    if (existing.status !== "PENDING") {
      throw new Error(`Cannot cancel order ${existing.orderId} from status ${existing.status}`);
    }
    this.inventory.releaseReservation(existing.orderId);
    const updated: OrderRecord = { ...existing, status: "CANCELLED", updatedAt: now };
    this.orders.set(updated.orderId, updated);
    this.auditLog.append("ORDER_CANCELLED", updated.orderId, { reason: reason.trim() || "unspecified" }, now);
    return updated;
  }

  getOrder(rawOrderId: string): OrderRecord | undefined {
    const orderRes = validateEntityId(rawOrderId, "orderId");
    if (!orderRes.ok) return undefined;
    return this.orders.get(orderRes.value);
  }

  listOrders(status?: OrderStatus): OrderRecord[] {
    const all = [...this.orders.values()];
    const filtered = status ? all.filter((order) => order.status === status) : all;
    return filtered.sort((a, b) => a.orderId.localeCompare(b.orderId));
  }

  private requireOrder(rawOrderId: string): OrderRecord {
    const existing = this.getOrder(rawOrderId);
    if (!existing) {
      throw new Error(`Order ${rawOrderId} not found`);
    }
    return existing;
  }
}
