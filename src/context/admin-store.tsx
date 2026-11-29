"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActivityLogItem,
  CatalogIndexItem,
  Category,
  Customer,
  InventoryStats,
  NotificationItem,
  Order,
  OrderStatus,
  PaymentStatus,
  Product,
  Promotion,
  StockAdjustment,
  StoreSettings,
  AdminSession,
} from "@/types/admin";
import { INITIAL_SETTINGS } from "@/data/mock-data";
import { generateId } from "@/lib/utils";
import { executeOrderUpdate } from "@/modules/orders/order-lifecycle";
import { executeStockAdjustment } from "@/modules/catalog/catalog-sync";
import { deriveCustomersFromOrders } from "@/lib/dev-store/mappers";
import { toast } from "sonner";

const AUTH_STORAGE_KEY = "pretty_corner_auth_session_v1";
const READ_NOTIF_STORAGE_KEY = "pretty_corner_read_notifications_v1";
const INACTIVITY_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours

function getClientReadNotificationIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(READ_NOTIF_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((id): id is string => typeof id === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function addClientReadNotificationIds(ids: string[]): void {
  if (typeof window === "undefined" || ids.length === 0) return;
  try {
    const current = getClientReadNotificationIds();
    for (const id of ids) current.add(id);
    // Cap stored IDs to prevent unbounded localStorage growth
    const trimmed = Array.from(current).slice(-200);
    window.localStorage.setItem(READ_NOTIF_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

function clearClientReadNotificationIds(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(READ_NOTIF_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getStoredSession(): AdminSession | null {
  if (typeof window === "undefined") return null;
  try {
    const sessionRaw = window.sessionStorage.getItem(AUTH_STORAGE_KEY);
    if (sessionRaw) {
      return JSON.parse(sessionRaw) as AdminSession;
    }
    const localRaw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (localRaw) {
      return JSON.parse(localRaw) as AdminSession;
    }
  } catch {
    return null;
  }
  return null;
}

function clearStoredSession() {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(AUTH_STORAGE_KEY);
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function saveStoredSession(session: AdminSession) {
  if (typeof window === "undefined") return;
  try {
    const raw = JSON.stringify(session);
    if (session.rememberMe) {
      window.localStorage.setItem(AUTH_STORAGE_KEY, raw);
      window.sessionStorage.removeItem(AUTH_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(AUTH_STORAGE_KEY, raw);
      window.localStorage.removeItem(AUTH_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

function isSessionValid(session: AdminSession | null): boolean {
  if (!session || !session.token || !session.expiresAt) return false;
  const now = Date.now();
  if (now > session.expiresAt) return false;
  if (now - session.lastActiveAt > INACTIVITY_TIMEOUT_MS) return false;
  return true;
}

interface PersistedState {
  products: Product[];
  categories: Category[];
  orders: Order[];
  customers: Customer[];
  stockHistory: StockAdjustment[];
  promotions: Promotion[];
  notifications: NotificationItem[];
  activity: ActivityLogItem[];
  settings: StoreSettings;
  inventoryStats: InventoryStats;
  catalogIndex: CatalogIndexItem[];
}

const EMPTY_INITIAL_STATE: PersistedState = {
  products: [],
  categories: [],
  orders: [],
  customers: [],
  stockHistory: [],
  promotions: [],
  notifications: [],
  activity: [],
  settings: INITIAL_SETTINGS,
  inventoryStats: {
    total: 0,
    inStock: 0,
    lowStock: 0,
    outOfStock: 0,
  },
  catalogIndex: [],
};

interface AdminContextValue extends PersistedState {
  hydrated: boolean;
  globalSearch: string;
  setGlobalSearch: (q: string) => void;
  refreshData: () => Promise<void>;

  // Authentication
  isAuthenticated: boolean;
  session: AdminSession | null;
  login: (email: string, password: string, rememberMe?: boolean) => Promise<boolean>;
  logout: () => Promise<void>;

  // Orders
  updateOrderStatus: (
    orderId: string,
    status: OrderStatus,
    note?: string
  ) => Promise<boolean>;
  updatePaymentStatus: (
    orderId: string,
    status: PaymentStatus
  ) => Promise<boolean>;
  updateUnifiedStatus: (
    orderId: string,
    status: "pending" | "paid" | "failed" | "expired" | "cancelled",
    note?: string
  ) => Promise<boolean>;
  updatePaymentReference: (orderId: string, reference: string) => void;

  // Products
  addProduct: (
    product: Omit<Product, "id" | "createdAt" | "updatedAt" | "soldCount">
  ) => Product;
  updateProduct: (productId: string, updates: Partial<Product>) => void;
  deleteProduct: (productId: string) => void;

  // Categories
  addCategory: (cat: Omit<Category, "id" | "createdAt">) => Category;
  updateCategory: (categoryId: string, updates: Partial<Category>) => void;
  deleteCategory: (categoryId: string) => void;

  // Inventory
  adjustStock: (
    productId: string,
    type: "increase" | "decrease",
    quantity: number,
    reason: string
  ) => void;

  // Promotions
  addPromotion: (
    promo: Omit<Promotion, "id" | "usageCount">
  ) => Promise<Promotion | null>;
  updatePromotion: (
    promoId: string,
    updates: Partial<Promotion>
  ) => Promise<boolean>;
  deletePromotion: (promoId: string) => Promise<boolean>;

  // Settings & Notifications
  updateSettings: (updates: Partial<StoreSettings>) => void;
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  resetDemoData: () => void;
}

type NotificationDraft = Omit<
  NotificationItem,
  "id" | "read" | "createdAt"
>;

const MAX_NOTIFICATIONS = 50;

function mergeSettings(saved?: Partial<StoreSettings>): StoreSettings {
  if (!saved) return INITIAL_SETTINGS;
  return {
    ...INITIAL_SETTINGS,
    ...saved,
    pickupOptions: { ...INITIAL_SETTINGS.pickupOptions, ...saved.pickupOptions },
    paymentMethods: {
      ...INITIAL_SETTINGS.paymentMethods,
      ...saved.paymentMethods,
    },
    notifications: { ...INITIAL_SETTINGS.notifications, ...saved.notifications },
    adminProfile: { ...INITIAL_SETTINGS.adminProfile, ...saved.adminProfile },
    socialLinks: { ...INITIAL_SETTINGS.socialLinks, ...saved.socialLinks },
    townshipDeliveryFees:
      saved.townshipDeliveryFees ?? INITIAL_SETTINGS.townshipDeliveryFees,
  };
}


function appendNotification(
  notifications: NotificationItem[],
  draft: NotificationDraft | null
): NotificationItem[] {
  if (!draft) return notifications;
  if (notifications.some((n) => !n.read && n.title === draft.title)) {
    return notifications;
  }
  return [
    {
      ...draft,
      id: generateId("notif"),
      read: false,
      createdAt: new Date().toISOString(),
    },
    ...notifications.slice(0, MAX_NOTIFICATIONS - 1),
  ];
}

const AdminContext = createContext<AdminContextValue | null>(null);

export function AdminProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<PersistedState>(EMPTY_INITIAL_STATE);
  const [hydrated, setHydrated] = useState(false);
  const [globalSearch, setGlobalSearch] = useState("");
  const inFlightRef = useRef<Promise<void> | null>(null);
  const lastFetchTimeRef = useRef<number>(0);

  const refreshFromApi = useCallback(async (force = false) => {
    const now = Date.now();
    // Throttle background refetches (e.g. visibility change) to at least 15 seconds apart
    if (!force && now - lastFetchTimeRef.current < 15000) {
      return;
    }
    if (inFlightRef.current) {
      return inFlightRef.current;
    }

    const promise = (async () => {
      try {
        const currentSession = getStoredSession();
        const headers: Record<string, string> = {};
        if (currentSession?.token) {
          headers["Authorization"] = `Bearer ${currentSession.token}`;
        }

        const res = await fetch("/api/admin/bootstrap", {
          cache: "no-store",
          headers: Object.keys(headers).length > 0 ? headers : undefined,
        });

        if (res.status === 401) {
          // If server rejects staff token or no session exists, clear expired session
          if (currentSession) {
            clearStoredSession();
            setIsAuthenticated(false);
            setSession(null);
          }
          return;
        }

        if (!res.ok) return;
        const data = (await res.json()) as Partial<PersistedState>;
        const orders = data.orders ?? [];
        const derived = deriveCustomersFromOrders(orders);
        const customers =
          data.customers && data.customers.length > 0
            ? data.customers
            : derived;
        const readIds = getClientReadNotificationIds();
        setState({
          products: data.products ?? [],
          categories: data.categories ?? [],
          orders,
          customers,
          stockHistory: data.stockHistory ?? [],
          promotions: data.promotions ?? [],
          notifications: (data.notifications ?? []).filter(
            (n) => !n.read && !readIds.has(n.id)
          ),
          activity: data.activity ?? [],
          settings: mergeSettings(data.settings),
          inventoryStats: data.inventoryStats ?? {
            total: 0,
            inStock: 0,
            lowStock: 0,
            outOfStock: 0,
          },
          catalogIndex: (data as { catalogIndex?: CatalogIndexItem[] }).catalogIndex ?? [],
        });
        lastFetchTimeRef.current = Date.now();
      } catch (error) {
        console.error("Failed to load admin store from API:", error);
      } finally {
        inFlightRef.current = null;
        setHydrated(true);
      }
    })();

    inFlightRef.current = promise;
    return promise;
  }, []);

  useEffect(() => {
    void refreshFromApi(true);

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refreshFromApi();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    // Periodic sync every 30 seconds for live updates
    const pollInterval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refreshFromApi();
      }
    }, 30000);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      clearInterval(pollInterval);
    };
  }, [refreshFromApi]);

  const persistMutation = useCallback(
    async <T = unknown,>(
      url: string,
      method: "POST" | "PATCH" | "DELETE",
      body?: unknown
    ): Promise<{ ok: boolean; error?: string; data?: T }> => {
      try {
        const currentSession = getStoredSession();
        const headers: Record<string, string> = {};
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }
        if (currentSession?.token) {
          headers["Authorization"] = `Bearer ${currentSession.token}`;
        }

        const res = await fetch(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });

        let payload: unknown = null;
        const text = await res.text();
        if (text) {
          try {
            payload = JSON.parse(text);
          } catch {
            payload = { error: text };
          }
        }

        if (!res.ok) {
          const message =
            payload &&
            typeof payload === "object" &&
            "error" in payload &&
            typeof (payload as { error?: unknown }).error === "string"
              ? (payload as { error: string }).error
              : `Request failed (${res.status})`;
          console.error(`API ${method} ${url} failed:`, message);
          await refreshFromApi(true);
          return { ok: false, error: message };
        }

        await refreshFromApi(true);
        return { ok: true, data: payload as T };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Network request failed";
        console.error(`API ${method} ${url} error:`, error);
        await refreshFromApi(true);
        return { ok: false, error: message };
      }
    },
    [refreshFromApi]
  );

  const pushActivity = useCallback(
    (
      prev: ActivityLogItem[],
      action: string,
      detail: string,
      category: ActivityLogItem["category"],
      actor: string
    ): ActivityLogItem[] => [
      {
        id: generateId("act"),
        action,
        detail,
        actor,
        timestamp: new Date().toISOString(),
        category,
      },
      ...prev.slice(0, 29),
    ],
    []
  );

  const [session, setSession] = useState<AdminSession | null>(() => {
    if (typeof window === "undefined") return null;
    const current = getStoredSession();
    if (current && isSessionValid(current)) {
      const refreshed: AdminSession = { ...current, lastActiveAt: Date.now() };
      saveStoredSession(refreshed);
      return refreshed;
    }
    if (current) {
      clearStoredSession();
    }
    return null;
  });

  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    const current = getStoredSession();
    return Boolean(current && isSessionValid(current));
  });

  const logout = useCallback(async () => {
    const current = getStoredSession();
    clearStoredSession();
    setIsAuthenticated(false);
    setSession(null);

    if (current?.token) {
      try {
        await fetch("/api/admin/logout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: current.token, email: current.user.email }),
        });
      } catch (err) {
        console.warn("Logout notification failed:", err);
      }
    }
  }, []);

  const login = useCallback(
    async (email: string, pass: string, rememberMe = false): Promise<boolean> => {
      try {
        const res = await fetch("/api/admin/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password: pass, rememberMe }),
        });

        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok && data.session) {
          const newSession = data.session as AdminSession;
          saveStoredSession(newSession);
          setSession(newSession);
          setIsAuthenticated(true);
          void refreshFromApi(true);
          return true;
        }
        return false;
      } catch (error) {
        console.error("Admin login API failed:", error);
        return false;
      }
    },
    []
  );

  // 2. Rolling Inactivity Watcher & Cross-Tab Synchronization
  useEffect(() => {
    if (!isAuthenticated || !session) return;

    let lastSaved = Date.now();

    const handleUserActivity = () => {
      const now = Date.now();
      // Throttle activity touch to once every 2 minutes
      if (now - lastSaved > 2 * 60 * 1000) {
        lastSaved = now;
        setSession((prev) => {
          if (!prev) return null;
          const updated: AdminSession = { ...prev, lastActiveAt: now };
          saveStoredSession(updated);
          return updated;
        });
      }
    };

    const events = ["mousedown", "keydown", "touchstart", "scroll"];
    events.forEach((ev) =>
      window.addEventListener(ev, handleUserActivity, { passive: true })
    );

    // Periodic check for expiration / inactivity timeout
    const intervalId = setInterval(() => {
      const active = getStoredSession();
      if (!isSessionValid(active)) {
        logout();
        if (
          typeof window !== "undefined" &&
          window.location.pathname.startsWith("/admin") &&
          window.location.pathname !== "/admin/login"
        ) {
          toast.error("Session expired due to inactivity. Please sign in again.");
        }
      }
    }, 30 * 1000); // Check every 30 seconds

    // Cross-tab sync: if another tab cleared the session or logged out
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === AUTH_STORAGE_KEY) {
        const updated = getStoredSession();
        if (!updated || !isSessionValid(updated)) {
          setIsAuthenticated(false);
          setSession(null);
        } else {
          setIsAuthenticated(true);
          setSession(updated);
        }
      }
    };
    window.addEventListener("storage", handleStorageChange);

    return () => {
      events.forEach((ev) =>
        window.removeEventListener(ev, handleUserActivity)
      );
      clearInterval(intervalId);
      window.removeEventListener("storage", handleStorageChange);
    };
  }, [isAuthenticated, logout, session]);

  const commitOrderMutation = useCallback(
    async (
      orderId: string,
      patchBody: Record<string, unknown>,
      fallbackError: string
    ): Promise<boolean> => {
      const result = await persistMutation<{
        order?: Order;
        mutation?: { updatedPromotions?: Promotion[] };
      }>(`/api/orders/${encodeURIComponent(orderId)}`, "PATCH", patchBody);

      if (!result.ok) {
        toast.error(result.error || fallbackError);
        return false;
      }

      if (result.data?.order || result.data?.mutation?.updatedPromotions) {
        setState((prev) => ({
          ...prev,
          orders: result.data?.order
            ? prev.orders.map((o) =>
                o.id === orderId ? result.data!.order! : o
              )
            : prev.orders,
          promotions:
            result.data?.mutation?.updatedPromotions ?? prev.promotions,
        }));
      }
      return true;
    },
    [persistMutation]
  );

  const updateOrderStatus = useCallback(
    async (
      orderId: string,
      status: OrderStatus,
      note?: string
    ): Promise<boolean> => {
      setState((prev) => {
        const target = prev.orders.find((o) => o.id === orderId);
        if (!target || target.orderStatus === status) return prev;

        const mutation = executeOrderUpdate(
          target,
          { orderStatus: status, note },
          prev.products,
          {
            actorName: prev.settings.adminProfile.name,
            lowStockAlertEnabled: prev.settings.notifications.lowStockAlert,
            promotions: prev.promotions,
            categories: prev.categories,
          }
        );

        let nextNotifications = prev.notifications;
        for (const notif of mutation.newNotifications) {
          nextNotifications = appendNotification(nextNotifications, notif);
        }

        return {
          ...prev,
          orders: prev.orders.map((o) =>
            o.id === orderId ? mutation.updatedOrder : o
          ),
          products: mutation.updatedProducts,
          promotions: mutation.updatedPromotions ?? prev.promotions,
          stockHistory: [...mutation.newAdjustments, ...prev.stockHistory],
          notifications: nextNotifications,
          activity: mutation.newActivity
            ? [mutation.newActivity, ...prev.activity.slice(0, 29)]
            : prev.activity,
        };
      });

      return commitOrderMutation(
        orderId,
        { orderStatus: status, note },
        "Failed to update order status"
      );
    },
    [commitOrderMutation]
  );

  const updatePaymentStatus = useCallback(
    async (orderId: string, status: PaymentStatus): Promise<boolean> => {
      setState((prev) => {
        const target = prev.orders.find((o) => o.id === orderId);
        if (!target || target.paymentStatus === status) return prev;

        const mutation = executeOrderUpdate(
          target,
          { paymentStatus: status },
          prev.products,
          {
            actorName: prev.settings.adminProfile.name,
            lowStockAlertEnabled: prev.settings.notifications.lowStockAlert,
            promotions: prev.promotions,
            categories: prev.categories,
          }
        );

        return {
          ...prev,
          orders: prev.orders.map((o) =>
            o.id === orderId ? mutation.updatedOrder : o
          ),
          promotions: mutation.updatedPromotions ?? prev.promotions,
          activity: mutation.newActivity
            ? [mutation.newActivity, ...prev.activity.slice(0, 29)]
            : prev.activity,
        };
      });

      return commitOrderMutation(
        orderId,
        { paymentStatus: status },
        "Failed to update payment status"
      );
    },
    [commitOrderMutation]
  );

  const updateUnifiedStatus = useCallback(
    async (
      orderId: string,
      unifiedStatus: "pending" | "paid" | "failed" | "expired" | "cancelled",
      note?: string
    ): Promise<boolean> => {
      let targetOrderStatus: OrderStatus;
      let targetPaymentStatus: PaymentStatus;

      switch (unifiedStatus) {
        case "paid":
          targetOrderStatus = "Shipped";
          targetPaymentStatus = "Paid";
          break;
        case "pending":
          targetOrderStatus = "Pending";
          targetPaymentStatus = "Pending";
          break;
        case "failed":
          targetOrderStatus = "Pending";
          targetPaymentStatus = "Failed";
          break;
        case "expired":
          targetOrderStatus = "Expired";
          targetPaymentStatus = "Expired";
          break;
        case "cancelled":
          targetOrderStatus = "Cancelled";
          targetPaymentStatus = "Cancelled";
          break;
      }

      setState((prev) => {
        const target = prev.orders.find((o) => o.id === orderId);
        if (!target) return prev;

        const mutation = executeOrderUpdate(
          target,
          {
            orderStatus: targetOrderStatus,
            paymentStatus: targetPaymentStatus,
            note: note ?? `Status updated to ${unifiedStatus}`,
          },
          prev.products,
          {
            actorName: prev.settings.adminProfile.name,
            lowStockAlertEnabled: prev.settings.notifications.lowStockAlert,
            promotions: prev.promotions,
            categories: prev.categories,
          }
        );

        let nextNotifications = prev.notifications;
        for (const notif of mutation.newNotifications) {
          nextNotifications = appendNotification(nextNotifications, notif);
        }

        return {
          ...prev,
          orders: prev.orders.map((o) =>
            o.id === orderId ? mutation.updatedOrder : o
          ),
          products: mutation.updatedProducts,
          promotions: mutation.updatedPromotions ?? prev.promotions,
          stockHistory: [...mutation.newAdjustments, ...prev.stockHistory],
          notifications: nextNotifications,
          activity: mutation.newActivity
            ? [mutation.newActivity, ...prev.activity.slice(0, 29)]
            : prev.activity,
        };
      });

      return commitOrderMutation(
        orderId,
        {
          orderStatus: targetOrderStatus,
          paymentStatus: targetPaymentStatus,
          note,
        },
        "Failed to update order status"
      );
    },
    [commitOrderMutation]
  );

  const updatePaymentReference = useCallback(
    (orderId: string, reference: string) => {
      setState((prev) => {
        const target = prev.orders.find((o) => o.id === orderId);
        if (!target) return prev;

        const mutation = executeOrderUpdate(
          target,
          { transactionReference: reference },
          prev.products,
          { actorName: prev.settings.adminProfile.name }
        );

        return {
          ...prev,
          orders: prev.orders.map((o) =>
            o.id === orderId ? mutation.updatedOrder : o
          ),
        };
      });

      void persistMutation(`/api/orders/${encodeURIComponent(orderId)}`, "PATCH", {
        transactionReference: reference,
      });
    },
    [persistMutation]
  );

  const addProduct = useCallback(
    (
      productData: Omit<Product, "id" | "createdAt" | "updatedAt" | "soldCount">
    ): Product => {
      const now = new Date().toISOString();
      const tempId = generateId("prod");
      const newProduct: Product = {
        ...productData,
        id: tempId,
        slug: productData.slug || tempId,
        soldCount: 0,
        createdAt: now,
        updatedAt: now,
      };

      setState((prev) => ({
        ...prev,
        products: [newProduct, ...prev.products],
        activity: pushActivity(
          prev.activity,
          "Product Added",
          `Created ${newProduct.name} (${newProduct.sku})`,
          "product",
          prev.settings.adminProfile.name
        ),
      }));

      void persistMutation("/api/products", "POST", {
        ...productData,
        id: tempId,
      });

      return newProduct;
    },
    [persistMutation, pushActivity]
  );

  const updateProduct = useCallback(
    (productId: string, updates: Partial<Product>) => {
      const now = new Date().toISOString();
      setState((prev) => {
        const target = prev.products.find((p) => p.id === productId);
        if (!target) return prev;
        return {
          ...prev,
          products: prev.products.map((p) =>
            p.id === productId ? { ...p, ...updates, updatedAt: now } : p
          ),
          activity: pushActivity(
            prev.activity,
            "Product Updated",
            `Updated ${updates.name ?? target.name}`,
            "product",
            prev.settings.adminProfile.name
          ),
        };
      });

      void persistMutation(
        `/api/products/${encodeURIComponent(productId)}`,
        "PATCH",
        updates
      );
    },
    [persistMutation, pushActivity]
  );

  const deleteProduct = useCallback(
    (productId: string) => {
      setState((prev) => {
        const target = prev.products.find((p) => p.id === productId);
        if (!target) return prev;
        return {
          ...prev,
          products: prev.products.filter((p) => p.id !== productId),
          activity: pushActivity(
            prev.activity,
            "Product Deleted",
            `Removed ${target.name}`,
            "product",
            prev.settings.adminProfile.name
          ),
        };
      });

      void persistMutation(
        `/api/products/${encodeURIComponent(productId)}`,
        "DELETE"
      );
    },
    [persistMutation, pushActivity]
  );

  const addCategory = useCallback(
    (cat: Omit<Category, "id" | "createdAt">): Category => {
      const newCat: Category = {
        ...cat,
        id: generateId("cat"),
        createdAt: new Date().toISOString(),
      };
      setState((prev) => ({
        ...prev,
        categories: [...prev.categories, newCat],
      }));
      void persistMutation("/api/categories", "POST", cat);
      return newCat;
    },
    [persistMutation]
  );

  const updateCategory = useCallback(
    (categoryId: string, updates: Partial<Category>) => {
      setState((prev) => ({
        ...prev,
        categories: prev.categories.map((c) =>
          c.id === categoryId ? { ...c, ...updates } : c
        ),
      }));
      void persistMutation(
        `/api/categories/${encodeURIComponent(categoryId)}`,
        "PATCH",
        updates
      );
    },
    [persistMutation]
  );

  const deleteCategory = useCallback(
    (categoryId: string) => {
      setState((prev) => ({
        ...prev,
        categories: prev.categories.filter((c) => c.id !== categoryId),
      }));
      void persistMutation(
        `/api/categories/${encodeURIComponent(categoryId)}`,
        "DELETE"
      );
    },
    [persistMutation]
  );

  const adjustStock = useCallback(
    (
      productId: string,
      type: "increase" | "decrease",
      quantity: number,
      reason: string
    ) => {
      setState((prev) => {
        const target = prev.products.find((p) => p.id === productId);
        if (!target || quantity <= 0) return prev;
        const deepResult = executeStockAdjustment(
          target,
          type,
          quantity,
          {
            actorName: prev.settings.adminProfile.name,
            reason,
            promotions: prev.promotions,
            allProducts: prev.products,
            categories: prev.categories,
            lowStockAlertEnabled: prev.settings.notifications.lowStockAlert,
          }
        );

        let nextNotifications = prev.notifications;
        if (deepResult.newNotification) {
          nextNotifications = appendNotification(
            nextNotifications,
            deepResult.newNotification
          );
        }

        return {
          ...prev,
          products: prev.products.map((p) =>
            p.id === productId ? deepResult.updatedProduct : p
          ),
          promotions: deepResult.updatedPromotions ?? prev.promotions,
          stockHistory: [deepResult.adjustment, ...prev.stockHistory],
          notifications: nextNotifications,
        };
      });

      void persistMutation("/api/inventory/adjust", "POST", {
        productId,
        type,
        quantity,
        reason,
      });
    },
    [persistMutation]
  );

  const addPromotion = useCallback(
    async (
      promo: Omit<Promotion, "id" | "usageCount">
    ): Promise<Promotion | null> => {
      const tempId = generateId("promo");
      const created: Promotion = {
        ...promo,
        id: tempId,
        usageCount: 0,
      };
      setState((prev) => ({
        ...prev,
        promotions: [created, ...prev.promotions],
      }));
      const result = await persistMutation<{ promotion?: Promotion }>(
        "/api/promotions",
        "POST",
        promo
      );
      if (!result.ok) {
        setState((prev) => ({
          ...prev,
          promotions: prev.promotions.filter((p) => p.id !== tempId),
        }));
        toast.error(result.error || "Failed to create promotion");
        return null;
      }
      const saved = result.data?.promotion ?? created;
      setState((prev) => ({
        ...prev,
        promotions: prev.promotions.some((p) => p.id === saved.id)
          ? prev.promotions
          : [saved, ...prev.promotions.filter((p) => p.id !== tempId)],
      }));
      return saved;
    },
    [persistMutation]
  );

  const updatePromotion = useCallback(
    async (
      promoId: string,
      updates: Partial<Promotion>
    ): Promise<boolean> => {
      setState((prev) => ({
        ...prev,
        promotions: prev.promotions.map((p) =>
          p.id === promoId ? { ...p, ...updates } : p
        ),
      }));
      const result = await persistMutation<{ promotion?: Promotion }>(
        `/api/promotions/${encodeURIComponent(promoId)}`,
        "PATCH",
        updates
      );
      if (!result.ok) {
        toast.error(result.error || "Failed to update promotion");
        return false;
      }
      return true;
    },
    [persistMutation]
  );

  const deletePromotion = useCallback(
    async (promoId: string): Promise<boolean> => {
      setState((prev) => ({
        ...prev,
        promotions: prev.promotions.filter((p) => p.id !== promoId),
      }));
      const result = await persistMutation(
        `/api/promotions/${encodeURIComponent(promoId)}`,
        "DELETE"
      );
      if (!result.ok) {
        toast.error(result.error || "Failed to delete promotion");
        return false;
      }
      return true;
    },
    [persistMutation]
  );

  const updateSettings = useCallback(
    (updates: Partial<StoreSettings>) => {
      setState((prev) => ({
        ...prev,
        settings: { ...prev.settings, ...updates },
      }));
      void persistMutation("/api/settings", "PATCH", updates);
    },
    [persistMutation]
  );

  const markNotificationRead = useCallback(
    (id: string) => {
      addClientReadNotificationIds([id]);
      setState((prev) => ({
        ...prev,
        notifications: prev.notifications.filter((n) => n.id !== id),
      }));
      void persistMutation("/api/notifications/read", "POST", { id });
    },
    [persistMutation]
  );

  const markAllNotificationsRead = useCallback(() => {
    setState((prev) => {
      const ids = prev.notifications.map((n) => n.id);
      addClientReadNotificationIds(ids);
      void persistMutation("/api/notifications/read", "POST", { ids });
      return {
        ...prev,
        notifications: [],
      };
    });
  }, [persistMutation]);

  const resetDemoData = useCallback(() => {
    clearClientReadNotificationIds();
    void persistMutation("/api/admin/reset", "POST");
  }, [persistMutation]);

  const value = useMemo<AdminContextValue>(
    () => ({
      ...state,
      hydrated,
      globalSearch,
      setGlobalSearch,
      isAuthenticated,
      session,
      login,
      logout,
      updateOrderStatus,
      updatePaymentStatus,
      updateUnifiedStatus,
      updatePaymentReference,
      addProduct,
      updateProduct,
      deleteProduct,
      addCategory,
      updateCategory,
      deleteCategory,
      adjustStock,
      addPromotion,
      updatePromotion,
      deletePromotion,
      updateSettings,
      markNotificationRead,
      markAllNotificationsRead,
      resetDemoData,
      refreshData: refreshFromApi,
    }),
    [
      state,
      hydrated,
      globalSearch,
      isAuthenticated,
      session,
      login,
      logout,
      updateOrderStatus,
      updatePaymentStatus,
      updateUnifiedStatus,
      updatePaymentReference,
      addProduct,
      updateProduct,
      deleteProduct,
      addCategory,
      updateCategory,
      deleteCategory,
      adjustStock,
      addPromotion,
      updatePromotion,
      deletePromotion,
      updateSettings,
      markNotificationRead,
      markAllNotificationsRead,
      resetDemoData,
      refreshFromApi,
    ]
  );

  return (
    <AdminContext.Provider value={value}>{children}</AdminContext.Provider>
  );
}

export function useAdminStore() {
  const ctx = useContext(AdminContext);
  if (!ctx) {
    throw new Error("useAdminStore must be used within AdminProvider");
  }
  return ctx;
}
