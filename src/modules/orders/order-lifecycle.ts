import {
  ActivityLogItem,
  Category,
  NotificationItem,
  Order,
  OrderStatus,
  PaymentStatus,
  Product,
  Promotion,
  StockAdjustment,
  OrderTimelineEvent,
} from "@/types/admin";
import { generateId } from "@/lib/utils";
import {
  doesPromotionScopeProduct,
  evaluatePromotionStockout,
  matchesCategoryTarget,
} from "@/modules/catalog/catalog-sync";

export interface OrderTransitionResult {
  updatedOrder: Order;
  updatedProducts: Product[];
  newAdjustments: StockAdjustment[];
  timelineNote: string;
}

export interface OrderMutationResult {
  updatedOrder: Order;
  updatedProducts: Product[];
  newAdjustments: StockAdjustment[];
  newNotifications: NotificationItem[];
  newActivity?: ActivityLogItem;
  timelineNote: string;
  updatedPromotions?: Promotion[];
}

export interface PaymentSettlementInput {
  status?: PaymentStatus;
  reference?: string;
}

export interface OrderUpdateExecutionInput {
  orderStatus?: OrderStatus;
  paymentStatus?: PaymentStatus;
  transactionReference?: string;
  note?: string;
}

export interface OrderUpdateExecutionOptions {
  actorName: string;
  lowStockAlertEnabled?: boolean;
  promotions?: Promotion[];
  categories?: Category[];
}

/**
 * Transitions an order to a new status.
 * Enforces domain invariants:
 * - Cancelling an order automatically restores inventory for product quantities.
 * - Stock restoration generates immutable StockAdjustment audit entries.
 * - Appends a structured OrderTimelineEvent.
 */
export function transitionOrderStatus(
  order: Order,
  targetStatus: OrderStatus,
  currentProducts: Product[],
  actorName: string,
  note?: string
): OrderTransitionResult {
  const now = new Date().toISOString();
  if (order.orderStatus === targetStatus) {
    return {
      updatedOrder: order,
      updatedProducts: currentProducts,
      newAdjustments: [],
      timelineNote: note || `Order remains ${targetStatus}`,
    };
  }

  const prevStatus = order.orderStatus;
  let updatedProducts = [...currentProducts];
  const newAdjustments: StockAdjustment[] = [];

  // Invariant: If transitioning to Cancelled from non-cancelled, restore stock
  if (targetStatus === "Cancelled" && prevStatus !== "Cancelled") {
    updatedProducts = updatedProducts.map((p) => {
      const itemsForProduct = order.items.filter((item) => item.productId === p.id);
      if (itemsForProduct.length === 0) return p;

      let stockIncrement = 0;

      for (const item of itemsForProduct) {
        stockIncrement += item.quantity;

        newAdjustments.push({
          id: generateId("stk"),
          productId: p.id,
          productName: p.name,
          sku: item.sku || p.sku,
          type: "increase",
          quantity: item.quantity,
          previousStock: p.stock,
          newStock: p.stock + item.quantity,
          reason: `Order ${order.reference} Cancelled - Stock Restored`,
          performedBy: actorName,
          createdAt: now,
        });
      }

      return {
        ...p,
        stock: p.stock + stockIncrement,
        updatedAt: now,
      };
    });
  }

  const defaultNote =
    targetStatus === "Cancelled"
      ? `Order cancelled. Stock restored to inventory.`
      : `Status updated to ${targetStatus}`;

  const eventNote = note?.trim() || defaultNote;

  const timelineEvent: OrderTimelineEvent = {
    status: targetStatus,
    timestamp: now,
    note: eventNote,
    actor: actorName,
  };

  const updatedOrder: Order = {
    ...order,
    orderStatus: targetStatus,
    timeline: [timelineEvent, ...(order.timeline || [])],
    updatedAt: now,
  };

  return {
    updatedOrder,
    updatedProducts,
    newAdjustments,
    timelineNote: eventNote,
  };
}

/**
 * Settles payment updates and gateway transaction references.
 */
export function settleOrderPayment(
  order: Order,
  settlement: PaymentSettlementInput,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _actorName?: string
): Order {
  const now = new Date().toISOString();
  const updatedOrder: Order = {
    ...order,
    updatedAt: now,
  };

  if (settlement.status) {
    updatedOrder.paymentStatus = settlement.status;
  }

  if (settlement.reference !== undefined) {
    updatedOrder.transactionReference = settlement.reference.trim() || undefined;
  }

  return updatedOrder;
}

