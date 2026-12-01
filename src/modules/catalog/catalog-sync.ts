import {
  Category,
  NotificationItem,
  Product,
  Promotion,
  StockAdjustment,
} from "@/types/admin";
import { generateId } from "@/lib/utils";

export interface NormalizedProductDraft {
  product: Omit<Product, "id" | "createdAt" | "updatedAt" | "soldCount">;
  errors: Record<string, string>;
  isValid: boolean;
}

/**
 * Generates a canonical SKU from a product name when none is manually provided.
 */
export function generateAutoSku(name: string): string {
  const normalizedName = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 8);
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return normalizedName
    ? `PC-${normalizedName}-${suffix}`
    : `PC-${Date.now().toString(36).toUpperCase()}-${suffix}`;
}

/**
 * Deep Domain Invariant Validator and Normalizer:
 * Validates product payloads, enforces canonical SKU formats (auto-generating one if omitted),
 * and ensures sale price is strictly less than regular price.
 */
export function normalizeProductSpecification(
  raw: Omit<
    Partial<Product>,
    "regularPrice" | "salePrice" | "stock" | "lowStockThreshold"
  > & {
    name?: string;
    sku?: string;
    regularPrice?: number | string;
    salePrice?: number | string;
    stock?: number | string;
    lowStockThreshold?: number | string;
  }
): NormalizedProductDraft {
  const errors: Record<string, string> = {};

  const name = (raw.name || "").trim();
  if (!name) {
    errors.name = "Product name is required";
  }

  const rawSku = (raw.sku || "").trim().toUpperCase() || generateAutoSku(name);

  const reg = Number(raw.regularPrice);
  if (!raw.regularPrice || Number.isNaN(reg) || reg <= 0) {
    errors.regularPrice = "Enter a valid price (> 0)";
  }

  let salePrice: number | undefined;
  if (
    raw.salePrice !== undefined &&
    raw.salePrice !== null &&
    String(raw.salePrice).trim() !== ""
  ) {
    const sale = Number(raw.salePrice);
    if (Number.isNaN(sale) || sale <= 0) {
      errors.salePrice = "Sale price must be greater than 0";
    } else if (reg > 0 && sale >= reg) {
      errors.salePrice = "Sale price must be less than regular price";
    } else {
      salePrice = sale;
    }
  }

  const rawStock = Number(raw.stock);
  if (raw.stock !== undefined && (Number.isNaN(rawStock) || rawStock < 0)) {
    errors.stock = "Stock cannot be negative";
  }

  const calculatedStock = Math.max(0, Number(raw.stock) || 0);

  const productDraft: Omit<Product, "id" | "createdAt" | "updatedAt" | "soldCount"> = {
    name,
    description: (raw.description || "").trim(),
    categoryId: raw.categoryId || "",
    subcategory: raw.subcategory?.trim() || undefined,
    brand: (raw.brand || "").trim() || "Pretty Corner",
    sku: rawSku,
    regularPrice: reg || 0,
    salePrice,
    images: Array.isArray(raw.images) && raw.images.length > 0
      ? raw.images
      : ["/assets/dew-drop-serum.png"],
    stock: calculatedStock,
    lowStockThreshold: Math.max(0, Number(raw.lowStockThreshold) || 10),
    status: raw.status || "Active",
    benefits: Array.isArray(raw.benefits) ? raw.benefits : undefined,
    usage: raw.usage?.trim() || undefined,
    ingredients: raw.ingredients?.trim() || undefined,
    specs: raw.specs?.trim() || undefined,
    badge: raw.badge?.trim() || undefined,
    tagline: raw.tagline?.trim() || undefined,
    subtitle: raw.subtitle?.trim() || undefined,
  };

  return {
    product: productDraft,
    errors,
    isValid: Object.keys(errors).length === 0,
  };
}

export interface StockAdjustmentResult {
  updatedProduct: Product;
  adjustment: StockAdjustment;
}

/**
 * Applies a stock adjustment directly to a product.
 * Invariants:
 * - Stock values never drop below zero.
 * - Produces an immutable StockAdjustment log item.
 */
