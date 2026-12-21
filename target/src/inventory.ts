import { validateEntityId, validatePositiveInteger, validateSku } from "./validators.js";

export interface StockRecord {
  readonly sku: string;
  readonly available: number;
  readonly reserved: number;
  readonly reorderThreshold: number;
}

interface ReservationRecord {
  readonly orderId: string;
  readonly sku: string;
  readonly quantity: number;
}

export class InventoryLedger {
  private readonly items = new Map<string, { available: number; reserved: number; reorderThreshold: number }>();
  private readonly reservations = new Map<string, ReservationRecord[]>();

  addStock(rawSku: string, quantity: number, reorderThreshold = 5): StockRecord {
    const skuRes = validateSku(rawSku);
    if (!skuRes.ok) throw new Error(skuRes.error);
    const qtyRes = validatePositiveInteger(quantity, "quantity");
    if (!qtyRes.ok) throw new Error(qtyRes.error);
    if (!Number.isInteger(reorderThreshold) || reorderThreshold < 0) {
      throw new Error("Invalid reorderThreshold: must be a non-negative integer");
    }

    const existing = this.items.get(skuRes.value);
    if (existing) {
      existing.available += qtyRes.value;
      existing.reorderThreshold = reorderThreshold;
    } else {
      this.items.set(skuRes.value, {
        available: qtyRes.value,
        reserved: 0,
        reorderThreshold,
      });
    }
    return this.getStockSnapshot(skuRes.value);
  }

  getStockSnapshot(rawSku: string): StockRecord {
    const skuRes = validateSku(rawSku);
    if (!skuRes.ok) throw new Error(skuRes.error);
    const entry = this.items.get(skuRes.value);
    if (!entry) {
      return { sku: skuRes.value, available: 0, reserved: 0, reorderThreshold: 0 };
    }
    return {
      sku: skuRes.value,
      available: entry.available,
      reserved: entry.reserved,
      reorderThreshold: entry.reorderThreshold,
    };
  }

  reserveStock(rawOrderId: string, lines: readonly { readonly sku: string; readonly quantity: number }[]): void {
    const orderRes = validateEntityId(rawOrderId, "orderId");
    if (!orderRes.ok) throw new Error(orderRes.error);
    if (this.reservations.has(orderRes.value)) {
      throw new Error(`Order ${orderRes.value} already holds an active reservation`);
    }
    if (lines.length === 0) {
      throw new Error("Reservation must include at least one line item");
    }

    const aggregated = new Map<string, number>();
    for (const line of lines) {
      const skuRes = validateSku(line.sku);
      if (!skuRes.ok) throw new Error(skuRes.error);
      const qtyRes = validatePositiveInteger(line.quantity, "line quantity");
      if (!qtyRes.ok) throw new Error(qtyRes.error);
      aggregated.set(skuRes.value, (aggregated.get(skuRes.value) ?? 0) + qtyRes.value);
    }

    // Validate all SKUs have sufficient available stock before mutating state.
    for (const [sku, needed] of aggregated.entries()) {
      const entry = this.items.get(sku);
      if (!entry || entry.available < needed) {
        const have = entry?.available ?? 0;
        throw new Error(`Insufficient stock for ${sku}: requested ${needed}, available ${have}`);
      }
    }

    const records: ReservationRecord[] = [];
    for (const [sku, needed] of aggregated.entries()) {
      const entry = this.items.get(sku);
      if (entry) {
        entry.available -= needed;
        entry.reserved += needed;
        records.push({ orderId: orderRes.value, sku, quantity: needed });
      }
    }
    this.reservations.set(orderRes.value, records);
  }

  releaseReservation(rawOrderId: string): boolean {
    const orderRes = validateEntityId(rawOrderId, "orderId");
    if (!orderRes.ok) throw new Error(orderRes.error);
    const records = this.reservations.get(orderRes.value);
    if (!records) return false;

    for (const rec of records) {
      const entry = this.items.get(rec.sku);
      if (entry) {
        entry.reserved = Math.max(0, entry.reserved - rec.quantity);
        entry.available += rec.quantity;
      }
    }
    this.reservations.delete(orderRes.value);
    return true;
  }

  commitReservation(rawOrderId: string): boolean {
    const orderRes = validateEntityId(rawOrderId, "orderId");
    if (!orderRes.ok) throw new Error(orderRes.error);
    const records = this.reservations.get(orderRes.value);
    if (!records) return false;

    for (const rec of records) {
      const entry = this.items.get(rec.sku);
      if (entry) {
        entry.reserved = Math.max(0, entry.reserved - rec.quantity);
      }
    }
    this.reservations.delete(orderRes.value);
    return true;
  }

  listLowStockItems(): StockRecord[] {
    const low: StockRecord[] = [];
    for (const [sku, entry] of this.items.entries()) {
      if (entry.available <= entry.reorderThreshold) {
        low.push({
          sku,
          available: entry.available,
          reserved: entry.reserved,
          reorderThreshold: entry.reorderThreshold,
        });
      }
    }
    return low.sort((a, b) => a.sku.localeCompare(b.sku));
  }
}