/**
 * Returns true if the order currently counts toward a promotion's redemption quota.
 * Option A (Paid-Only Quota): Only confirmed/paid, non-cancelled/expired/failed orders consume quota.
 */
export function isOrderQuotaCounted(
  order: Pick<Order, "orderStatus" | "paymentStatus">
): boolean {
  if (
    order.orderStatus === "Cancelled" ||
    order.orderStatus === "Expired" ||
    order.paymentStatus === "Cancelled" ||
    order.paymentStatus === "Expired" ||
    order.paymentStatus === "Failed"
  ) {
    return false;
  }
  return order.paymentStatus === "Paid" || order.orderStatus === "Shipped";
}

/**
 * Deep Domain Orchestrator:
 * Executes order updates with complete invariant enforcement:
 * 1. Status transitions with automatic stock restoration.
 * 2. Sold-count adjustment for delivered orders.
 * 3. Low stock and out-of-stock notification triggers.
 * 4. Audit activity logging and timeline event logging.
 * 5. Payment status and transaction reference settlement.
 * 6. Promotion quota synchronization & stockout re-evaluation.
 */
export function executeOrderUpdate(
  order: Order,
  input: OrderUpdateExecutionInput,
  currentProducts: Product[],
  options: OrderUpdateExecutionOptions
): OrderMutationResult {
  const now = new Date().toISOString();
  const wasQuotaCounted = isOrderQuotaCounted(order);
  let workingOrder: Order = { ...order };
  let workingProducts: Product[] = [...currentProducts];
  let workingPromotions: Promotion[] | undefined = options.promotions
    ? [...options.promotions]
    : undefined;
  const newAdjustments: StockAdjustment[] = [];
  const newNotifications: NotificationItem[] = [];
  let newActivity: ActivityLogItem | undefined;
  let timelineNote = "";

  const actor = options.actorName || "Admin Staff";

  // 1. Order Status Transition
  if (input.orderStatus && input.orderStatus !== workingOrder.orderStatus) {
    const prevStatus = workingOrder.orderStatus;
    const transition = transitionOrderStatus(
      workingOrder,
      input.orderStatus,
      workingProducts,
      actor,
      input.note
    );

    workingOrder = transition.updatedOrder;
    workingProducts = transition.updatedProducts;
    newAdjustments.push(...transition.newAdjustments);
    timelineNote = transition.timelineNote;

    // Invariant: Transitioning to Shipped increments soldCount
    if ((prevStatus === "Shipped") !== (input.orderStatus === "Shipped")) {
      const delta = input.orderStatus === "Shipped" ? 1 : -1;
      workingProducts = workingProducts.map((p) => {
        const qty = workingOrder.items
          .filter((i) => i.productId === p.id)
          .reduce((sum, i) => sum + i.quantity, 0);
        if (qty === 0) return p;
        return {
          ...p,
          soldCount: Math.max(0, p.soldCount + delta * qty),
          updatedAt: now,
        };
      });
    }

    // Low stock / Out of stock notification evaluation
    if (options.lowStockAlertEnabled) {
      for (const updatedProduct of workingProducts) {
        const previousProduct = currentProducts.find((p) => p.id === updatedProduct.id);
        if (!previousProduct) continue;

        if (updatedProduct.stock === 0 && previousProduct.stock > 0) {
          newNotifications.push({
            id: generateId("notif"),
            type: "stock",
            title: `Out of stock — ${updatedProduct.name}`,
            message: `${updatedProduct.name} (${updatedProduct.sku}) is out of stock.`,
            href: "/admin/inventory",
            read: false,
            createdAt: now,
          });
        } else if (
          updatedProduct.stock > 0 &&
          updatedProduct.stock <= updatedProduct.lowStockThreshold &&
          previousProduct.stock > updatedProduct.lowStockThreshold
        ) {
          newNotifications.push({
            id: generateId("notif"),
            type: "stock",
            title: `Low stock — ${updatedProduct.name}`,
            message: `${updatedProduct.name} has only ${updatedProduct.stock} units remaining (threshold ${updatedProduct.lowStockThreshold}).`,
            href: "/admin/inventory",
            read: false,
            createdAt: now,
          });
        }
      }
    }

    // Order status notification
    newNotifications.push({
      id: generateId("notif"),
      type: "order",
      title: `Order ${workingOrder.reference} ${input.orderStatus}`,
      message:
        transition.timelineNote ||
        `${workingOrder.customerName}'s order is now ${input.orderStatus}${
          input.orderStatus === "Cancelled" ? " and stock has been restored" : ""
        }.`,
      href: `/admin/orders/${workingOrder.id}`,
      read: false,
      createdAt: now,
    });

    // Activity log entry
    newActivity = {
      id: generateId("act"),
      action: `Order ${input.orderStatus}`,
      detail: `${workingOrder.reference} updated to ${input.orderStatus}`,
      category: "order",
      actor,
      timestamp: now,
    };

    // Invariant: Cash on Delivery automatically settles to Paid when order is Shipped
    if (
      input.orderStatus === "Shipped" &&
      workingOrder.paymentMethod === "Cash on Delivery" &&
      workingOrder.paymentStatus === "Pending" &&
      !input.paymentStatus
    ) {
      workingOrder = settleOrderPayment(
        workingOrder,
        { status: "Paid" }
      );
      const codSettledNote = "Payment auto-settled: Cash on Delivery collected upon transit / dispatch";
      workingOrder.timeline = [
        {
          status: "Shipped",
          timestamp: now,
          note: codSettledNote,
          actor,
        },
        ...(workingOrder.timeline || []),
      ];
    }
  }

  // 2. Payment Status Settlement
  if (input.paymentStatus && input.paymentStatus !== workingOrder.paymentStatus) {
    workingOrder = settleOrderPayment(
      workingOrder,
      { status: input.paymentStatus },
      actor
    );

    if (input.paymentStatus === "Failed") {
      const failNote = input.note?.trim()
        ? `Payment marked as Failed: ${input.note.trim()}`
        : "Payment marked as Failed";
      workingOrder.timeline = [
        {
          status: workingOrder.orderStatus,
          timestamp: now,
          note: failNote,
          actor,
        },
        ...(workingOrder.timeline || []),
      ];
    }

    newActivity = {
      id: generateId("act"),
      action: "Payment Status Updated",
      detail: `${workingOrder.reference} payment marked as ${input.paymentStatus}`,
      category: "order",
      actor,
      timestamp: now,
    };
  }

  // 3. Payment Reference Update
  if (input.transactionReference !== undefined) {
    workingOrder = settleOrderPayment(
      workingOrder,
      { reference: input.transactionReference },
      actor
    );
  }

  // 4. Promotion Quota & Stockout Synchronization across all order/payment transitions
  if (workingPromotions) {
    const isNowQuotaCounted = isOrderQuotaCounted(workingOrder);
    const quotaDelta = (isNowQuotaCounted ? 1 : 0) - (wasQuotaCounted ? 1 : 0);
    const restoredProductIds = new Set(newAdjustments.map((adj) => adj.productId));
    const restoredProducts = workingProducts.filter((p) =>
      restoredProductIds.has(p.id)
    );

    if (quotaDelta !== 0 || restoredProducts.length > 0) {
      const targetPromoId = workingOrder.appliedPromotionId;
      const targetCode = workingOrder.promoCode?.trim().toUpperCase();

      workingPromotions = workingPromotions.map((promo) => {
        const matchesId = Boolean(targetPromoId && promo.id === targetPromoId);
        const matchesCode = Boolean(
          targetCode && promo.code && promo.code.trim().toUpperCase() === targetCode
        );
        const affectsPromoScope =
          restoredProducts.length > 0 &&
          restoredProducts.some((p) =>
            doesPromotionScopeProduct(promo, p, options.categories)
          );

        const nextCount =
          (matchesId || matchesCode) && quotaDelta !== 0
            ? Math.max(0, (promo.usageCount ?? 0) + quotaDelta)
            : promo.usageCount;
        const nextOutOfStock = affectsPromoScope
          ? evaluatePromotionStockout(promo, workingProducts, options.categories)
          : promo.isOutOfStock;

        if (
          nextCount !== promo.usageCount ||
          nextOutOfStock !== promo.isOutOfStock
        ) {
          return {
            ...promo,
            usageCount: nextCount,
            isOutOfStock: nextOutOfStock,
            updatedAt: now,
          };
        }

        return promo;
      });
    }
  }

  return {
    updatedOrder: workingOrder,
    updatedProducts: workingProducts,
    newAdjustments,
    newNotifications,
    newActivity,
    timelineNote,
    updatedPromotions: workingPromotions,
  };
}