export function applyStockAdjustment(
  product: Product,
  type: "increase" | "decrease",
  quantity: number,
  actorName: string,
  reason?: string
): StockAdjustmentResult {
  const now = new Date().toISOString();
  const previousProductStock = product.stock;

  const newProductStock =
    type === "increase"
      ? previousProductStock + quantity
      : Math.max(0, previousProductStock - quantity);

  const defaultReason = reason || `Stock ${type === "increase" ? "restock" : "deduction"}`;

  const adjustment: StockAdjustment = {
    id: generateId("stk"),
    productId: product.id,
    productName: product.name,
    sku: product.sku,
    type,
    quantity,
    previousStock: previousProductStock,
    newStock: newProductStock,
    reason: defaultReason,
    performedBy: actorName,
    createdAt: now,
  };

  const updatedProduct: Product = {
    ...product,
    stock: newProductStock,
    updatedAt: now,
  };

  return { updatedProduct, adjustment };
}

/**
 * Matches a product against a category promotion target (which may be a category slug or UUID).
 */
export function matchesCategoryTarget(
  product: Product,
  catTarget: string,
  categories?: Category[]
): boolean {
  const normalizedTarget = catTarget.trim().toLowerCase();
  if (!normalizedTarget) return false;

  if (
    product.categoryId?.toLowerCase() === normalizedTarget ||
    product.subcategory?.toLowerCase() === normalizedTarget
  ) {
    return true;
  }

  const matchedCat = categories?.find(
    (c) =>
      c.slug.toLowerCase() === normalizedTarget ||
      c.id.toLowerCase() === normalizedTarget
  );
  return Boolean(matchedCat && product.categoryId === matchedCat.id);
}

/**
 * Returns true if the given product belongs to the promotion's stock-tracked scope.
 * ENTIRE_STORE promotions do not track individual product stockouts so manual overrides remain intact.
 */
export function doesPromotionScopeProduct(
  promo: Promotion,
  product: Product,
  categories?: Category[]
): boolean {
  if (promo.targetType === "SINGLE_PRODUCT") {
    const target = promo.targetSlug || promo.featuredProductIds?.[0];
    if (!target) return false;
    return product.id === target || product.slug === target;
  }

  if (promo.targetType === "CATEGORY") {
    const catTarget = promo.targetSlug;
    if (!catTarget) return false;
    return matchesCategoryTarget(product, catTarget, categories);
  }

  if (promo.featuredProductIds && promo.featuredProductIds.length > 0) {
    return (
      promo.featuredProductIds.includes(product.id) ||
      Boolean(product.slug && promo.featuredProductIds.includes(product.slug))
    );
  }

  return false;
}

export interface PromotionScopeStockSummary {
  totalCount: number;
  inStockCount: number;
  outOfStockCount: number;
}

/**
 * Summarizes live stock availability for the products targeted by a promotion configuration.
 */
export function getPromotionScopeStockSummary(
  targetType: Promotion["targetType"],
  targetSlug: string | null | undefined,
  products: Product[],
  categories?: Category[]
): PromotionScopeStockSummary {
  let scoped: Product[] = [];
  if (targetType === "SINGLE_PRODUCT") {
    if (targetSlug) {
      scoped = products.filter(
        (p) => p.id === targetSlug || p.slug === targetSlug
      );
    }
  } else if (targetType === "CATEGORY") {
    if (targetSlug) {
      scoped = products.filter((p) =>
        matchesCategoryTarget(p, targetSlug, categories)
      );
    }
  } else {
    scoped = products.filter((p) => p.status !== "Archived");
  }

  const inStockCount = scoped.filter((p) => (p.stock || 0) > 0).length;
  return {
    totalCount: scoped.length,
    inStockCount,
    outOfStockCount: scoped.length - inStockCount,
  };
}

/**
 * Evaluates whether a promotion should be flagged as out-of-stock based on current catalog products stock.
 */
export function evaluatePromotionStockout(
  promo: Promotion,
  products: Product[],
  categories?: Category[]
): boolean {
  if (promo.targetType === "SINGLE_PRODUCT") {
    const target = promo.targetSlug || promo.featuredProductIds?.[0];
    if (!target) return false;
    const matched = products.find((p) => p.id === target || p.slug === target);
    if (!matched) return false;
    return (matched.stock || 0) <= 0;
  }

  if (promo.targetType === "CATEGORY") {
    const catTarget = promo.targetSlug;
    if (!catTarget) return false;
    const linked = products.filter((p) =>
      matchesCategoryTarget(p, catTarget, categories)
    );
    if (linked.length === 0) return false;
    return linked.every((p) => (p.stock || 0) <= 0);
  }

  if (promo.featuredProductIds && promo.featuredProductIds.length > 0) {
    const targets = promo.featuredProductIds;
    const linked = products.filter((p) => targets.includes(p.id) || (p.slug && targets.includes(p.slug)));
    if (linked.length === 0) return false;
    return linked.every((p) => (p.stock || 0) <= 0);
  }

  return false;
}

