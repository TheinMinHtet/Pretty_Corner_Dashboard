import fs from "node:fs/promises";
import path from "node:path";
import {
  ActivityLogItem,
  Category,
  Customer,
  InventoryStats,
  NotificationItem,
  Order,
  OrderStatus,
  PaginatedResult,
  PaymentStatus,
  Product,
  Promotion,
  StockAdjustment,
  StoreSettings,
} from "@/types/admin";
import { generateId } from "@/lib/utils";
import {
  applyStockAdjustment,
  executeStockAdjustment,
  generateAutoSku,
} from "@/modules/catalog/catalog-sync";
import {
  executeOrderUpdate,
  OrderMutationResult,
} from "@/modules/orders/order-lifecycle";
import { createSeedData, DevStoreData } from "./seed";
import { slugify, deriveCustomersFromOrders, resolveUnifiedOrderStatus } from "./mappers";

export interface ListOrdersPaginatedParams {
  page?: number;
  limit?: number;
  q?: string;
  unifiedStatus?: string;
  township?: string;
  dateFilter?: "all" | "today" | "yesterday" | "7d" | "30d" | string;
  deliveryMethod?: "all" | "courier" | "pickup";
  highValueOnly?: boolean;
  sortField?: "createdAt" | "total" | "reference";
  sortDir?: "asc" | "desc";
}

export interface ListOrdersPaginatedResult extends PaginatedResult<Order> {
  allTownships: string[];
}

export interface StorefrontOrderCreateInput {
  customerName: string;
  phone: string;
  township: string;
  deliveryAddress: string;
  coordinates?: { lat: number; lng: number };
  landmarkNote?: string;
  items: Array<{
    productId: string;
    name: string;
    size: string;
    price: number;
    quantity: number;
    image: string;
    discountAmount?: number;
  }>;
  subtotal: number;
  deliveryFee: number;
  discount?: number;
  discountAmount?: number;
  promoCode?: string;
  appliedPromotionId?: string;
  total: number;
  paymentMethod: string;
  paymentStatus?: "paid" | "pending" | "failed" | "expired";
}

export interface OrderUpdateInput {
  orderStatus?: OrderStatus;
  paymentStatus?: PaymentStatus;
  transactionReference?: string;
  note?: string;
}

/**
 * Persistence-agnostic repository contract.
 * Replace JsonFileStoreRepository with a database-backed implementation
 * (e.g., Prisma/Postgres) without changing API routes or frontend code.
 */
export interface StoreRepository {
  getAllData(): Promise<DevStoreData>;
  getBootstrapData(): Promise<DevStoreData & { inventoryStats: InventoryStats }>;
  resetToSeed(): Promise<DevStoreData>;

  listProducts(filters?: {
    category?: string;
    status?: string;
    q?: string;
  }): Promise<Product[]>;
  listProductsPaginated(params: {
    page?: number;
    limit?: number;
    category?: string;
    status?: string;
    stock?: "all" | "in" | "low" | "out" | "alert";
    merchandising?: "all" | "new" | "bestseller" | "promo" | "lowstock";
    q?: string;
    sortKey?: "name" | "price" | "stock" | "createdAt" | "soldCount";
    sortDir?: "asc" | "desc";
  }): Promise<PaginatedResult<Product> & { stats: InventoryStats }>;
  getProduct(idOrSlug: string): Promise<Product | null>;
  createProduct(
    input: Omit<Product, "id" | "sku" | "createdAt" | "updatedAt" | "soldCount"> & {
      id?: string;
      sku?: string;
      soldCount?: number;
    }
  ): Promise<Product>;
  updateProduct(
    id: string,
    updates: Partial<Product>
  ): Promise<Product | null>;
  deleteProduct(id: string): Promise<boolean>;

  listCategories(): Promise<Category[]>;
  listCategoriesPaginated(params: {
    page?: number;
    limit?: number;
    q?: string;
    status?: "all" | "active" | "inactive";
  }): Promise<PaginatedResult<Category & { productCount: number }>>;
  createCategory(
    input: Omit<Category, "id" | "createdAt">
  ): Promise<Category>;
  updateCategory(
    id: string,
    updates: Partial<Category>
  ): Promise<Category | null>;
  deleteCategory(id: string): Promise<boolean>;

  listCustomers(): Promise<Customer[]>;
  listCustomersPaginated(params: {
    page?: number;
    limit?: number;
    q?: string;
  }): Promise<PaginatedResult<Customer>>;

  listOrders(): Promise<Order[]>;
  listOrdersPaginated(
    params: ListOrdersPaginatedParams
  ): Promise<ListOrdersPaginatedResult>;
  getOrder(idOrRef: string): Promise<Order | null>;
  createStorefrontOrder(input: StorefrontOrderCreateInput): Promise<Order>;
  updateOrder(
    id: string,
    input: OrderUpdateInput
  ): Promise<OrderMutationResult | null>;