export interface DiscountEvaluationResult {
  valid: boolean;
  discountAmount: number;
  promoId?: string;
  reason?: string;
}

/**
 * Authoritative Server-Side Promotion Evaluator:
 * Validates promo codes, expiration, quota, minimum order value,
 * and target catalog scope (ENTIRE_STORE, CATEGORY, SINGLE_PRODUCT, SELECTED_PRODUCTS).
 */
export function evaluateOrderPromotion(
  promoCode: string | undefined,
  promotions: Promotion[],
  items: Array<{ productId: string; price: number; quantity: number }>,
  subtotal: number,
  catalogProducts: Product[],
  categories?: Category[]
): DiscountEvaluationResult {
  if (!promoCode || !promoCode.trim()) {
    return { valid: true, discountAmount: 0 };
  }

  const cleanCode = promoCode.trim().toUpperCase();
  const promo = promotions.find(
    (p) => p.code && p.code.trim().toUpperCase() === cleanCode
  );

  if (!promo) {
    return { valid: false, discountAmount: 0, reason: "Invalid promotion code" };
  }

  if (!promo.active || promo.isOutOfStock) {
    return { valid: false, discountAmount: 0, reason: "Promotion is inactive or out of stock" };
  }

  const now = new Date();
  if (promo.startDate && new Date(promo.startDate) > now) {
    return { valid: false, discountAmount: 0, reason: "Promotion has not started yet" };
  }
  if (promo.endDate && new Date(promo.endDate) < now) {
    return { valid: false, discountAmount: 0, reason: "Promotion has expired" };
  }

  if (
    promo.usageLimit !== null &&
    promo.usageLimit !== undefined &&
    promo.usageLimit > 0 &&
    (promo.usageCount ?? 0) >= promo.usageLimit
  ) {
    return { valid: false, discountAmount: 0, reason: "Promotion usage limit reached" };
  }

  if (promo.minimumOrderAmount && subtotal < promo.minimumOrderAmount) {
    return {
      valid: false,
      discountAmount: 0,
      reason: `Minimum order amount of ${promo.minimumOrderAmount} MMK required`,
    };
  }

  let eligibleSubtotal = 0;
  if (promo.targetType === "ENTIRE_STORE") {
    eligibleSubtotal = subtotal;
  } else if (promo.targetType === "CATEGORY") {
    const targetCat = promo.targetSlug || "";
    for (const item of items) {
      const prod = catalogProducts.find(
        (p) => p.id === item.productId || p.slug === item.productId
      );
      if (prod && matchesCategoryTarget(prod, targetCat, categories)) {
        eligibleSubtotal += item.price * item.quantity;
      }
    }
  } else if (promo.targetType === "SINGLE_PRODUCT") {
    const target = (promo.targetSlug || "").toLowerCase();
    for (const item of items) {
      if (
        item.productId.toLowerCase() === target ||
        catalogProducts.find(
          (p) =>
            (p.id.toLowerCase() === target || p.slug?.toLowerCase() === target) &&
            (p.id === item.productId || p.slug === item.productId)
        )
      ) {
        eligibleSubtotal += item.price * item.quantity;
      }
    }
  } else if (promo.featuredProductIds && promo.featuredProductIds.length > 0) {
    const targetIds = promo.featuredProductIds.map((id) => id.toLowerCase());
    for (const item of items) {
      const prod = catalogProducts.find(
        (p) => p.id === item.productId || p.slug === item.productId
      );
      if (
        targetIds.includes(item.productId.toLowerCase()) ||
        (prod &&
          (targetIds.includes(prod.id.toLowerCase()) ||
            (prod.slug && targetIds.includes(prod.slug.toLowerCase()))))
      ) {
        eligibleSubtotal += item.price * item.quantity;
      }
    }
  }

  if (eligibleSubtotal <= 0) {
    return {
      valid: false,
      discountAmount: 0,
      reason: "No eligible products for this promotion in order",
    };
  }

  const pct = Math.min(100, Math.max(0, promo.discountPercentage || 0));
  const rawDiscount = Math.floor(eligibleSubtotal * (pct / 100));
  const discountAmount = Math.min(rawDiscount, subtotal);

  return {
    valid: true,
    discountAmount,
    promoId: promo.id,
  };
}
