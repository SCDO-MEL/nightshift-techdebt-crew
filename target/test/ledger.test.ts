import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AuditLog,
  InventoryLedger,
  OrderService,
  calculateOrderPricing,
  validateSku,
} from "../src/index.js";

describe("Order & Inventory Ledger Service", () => {
  it("normalizes and validates SKUs", () => {
    const ok = validateSku("  sku-100  ");
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.value, "SKU-100");

    const bad = validateSku("x!");
    assert.equal(bad.ok, false);
  });

  it("calculates tiered bulk discounts, capped promo discounts, and tax", () => {
    const breakdown = calculateOrderPricing(
      [
        { sku: "WIDGET-01", quantity: 25, unitPriceCents: 4000 },
      ],
      { promoCode: "NIGHTSHIFT10", taxRateBps: 1000 },
    );
    // Subtotal: 100,000 cents; 7% bulk discount = 7,000; after bulk = 93,000
    // 10% promo = 9,300 capped at 5,000; taxable = 88,000; 10% tax = 8,800; total = 96,800
    assert.equal(breakdown.subtotalCents, 100_000);
    assert.equal(breakdown.bulkDiscountCents, 7_000);
    assert.equal(breakdown.promoDiscountCents, 5_000);
    assert.equal(breakdown.taxableCents, 88_000);
    assert.equal(breakdown.taxCents, 8_800);
    assert.equal(breakdown.totalCents, 96_800);
  });

  it("reserves, confirms, and cancels orders while maintaining inventory invariants", () => {
    const inventory = new InventoryLedger();
    const audit = new AuditLog();
    const orders = new OrderService(inventory, audit);

    inventory.addStock("SKU-ALPHA", 10, 3);
    inventory.addStock("SKU-BETA", 4, 5);

    const created = orders.createOrder({
      orderId: "ord-001",
      customerId: "cust-42",
      lines: [
        { sku: "SKU-ALPHA", quantity: 4, unitPriceCents: 2500 },
      ],
    });
    assert.equal(created.status, "PENDING");
    assert.equal(inventory.getStockSnapshot("SKU-ALPHA").available, 6);
    assert.equal(inventory.getStockSnapshot("SKU-ALPHA").reserved, 4);

    const confirmed = orders.confirmOrder("ord-001");
    assert.equal(confirmed.status, "CONFIRMED");
    assert.equal(inventory.getStockSnapshot("SKU-ALPHA").available, 6);
    assert.equal(inventory.getStockSnapshot("SKU-ALPHA").reserved, 0);

    const second = orders.createOrder({
      orderId: "ord-002",
      customerId: "cust-42",
      lines: [{ sku: "SKU-ALPHA", quantity: 4, unitPriceCents: 2500 }],
    });
    assert.equal(second.status, "PENDING");
    const cancelled = orders.cancelOrder("ord-002", "customer requested");
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(inventory.getStockSnapshot("SKU-ALPHA").available, 6);

    assert.deepEqual(
      inventory.listLowStockItems().map((item) => item.sku),
      ["SKU-BETA"],
    );
    assert.equal(audit.verifyChain(), true);
    assert.equal(audit.list("ORDER_CREATED").length, 2);
  });

  it("rejects orders with insufficient stock without partial reservation", () => {
    const inventory = new InventoryLedger();
    const audit = new AuditLog();
    const orders = new OrderService(inventory, audit);

    inventory.addStock("SKU-A", 5, 1);
    inventory.addStock("SKU-B", 1, 1);

    assert.throws(
      () =>
        orders.createOrder({
          orderId: "ord-fail",
          customerId: "cust-99",
          lines: [
            { sku: "SKU-A", quantity: 3, unitPriceCents: 1000 },
            { sku: "SKU-B", quantity: 2, unitPriceCents: 1000 },
          ],
        }),
      /Insufficient stock for SKU-B/,
    );
    assert.equal(inventory.getStockSnapshot("SKU-A").available, 5);
    assert.equal(inventory.getStockSnapshot("SKU-A").reserved, 0);
  });

  it("detects tampering in the SHA-256 audit hash chain", () => {
    const audit = new AuditLog();
    audit.append("STOCK_ADDED", "SKU-1", { quantity: 10 });
    audit.append("ORDER_CREATED", "ord-1", { totalCents: 5000 });
    assert.equal(audit.verifyChain(), true);

    const tampered = audit.list().map((entry, idx) =>
      idx === 0 ? { ...entry, action: "TAMPERED" } : entry,
    );
    assert.equal(audit.verifyChain(tampered), false);
  });
});