  adjustStock(input: {
    productId: string;
    type: "increase" | "decrease";
    quantity: number;
    reason: string;
  }): Promise<{ product: Product; adjustment: StockAdjustment } | null>;

  listStockAdjustments(): Promise<StockAdjustment[]>;
  listStockAdjustmentsPaginated(params: {
    page?: number;
    limit?: number;
  }): Promise<PaginatedResult<StockAdjustment>>;

  listPromotions(): Promise<Promotion[]>;
  createPromotion(
    input: Omit<Promotion, "id" | "usageCount">
  ): Promise<Promotion>;
  updatePromotion(
    id: string,
    updates: Partial<Promotion>
  ): Promise<Promotion | null>;
  deletePromotion(id: string): Promise<boolean>;

  updateSettings(updates: Partial<StoreSettings>): Promise<StoreSettings>;
  markNotificationRead(id: string): Promise<void>;
  markAllNotificationsRead(ids?: string[]): Promise<void>;
}

const STORE_FILE_PATH = path.join(process.cwd(), ".data", "dev-store.json");

function appendActivity(
  prev: ActivityLogItem[],
  action: string,
  detail: string,
  category: ActivityLogItem["category"],
  actor: string
): ActivityLogItem[] {
  return [
    {
      id: generateId("act"),
      action,
      detail,
      actor,
      timestamp: new Date().toISOString(),
      category,
    },
    ...prev.slice(0, 29),
  ];
}

function appendNotification(
  prev: NotificationItem[],
  draft: Omit<NotificationItem, "id" | "read" | "createdAt"> | null
): NotificationItem[] {
  if (!draft) return prev;
  if (prev.some((n) => !n.read && n.title === draft.title)) {
    return prev;
  }
  return [
    {
      ...draft,
      id: generateId("notif"),
      read: false,
      createdAt: new Date().toISOString(),
    },
    ...prev.slice(0, 49),
  ];
}

export class JsonFileStoreRepository implements StoreRepository {
  private filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private memoryCache: DevStoreData | null = null;

  constructor(filePath: string = STORE_FILE_PATH) {
    this.filePath = filePath;
  }

  private async ensureInitialized(): Promise<DevStoreData> {
    if (this.memoryCache) {
      return this.memoryCache;
    }

    try {
      const raw = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<DevStoreData>;
      if (parsed && Array.isArray(parsed.products) && Array.isArray(parsed.categories)) {
        const seed = createSeedData();
        const readNotificationIds = parsed.readNotificationIds ?? seed.readNotificationIds ?? [];
        const readSet = new Set(readNotificationIds);
        this.memoryCache = {
          products: parsed.products,
          categories: parsed.categories,
          orders: parsed.orders ?? seed.orders,
          customers: parsed.customers ?? seed.customers,
          stockHistory: parsed.stockHistory ?? seed.stockHistory,
          promotions: parsed.promotions ?? seed.promotions,
          notifications: (parsed.notifications ?? seed.notifications).filter(
            (n) => !n.read && !readSet.has(n.id)
          ),
          readNotificationIds,
          activity: parsed.activity ?? seed.activity,
          settings: parsed.settings ?? seed.settings,
        };
        return this.memoryCache;
      }
    } catch {
      // File missing or invalid; create from seed below
    }

    const seed = createSeedData();
    this.memoryCache = seed;
    await this.writeData(seed);
    return seed;
  }