export interface DeepStockAdjustmentResult {
  updatedProduct: Product;
  adjustment: StockAdjustment;
  updatedPromotions?: Promotion[];
  newNotification?: NotificationItem;
}

/**
 * Deep Inventory Ledger Orchestrator:
 * 1. Clamps product stock to non-negative invariants.
 * 2. Emits an immutable StockAdjustment ledger record.
 * 3. Evaluates & updates affected promotion is_out_of_stock flags.
 * 4. Dispatches low stock and out-of-stock notification triggers when enabled.
 */
export function executeStockAdjustment(
  product: Product,
  type: "increase" | "decrease",
  quantity: number,
  options: {
    actorName: string;
    reason?: string;
    promotions?: Promotion[];
    allProducts?: Product[];
    categories?: Category[];
    lowStockAlertEnabled?: boolean;
  }
): DeepStockAdjustmentResult {
  const { updatedProduct, adjustment } = applyStockAdjustment(
    product,
    type,
    quantity,
    options.actorName,
    options.reason
  );

  const now = new Date().toISOString();
  const catalogSnapshot = options.allProducts
    ? options.allProducts.some((p) => p.id === updatedProduct.id)
      ? options.allProducts.map((p) => (p.id === updatedProduct.id ? updatedProduct : p))
      : [updatedProduct, ...options.allProducts]
    : [updatedProduct];

  let updatedPromotions: Promotion[] | undefined;
  if (options.promotions && options.promotions.length > 0) {
    updatedPromotions = options.promotions.map((promo) => {
      if (!doesPromotionScopeProduct(promo, updatedProduct, options.categories)) {
        return promo;
      }
      const isOut = evaluatePromotionStockout(
        promo,
        catalogSnapshot,
        options.categories
      );
      if (promo.isOutOfStock !== isOut) {
        return {
          ...promo,
          isOutOfStock: isOut,
          updatedAt: now,
        };
      }
      return promo;
    });
  }

  let newNotification: NotificationItem | undefined;
  if (options.lowStockAlertEnabled) {
    if (updatedProduct.stock === 0 && product.stock > 0) {
      newNotification = {
        id: generateId("notif"),
        type: "stock",
        title: `Out of stock — ${updatedProduct.name}`,
        message: `${updatedProduct.name} (${updatedProduct.sku}) is out of stock.`,
        href: "/admin/inventory",
        read: false,
        createdAt: now,
      };
    } else if (
      updatedProduct.stock > 0 &&
      updatedProduct.stock <= updatedProduct.lowStockThreshold &&
      product.stock > updatedProduct.lowStockThreshold
    ) {
      newNotification = {
        id: generateId("notif"),
        type: "stock",
        title: `Low stock — ${updatedProduct.name}`,
        message: `${updatedProduct.name} has only ${updatedProduct.stock} units remaining (threshold ${updatedProduct.lowStockThreshold}).`,
        href: "/admin/inventory",
        read: false,
        createdAt: now,
      };
    }
  }

  return {
    updatedProduct,
    adjustment,
    updatedPromotions,
    newNotification,
  };
}

/**
 * Returns only categories that are active (`active !== false`).
 */
export function filterActiveCategories(categories: Category[]): Category[] {
  return categories.filter((c) => c.active !== false);
}

/**
 * Returns true when a product is Active and its assigned category (if any) is not deactivated.
 */
export function isProductVisibleToStorefront(
  product: Pick<Product, "status" | "categoryId">,
  categories: Category[]
): boolean {
  if (product.status !== "Active") return false;
  if (!product.categoryId) return true;
  const cat = categories.find((c) => c.id === product.categoryId);
  return cat ? cat.active !== false : true;
}

/**
 * Filters a product list for storefront visibility, excluding products in deactivated categories.
 */
export function filterStorefrontProducts(
  products: Product[],
  categories: Category[]
): Product[] {
  const inactiveCategoryIds = new Set(
    categories.filter((c) => c.active === false).map((c) => c.id)
  );
  return products.filter(
    (p) => p.status === "Active" && (!p.categoryId || !inactiveCategoryIds.has(p.categoryId))
  );
}