  private async writeData(data: DevStoreData): Promise<void> {
    this.memoryCache = data;
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, JSON.stringify(data, null, 2), "utf-8");
    } catch (err) {
      // Catch read-only filesystem errors (EROFS, EACCES, etc.) on serverless platforms like Vercel Lambda
      console.warn(
        "JsonFileStoreRepository: disk write suppressed (read-only filesystem):",
        (err as Error)?.message
      );
    }
  }

  private async withWriteLock<T>(
    mutator: (data: DevStoreData) => Promise<{ next: DevStoreData; result: T }> | { next: DevStoreData; result: T }
  ): Promise<T> {
    let result!: T;
    const run = async () => {
      const current = await this.ensureInitialized();
      const outcome = await mutator(current);
      await this.writeData(outcome.next);
      result = outcome.result;
    };

    const nextPromise = this.writeQueue.then(run, run);
    this.writeQueue = nextPromise.catch(() => {});
    await nextPromise;
    return result;
  }

  async getAllData(): Promise<DevStoreData> {
    const data = await this.ensureInitialized();
    const derived = deriveCustomersFromOrders(data.orders ?? []);
    return {
      ...data,
      customers: derived.length > 0 ? derived : data.customers,
    };
  }

  async getBootstrapData(): Promise<DevStoreData & { inventoryStats: InventoryStats }> {
    const data = await this.ensureInitialized();
    const derived = deriveCustomersFromOrders(data.orders ?? []);
    const inventoryStats: InventoryStats = {
      total: data.products.length,
      outOfStock: data.products.filter((p) => p.stock === 0).length,
      lowStock: data.products.filter(
        (p) => p.stock > 0 && p.stock <= p.lowStockThreshold
      ).length,
      inStock: data.products.filter((p) => p.stock > p.lowStockThreshold).length,
    };
    const catalogIndex = data.products.map((p) => ({
      id: p.id,
      name: p.name,
      sku: p.sku,
      slug: p.slug,
      categoryId: p.categoryId,
    }));
    return {
      ...data,
      products: [], // Do NOT load all products at the start of the project!
      customers: derived.length > 0 ? derived : data.customers,
      inventoryStats,
      catalogIndex,
    };
  }

  async resetToSeed(): Promise<DevStoreData> {
    return this.withWriteLock(() => {
      const seed = createSeedData();
      return { next: seed, result: seed };
    });
  }

  async listProducts(filters?: {
    category?: string;
    status?: string;
    q?: string;
  }): Promise<Product[]> {
    const data = await this.ensureInitialized();
    let list = data.products;

    if (filters?.status) {
      list = list.filter((p) => p.status === filters.status);
    }
    if (filters?.category && filters.category !== "all") {
      const cat = data.categories.find(
        (c) => c.id === filters.category || c.slug === filters.category
      );
      if (cat) {
        list = list.filter((p) => p.categoryId === cat.id);
      } else {
        list = list.filter((p) => p.categoryId === filters.category);
      }
    }
    if (filters?.q?.trim()) {
      const q = filters.q.trim().toLowerCase();
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          p.brand.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q)
      );
    }
    return list;
  }

  async listProductsPaginated(params: {
    page?: number;
    limit?: number;
    category?: string;
    status?: string;
    stock?: "all" | "in" | "low" | "out" | "alert";
    merchandising?: "all" | "new" | "bestseller" | "promo" | "lowstock";
    q?: string;
    sortKey?: "name" | "price" | "stock" | "createdAt" | "soldCount";
    sortDir?: "asc" | "desc";
  }): Promise<PaginatedResult<Product> & { stats: InventoryStats }> {
    const data = await this.ensureInitialized();
    let list = [...data.products];

    // Compute global inventory stats before filtering
    const stats: InventoryStats = {
      total: list.length,
      outOfStock: list.filter((p) => p.stock === 0).length,
      lowStock: list.filter(
        (p) => p.stock > 0 && p.stock <= p.lowStockThreshold
      ).length,
      inStock: list.filter((p) => p.stock > p.lowStockThreshold).length,
    };

    if (params.status && params.status !== "All") {
      list = list.filter((p) => p.status === params.status);
    }
    if (params.category && params.category !== "all") {
      const cat = data.categories.find(
        (c) => c.id === params.category || c.slug === params.category
      );
      if (cat) {
        list = list.filter((p) => p.categoryId === cat.id);
      } else {
        list = list.filter((p) => p.categoryId === params.category);
      }
    }
    if (params.stock && params.stock !== "all") {
      if (params.stock === "out") {
        list = list.filter((p) => p.stock === 0);
      } else if (params.stock === "low") {
        list = list.filter((p) => p.stock > 0 && p.stock <= p.lowStockThreshold);
      } else if (params.stock === "in") {
        list = list.filter((p) => p.stock > p.lowStockThreshold);
      } else if (params.stock === "alert") {
        list = list.filter((p) => p.stock <= p.lowStockThreshold).sort((a, b) => a.stock - b.stock);
      }
    }
    if (params.merchandising && params.merchandising !== "all") {
      if (params.merchandising === "new") {
        const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
        list = list.filter((p) => new Date(p.createdAt).getTime() >= thirtyDaysAgo);
      } else if (params.merchandising === "bestseller") {
        list = list.filter((p) => (p.soldCount ?? 0) > 0);
      } else if (params.merchandising === "promo") {
        list = list.filter((p) => p.salePrice !== undefined && p.salePrice < p.regularPrice);
      } else if (params.merchandising === "lowstock") {
        list = list.filter((p) => p.stock <= p.lowStockThreshold);
      }
    }
    if (params.q?.trim()) {
      const q = params.q.trim().toLowerCase();
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          p.brand.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q)
      );
    }

    const sortKey = params.sortKey || "name";
    const sortDir = params.sortDir === "desc" ? -1 : 1;
    list.sort((a, b) => {
      if (sortKey === "price") {
        const priceA = a.salePrice ?? a.regularPrice;
        const priceB = b.salePrice ?? b.regularPrice;
        return (priceA - priceB) * sortDir;
      }
      if (sortKey === "stock") {
        return (a.stock - b.stock) * sortDir;
      }
      if (sortKey === "createdAt") {
        return (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * sortDir;
      }
      if (sortKey === "soldCount") {
        return ((a.soldCount ?? 0) - (b.soldCount ?? 0)) * sortDir;
      }
      return a.name.localeCompare(b.name) * sortDir;
    });

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(10, Math.max(1, Number(params.limit) || 10));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const items = list.slice((page - 1) * limit, page * limit);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
      stats,
    };
  }

  async getProduct(idOrSlug: string): Promise<Product | null> {
    const data = await this.ensureInitialized();
    return (
      data.products.find((p) => p.id === idOrSlug || p.slug === idOrSlug) ?? null
    );
  }

  async createProduct(
    input: Omit<Product, "id" | "sku" | "createdAt" | "updatedAt" | "soldCount"> & {
      id?: string;
      sku?: string;
      soldCount?: number;
    }
  ): Promise<Product> {
    return this.withWriteLock((data) => {
      const now = new Date().toISOString();
      const baseSlug = input.slug || slugify(input.name) || generateId("prod");
      const uniqueId =
        input.id ||
        (data.products.some((p) => p.id === baseSlug)
          ? `${baseSlug}-${Date.now().toString(36)}`
          : baseSlug);

      const newProduct: Product = {
        ...input,
        id: uniqueId,
        slug: input.slug || uniqueId,
        sku: input.sku?.trim().toUpperCase() || generateAutoSku(input.name),
        stock: input.stock ?? 0,
        soldCount: input.soldCount ?? 0,
        createdAt: now,
        updatedAt: now,
      };

      const next: DevStoreData = {
        ...data,
        products: [newProduct, ...data.products],
        activity: appendActivity(
          data.activity,
          "Product Created",
          `${newProduct.name} (${newProduct.sku}) added to catalog`,
          "product",
          data.settings.adminProfile.name
        ),
      };

      return { next, result: newProduct };
    });
  }

  async updateProduct(
    id: string,
    updates: Partial<Product>
  ): Promise<Product | null> {
    return this.withWriteLock((data) => {
      const existing = data.products.find((p) => p.id === id || p.slug === id);
      if (!existing) {
        return { next: data, result: null };
      }

      const now = new Date().toISOString();
      const merged: Product = {
        ...existing,
        ...updates,
        id: existing.id,
        updatedAt: now,
      };

      const next: DevStoreData = {
        ...data,
        products: data.products.map((p) => (p.id === existing.id ? merged : p)),
        activity: appendActivity(
          data.activity,
          "Product Updated",
          `Updated ${merged.name}`,
          "product",
          data.settings.adminProfile.name
        ),
      };

      return { next, result: merged };
    });
  }

  async deleteProduct(id: string): Promise<boolean> {
    return this.withWriteLock((data) => {
      const target = data.products.find((p) => p.id === id || p.slug === id);
      if (!target) {
        return { next: data, result: false };
      }

      const next: DevStoreData = {
        ...data,
        products: data.products.filter((p) => p.id !== target.id),
        activity: appendActivity(
          data.activity,
          "Product Deleted",
          `Removed ${target.name} from catalog`,
          "product",
          data.settings.adminProfile.name
        ),
      };

      return { next, result: true };
    });
  }

  async listCategories(): Promise<Category[]> {
    const data = await this.ensureInitialized();
    return data.categories;
  }

  async listCategoriesPaginated(params: {
    page?: number;
    limit?: number;
    q?: string;
    status?: "all" | "active" | "inactive";
  }): Promise<PaginatedResult<Category & { productCount: number }>> {
    const data = await this.ensureInitialized();
    let list = [...data.categories];

    if (params.status === "active") {
      list = list.filter((c) => c.active !== false);
    } else if (params.status === "inactive") {
      list = list.filter((c) => c.active === false);
    }

    if (params.q?.trim()) {
      const q = params.q.trim().toLowerCase();
      list = list.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.description.toLowerCase().includes(q) ||
          c.slug.toLowerCase().includes(q)
      );
    }

    const countMap = new Map<string, number>();
    for (const p of data.products) {
      if (p.categoryId) {
        countMap.set(p.categoryId, (countMap.get(p.categoryId) ?? 0) + 1);
      }
    }

    const categoriesWithCount = list.map((c) => ({
      ...c,
      productCount: countMap.get(c.id) ?? 0,
    }));

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(10, Math.max(1, Number(params.limit) || 10));
    const total = categoriesWithCount.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const items = categoriesWithCount.slice((page - 1) * limit, page * limit);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async createCategory(
    input: Omit<Category, "id" | "createdAt">
  ): Promise<Category> {
    return this.withWriteLock((data) => {
      const newCategory: Category = {
        ...input,
        id: generateId("cat"),
        createdAt: new Date().toISOString(),
      };
      const next: DevStoreData = {
        ...data,
        categories: [...data.categories, newCategory],
        activity: appendActivity(
          data.activity,
          "Category Created",
          `Added category "${newCategory.name}"`,
          "product",
          data.settings.adminProfile.name
        ),
      };
      return { next, result: newCategory };
    });
  }

  async updateCategory(
    id: string,
    updates: Partial<Category>
  ): Promise<Category | null> {
    return this.withWriteLock((data) => {
      const target = data.categories.find((c) => c.id === id);
      if (!target) return { next: data, result: null };
      const updated: Category = { ...target, ...updates, id: target.id };
      const next: DevStoreData = {
        ...data,
        categories: data.categories.map((c) => (c.id === id ? updated : c)),
      };
      return { next, result: updated };
    });
  }

  async deleteCategory(id: string): Promise<boolean> {
    return this.withWriteLock((data) => {
      const exists = data.categories.some((c) => c.id === id);
      if (!exists) return { next: data, result: false };
      const next: DevStoreData = {
        ...data,
        categories: data.categories.filter((c) => c.id !== id),
      };
      return { next, result: true };
    });
  }

  async listCustomers(): Promise<Customer[]> {
    const data = await this.ensureInitialized();
    const derived = deriveCustomersFromOrders(data.orders ?? []);
    if (derived.length > 0) return derived;
    return data.customers ?? [];
  }

  async listCustomersPaginated(params: {
    page?: number;
    limit?: number;
    q?: string;
  }): Promise<PaginatedResult<Customer>> {
    const data = await this.ensureInitialized();
    const derived = deriveCustomersFromOrders(data.orders ?? []);
    let list = derived.length > 0 ? derived : (data.customers ?? []);

    if (params.q?.trim()) {
      const q = params.q.trim().toLowerCase();
      list = list.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.phone.toLowerCase().includes(q) ||
          (c.email?.toLowerCase().includes(q) ?? false)
      );
    }

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(10, Math.max(1, Number(params.limit) || 10));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const items = list.slice((page - 1) * limit, page * limit);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async listOrders(): Promise<Order[]> {
    const data = await this.ensureInitialized();
    return data.orders;
  }

  async listOrdersPaginated(
    params: ListOrdersPaginatedParams
  ): Promise<ListOrdersPaginatedResult> {
    const data = await this.ensureInitialized();
    const allOrders = data.orders ?? [];

    const townshipSet = new Set<string>();
    for (const o of allOrders) {
      if (o.township && o.township.trim()) {
        townshipSet.add(o.township.trim());
      }
    }
    const allTownships = Array.from(townshipSet).sort();

    let list = [...allOrders];

    if (params.unifiedStatus && params.unifiedStatus !== "All") {
      const target = params.unifiedStatus.toLowerCase();
      list = list.filter((o) => {
        const u = resolveUnifiedOrderStatus(o.orderStatus, o.paymentStatus);
        if (target === "pending") return u === "pending";
        if (target === "paid") return u === "paid";
        if (target === "failed") return u === "failed";
        if (target === "time expired" || target === "expired") return u === "expired";
        if (target === "cancelled") return u === "cancelled";
        return true;
      });
    }

    if (params.township && params.township !== "All") {
      list = list.filter((o) => o.township === params.township);
    }

    if (params.deliveryMethod && params.deliveryMethod !== "all") {
      list = list.filter((o) => (o.deliveryMethod || "courier") === params.deliveryMethod);
    }

    if (params.highValueOnly) {
      list = list.filter((o) => o.total >= 100000);
    }

    if (params.dateFilter && params.dateFilter !== "all") {
      const now = new Date();
      if (params.dateFilter === "today") {
        list = list.filter((o) => {
          const d = new Date(o.createdAt);
          return (
            d.getFullYear() === now.getFullYear() &&
            d.getMonth() === now.getMonth() &&
            d.getDate() === now.getDate()
          );
        });
      } else if (params.dateFilter === "yesterday") {
        const y = new Date(now);
        y.setDate(y.getDate() - 1);
        list = list.filter((o) => {
          const d = new Date(o.createdAt);
          return (
            d.getFullYear() === y.getFullYear() &&
            d.getMonth() === y.getMonth() &&
            d.getDate() === y.getDate()
          );
        });
      } else {
        const days = params.dateFilter === "7d" ? 7 : 30;
        const nowMs = Date.now();
        list = list.filter((o) => {
          const diffDays =
            (nowMs - new Date(o.createdAt).getTime()) / (1000 * 60 * 60 * 24);
          return diffDays <= days;
        });
      }
    }

    if (params.q?.trim()) {
      const q = params.q.trim().toLowerCase();
      list = list.filter(
        (o) =>
          o.reference.toLowerCase().includes(q) ||
          o.customerName.toLowerCase().includes(q) ||
          o.customerPhone.toLowerCase().includes(q) ||
          (o.transactionReference &&
            o.transactionReference.toLowerCase().includes(q)) ||
          (o.nearbyLandmark && o.nearbyLandmark.toLowerCase().includes(q))
      );
    }

    const sortField = params.sortField || "createdAt";
    const sortDir = params.sortDir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      if (sortField === "total") {
        return (a.total - b.total) * sortDir;
      }
      if (sortField === "reference") {
        return a.reference.localeCompare(b.reference) * sortDir;
      }
      return (
        (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) *
        sortDir
      );
    });

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(params.limit) || 10));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const items = list.slice((page - 1) * limit, page * limit);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
      allTownships,
    };
  }

  async getOrder(idOrRef: string): Promise<Order | null> {
    const data = await this.ensureInitialized();
    const normalized = idOrRef.trim().toLowerCase();
    return (
      data.orders.find(
        (o) =>
          o.id.toLowerCase() === normalized ||
          o.reference.toLowerCase() === normalized
      ) ?? null
    );
  }

  async createStorefrontOrder(input: StorefrontOrderCreateInput): Promise<Order> {
    return this.withWriteLock((data) => {
      const now = new Date().toISOString();
      const dateStr = new Date().toISOString().slice(2, 10).replace(/-/g, "");
      let rand = Math.floor(100000 + Math.random() * 900000);
      let ref = `PC-${dateStr}-${rand}`;
      while (data.orders.some((o) => o.id === ref || o.reference === ref)) {
        rand = Math.floor(100000 + Math.random() * 900000);
        ref = `PC-${dateStr}-${rand}`;
      }

      const paymentMethodMap: Record<string, Order["paymentMethod"]> = {
        "Cash on Delivery": "Cash on Delivery",
        "Mobile Banking": "Mobile Banking",
      };
      const mappedPaymentMethod: Order["paymentMethod"] =
        paymentMethodMap[input.paymentMethod] ??
        (input.paymentMethod === "Cash on Delivery" ? "Cash on Delivery" : "Mobile Banking");

      const paymentStatusMap: Record<string, PaymentStatus> = {
        paid: "Paid",
        failed: "Failed",
        expired: "Expired",
        pending: "Pending",
      };
      const defaultStatus: PaymentStatus =
        mappedPaymentMethod === "Cash on Delivery" ? "Pending" : "Paid";
      const mappedPaymentStatus: PaymentStatus = input.paymentStatus
        ? paymentStatusMap[input.paymentStatus] ?? defaultStatus
        : defaultStatus;

      const computedDiscount =
        input.discountAmount ??
        input.discount ??
        Math.max(0, (input.subtotal + input.deliveryFee) - input.total);

      const newOrder: Order = {
        id: ref,
        reference: ref,
        customerId: `cust-web-${Date.now().toString(36)}`,
        customerName: input.customerName,
        customerPhone: input.phone,
        deliveryAddress: input.deliveryAddress,
        township: input.township,
        city: input.township.includes("Mandalay") ? "Mandalay" : "Yangon",
        nearbyLandmark: input.landmarkNote,
        deliveryMethod: "courier",
        coordinates: input.coordinates,
        items: input.items.map((item, idx) => {
          const prod = data.products.find((p) => p.id === item.productId);
          const rawImage = item.image || prod?.images[0] || "/assets/dew-drop-serum.png";
          const safeImage =
            rawImage.startsWith("data:image/") || rawImage.length > 500
              ? "/assets/dew-drop-serum.png"
              : rawImage;
          return {
            id: `oi-${Date.now().toString(36)}-${idx}`,
            productId: item.productId,
            productName: item.name,
            productImage: safeImage,
            sku: prod?.sku || item.productId.toUpperCase(),
            quantity: item.quantity,
            unitPrice: item.price,
          };
        }),
        subtotal: input.subtotal,
        deliveryFee: input.deliveryFee,
        discountAmount: computedDiscount,
        promoCode: input.promoCode,
        appliedPromotionId: input.appliedPromotionId,
        total: input.total,
        paymentMethod: mappedPaymentMethod,
        paymentStatus: mappedPaymentStatus,
        orderStatus: "Pending",
        timeline: [
          {
            status: "Pending",
            timestamp: now,
            note: "Order placed from customer storefront",
            actor: input.customerName,
          },
        ],
        createdAt: now,
        updatedAt: now,
      };

      // Deduct stock from purchased products
      const updatedProducts = [...data.products];
      const newAdjustments: StockAdjustment[] = [];
      let notifications = appendNotification(data.notifications, {
        type: "order",
        title: `New order ${newOrder.reference}`,
        message: `${newOrder.customerName} placed an order for ${newOrder.total.toLocaleString()} MMK.`,
        href: `/admin/orders/${newOrder.id}`,
      });

      for (const orderItem of newOrder.items) {
        const productIndex = updatedProducts.findIndex(
          (p) => p.id === orderItem.productId
        );
        if (productIndex === -1) continue;

        const product = updatedProducts[productIndex];

        const { updatedProduct, adjustment } = applyStockAdjustment(
          product,
          "decrease",
          orderItem.quantity,
          input.customerName,
          `Order ${newOrder.reference} placed`
        );

        updatedProducts[productIndex] = updatedProduct;
        newAdjustments.push(adjustment);

        if (data.settings.notifications.lowStockAlert) {
          if (
            updatedProduct.stock === 0 &&
            product.stock > 0
          ) {
            notifications = appendNotification(notifications, {
              type: "stock",
              title: `Out of stock — ${updatedProduct.name}`,
              message: `${updatedProduct.name} (${updatedProduct.sku}) is out of stock.`,
              href: "/admin/inventory",
            });
          } else if (
            updatedProduct.stock > 0 &&
            updatedProduct.stock <= updatedProduct.lowStockThreshold &&
            product.stock > updatedProduct.lowStockThreshold
          ) {
            notifications = appendNotification(notifications, {
              type: "stock",
              title: `Low stock — ${updatedProduct.name}`,
              message: `${updatedProduct.name} has only ${updatedProduct.stock} units remaining (threshold ${updatedProduct.lowStockThreshold}).`,
              href: "/admin/inventory",
            });
          }
        }
      }

      let updatedPromotions = data.promotions;
      if (mappedPaymentStatus === "Paid" && (input.appliedPromotionId || input.promoCode)) {
        const targetCode = input.promoCode?.trim().toUpperCase();
        updatedPromotions = data.promotions.map((p) => {
          const matchesId = Boolean(
            input.appliedPromotionId && p.id === input.appliedPromotionId
          );
          const matchesCode = Boolean(
            targetCode && p.code && p.code.trim().toUpperCase() === targetCode
          );
          if (matchesId || matchesCode) {
            return {
              ...p,
              usageCount: (p.usageCount || 0) + 1,
              updatedAt: now,
            };
          }
          return p;
        });
      }

      const next: DevStoreData = {
        ...data,
        products: updatedProducts,
        orders: [newOrder, ...data.orders],
        stockHistory: [...newAdjustments, ...data.stockHistory],
        promotions: updatedPromotions,
        notifications,
        activity: appendActivity(
          data.activity,
          "New Storefront Order",
          `${newOrder.reference} placed by ${newOrder.customerName}`,
          "order",
          input.customerName
        ),
      };

      return { next, result: newOrder };
    });
  }

  async updateOrder(
    id: string,
    input: OrderUpdateInput
  ): Promise<OrderMutationResult | null> {
    return this.withWriteLock((data) => {
      const target = data.orders.find((o) => o.id === id || o.reference === id);
      if (!target) return { next: data, result: null };

      const actor = data.settings.adminProfile.name;
      const mutation = executeOrderUpdate(target, input, data.products, {
        actorName: actor,
        lowStockAlertEnabled: data.settings.notifications.lowStockAlert,
        promotions: data.promotions,
        categories: data.categories,
      });

      let nextNotifications = data.notifications;
      for (const notif of mutation.newNotifications) {
        nextNotifications = appendNotification(nextNotifications, notif);
      }

      let nextActivity = data.activity;
      if (mutation.newActivity) {
        nextActivity = [mutation.newActivity, ...data.activity.slice(0, 29)];
      }

      const next: DevStoreData = {
        ...data,
        orders: data.orders.map((o) =>
          o.id === mutation.updatedOrder.id ? mutation.updatedOrder : o
        ),
        products: mutation.updatedProducts,
        promotions: mutation.updatedPromotions ?? data.promotions,
        stockHistory: [...mutation.newAdjustments, ...data.stockHistory],
        notifications: nextNotifications,
        activity: nextActivity,
      };

      return { next, result: mutation };
    });
  }

  async adjustStock(input: {
    productId: string;
    type: "increase" | "decrease";
    quantity: number;
    reason: string;
  }): Promise<{ product: Product; adjustment: StockAdjustment } | null> {
    return this.withWriteLock((data) => {
      const target = data.products.find((p) => p.id === input.productId);
      if (!target) return { next: data, result: null };

      const deepResult = executeStockAdjustment(
        target,
        input.type,
        input.quantity,
        {
          actorName: data.settings.adminProfile.name,
          reason: input.reason,
          promotions: data.promotions,
          allProducts: data.products,
          categories: data.categories,
          lowStockAlertEnabled: data.settings.notifications.lowStockAlert,
        }
      );

      const { updatedProduct, adjustment } = deepResult;
      let nextNotifications = data.notifications;
      if (deepResult.newNotification) {
        nextNotifications = appendNotification(
          nextNotifications,
          deepResult.newNotification
        );
      }

      const next: DevStoreData = {
        ...data,
        products: data.products.map((p) =>
          p.id === target.id ? updatedProduct : p
        ),
        promotions: deepResult.updatedPromotions ?? data.promotions,
        stockHistory: [adjustment, ...data.stockHistory],
        notifications: nextNotifications,
        activity: appendActivity(
          data.activity,
          "Stock Adjusted",
          `${updatedProduct.name} ${input.type === "increase" ? "+" : "-"}${input.quantity} (${input.reason})`,
          "inventory",
          data.settings.adminProfile.name
        ),
      };

      return { next, result: { product: updatedProduct, adjustment } };
    });
  }

  async listStockAdjustments(): Promise<StockAdjustment[]> {
    const data = await this.ensureInitialized();
    return data.stockHistory;
  }

  async listStockAdjustmentsPaginated(params: {
    page?: number;
    limit?: number;
  }): Promise<PaginatedResult<StockAdjustment>> {
    const data = await this.ensureInitialized();
    const list = [...(data.stockHistory || [])].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(10, Math.max(1, Number(params.limit) || 10));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const items = list.slice((page - 1) * limit, page * limit);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async listPromotions(): Promise<Promotion[]> {
    const data = await this.ensureInitialized();
    return data.promotions;
  }

  async createPromotion(
    input: Omit<Promotion, "id" | "usageCount">
  ): Promise<Promotion> {
    return this.withWriteLock((data) => {
      const promo: Promotion = {
        ...input,
        id: generateId("promo"),
        usageCount: 0,
      };
      const next: DevStoreData = {
        ...data,
        promotions: [promo, ...data.promotions],
        activity: appendActivity(
          data.activity,
          "Promotion Created",
          `Created ${promo.title} (${promo.code})`,
          "promotion",
          data.settings.adminProfile.name
        ),
      };
      return { next, result: promo };
    });
  }

  async updatePromotion(
    id: string,
    updates: Partial<Promotion>
  ): Promise<Promotion | null> {
    return this.withWriteLock((data) => {
      const target = data.promotions.find((p) => p.id === id);
      if (!target) return { next: data, result: null };
      const updated: Promotion = { ...target, ...updates, id: target.id };
      const next: DevStoreData = {
        ...data,
        promotions: data.promotions.map((p) => (p.id === id ? updated : p)),
      };
      return { next, result: updated };
    });
  }

  async deletePromotion(id: string): Promise<boolean> {
    return this.withWriteLock((data) => {
      const exists = data.promotions.some((p) => p.id === id);
      if (!exists) return { next: data, result: false };
      const next: DevStoreData = {
        ...data,
        promotions: data.promotions.filter((p) => p.id !== id),
      };
      return { next, result: true };
    });
  }

  async updateSettings(updates: Partial<StoreSettings>): Promise<StoreSettings> {
    return this.withWriteLock((data) => {
      const merged: StoreSettings = {
        ...data.settings,
        ...updates,
        pickupOptions: {
          ...data.settings.pickupOptions,
          ...updates.pickupOptions,
        },
        paymentMethods: {
          ...data.settings.paymentMethods,
          ...updates.paymentMethods,
        },
        notifications: {
          ...data.settings.notifications,
          ...updates.notifications,
        },
        adminProfile: {
          ...data.settings.adminProfile,
          ...updates.adminProfile,
        },
        socialLinks: {
          ...data.settings.socialLinks,
          ...updates.socialLinks,
        },
      };
      const next: DevStoreData = {
        ...data,
        settings: merged,
        activity: appendActivity(
          data.activity,
          "Settings Updated",
          "Updated store configuration",
          "settings",
          merged.adminProfile.name
        ),
      };
      return { next, result: merged };
    });
  }

  async markNotificationRead(id: string): Promise<void> {
    await this.withWriteLock((data) => {
      const readSet = new Set(data.readNotificationIds ?? []);
      readSet.add(id);
      return {
        next: {
          ...data,
          notifications: data.notifications.filter((n) => n.id !== id),
          readNotificationIds: Array.from(readSet),
        },
        result: undefined,
      };
    });
  }

  async markAllNotificationsRead(ids?: string[]): Promise<void> {
    await this.withWriteLock((data) => {
      const readSet = new Set(data.readNotificationIds ?? []);
      for (const n of data.notifications) {
        readSet.add(n.id);
      }
      if (ids) {
        for (const id of ids) {
          readSet.add(id);
        }
      }
      return {
        next: {
          ...data,
          notifications: [],
          readNotificationIds: Array.from(readSet),
        },
        result: undefined,
      };
    });
  }
}

import { isSupabaseConfigured } from "@/lib/supabase";
import { SupabaseStoreRepository } from "./supabase-repository";

const globalForStore = globalThis as unknown as {
  __prettyCornerRepo?: StoreRepository;
};

export function getStoreRepository(): StoreRepository {
  const useSupabase = isSupabaseConfigured();
  if (
    !globalForStore.__prettyCornerRepo ||
    (useSupabase &&
      !(globalForStore.__prettyCornerRepo instanceof SupabaseStoreRepository))
  ) {
    globalForStore.__prettyCornerRepo = useSupabase
      ? new SupabaseStoreRepository()
      : new JsonFileStoreRepository();
  }
  return globalForStore.__prettyCornerRepo!;
}
