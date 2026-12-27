import { flags } from "../config/env.js";
import { DEFAULT_TIMEZONE, localDayKey, parseBusinessHours } from "../lib/businessHours.js";
import { createOrderCode, recalculateCashChangeForCents } from "../lib/money.js";
import {
  parseDateDay,
  type CategoryFilter,
  type OrderFilter,
  type ProductFilter,
} from "../lib/filters.js";
import {
  mergeBotInterventions,
  summarizeBotPerformance,
  type BotPerformanceReport,
} from "../lib/botPerformance.js";
import { buildOrderStats, isValidDayKey } from "../lib/orderStats.js";
import type { PageResult } from "../lib/pagination.js";
import { getSupabase } from "../lib/supabase.js";
import { sameWaPhone, waPhoneVariants } from "../lib/phone.js";
import {
  isOrderFlowState,
  type Addon,
  type AppNotification,
  type CartItem,
  type Category,
  type Conversation,
  type ConversationContext,
  type ConversationMessage,
  type ConversationMessageActions,
  type ConversationMessageAuthor,
  type ConversationMessageDirection,
  type ConversationState,
  type Crust,
  type Customer,
  type DeliveryNeighborhood,
  type Fulfillment,
  type NotificationType,
  type Order,
  type OrderItem,
  type OrderLog,
  type OrderLogAction,
  type OrderStatus,
  type PaymentMethod,
  type PaymentMethodKind,
  type PizzaKind,
  type Product,
  type ProductOptionGroup,
  type SaveConversationOptions,
  type Size,
  type Store,
  type StorePatch,
  type StorePaymentMethod,
} from "../types.js";
import { STATUS_LABEL, isAllowedOrderStatus } from "../conversation/status.js";
import { resolveDeliveryFee } from "../conversation/deliveryFee.js";
import { memoryStore } from "./memory.js";

const PRODUCT_SELECT_CORE =
  "*, categories(name, sort_order), product_option_groups(*, product_options(*))";
const PRODUCT_SELECT = `${PRODUCT_SELECT_CORE}, product_addons(addon_id, addons(id, name, price, sort_order, active))`;

function mapOptionGroups(row: Record<string, unknown>): ProductOptionGroup[] {
  const groups = row.product_option_groups;
  if (!Array.isArray(groups)) return [];
  return [...groups]
    .sort(
      (a, b) =>
        Number((a as { sort_order?: number }).sort_order ?? 0) -
        Number((b as { sort_order?: number }).sort_order ?? 0),
    )
    .map((raw) => {
      const group = raw as Record<string, unknown>;
      const options = Array.isArray(group.product_options)
        ? [...group.product_options]
        : [];
      return {
        id: String(group.id),
        name: String(group.name),
        required: group.required !== false,
        minSelect: Number(group.min_select ?? 1),
        maxSelect: Number(group.max_select ?? 1),
        priceMode: group.price_mode === "replace" ? "replace" : "addon",
        exclusiveSet: (group.exclusive_set as string | null) ?? null,
        price: Number(group.price ?? 0),
        sortOrder: Number(group.sort_order ?? 0),
        options: options
          .sort(
            (a, b) =>
              Number((a as { sort_order?: number }).sort_order ?? 0) -
              Number((b as { sort_order?: number }).sort_order ?? 0),
          )
          .map((item) => {
            const option = item as Record<string, unknown>;
            return {
              id: String(option.id),
              name: String(option.name),
              extraPrice: Number(option.extra_price ?? 0),
              sortOrder: Number(option.sort_order ?? 0),
              active: option.active !== false,
            };
          }),
      };
    });
}

/** Catálogo de tamanhos (Adicionais) é a fonte de verdade dos preços. */
let sizeCatalogCache: { expires: number; items: Size[] } | null = null;

function invalidateSizeCatalogCache() {
  sizeCatalogCache = null;
}

function applyCatalogSizePrices(
  groups: ProductOptionGroup[],
  catalog: Size[],
): ProductOptionGroup[] {
  if (!groups.length || !catalog.length) return groups;
  const byName = new Map(
    catalog.map((size) => [size.name.trim().toLowerCase(), size]),
  );
  return groups.map((group) => {
    if (!group.exclusiveSet?.trim()) return group;
    const match = byName.get(group.name.trim().toLowerCase());
    if (!match) return group;
    return {
      ...group,
      name: match.name,
      price: match.price,
      maxSelect: Math.max(1, match.maxSelect),
      priceMode: match.priceMode,
    };
  });
}

async function loadSizeCatalog(): Promise<Size[]> {
  const now = Date.now();
  if (sizeCatalogCache && sizeCatalogCache.expires > now) {
    return sizeCatalogCache.items;
  }
  const items = await listAllSizes();
  sizeCatalogCache = { expires: now + 10_000, items };
  return items;
}

async function enrichProductSizes(product: Product): Promise<Product> {
  const catalog = await loadSizeCatalog();
  return {
    ...product,
    optionGroups: applyCatalogSizePrices(product.optionGroups, catalog),
  };
}

async function enrichProductsSizes(products: Product[]): Promise<Product[]> {
  if (!products.length) return products;
  const catalog = await loadSizeCatalog();
  return products.map((product) => ({
    ...product,
    optionGroups: applyCatalogSizePrices(product.optionGroups, catalog),
  }));
}

/** Propaga alteração do catálogo para grupos de tamanho já linkados nos produtos. */
async function propagateSizeToProductGroups(
  previousName: string,
  size: Size,
) {
  const supabase = getSupabase();
  if (!supabase) {
    memoryStore.propagateSizeToProducts(previousName, size);
    return;
  }
  const { error } = await supabase
    .from("product_option_groups")
    .update({
      name: size.name,
      price: size.price,
      max_select: Math.max(1, Math.min(10, size.maxSelect)),
      price_mode: size.priceMode,
    })
    .eq("name", previousName)
    .not("exclusive_set", "is", null);
  if (error) {
    console.error(
      "[sizes] falha ao propagar preço para produtos:",
      error.message,
    );
  }
}

function parseBatchCategoryIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw
        .map((item) => String(item ?? "").trim())
        .filter(Boolean),
    ),
  ];
}

function mapStore(row: Record<string, unknown>): Store {
  return {
    id: String(row.id),
    name: String(row.name),
    segment: String(row.segment ?? "generic"),
    phone: (row.phone as string | null) ?? null,
    timezone: String(row.timezone ?? DEFAULT_TIMEZONE) || DEFAULT_TIMEZONE,
    deliveryEnabled: Boolean(row.delivery_enabled ?? true),
    pickupEnabled: Boolean(row.pickup_enabled ?? true),
    deliveryFeeCents: Number(row.delivery_fee_cents ?? 0),
    idleTimeoutMinutes: Math.max(1, Number(row.idle_timeout_minutes ?? 60)),
    defaultAcceptMinutes: Math.min(
      480,
      Math.max(
        1,
        Number(row.default_accept_minutes ?? row.default_prep_minutes ?? 40),
      ),
    ),
    autoAcceptOrders: Boolean(row.auto_accept_orders ?? false),
    allowCustomerCancel: Boolean(row.allow_customer_cancel ?? false),
    batchCategoryIds: parseBatchCategoryIds(row.batch_category_ids),
    profilePhotoUrl: (row.profile_photo_url as string | null) ?? null,
    legalName: (row.legal_name as string | null) ?? null,
    cnpj: (row.cnpj as string | null) ?? null,
    receiptFooter: (row.receipt_footer as string | null) ?? null,
    businessHours: (() => {
      try {
        return parseBusinessHours(row.business_hours);
      } catch {
        return null;
      }
    })(),
    neighborhoods: [],
    botFlowVersion: row.bot_flow_version === "v2" ? "v2" : "v1",
    menuImageUrl: (row.menu_image_url as string | null) ?? null,
    orderExampleText: (() => {
      const raw = row.order_example_text;
      if (raw == null) return null;
      const text = String(raw).trim();
      return text || null;
    })(),
  };
}

function mapAddon(row: Record<string, unknown>): Addon {
  return {
    id: String(row.id),
    name: String(row.name),
    price: Number(row.price ?? 0),
    sortOrder: Number(row.sort_order ?? 0),
    active: Boolean(row.active ?? true),
  };
}

function mapProductAddons(row: Record<string, unknown>): Addon[] {
  const links = row.product_addons;
  if (!Array.isArray(links)) return [];
  return links
    .map((link) => {
      const typed = link as { addons?: Record<string, unknown> | Record<string, unknown>[] };
      const raw = Array.isArray(typed.addons) ? typed.addons[0] : typed.addons;
      return raw ? mapAddon(raw) : null;
    })
    .filter((item): item is Addon => Boolean(item))
    .sort(
      (left, right) =>
        left.sortOrder - right.sortOrder || left.name.localeCompare(right.name, "pt-BR"),
    );
}

function missingAddonsTable(message?: string) {
  return Boolean(
    message?.includes("addons") ||
      message?.includes("product_addons") ||
      message?.includes("addons_enabled"),
  );
}

function mapProduct(row: Record<string, unknown>): Product {
  const category = row.categories as { name?: string; sort_order?: number } | null;
  return {
    id: String(row.id),
    categoryId: String(row.category_id),
    categoryName: category?.name ?? "Cardápio",
    categorySortOrder: Number(category?.sort_order ?? 0),
    sortOrder: Number(row.sort_order ?? 0),
    name: String(row.name),
    description: (() => {
      const raw = (row.description as string | null) ?? null;
      if (raw == null) return null;
      const text = String(raw).trim();
      if (!text || text.toLowerCase() === "null") return null;
      return text;
    })(),
    price:
      row.price != null
        ? Number(row.price)
        : Number(row.price_cents ?? 0) / 100,
    active: Boolean(row.active ?? true),
    customizable: Boolean(row.customizable ?? false),
    pizzaKind: parsePizzaKind(row.pizza_kind),
    menuCode: parseMenuCodeValue(row.menu_code),
    notesEnabled: Boolean(row.notes_enabled ?? false),
    addonsEnabled: Boolean(row.addons_enabled ?? false),
    crustsEnabled: Boolean(row.crusts_enabled ?? false),
    quantityEnabled: Boolean(row.quantity_enabled ?? false),
    addons: mapProductAddons(row),
    optionGroups: mapOptionGroups(row),
  };
}

function missingProductSortOrderColumn(message?: string) {
  return Boolean(
    message?.includes("sort_order") &&
      (message.includes("products") || message.includes('column "sort_order"')),
  );
}

function compareProductsByOrder(a: Product, b: Product) {
  return (
    a.categorySortOrder - b.categorySortOrder ||
    a.sortOrder - b.sortOrder ||
    a.name.localeCompare(b.name, "pt-BR")
  );
}

function parsePizzaKind(raw: unknown): PizzaKind | null {
  return raw === "salgada" || raw === "doce" ? raw : null;
}

function parseMenuCodeValue(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const value = Math.round(Number(raw));
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function missingMenuCodeColumn(message?: string) {
  return Boolean(message?.includes("menu_code"));
}

async function assertUniqueMenuCode(
  storeId: string,
  menuCode: number | null,
  excludeProductId?: string,
) {
  if (menuCode == null) return;
  const supabase = getSupabase();
  if (!supabase) {
    memoryStore.assertUniqueMenuCode(menuCode, excludeProductId);
    return;
  }
  let query = supabase
    .from("products")
    .select("id, name")
    .eq("store_id", storeId)
    .eq("menu_code", menuCode)
    .limit(1);
  if (excludeProductId) query = query.neq("id", excludeProductId);
  const { data, error } = await query.maybeSingle();
  if (error && missingMenuCodeColumn(error.message)) {
    throw new Error("Rode a migration 058_product_menu_code.sql no Supabase.");
  }
  if (data) {
    const other = String((data as { name?: string }).name ?? "outro item");
    throw new Error(
      `O código *${String(menuCode).padStart(2, "0")}* já está em uso em *${other}*.`,
    );
  }
}

function missingPizzaKindColumn(message?: string) {
  return Boolean(message?.includes("pizza_kind"));
}

function mapOrder(row: Record<string, unknown>): Order {
  const customer = row.customers as
    | { wa_phone?: string; name?: string | null }
    | undefined;
  const items = Array.isArray(row.order_items)
    ? row.order_items.map((item) => {
        const typed = item as Record<string, unknown>;
        return {
          id: String(typed.id),
          name: String(typed.name),
          quantity: Number(typed.quantity),
          unitPriceCents: Number(typed.unit_price_cents),
          extras: Array.isArray(typed.extras)
            ? (typed.extras as OrderItem["extras"])
            : [],
          notes: (typed.notes as string | null) ?? null,
        };
      })
    : [];

  return {
    id: String(row.id),
    storeId: String(row.store_id),
    customerId: String(row.customer_id),
    customerPhone: customer?.wa_phone,
    customerName:
      (row.contact_name != null && String(row.contact_name).trim()) ||
      customer?.name ||
      null,
    code: String(row.code),
    status: row.status as OrderStatus,
    fulfillment: row.fulfillment as Fulfillment,
    paymentMethod: (row.payment_method as PaymentMethod | null) ?? null,
    paymentMethodLabel:
      row.payment_method_label != null
        ? String(row.payment_method_label).trim() || null
        : null,
    changeForCents:
      row.change_for_cents == null ? null : Math.max(0, Number(row.change_for_cents)),
    addressText: (row.address_text as string | null) ?? null,
    neighborhoodName: (row.neighborhood_name as string | null) ?? null,
    neighborhoodId:
      row.neighborhood_id != null ? String(row.neighborhood_id) : null,
    notes: (row.notes as string | null) ?? null,
    cancelReason:
      row.cancel_reason != null
        ? String(row.cancel_reason).replace(/\s+/g, " ").trim() || null
        : null,
    subtotalCents: Number(row.subtotal_cents ?? 0),
    deliveryFeeCents: Number(row.delivery_fee_cents ?? 0),
    totalCents: Number(row.total_cents ?? 0),
    prepMinutes:
      row.prep_minutes == null ? null : Math.max(1, Number(row.prep_minutes)),
    createdAt: String(row.created_at),
    autoPrintRequestedAt: row.auto_print_requested_at
      ? String(row.auto_print_requested_at)
      : null,
    autoPrintClaimedAt: row.auto_print_claimed_at
      ? String(row.auto_print_claimed_at)
      : null,
    autoPrintClaimedBy:
      row.auto_print_claimed_by != null
        ? String(row.auto_print_claimed_by)
        : null,
    autoPrintedAt: row.auto_printed_at
      ? String(row.auto_printed_at)
      : null,
    items,
  };
}

function mapNeighborhood(row: Record<string, unknown>): DeliveryNeighborhood {
  return {
    id: String(row.id),
    name: String(row.name),
    feeCents: Math.max(0, Number(row.fee_cents ?? 0)),
  };
}

function missingNeighborhoodsTable(message?: string) {
  return Boolean(message?.includes("delivery_neighborhoods"));
}

async function listNeighborhoods(storeId: string): Promise<DeliveryNeighborhood[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listNeighborhoods();

  const { data, error } = await supabase
    .from("delivery_neighborhoods")
    .select("id, name, fee_cents")
    .eq("store_id", storeId)
    .order("name");
  if (error) {
    if (missingNeighborhoodsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapNeighborhood(row as Record<string, unknown>));
}

async function hydrateStore(row: Record<string, unknown>): Promise<Store> {
  const store = mapStore(row);
  store.neighborhoods = await listNeighborhoods(store.id);
  return store;
}

export async function getStore(): Promise<Store> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getStore();

  const { data, error } = await supabase
    .from("stores")
    .select("*")
    .limit(1)
    .maybeSingle();
  if (error || !data) return memoryStore.getStore();
  return hydrateStore(data as Record<string, unknown>);
}

export async function updateStore(patch: StorePatch): Promise<Store> {
  const payload: Record<string, unknown> = {};
  if (patch.idleTimeoutMinutes !== undefined) {
    payload.idle_timeout_minutes = Math.min(
      10080,
      Math.max(1, Math.round(Number(patch.idleTimeoutMinutes))),
    );
  }
  if (patch.deliveryFeeCents !== undefined) {
    payload.delivery_fee_cents = Math.max(
      0,
      Math.round(Number(patch.deliveryFeeCents)),
    );
  }
  if (patch.name !== undefined) {
    payload.name = patch.name;
  }
  if (patch.profilePhotoUrl !== undefined) {
    payload.profile_photo_url = patch.profilePhotoUrl;
  }
  if (patch.legalName !== undefined) {
    payload.legal_name = patch.legalName;
  }
  if (patch.cnpj !== undefined) {
    payload.cnpj = patch.cnpj;
  }
  if (patch.receiptFooter !== undefined) {
    payload.receipt_footer = patch.receiptFooter;
  }
  if (patch.businessHours !== undefined) {
    payload.business_hours = patch.businessHours;
  }
  if (patch.defaultAcceptMinutes !== undefined) {
    payload.default_accept_minutes = Math.min(
      480,
      Math.max(1, Math.round(Number(patch.defaultAcceptMinutes))),
    );
  }
  if (patch.autoAcceptOrders !== undefined) {
    payload.auto_accept_orders = Boolean(patch.autoAcceptOrders);
  }
  if (patch.allowCustomerCancel !== undefined) {
    payload.allow_customer_cancel = Boolean(patch.allowCustomerCancel);
  }
  if (patch.botFlowVersion !== undefined) {
    payload.bot_flow_version = patch.botFlowVersion === "v2" ? "v2" : "v1";
  }
  if (patch.menuImageUrl !== undefined) {
    payload.menu_image_url = patch.menuImageUrl;
  }
  if (patch.orderExampleText !== undefined) {
    const text =
      patch.orderExampleText == null
        ? null
        : String(patch.orderExampleText).replace(/\s+/g, " ").trim().slice(0, 280) || null;
    payload.order_example_text = text;
  }
  if (patch.batchCategoryIds !== undefined) {
    payload.batch_category_ids = parseBatchCategoryIds(patch.batchCategoryIds);
  }
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateStore(patch);

  const current = await getStore();
  const { data, error } = await supabase
    .from("stores")
    .update(payload)
    .eq("id", current.id)
    .select("*")
    .maybeSingle();
  if (error || !data) {
    throw new Error(
      error?.message?.includes("idle_timeout_minutes")
        ? "Rode a migration 014_store_idle_timeout.sql no Supabase."
        : error?.message?.includes("profile_photo_url")
          ? "Rode a migration 022_store_branding.sql no Supabase."
        : error?.message?.includes("legal_name") ||
            error?.message?.includes("receipt_footer") ||
            /\bcnpj\b/i.test(error?.message ?? "")
          ? "Rode a migration 023_store_receipt.sql no Supabase."
        : error?.message?.includes("business_hours")
          ? "Rode a migration 027_store_hours.sql no Supabase."
        : error?.message?.includes("default_accept_minutes") ||
            error?.message?.includes("default_prep_minutes") ||
            error?.message?.includes("auto_accept_orders")
          ? "Rode as migrations 029 e 033 no banco (aceite automático)."
        : error?.message?.includes("allow_customer_cancel")
          ? "Rode a migration 036_store_allow_customer_cancel.sql no Supabase."
        : error?.message?.includes("batch_category_ids")
          ? "Rode a migration 043_store_batch_category_ids.sql no Supabase."
        : error?.message?.includes("order_example_text")
          ? "Rode a migration 057_store_order_example.sql no Supabase."
        : error?.message?.includes("bot_flow_version") || error?.message?.includes("menu_image_url")
          ? "Rode a migration 053_store_bot_flow.sql no Supabase."
        : error?.message ?? "Falha ao salvar as configurações.",
    );
  }
  return hydrateStore(data as Record<string, unknown>);
}

export async function saveStoreMenuImage(storeId: string, bytes: Buffer, mime: string) {
  const supabase = getSupabase();
  if (!supabase) {
    return `data:${mime};base64,${bytes.toString("base64")}`;
  }
  const ext = mime === "image/png" ? "png" : "jpg";
  const path = `${storeId}/menu.${ext}`;
  const { error } = await supabase.storage.from("store-branding").upload(path, bytes, {
    upsert: true,
    contentType: mime,
  });
  if (error) {
    throw new Error(
      error.message.includes("store-branding") || error.message.includes("Bucket")
        ? "Rode a migration 022_store_branding.sql no Supabase."
        : error.message,
    );
  }
  const { data } = supabase.storage.from("store-branding").getPublicUrl(path);
  return `${data.publicUrl}?t=${Date.now()}`;
}

/** Último nome de contato digitado pelo cliente em um pedido (não o nome do perfil do WhatsApp). */
export async function findLastContactName(customerId: string): Promise<string | null> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.findLatestOrder(customerId)?.customerName?.trim() || null;

  const { data, error } = await supabase
    .from("orders")
    .select("contact_name")
    .eq("customer_id", customerId)
    .not("contact_name", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const name = String((data as Record<string, unknown>).contact_name ?? "").trim();
  return name || null;
}

export type SavedDeliveryAddress = {
  addressText: string;
  neighborhoodId: string | null;
  neighborhoodName: string | null;
};

/** Endereço do último pedido de entrega do cliente (inclui cancelados: o endereço segue válido). */
export async function findLastDeliveryAddress(customerId: string): Promise<SavedDeliveryAddress | null> {
  const supabase = getSupabase();
  if (!supabase) {
    const order = memoryStore
      .listOrders()
      .find(
        (item) =>
          item.customerId === customerId &&
          item.fulfillment === "delivery" &&
          item.addressText?.trim(),
      );
    return order?.addressText
      ? {
          addressText: order.addressText.trim(),
          neighborhoodId: order.neighborhoodId ?? null,
          neighborhoodName: order.neighborhoodName ?? null,
        }
      : null;
  }

  const { data, error } = await supabase
    .from("orders")
    .select("address_text, neighborhood_id, neighborhood_name")
    .eq("customer_id", customerId)
    .eq("fulfillment", "delivery")
    .not("address_text", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  const addressText = String(row.address_text ?? "").trim();
  if (!addressText) return null;
  return {
    addressText,
    neighborhoodId: row.neighborhood_id != null ? String(row.neighborhood_id) : null,
    neighborhoodName: row.neighborhood_name != null ? String(row.neighborhood_name) : null,
  };
}

export async function saveStoreProfilePhoto(storeId: string, bytes: Buffer) {
  const supabase = getSupabase();
  if (!supabase) {
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
  }
  const path = `${storeId}/profile.jpg`;
  const { error } = await supabase.storage.from("store-branding").upload(path, bytes, {
    upsert: true,
    contentType: "image/jpeg",
  });
  if (error) {
    throw new Error(
      error.message.includes("store-branding") || error.message.includes("Bucket")
        ? "Rode a migration 022_store_branding.sql no Supabase."
        : error.message,
    );
  }
  const { data } = supabase.storage.from("store-branding").getPublicUrl(path);
  return `${data.publicUrl}?t=${Date.now()}`;
}

export async function createNeighborhood(input: {
  name: string;
  feeCents: number;
}): Promise<DeliveryNeighborhood> {
  const name = input.name.trim();
  const feeCents = Math.max(0, Math.round(Number(input.feeCents)));
  if (!name) throw new Error("Informe o bairro.");

  const supabase = getSupabase();
  if (!supabase) return memoryStore.createNeighborhood({ name, feeCents });

  const store = await getStore();
  const { data, error } = await supabase
    .from("delivery_neighborhoods")
    .insert({
      store_id: store.id,
      name,
      fee_cents: feeCents,
    })
    .select("id, name, fee_cents")
    .single();
  if (error || !data) {
    if (missingNeighborhoodsTable(error?.message)) {
      throw new Error("Rode a migration 018_delivery_neighborhoods.sql no Supabase.");
    }
    if (error?.code === "23505") {
      throw new Error("Esse bairro já está cadastrado.");
    }
    throw new Error(error?.message ?? "Não foi possível incluir o bairro.");
  }
  return mapNeighborhood(data as Record<string, unknown>);
}

export async function updateNeighborhood(
  id: string,
  input: { name: string; feeCents: number },
): Promise<DeliveryNeighborhood> {
  const name = input.name.trim();
  const feeCents = Math.max(0, Math.round(Number(input.feeCents)));
  if (!name) throw new Error("Informe o bairro.");

  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateNeighborhood(id, { name, feeCents });

  const { data, error } = await supabase
    .from("delivery_neighborhoods")
    .update({ name, fee_cents: feeCents })
    .eq("id", id)
    .select("id, name, fee_cents")
    .maybeSingle();
  if (error) {
    if (missingNeighborhoodsTable(error.message)) {
      throw new Error("Rode a migration 018_delivery_neighborhoods.sql no Supabase.");
    }
    if (error.code === "23505") {
      throw new Error("Esse bairro já está cadastrado.");
    }
    throw new Error(error.message);
  }
  if (!data) throw new Error("Bairro não encontrado.");
  return mapNeighborhood(data as Record<string, unknown>);
}

export async function deleteNeighborhood(id: string): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) {
    memoryStore.deleteNeighborhood(id);
    return;
  }
  const { error } = await supabase
    .from("delivery_neighborhoods")
    .delete()
    .eq("id", id);
  if (error) {
    if (missingNeighborhoodsTable(error.message)) {
      throw new Error("Rode a migration 018_delivery_neighborhoods.sql no Supabase.");
    }
    throw new Error(error.message);
  }
}

export async function listProducts(): Promise<Product[]> {
  const supabase = getSupabase();
  if (!supabase) return enrichProductsSizes(memoryStore.listProducts());

  const first = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("active", true)
    .order("sort_order")
    .order("name");
  let { data, error } =
    first.error && missingAddonsTable(first.error.message)
      ? await supabase
          .from("products")
          .select(PRODUCT_SELECT_CORE)
          .eq("active", true)
          .order("sort_order")
          .order("name")
      : first;
  if (error && missingProductSortOrderColumn(error.message)) {
    const fallback = await supabase
      .from("products")
      .select(PRODUCT_SELECT_CORE)
      .eq("active", true)
      .order("name");
    data = fallback.data;
    error = fallback.error;
  }
  if (error || !data) return enrichProductsSizes(memoryStore.listProducts());
  return enrichProductsSizes(
    data
      .map((row) => mapProduct(row as Record<string, unknown>))
      .sort(compareProductsByOrder),
  );
}

export async function listAllProducts(): Promise<Product[]> {
  const supabase = getSupabase();
  if (!supabase) return enrichProductsSizes(memoryStore.listAllProducts());

  const first = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .order("sort_order")
    .order("name");
  let { data, error } =
    first.error && missingAddonsTable(first.error.message)
      ? await supabase
          .from("products")
          .select(PRODUCT_SELECT_CORE)
          .order("sort_order")
          .order("name")
      : first;
  if (error && missingProductSortOrderColumn(error.message)) {
    const fallback = await supabase
      .from("products")
      .select(PRODUCT_SELECT_CORE)
      .order("name");
    data = fallback.data;
    error = fallback.error;
  }
  if (error || !data) return enrichProductsSizes(memoryStore.listAllProducts());
  return enrichProductsSizes(
    data
      .map((row) => mapProduct(row as Record<string, unknown>))
      .sort(compareProductsByOrder),
  );
}

export async function listProductsPage(
  page: number,
  limit: number,
  filter: ProductFilter = {},
): Promise<PageResult<Product>> {
  const supabase = getSupabase();
  if (!supabase) {
    const pageResult = memoryStore.listProductsPage(page, limit, filter);
    return {
      ...pageResult,
      items: await enrichProductsSizes(pageResult.items),
    };
  }

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  const applyFilters = <T extends { eq: Function; or: Function }>(query: T) => {
    let next = query;
    if (filter.categoryId) next = next.eq("category_id", filter.categoryId);
    if (filter.active !== undefined) next = next.eq("active", filter.active);
    if (filter.q) {
      next = next.or(
        `name.ilike.%${filter.q}%,description.ilike.%${filter.q}%`,
      );
    }
    return next;
  };

  let query = applyFilters(
    supabase
      .from("products")
      .select(PRODUCT_SELECT, { count: "exact" })
      .order("sort_order")
      .order("name"),
  );

  let { data, error, count } = await query.range(from, to);
  if (error && missingAddonsTable(error.message)) {
    query = applyFilters(
      supabase
        .from("products")
        .select(PRODUCT_SELECT_CORE, { count: "exact" })
        .order("sort_order")
        .order("name"),
    );
    ({ data, error, count } = await query.range(from, to));
  }
  if (error && missingProductSortOrderColumn(error.message)) {
    throw new Error("Rode a migration 049_product_sort_order.sql no Supabase.");
  }
  if (error) {
    const fallback = memoryStore.listProductsPage(page, limit, filter);
    return {
      ...fallback,
      items: await enrichProductsSizes(fallback.items),
    };
  }
  return {
    items: await enrichProductsSizes(
      (data ?? []).map((row) => mapProduct(row as Record<string, unknown>)),
    ),
    total: count ?? 0,
    page,
    limit,
  };
}

function mapCategory(row: Record<string, unknown>): Category {
  return {
    id: String(row.id),
    name: String(row.name),
    sortOrder: Number(row.sort_order ?? 0),
    active: Boolean(row.active ?? true),
  };
}

export async function listCategories(): Promise<Category[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listCategories();

  const { data, error } = await supabase
    .from("categories")
    .select("*")
    .eq("active", true)
    .order("sort_order");
  if (error || !data) return memoryStore.listCategories();
  return data.map((row) => mapCategory(row as Record<string, unknown>));
}

export async function listAllCategories(): Promise<Category[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAllCategories();

  const { data, error } = await supabase
    .from("categories")
    .select("*")
    .order("sort_order");
  if (error || !data) return memoryStore.listAllCategories();
  return data.map((row) => mapCategory(row as Record<string, unknown>));
}

export async function listCategoriesPage(
  page: number,
  limit: number,
  all = true,
  filter: CategoryFilter = {},
): Promise<PageResult<Category>> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listCategoriesPage(page, limit, all, filter);

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  let query = supabase
    .from("categories")
    .select("*", { count: "exact" })
    .order("sort_order")
    .order("name");
  if (!all) query = query.eq("active", true);
  if (filter.active !== undefined) query = query.eq("active", filter.active);
  if (filter.q) query = query.ilike("name", `%${filter.q}%`);

  const { data, error, count } = await query.range(from, to);
  if (error) return memoryStore.listCategoriesPage(page, limit, all, filter);
  return {
    items: (data ?? []).map((row) => mapCategory(row as Record<string, unknown>)),
    total: count ?? 0,
    page,
    limit,
  };
}

export async function createCategory(input: {
  name: string;
  sortOrder: number;
  active: boolean;
}) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.createCategory(input);

  const store = await getStore();
  const { data, error } = await supabase
    .from("categories")
    .insert({
      store_id: store.id,
      name: input.name,
      sort_order: input.sortOrder,
      active: input.active,
    })
    .select("*")
    .single();
  if (error || !data) {
    throw new Error(error?.message ?? "Não foi possível salvar a categoria.");
  }
  return mapCategory(data as Record<string, unknown>);
}

export async function updateCategory(
  id: string,
  input: { name: string; sortOrder: number; active: boolean },
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateCategory(id, input);

  const { data, error } = await supabase
    .from("categories")
    .update({
      name: input.name,
      sort_order: input.sortOrder,
      active: input.active,
    })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) return null;
  return mapCategory(data as Record<string, unknown>);
}

export async function deleteCategory(id: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.deleteCategory(id);

  const { count } = await supabase
    .from("products")
    .select("id", { count: "exact", head: true })
    .eq("category_id", id);
  if ((count ?? 0) > 0) {
    throw new Error(
      "Há itens do cardápio nesta categoria. Mova ou exclua-os primeiro.",
    );
  }

  const { error } = await supabase.from("categories").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return true;
}

export async function listAddons(): Promise<Addon[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAddons();
  const { data, error } = await supabase
    .from("addons")
    .select("*")
    .eq("active", true)
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingAddonsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapAddon(row as Record<string, unknown>));
}

export async function listAllAddons(): Promise<Addon[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAllAddons();
  const { data, error } = await supabase
    .from("addons")
    .select("*")
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingAddonsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapAddon(row as Record<string, unknown>));
}

export async function listAddonsPage(
  page: number,
  limit: number,
  all: boolean,
  filter: { q?: string; active?: boolean } = {},
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAddonsPage(page, limit, all, filter);

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  let query = supabase
    .from("addons")
    .select("*", { count: "exact" })
    .order("sort_order")
    .order("name");
  if (!all) query = query.eq("active", true);
  if (filter.active !== undefined) query = query.eq("active", filter.active);
  if (filter.q) query = query.ilike("name", `%${filter.q}%`);

  const { data, error, count } = await query.range(from, to);
  if (error) {
    if (missingAddonsTable(error.message)) {
      return { items: [] as Addon[], total: 0, page, limit };
    }
    return memoryStore.listAddonsPage(page, limit, all, filter);
  }
  return {
    items: (data ?? []).map((row) => mapAddon(row as Record<string, unknown>)),
    total: count ?? 0,
    page,
    limit,
  };
}

export async function createAddon(input: {
  name: string;
  price: number;
  sortOrder: number;
  active: boolean;
}) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.createAddon(input);
  const store = await getStore();
  const { data, error } = await supabase
    .from("addons")
    .insert({
      store_id: store.id,
      name: input.name,
      price: input.price,
      sort_order: input.sortOrder,
      active: input.active,
    })
    .select("*")
    .single();
  if (error || !data) {
    throw new Error(
      missingAddonsTable(error?.message)
        ? "Rode a migration 021_addons.sql no Supabase."
        : error?.message ?? "Não foi possível salvar o adicional.",
    );
  }
  return mapAddon(data as Record<string, unknown>);
}

export async function updateAddon(
  id: string,
  input: { name: string; price: number; sortOrder: number; active: boolean },
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateAddon(id, input);
  const { data, error } = await supabase
    .from("addons")
    .update({
      name: input.name,
      price: input.price,
      sort_order: input.sortOrder,
      active: input.active,
    })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) return null;
  return mapAddon(data as Record<string, unknown>);
}

export async function deleteAddon(id: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.deleteAddon(id);
  const { error } = await supabase.from("addons").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return true;
}

async function replaceProductAddons(productId: string, addonIds: string[]) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.replaceProductAddons(productId, addonIds);
  await supabase.from("product_addons").delete().eq("product_id", productId);
  const unique = [...new Set(addonIds.filter(Boolean))];
  if (!unique.length) return;
  const { error } = await supabase.from("product_addons").insert(
    unique.map((addonId) => ({ product_id: productId, addon_id: addonId })),
  );
  if (error) {
    throw new Error(
      missingAddonsTable(error.message)
        ? "Rode a migration 021_addons.sql no Supabase."
        : error.message,
    );
  }
}

function missingCrustsTable(message?: string) {
  return Boolean(
    message?.includes("crusts") || message?.includes("crusts_enabled"),
  );
}

function mapCrust(row: Record<string, unknown>): Crust {
  const kind = String(row.pizza_kind ?? "salgada");
  return {
    id: String(row.id),
    name: String(row.name),
    addsPrice: Boolean(row.adds_price ?? false),
    price: Number(row.price ?? 0),
    sortOrder: Number(row.sort_order ?? 0),
    active: Boolean(row.active ?? true),
    pizzaKind: kind === "doce" ? "doce" : "salgada",
  };
}

const DEFAULT_CRUSTS = [
  { name: "Sem Borda", sortOrder: 0, pizzaKind: "salgada" as const },
  { name: "Borda de cheddar", sortOrder: 1, pizzaKind: "salgada" as const },
  { name: "Borda de Catupiry", sortOrder: 2, pizzaKind: "salgada" as const },
  { name: "Sem Borda", sortOrder: 0, pizzaKind: "doce" as const },
  { name: "Borda de chocolate", sortOrder: 1, pizzaKind: "doce" as const },
] as const;

async function ensureDefaultCrusts() {
  const supabase = getSupabase();
  if (!supabase) return;
  const store = await getStore();
  const { count, error } = await supabase
    .from("crusts")
    .select("id", { count: "exact", head: true })
    .eq("store_id", store.id);
  if (error) {
    if (missingCrustsTable(error.message)) return;
    throw new Error(error.message);
  }
  if (count) return;
  const { error: insertError } = await supabase.from("crusts").insert(
    DEFAULT_CRUSTS.map((item) => ({
      store_id: store.id,
      name: item.name,
      adds_price: false,
      price: 0,
      sort_order: item.sortOrder,
      active: true,
      pizza_kind: item.pizzaKind,
    })),
  );
  if (insertError && !missingCrustsTable(insertError.message)) {
    throw new Error(insertError.message);
  }
}

export async function listCrusts(): Promise<Crust[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listCrusts();
  await ensureDefaultCrusts();
  const { data, error } = await supabase
    .from("crusts")
    .select("*")
    .eq("active", true)
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingCrustsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapCrust(row as Record<string, unknown>));
}

export async function listAllCrusts(): Promise<Crust[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAllCrusts();
  await ensureDefaultCrusts();
  const { data, error } = await supabase
    .from("crusts")
    .select("*")
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingCrustsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapCrust(row as Record<string, unknown>));
}

export async function listCrustsPage(
  page: number,
  limit: number,
  all: boolean,
  filter: { q?: string; active?: boolean } = {},
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listCrustsPage(page, limit, all, filter);
  await ensureDefaultCrusts();

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  let query = supabase
    .from("crusts")
    .select("*", { count: "exact" })
    .order("sort_order")
    .order("name");
  if (!all) query = query.eq("active", true);
  if (filter.active !== undefined) query = query.eq("active", filter.active);
  if (filter.q) query = query.ilike("name", `%${filter.q}%`);

  const { data, error, count } = await query.range(from, to);
  if (error) {
    if (missingCrustsTable(error.message)) {
      return { items: [] as Crust[], total: 0, page, limit };
    }
    return memoryStore.listCrustsPage(page, limit, all, filter);
  }
  return {
    items: (data ?? []).map((row) => mapCrust(row as Record<string, unknown>)),
    total: count ?? 0,
    page,
    limit,
  };
}

export async function createCrust(input: {
  name: string;
  addsPrice: boolean;
  price: number;
  pizzaKind: "salgada" | "doce";
}) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.createCrust(input);
  const store = await getStore();
  const { data: last } = await supabase
    .from("crusts")
    .select("sort_order")
    .eq("store_id", store.id)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const sortOrder = Number(last?.sort_order ?? -1) + 1;
  const { data, error } = await supabase
    .from("crusts")
    .insert({
      store_id: store.id,
      name: input.name,
      adds_price: input.addsPrice,
      price: input.addsPrice ? input.price : 0,
      sort_order: sortOrder,
      active: true,
      pizza_kind: input.pizzaKind,
    })
    .select("*")
    .single();
  if (error || !data) {
    throw new Error(
      error?.message?.includes("pizza_kind")
        ? "Rode a migration 034_crust_pizza_kind.sql no banco."
        : missingCrustsTable(error?.message)
          ? "Rode a migration 025_crusts.sql no banco."
          : error?.message ?? "Não foi possível salvar a borda.",
    );
  }
  return mapCrust(data as Record<string, unknown>);
}

export async function updateCrust(
  id: string,
  input: {
    name: string;
    addsPrice: boolean;
    price: number;
    pizzaKind: "salgada" | "doce";
  },
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateCrust(id, input);
  const { data, error } = await supabase
    .from("crusts")
    .update({
      name: input.name,
      adds_price: input.addsPrice,
      price: input.addsPrice ? input.price : 0,
      pizza_kind: input.pizzaKind,
    })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) {
    if (error?.message?.includes("pizza_kind")) {
      throw new Error("Rode a migration 034_crust_pizza_kind.sql no banco.");
    }
    return null;
  }
  return mapCrust(data as Record<string, unknown>);
}

export async function deleteCrust(id: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.deleteCrust(id);
  const { error } = await supabase.from("crusts").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return true;
}

function missingPaymentMethodsTable(message?: string) {
  return Boolean(
    message?.includes("payment_methods") &&
      (message.includes("does not exist") ||
        message.includes("schema cache") ||
        message.includes("Could not find the table")),
  );
}

function parsePaymentMethodKind(value: unknown): PaymentMethodKind {
  if (
    value === "pix" ||
    value === "cash" ||
    value === "credit" ||
    value === "debit" ||
    value === "mixed"
  ) {
    return value;
  }
  return "other";
}

function mapStorePaymentMethod(row: Record<string, unknown>): StorePaymentMethod {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: parsePaymentMethodKind(row.kind),
    sortOrder: Number(row.sort_order ?? 0),
    active: Boolean(row.active ?? true),
  };
}

const DEFAULT_PAYMENT_METHODS: {
  name: string;
  kind: PaymentMethodKind;
  sortOrder: number;
}[] = [
  { name: "Pix na Entrega/Retirada", kind: "pix", sortOrder: 0 },
  { name: "Dinheiro", kind: "cash", sortOrder: 1 },
  { name: "Cartão crédito", kind: "credit", sortOrder: 2 },
  { name: "Cartão débito", kind: "debit", sortOrder: 3 },
];

async function ensureDefaultPaymentMethods() {
  const supabase = getSupabase();
  if (!supabase) return;
  const store = await getStore();
  const { count, error } = await supabase
    .from("payment_methods")
    .select("id", { count: "exact", head: true })
    .eq("store_id", store.id);
  if (error) {
    if (missingPaymentMethodsTable(error.message)) return;
    throw new Error(error.message);
  }
  if (count) return;
  const { error: insertError } = await supabase.from("payment_methods").insert(
    DEFAULT_PAYMENT_METHODS.map((item) => ({
      store_id: store.id,
      name: item.name,
      kind: item.kind,
      sort_order: item.sortOrder,
      active: true,
    })),
  );
  if (insertError && !missingPaymentMethodsTable(insertError.message)) {
    throw new Error(insertError.message);
  }
}

export async function listPaymentMethods(): Promise<StorePaymentMethod[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listPaymentMethods();
  await ensureDefaultPaymentMethods();
  const { data, error } = await supabase
    .from("payment_methods")
    .select("*")
    .eq("active", true)
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingPaymentMethodsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) =>
    mapStorePaymentMethod(row as Record<string, unknown>),
  );
}

export async function listAllPaymentMethods(): Promise<StorePaymentMethod[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAllPaymentMethods();
  await ensureDefaultPaymentMethods();
  const { data, error } = await supabase
    .from("payment_methods")
    .select("*")
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingPaymentMethodsTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) =>
    mapStorePaymentMethod(row as Record<string, unknown>),
  );
}

export async function listPaymentMethodsPage(
  page: number,
  limit: number,
  all: boolean,
  filter: { q?: string; active?: boolean } = {},
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.listPaymentMethodsPage(page, limit, all, filter);
  }
  await ensureDefaultPaymentMethods();

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  let query = supabase
    .from("payment_methods")
    .select("*", { count: "exact" })
    .order("sort_order")
    .order("name");
  if (!all) query = query.eq("active", true);
  if (filter.active !== undefined) query = query.eq("active", filter.active);
  if (filter.q) query = query.ilike("name", `%${filter.q}%`);

  const { data, error, count } = await query.range(from, to);
  if (error) {
    if (missingPaymentMethodsTable(error.message)) {
      return { items: [] as StorePaymentMethod[], total: 0, page, limit };
    }
    return memoryStore.listPaymentMethodsPage(page, limit, all, filter);
  }
  return {
    items: (data ?? []).map((row) =>
      mapStorePaymentMethod(row as Record<string, unknown>),
    ),
    total: count ?? 0,
    page,
    limit,
  };
}

export async function createPaymentMethod(input: {
  name: string;
  kind: PaymentMethodKind;
  active: boolean;
}) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.createPaymentMethod(input);
  const store = await getStore();
  const { data: last } = await supabase
    .from("payment_methods")
    .select("sort_order")
    .eq("store_id", store.id)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const sortOrder = Number(last?.sort_order ?? -1) + 1;
  const { data, error } = await supabase
    .from("payment_methods")
    .insert({
      store_id: store.id,
      name: input.name,
      kind: input.kind,
      sort_order: sortOrder,
      active: input.active,
    })
    .select("*")
    .single();
  if (error || !data) {
    throw new Error(
      missingPaymentMethodsTable(error?.message)
        ? "Rode a migration 048_payment_methods.sql no banco."
        : error?.message ?? "Não foi possível salvar a forma de pagamento.",
    );
  }
  return mapStorePaymentMethod(data as Record<string, unknown>);
}

export async function updatePaymentMethod(
  id: string,
  input: {
    name: string;
    kind: PaymentMethodKind;
    active: boolean;
  },
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updatePaymentMethod(id, input);
  const { data, error } = await supabase
    .from("payment_methods")
    .update({
      name: input.name,
      kind: input.kind,
      active: input.active,
    })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) {
    if (missingPaymentMethodsTable(error?.message)) {
      throw new Error("Rode a migration 048_payment_methods.sql no banco.");
    }
    return null;
  }
  return mapStorePaymentMethod(data as Record<string, unknown>);
}

export async function deletePaymentMethod(id: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.deletePaymentMethod(id);
  const { error } = await supabase.from("payment_methods").delete().eq("id", id);
  if (error) {
    throw new Error(
      missingPaymentMethodsTable(error.message)
        ? "Rode a migration 048_payment_methods.sql no banco."
        : error.message,
    );
  }
  return true;
}

function missingSizesTable(message?: string) {
  return Boolean(
    message?.includes("sizes") &&
      (message.includes("does not exist") ||
        message.includes("schema cache") ||
        message.includes("Could not find the table")),
  );
}

function mapSize(row: Record<string, unknown>): Size {
  return {
    id: String(row.id),
    name: String(row.name),
    price: Number(row.price ?? 0),
    maxSelect: Math.max(1, Number(row.max_select ?? 1)),
    priceMode: row.price_mode === "addon" ? "addon" : "replace",
    sortOrder: Number(row.sort_order ?? 0),
    active: Boolean(row.active ?? true),
  };
}

const DEFAULT_SIZES = [
  { name: "P - Pequena", price: 35, maxSelect: 1, sortOrder: 0 },
  { name: "M - Média", price: 45, maxSelect: 1, sortOrder: 1 },
  { name: "G - Grande", price: 55, maxSelect: 2, sortOrder: 2 },
  { name: "F - Família", price: 75, maxSelect: 2, sortOrder: 3 },
] as const;

async function ensureDefaultSizes() {
  const supabase = getSupabase();
  if (!supabase) return;
  const store = await getStore();
  const { count, error } = await supabase
    .from("sizes")
    .select("id", { count: "exact", head: true })
    .eq("store_id", store.id);
  if (error) {
    if (missingSizesTable(error.message)) return;
    throw new Error(error.message);
  }
  if (count) return;
  const { error: insertError } = await supabase.from("sizes").insert(
    DEFAULT_SIZES.map((item) => ({
      store_id: store.id,
      name: item.name,
      price: item.price,
      max_select: item.maxSelect,
      price_mode: "replace",
      sort_order: item.sortOrder,
      active: true,
    })),
  );
  if (insertError && !missingSizesTable(insertError.message)) {
    throw new Error(insertError.message);
  }
}

export async function listSizes(): Promise<Size[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listSizes();
  await ensureDefaultSizes();
  const { data, error } = await supabase
    .from("sizes")
    .select("*")
    .eq("active", true)
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingSizesTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapSize(row as Record<string, unknown>));
}

export async function listAllSizes(): Promise<Size[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAllSizes();
  await ensureDefaultSizes();
  const { data, error } = await supabase
    .from("sizes")
    .select("*")
    .order("sort_order")
    .order("name");
  if (error) {
    if (missingSizesTable(error.message)) return [];
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapSize(row as Record<string, unknown>));
}

export async function listSizesPage(
  page: number,
  limit: number,
  all: boolean,
  filter: { q?: string; active?: boolean } = {},
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listSizesPage(page, limit, all, filter);
  await ensureDefaultSizes();

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  let query = supabase
    .from("sizes")
    .select("*", { count: "exact" })
    .order("sort_order")
    .order("name");
  if (!all) query = query.eq("active", true);
  if (filter.active !== undefined) query = query.eq("active", filter.active);
  if (filter.q) query = query.ilike("name", `%${filter.q}%`);

  const { data, error, count } = await query.range(from, to);
  if (error) {
    if (missingSizesTable(error.message)) {
      return { items: [] as Size[], total: 0, page, limit };
    }
    return memoryStore.listSizesPage(page, limit, all, filter);
  }
  return {
    items: (data ?? []).map((row) => mapSize(row as Record<string, unknown>)),
    total: count ?? 0,
    page,
    limit,
  };
}

export async function createSize(input: {
  name: string;
  price: number;
  maxSelect: number;
  priceMode: "addon" | "replace";
}) {
  const supabase = getSupabase();
  if (!supabase) {
    invalidateSizeCatalogCache();
    return memoryStore.createSize(input);
  }
  const store = await getStore();
  const { data: last } = await supabase
    .from("sizes")
    .select("sort_order")
    .eq("store_id", store.id)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const sortOrder = Number(last?.sort_order ?? -1) + 1;
  const { data, error } = await supabase
    .from("sizes")
    .insert({
      store_id: store.id,
      name: input.name,
      price: input.price,
      max_select: Math.max(1, Math.min(10, input.maxSelect)),
      price_mode: input.priceMode,
      sort_order: sortOrder,
      active: true,
    })
    .select("*")
    .single();
  if (error || !data) {
    throw new Error(
      missingSizesTable(error?.message)
        ? "Rode a migration 026_sizes.sql no Supabase."
        : error?.message ?? "Não foi possível salvar o tamanho.",
    );
  }
  invalidateSizeCatalogCache();
  return mapSize(data as Record<string, unknown>);
}

export async function updateSize(
  id: string,
  input: {
    name: string;
    price: number;
    maxSelect: number;
    priceMode: "addon" | "replace";
  },
) {
  const supabase = getSupabase();
  if (!supabase) {
    const previous = memoryStore.listAllSizes().find((item) => item.id === id);
    const updated = memoryStore.updateSize(id, input);
    if (updated && previous) {
      memoryStore.propagateSizeToProducts(previous.name, updated);
    }
    invalidateSizeCatalogCache();
    return updated;
  }
  const { data: existing } = await supabase
    .from("sizes")
    .select("name")
    .eq("id", id)
    .maybeSingle();
  const previousName = String(existing?.name ?? input.name);
  const { data, error } = await supabase
    .from("sizes")
    .update({
      name: input.name,
      price: input.price,
      max_select: Math.max(1, Math.min(10, input.maxSelect)),
      price_mode: input.priceMode,
    })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) return null;
  const size = mapSize(data as Record<string, unknown>);
  await propagateSizeToProductGroups(previousName, size);
  invalidateSizeCatalogCache();
  return size;
}

export async function deleteSize(id: string) {
  const supabase = getSupabase();
  if (!supabase) {
    invalidateSizeCatalogCache();
    return memoryStore.deleteSize(id);
  }
  const { error } = await supabase.from("sizes").delete().eq("id", id);
  if (error) throw new Error(error.message);
  invalidateSizeCatalogCache();
  return true;
}

export async function createProduct(input: {
  categoryId: string;
  name: string;
  description: string | null;
  price: number;
  active: boolean;
  customizable?: boolean;
  pizzaKind?: PizzaKind | null;
  menuCode?: number | null;
  notesEnabled?: boolean;
  addonsEnabled?: boolean;
  crustsEnabled?: boolean;
  quantityEnabled?: boolean;
  addonIds?: string[];
  optionGroups?: ProductOptionGroup[];
}) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.createProduct(input);

  const store = await getStore();
  const customizable = Boolean(input.customizable);
  const menuCode = customizable ? parseMenuCodeValue(input.menuCode) : null;
  await assertUniqueMenuCode(store.id, menuCode);

  const { data: lastInCategory } = await supabase
    .from("products")
    .select("sort_order")
    .eq("store_id", store.id)
    .eq("category_id", input.categoryId)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const sortOrder = Number(lastInCategory?.sort_order ?? -1) + 1;

  const { data, error } = await supabase
    .from("products")
    .insert({
      store_id: store.id,
      category_id: input.categoryId,
      name: input.name,
      description: input.description,
      price: input.price,
      active: input.active,
      customizable,
      pizza_kind: customizable ? (input.pizzaKind ?? null) : null,
      menu_code: menuCode,
      notes_enabled: Boolean(input.notesEnabled),
      addons_enabled: Boolean(input.addonsEnabled),
      crusts_enabled: Boolean(input.crustsEnabled),
      quantity_enabled: Boolean(input.quantityEnabled),
      sort_order: sortOrder,
    })
    .select(PRODUCT_SELECT)
    .single();
  if (error || !data) {
    throw new Error(
      missingProductSortOrderColumn(error?.message)
        ? "Rode a migration 049_product_sort_order.sql no Supabase."
        : missingMenuCodeColumn(error?.message)
        ? "Rode a migration 058_product_menu_code.sql no Supabase."
        : missingPizzaKindColumn(error?.message)
        ? "Rode a migration 028_pizza_kind.sql no Supabase."
        : missingCrustsTable(error?.message)
        ? "Rode a migration 025_crusts.sql no Supabase."
        : missingAddonsTable(error?.message)
          ? "Rode a migration 021_addons.sql no Supabase."
          : error?.message ?? "Não foi possível salvar o item.",
    );
  }
  const product = mapProduct(data as Record<string, unknown>);
  if (input.addonIds) await replaceProductAddons(product.id, input.addonIds);
  if (input.optionGroups) {
    return (await replaceProductOptions(product.id, input.optionGroups)) ?? product;
  }
  return (await getProduct(product.id)) ?? product;
}

export async function updateProduct(
  id: string,
  input: Partial<{
    categoryId: string;
    name: string;
    description: string | null;
    price: number;
    active: boolean;
    customizable: boolean;
    pizzaKind: PizzaKind | null;
    menuCode: number | null;
    notesEnabled: boolean;
    addonsEnabled: boolean;
    crustsEnabled: boolean;
    quantityEnabled: boolean;
    addonIds: string[];
    optionGroups: ProductOptionGroup[];
  }>,
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateProduct(id, input);

  const payload: Record<string, unknown> = {};
  if (input.categoryId !== undefined) payload.category_id = input.categoryId;
  if (input.name !== undefined) payload.name = input.name;
  if (input.description !== undefined) payload.description = input.description;
  if (input.price !== undefined) payload.price = input.price;
  if (input.active !== undefined) payload.active = input.active;
  if (input.customizable !== undefined) payload.customizable = input.customizable;
  if (input.pizzaKind !== undefined) payload.pizza_kind = input.pizzaKind;
  if (input.customizable === false) {
    payload.pizza_kind = null;
    payload.menu_code = null;
  }
  if (input.menuCode !== undefined && input.customizable !== false) {
    payload.menu_code = parseMenuCodeValue(input.menuCode);
  }
  if (input.notesEnabled !== undefined) payload.notes_enabled = input.notesEnabled;
  if (input.addonsEnabled !== undefined) payload.addons_enabled = input.addonsEnabled;
  if (input.crustsEnabled !== undefined) payload.crusts_enabled = input.crustsEnabled;
  if (input.quantityEnabled !== undefined) {
    payload.quantity_enabled = input.quantityEnabled;
  }

  if (Object.keys(payload).length) {
    if (payload.menu_code !== undefined) {
      const store = await getStore();
      await assertUniqueMenuCode(
        store.id,
        parseMenuCodeValue(payload.menu_code),
        id,
      );
    }
    const { error } = await supabase.from("products").update(payload).eq("id", id);
    if (error) {
      if (missingMenuCodeColumn(error.message)) {
        throw new Error("Rode a migration 058_product_menu_code.sql no Supabase.");
      }
      if (missingPizzaKindColumn(error.message)) {
        throw new Error("Rode a migration 028_pizza_kind.sql no Supabase.");
      }
      if (missingCrustsTable(error.message)) {
        throw new Error("Rode a migration 025_crusts.sql no Supabase.");
      }
      if (missingAddonsTable(error.message)) {
        throw new Error("Rode a migration 021_addons.sql no Supabase.");
      }
      return null;
    }
  }
  if (input.optionGroups) {
    await replaceProductOptions(id, input.optionGroups);
  }
  if (input.addonIds !== undefined || input.addonsEnabled === false) {
    await replaceProductAddons(
      id,
      input.addonsEnabled === false ? [] : (input.addonIds ?? []),
    );
  }
  return getProduct(id);
}

/** Redefine a ordem dos itens de uma categoria (0..n-1). */
export async function reorderProducts(categoryId: string, orderedIds: string[]) {
  const ids = orderedIds.map((id) => String(id).trim()).filter(Boolean);
  if (!categoryId.trim() || !ids.length) {
    throw new Error("Informe a categoria e a lista de itens.");
  }
  const unique = new Set(ids);
  if (unique.size !== ids.length) {
    throw new Error("Lista de itens inválida (ids duplicados).");
  }

  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.reorderProducts(categoryId, ids);
  }

  const { data: rows, error } = await supabase
    .from("products")
    .select("id, category_id, sort_order, name")
    .eq("category_id", categoryId);
  if (error) {
    if (missingProductSortOrderColumn(error.message)) {
      throw new Error("Rode a migration 049_product_sort_order.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  const inCategory = rows ?? [];
  const byId = new Map(inCategory.map((row) => [String(row.id), row]));
  for (const id of ids) {
    if (!byId.has(id)) {
      throw new Error("Um ou mais itens não pertencem a esta categoria.");
    }
  }

  const remaining = inCategory
    .filter((row) => !unique.has(String(row.id)))
    .sort(
      (a, b) =>
        Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0) ||
        String(a.name ?? "").localeCompare(String(b.name ?? ""), "pt-BR"),
    );
  const finalIds = [...ids, ...remaining.map((row) => String(row.id))];

  const updates = finalIds.map((id, index) =>
    supabase.from("products").update({ sort_order: index }).eq("id", id),
  );
  const results = await Promise.all(updates);
  const failed = results.find((result) => result.error);
  if (failed?.error) {
    if (missingProductSortOrderColumn(failed.error.message)) {
      throw new Error("Rode a migration 049_product_sort_order.sql no Supabase.");
    }
    throw new Error(failed.error.message);
  }

  return listProductsPage(1, Math.max(finalIds.length, 50), { categoryId });
}

async function replaceProductOptions(
  productId: string,
  groups: ProductOptionGroup[],
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getProduct(productId);

  await supabase.from("product_option_groups").delete().eq("product_id", productId);
  for (const [index, group] of groups.entries()) {
    const { data, error } = await supabase
      .from("product_option_groups")
      .insert({
        product_id: productId,
        name: group.name.trim(),
        required: group.required,
        min_select: group.minSelect,
        max_select: group.maxSelect,
        price_mode: group.priceMode,
        exclusive_set: group.exclusiveSet?.trim() || null,
        price: group.price ?? 0,
        sort_order: group.sortOrder ?? index,
      })
      .select("id")
      .single();
    if (error || !data) {
      const missingPrice = error?.message?.includes('column "price"');
      throw new Error(
        missingPrice
          ? "Rode a migration 017_option_group_price.sql no Supabase."
          : error?.message ?? "Não foi possível salvar as opções.",
      );
    }
    const options = group.options.filter((option) => option.name.trim());
    if (!options.length) continue;
    const { error: optionError } = await supabase.from("product_options").insert(
      options.map((option, optionIndex) => ({
        group_id: data.id,
        name: option.name.trim(),
        extra_price: option.extraPrice,
        sort_order: option.sortOrder ?? optionIndex,
        active: option.active !== false,
      })),
    );
    if (optionError) {
      throw new Error(optionError.message);
    }
  }
  return getProduct(productId);
}

export async function getProduct(id: string) {
  const supabase = getSupabase();
  if (!supabase) {
    const product = memoryStore.getProduct(id);
    return product ? enrichProductSizes(product) : null;
  }

  const first = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("id", id)
    .maybeSingle();
  const { data, error } =
    first.error && missingAddonsTable(first.error.message)
      ? await supabase
          .from("products")
          .select(PRODUCT_SELECT_CORE)
          .eq("id", id)
          .maybeSingle()
      : first;
  if (error || !data) return null;
  return enrichProductSizes(mapProduct(data as Record<string, unknown>));
}

function mapCustomer(data: Record<string, unknown>): Customer {
  return {
    id: String(data.id),
    storeId: String(data.store_id),
    waPhone: String(data.wa_phone),
    name: data.name != null ? String(data.name) : null,
    avatarUrl: data.avatar_url != null ? String(data.avatar_url) : null,
  };
}

function sameLooseName(left: string, right: string) {
  const normalize = (value: string) =>
    value
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const a = normalize(left);
  const b = normalize(right);
  return Boolean(a && b && a === b);
}

export async function upsertCustomer(
  waPhone: string,
  name?: string | null,
  avatarUrl?: string | null,
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.upsertCustomer(waPhone, name, avatarUrl);

  const store = await getStore();
  const phone = waPhone.replace(/\D/g, "");
  const phoneVariants = waPhoneVariants(phone);
  const incomingName = name?.replace(/\s+/g, " ").trim() || "";
  const storeName = store.name?.trim() || "";
  const incomingIsStore = Boolean(
    incomingName && storeName && sameLooseName(incomingName, storeName),
  );
  const safeName = incomingIsStore ? "" : incomingName;

  const { data: existingRows } = await supabase
    .from("customers")
    .select("*")
    .eq("store_id", store.id)
    .in("wa_phone", phoneVariants);
  const existing =
    (existingRows ?? []).find(row => String(row.wa_phone ?? "") === phone) ??
    (existingRows ?? []).sort(
      (left, right) => String(right.wa_phone ?? "").length - String(left.wa_phone ?? "").length,
    )[0];

  if (existing) {
    const patch: Record<string, unknown> = {};
    const currentName = existing.name != null ? String(existing.name).trim() : "";
    const currentIsStore = Boolean(
      currentName && storeName && sameLooseName(currentName, storeName),
    );
    if (safeName && (currentIsStore || currentName !== safeName)) {
      patch.name = safeName;
    }
    if (avatarUrl && avatarUrl !== existing.avatar_url) patch.avatar_url = avatarUrl;
    if (Object.keys(patch).length) {
      const { data: updated, error: updateError } = await supabase
        .from("customers")
        .update(patch)
        .eq("id", existing.id)
        .select("*")
        .single();
      if (updateError?.message?.includes("avatar_url") && patch.avatar_url) {
        delete patch.avatar_url;
        if (Object.keys(patch).length) {
          await supabase.from("customers").update(patch).eq("id", existing.id);
        }
      } else if (updated) {
        return mapCustomer(updated as Record<string, unknown>);
      }
    }
    return mapCustomer({
      ...existing,
      name: safeName || existing.name,
      avatar_url: avatarUrl ?? existing.avatar_url,
    } as Record<string, unknown>);
  }

  const payload: Record<string, unknown> = {
    store_id: store.id,
    wa_phone: phone,
    name: safeName || null,
    avatar_url: avatarUrl ?? null,
  };
  let { data, error } = await supabase.from("customers").insert(payload).select("*").single();
  if (error?.message?.includes("avatar_url")) {
    delete payload.avatar_url;
    const retry = await supabase.from("customers").insert(payload).select("*").single();
    data = retry.data;
    error = retry.error;
  }
  if (error || !data) return memoryStore.upsertCustomer(waPhone, name, avatarUrl);
  return mapCustomer(data as Record<string, unknown>);
}

export async function updateCustomerName(customerId: string, name: string) {
  const trimmed = name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!trimmed) return null;
  const supabase = getSupabase();
  if (!supabase) return memoryStore.updateCustomerName(customerId, trimmed);

  const { data, error } = await supabase
    .from("customers")
    .update({ name: trimmed })
    .eq("id", customerId)
    .select("*")
    .single();
  if (error || !data) return memoryStore.updateCustomerName(customerId, trimmed);
  return mapCustomer(data as Record<string, unknown>);
}

/**
 * Corrige o nome do cliente a partir da conversa: atualiza o cadastro e o
 * contact_name dos pedidos em andamento (para aparecer em Pedidos).
 */
export async function renameCustomerFromConversation(
  conversationId: string,
  name: string,
) {
  const trimmed = name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!trimmed || trimmed.length < 2) {
    throw new Error("Informe um nome válido.");
  }
  if (/\d/.test(trimmed) || !/^[\p{L}][\p{L}\s'.-]*$/u.test(trimmed)) {
    throw new Error("Use apenas letras no nome.");
  }

  const conversation = await getConversationById(conversationId);
  if (!conversation) return null;

  const customer = await updateCustomerName(conversation.customerId, trimmed);
  if (!customer) return null;

  const supabase = getSupabase();
  if (!supabase) {
    memoryStore.renameCustomerOpenOrders(conversation.customerId, trimmed);
    return { customerName: trimmed, customerId: conversation.customerId };
  }

  await supabase
    .from("orders")
    .update({ contact_name: trimmed, updated_at: new Date().toISOString() })
    .eq("customer_id", conversation.customerId)
    .in("status", ["received", "accepted", "ready", "out_for_delivery"]);

  return { customerName: trimmed, customerId: conversation.customerId };
}

function mapConversation(data: Record<string, unknown>): Conversation {
  return {
    id: String(data.id),
    storeId: String(data.store_id),
    customerId: String(data.customer_id),
    state: data.state as ConversationState,
    context: (data.context ?? { cart: [] }) as ConversationContext,
    lastMessageAt: data.last_message_at ? String(data.last_message_at) : undefined,
    activatedAt: data.activated_at ? String(data.activated_at) : null,
    handoffMode: data.handoff_mode === "human" ? "human" : "bot",
    handoffAt: data.handoff_at ? String(data.handoff_at) : null,
    handoffBy: data.handoff_by != null ? String(data.handoff_by) : null,
    closedAt: data.closed_at ? String(data.closed_at) : null,
    lastOrderId: data.last_order_id != null ? String(data.last_order_id) : null,
    lastOrderCode: data.last_order_code != null ? String(data.last_order_code) : null,
    lastMessagePreview:
      data.last_message_preview != null ? String(data.last_message_preview) : null,
    lastMessageDirection:
      data.last_message_direction === "inbound" || data.last_message_direction === "outbound"
        ? data.last_message_direction
        : null,
    lastInboundAt: data.last_inbound_at ? String(data.last_inbound_at) : null,
    idleWarningAt: data.idle_warning_at ? String(data.idle_warning_at) : null,
  };
}

function mapMessageActions(value: unknown): ConversationMessageActions | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const type = raw.type === "list" ? "list" : raw.type === "buttons" ? "buttons" : null;
  if (!type) return null;
  const items = Array.isArray(raw.items)
    ? raw.items
        .map((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return null;
          const row = item as Record<string, unknown>;
          const title = String(row.title ?? "").trim();
          if (!title) return null;
          return {
            id: row.id != null ? String(row.id) : undefined,
            title,
            description:
              row.description != null ? String(row.description).trim() || undefined : undefined,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item != null)
    : [];
  if (!items.length) return null;
  return {
    type,
    items,
    listButtonLabel:
      raw.listButtonLabel != null ? String(raw.listButtonLabel).trim() || undefined : undefined,
  };
}

function mapConversationMessage(row: Record<string, unknown>): ConversationMessage {
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    customerId: String(row.customer_id),
    direction: row.direction === "inbound" ? "inbound" : "outbound",
    author:
      row.author === "customer"
        ? "customer"
        : row.author === "agent"
          ? "agent"
          : "bot",
    body: String(row.body ?? ""),
    msgType: String(row.msg_type ?? "text"),
    actions: mapMessageActions(row.actions),
    mediaUrl: row.media_url != null ? String(row.media_url) : null,
    mediaMime: row.media_mime != null ? String(row.media_mime) : null,
    waMessageId: row.wa_message_id != null ? String(row.wa_message_id) : null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
  };
}

function previewText(body: string) {
  return body.replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Reinicia o cronômetro ao reabrir; mantém se já estava ativa. */
function nextActivatedAt(
  current: Conversation | null | undefined,
  closedAt: string | null,
  now: string,
): string | null {
  if (closedAt != null) return current?.activatedAt ?? null;
  if (current?.closedAt || !current?.activatedAt) return now;
  return current.activatedAt;
}

export async function getConversation(customerId: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getConversation(customerId);

  const { data } = await supabase
    .from("conversations")
    .select("*")
    .eq("customer_id", customerId)
    .maybeSingle();
  if (!data) return null;
  return mapConversation(data as Record<string, unknown>);
}

export async function getConversationById(id: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getConversationById(id);

  const { data } = await supabase.from("conversations").select("*").eq("id", id).maybeSingle();
  if (!data) return null;
  return mapConversation(data as Record<string, unknown>);
}

export async function touchConversation(customerId: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.touchConversation(customerId);

  const now = new Date().toISOString();
  // Só atualiza atividade — não reabre conversa encerrada (closed_at).
  await supabase
    .from("conversations")
    .update({ last_message_at: now, idle_warning_at: null })
    .eq("customer_id", customerId);
}

const OPEN_ORDER_STATUSES = ["received", "accepted", "ready", "out_for_delivery"];

/** Marca/limpa a intervenção do atendente no ciclo atual da conversa (sem a migration 056, ignora). */
async function setConversationAssisted(conversationId: string, assistedAt: string | null) {
  const supabase = getSupabase();
  if (!supabase) return;
  const { error } = await supabase
    .from("conversations")
    .update({ assisted_at: assistedAt })
    .eq("id", conversationId);
  if (error && !error.message?.includes("assisted_at")) {
    console.warn("[assisted] falha ao atualizar conversa:", error.message);
  }
}

async function markOrderHumanAssisted(orderId: string, onlyOpen = false) {
  const supabase = getSupabase();
  if (!supabase) return;
  let query = supabase.from("orders").update({ human_assisted: true }).eq("id", orderId);
  if (onlyOpen) query = query.in("status", OPEN_ORDER_STATUSES);
  const { error } = await query;
  if (error && !error.message?.includes("human_assisted")) {
    console.warn("[assisted] falha ao marcar pedido:", error.message);
  }
}

export async function recordConversationOrder(
  customerId: string,
  order: { id: string; code: string },
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.recordConversationOrder(customerId, order);

  const { data: assisted, error: assistedError } = await supabase
    .from("conversations")
    .select("assisted_at")
    .eq("customer_id", customerId)
    .maybeSingle();
  if (!assistedError && assisted?.assisted_at) {
    await markOrderHumanAssisted(order.id);
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("conversations")
    .update({
      state: "welcome",
      context: { cart: [] },
      handoff_mode: "bot",
      handoff_at: null,
      handoff_by: null,
      closed_at: null,
      last_order_id: order.id,
      last_order_code: order.code,
      last_message_at: now,
      idle_warning_at: null,
    })
    .eq("customer_id", customerId)
    .select("*")
    .maybeSingle();

  if (error) {
    if (
      error.message?.includes("closed_at") ||
      error.message?.includes("last_order_id")
    ) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }
  if (data && assisted?.assisted_at) await setConversationAssisted(String(data.id), null);
  return data ? mapConversation(data as Record<string, unknown>) : null;
}

/** Encerra conversa aberta pelo painel (atendente), sem pedido vinculado. */
export async function closeConversationByAgent(conversationId: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.closeConversationByAgent(conversationId);

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("conversations")
    .update({
      state: "welcome",
      context: { cart: [] },
      handoff_mode: "bot",
      handoff_at: null,
      handoff_by: null,
      closed_at: now,
      last_message_at: now,
      idle_warning_at: null,
    })
    .eq("id", conversationId)
    .is("closed_at", null)
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.message?.includes("closed_at")) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }
  if (data) await setConversationAssisted(conversationId, null);
  return data ? mapConversation(data as Record<string, unknown>) : null;
}

/** Lista conversas abertas para encerrar em lote (com telefone). */
export async function listOpenConversationsForClose(limit = 200) {
  const capped = Math.min(500, Math.max(1, Math.round(Number(limit) || 200)));
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listOpenConversationsForClose(capped);

  const { data, error } = await supabase
    .from("conversations")
    .select("id, customer_id, store_id, last_message_at, handoff_mode, customers(wa_phone)")
    .is("closed_at", null)
    .order("last_message_at", { ascending: false })
    .limit(capped);

  if (error) {
    if (error.message?.includes("closed_at")) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  return (data ?? []).map((row) => {
    const customer = Array.isArray(row.customers) ? row.customers[0] : row.customers;
    return {
      id: String(row.id),
      customerId: String(row.customer_id),
      storeId: String(row.store_id),
      phone: customer?.wa_phone ? String(customer.wa_phone) : null,
      lastMessageAt: row.last_message_at ? String(row.last_message_at) : null,
      handoffMode: row.handoff_mode === "human" ? ("human" as const) : ("bot" as const),
    };
  });
}

export type IdleConversationCandidate = {
  id: string;
  customerId: string;
  customerPhone: string;
  lastMessageAt: string;
  state: string;
};

/** Conversas abertas (Ativas) do bot ociosas além do limite — sem handoff humano. */
export async function listIdleOpenConversations(idleMinutes: number) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listIdleOpenConversations(idleMinutes);

  const cutoff = new Date(
    Date.now() - Math.max(1, idleMinutes) * 60 * 1000,
  ).toISOString();
  const { data, error } = await supabase
    .from("conversations")
    .select("id, customer_id, last_message_at, state, customers(wa_phone)")
    .is("closed_at", null)
    .neq("handoff_mode", "human")
    .neq("state", "welcome")
    .lt("last_message_at", cutoff)
    .order("last_message_at", { ascending: true })
    .limit(50);

  if (error) {
    if (error.message?.includes("closed_at")) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  return (data ?? [])
    .map((row) => {
      const customer = row.customers as { wa_phone?: string } | null;
      const phone = customer?.wa_phone?.trim();
      const lastMessageAt = row.last_message_at
        ? String(row.last_message_at)
        : "";
      if (!phone || !lastMessageAt) return null;
      return {
        id: String(row.id),
        customerId: String(row.customer_id),
        customerPhone: phone,
        lastMessageAt,
        state: String(row.state ?? ""),
      } satisfies IdleConversationCandidate;
    })
    .filter((item): item is IdleConversationCandidate => item != null);
}

/**
 * Reinicia fluxo por ociosidade de forma atômica (mantém em Ativas).
 * Só aplica se ainda estiver aberta, fora de welcome e sem atividade recente.
 */
export async function claimCloseIdleConversation(
  conversationId: string,
  idleMinutes: number,
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.claimCloseIdleConversation(conversationId, idleMinutes);
  }

  const now = new Date().toISOString();
  const cutoff = new Date(
    Date.now() - Math.max(1, idleMinutes) * 60 * 1000,
  ).toISOString();
  const { data, error } = await supabase
    .from("conversations")
    .update({
      state: "welcome",
      context: { cart: [] },
      handoff_mode: "bot",
      handoff_at: null,
      handoff_by: null,
      last_message_at: now,
      idle_warning_at: null,
    })
    .eq("id", conversationId)
    .is("closed_at", null)
    .neq("handoff_mode", "human")
    .neq("state", "welcome")
    .neq("state", "awaiting_new_order")
    .lt("last_message_at", cutoff)
    .select("*")
    .maybeSingle();

  if (error) {
    if (
      error.message?.includes("closed_at") ||
      error.message?.includes("idle_warning_at")
    ) {
      throw new Error(
        error.message?.includes("idle_warning_at")
          ? "Rode a migration 045_conversation_idle_warning.sql no Supabase."
          : "Rode a migration 031_conversation_closed.sql no Supabase.",
      );
    }
    throw new Error(error.message);
  }
  if (data) await setConversationAssisted(conversationId, null);
  return data ? mapConversation(data as Record<string, unknown>) : null;
}

/**
 * Pós-entrega (Sim/Não): encerra de fato (Histórico) sem a mensagem de ociosidade.
 */
export async function claimCloseIdleAfterDelivered(
  conversationId: string,
  idleMinutes: number,
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.claimCloseIdleAfterDelivered(conversationId, idleMinutes);
  }

  const now = new Date().toISOString();
  const cutoff = new Date(
    Date.now() - Math.max(1, idleMinutes) * 60 * 1000,
  ).toISOString();
  const { data, error } = await supabase
    .from("conversations")
    .update({
      state: "welcome",
      context: { cart: [] },
      handoff_mode: "bot",
      handoff_at: null,
      handoff_by: null,
      closed_at: now,
      last_message_at: now,
      idle_warning_at: null,
    })
    .eq("id", conversationId)
    .eq("state", "awaiting_new_order")
    .is("closed_at", null)
    .neq("handoff_mode", "human")
    .lt("last_message_at", cutoff)
    .select("*")
    .maybeSingle();

  if (error) {
    if (
      error.message?.includes("closed_at") ||
      error.message?.includes("idle_warning_at")
    ) {
      throw new Error(
        error.message?.includes("idle_warning_at")
          ? "Rode a migration 045_conversation_idle_warning.sql no Supabase."
          : "Rode a migration 031_conversation_closed.sql no Supabase.",
      );
    }
    throw new Error(error.message);
  }
  if (data) await setConversationAssisted(conversationId, null);
  return data ? mapConversation(data as Record<string, unknown>) : null;
}

/** Minutos até o aviso “ainda está aí?” (metade do limite), ou null se não cabe. */
export function idleWarningMinutes(idleMinutes: number) {
  const full = Math.max(1, Math.round(idleMinutes));
  const half = Math.floor(full / 2);
  return half >= 1 && half < full ? half : null;
}

/**
 * Conversas abertas ociosas além da metade do limite, ainda sem aviso,
 * e ainda antes do encerramento completo.
 */
export async function listIdleWarningConversations(idleMinutes: number) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listIdleWarningConversations(idleMinutes);

  const warningMinutes = idleWarningMinutes(idleMinutes);
  if (warningMinutes == null) return [];

  const full = Math.max(1, idleMinutes);
  const halfCutoff = new Date(
    Date.now() - warningMinutes * 60 * 1000,
  ).toISOString();
  const fullCutoff = new Date(Date.now() - full * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from("conversations")
    .select("id, customer_id, last_message_at, state, customers(wa_phone)")
    .is("closed_at", null)
    .is("idle_warning_at", null)
    .neq("handoff_mode", "human")
    .neq("state", "welcome")
    .neq("state", "awaiting_new_order")
    .lt("last_message_at", halfCutoff)
    .gte("last_message_at", fullCutoff)
    .order("last_message_at", { ascending: true })
    .limit(50);

  if (error) {
    if (error.message?.includes("idle_warning_at")) {
      throw new Error(
        "Rode a migration 045_conversation_idle_warning.sql no Supabase.",
      );
    }
    if (error.message?.includes("closed_at")) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  return (data ?? [])
    .map((row) => {
      const customer = row.customers as { wa_phone?: string } | null;
      const phone = customer?.wa_phone?.trim();
      const lastMessageAt = row.last_message_at
        ? String(row.last_message_at)
        : "";
      if (!phone || !lastMessageAt) return null;
      return {
        id: String(row.id),
        customerId: String(row.customer_id),
        customerPhone: phone,
        lastMessageAt,
        state: String(row.state ?? ""),
      } satisfies IdleConversationCandidate;
    })
    .filter((item): item is IdleConversationCandidate => item != null);
}

/**
 * Marca o aviso de ociosidade de forma atômica (não mexe em last_message_at).
 */
export async function claimIdleWarningConversation(
  conversationId: string,
  idleMinutes: number,
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.claimIdleWarningConversation(conversationId, idleMinutes);
  }

  const warningMinutes = idleWarningMinutes(idleMinutes);
  if (warningMinutes == null) return null;

  const full = Math.max(1, idleMinutes);
  const now = new Date().toISOString();
  const halfCutoff = new Date(
    Date.now() - warningMinutes * 60 * 1000,
  ).toISOString();
  const fullCutoff = new Date(Date.now() - full * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from("conversations")
    .update({ idle_warning_at: now })
    .eq("id", conversationId)
    .is("closed_at", null)
    .is("idle_warning_at", null)
    .neq("handoff_mode", "human")
    .neq("state", "welcome")
    .neq("state", "awaiting_new_order")
    .lt("last_message_at", halfCutoff)
    .gte("last_message_at", fullCutoff)
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.message?.includes("idle_warning_at")) {
      throw new Error(
        "Rode a migration 045_conversation_idle_warning.sql no Supabase.",
      );
    }
    throw new Error(error.message);
  }
  return data ? mapConversation(data as Record<string, unknown>) : null;
}

function parseLastMessageDirection(
  value: unknown,
): ConversationMessageDirection | null {
  return value === "inbound" || value === "outbound" ? value : null;
}

async function latestMessageDirectionsForConversations(ids: string[]) {
  const map = new Map<string, ConversationMessageDirection>();
  if (!ids.length) return map;

  const supabase = getSupabase();
  if (!supabase) return memoryStore.latestMessageDirectionsForConversations(ids);

  const { data, error } = await supabase
    .from("conversation_messages")
    .select("conversation_id, direction, created_at")
    .in("conversation_id", ids)
    .order("created_at", { ascending: false })
    .limit(Math.min(ids.length * 5, 500));

  if (error || !data) return map;

  for (const row of data) {
    const conversationId = String(row.conversation_id);
    if (map.has(conversationId)) continue;
    const direction = parseLastMessageDirection(row.direction);
    if (direction) map.set(conversationId, direction);
  }
  return map;
}

export async function listLiveConversations(options: {
  limit?: number;
  offset?: number;
} = {}) {
  const limit = Math.min(100, Math.max(1, Math.round(Number(options.limit) || 30)));
  const offset = Math.max(0, Math.round(Number(options.offset) || 0));
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listLiveConversations({ limit, offset });

  const { data, error, count } = await supabase
    .from("conversations")
    .select("*, customers(id, name, wa_phone, avatar_url)", { count: "exact" })
    .is("closed_at", null)
    .order("last_message_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    if (error.message?.includes("handoff_mode")) {
      throw new Error("Rode a migration 030_conversation_handoff.sql no Supabase.");
    }
    if (error.message?.includes("closed_at")) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  const rows = data ?? [];
  const missingDirectionIds = rows
    .filter((row) => !parseLastMessageDirection(row.last_message_direction))
    .map((row) => String(row.id));
  const fallbackDirections = await latestMessageDirectionsForConversations(
    missingDirectionIds,
  );

  const items = rows.map((row) => {
    const customer = Array.isArray(row.customers) ? row.customers[0] : row.customers;
    const context = (row.context ?? { cart: [] }) as ConversationContext;
    const lastMessageAt = String(row.last_message_at ?? new Date().toISOString());
    const id = String(row.id);
    return {
      id,
      customerId: String(row.customer_id),
      customerName: customer?.name ?? null,
      customerPhone: String(customer?.wa_phone ?? ""),
      customerAvatarUrl: customer?.avatar_url != null ? String(customer.avatar_url) : null,
      state: row.state as ConversationState,
      handoffMode: row.handoff_mode === "human" ? ("human" as const) : ("bot" as const),
      handoffAt: row.handoff_at ? String(row.handoff_at) : null,
      handoffBy: row.handoff_by != null ? String(row.handoff_by) : null,
      lastMessageAt,
      activatedAt: String(row.activated_at ?? lastMessageAt),
      cartItemCount: Array.isArray(context.cart) ? context.cart.length : 0,
      lastOrderCode: row.last_order_code != null ? String(row.last_order_code) : null,
      lastMessagePreview:
        row.last_message_preview != null ? String(row.last_message_preview) : null,
      lastMessageDirection:
        parseLastMessageDirection(row.last_message_direction) ??
        fallbackDirections.get(id) ??
        null,
      lastInboundAt: row.last_inbound_at ? String(row.last_inbound_at) : null,
    };
  });

  const total = count ?? offset + items.length;
  const hasMore = offset + items.length < total;
  return {
    items,
    hasMore,
    nextOffset: hasMore ? offset + items.length : null,
    total,
  };
}

/** Conversas do mesmo WhatsApp (com/sem 9) — o bot às vezes gravou o outbound na ficha duplicada. */
async function conversationIdsForSamePhone(conversationId: string) {
  const supabase = getSupabase();
  if (!supabase) return [conversationId];

  const { data: conv } = await supabase
    .from("conversations")
    .select("id, customer_id")
    .eq("id", conversationId)
    .maybeSingle();
  if (!conv) return [conversationId];

  const { data: customer } = await supabase
    .from("customers")
    .select("id, store_id, wa_phone")
    .eq("id", conv.customer_id)
    .maybeSingle();
  const variants = waPhoneVariants(String(customer?.wa_phone ?? ""));
  if (!customer || !variants.length) return [conversationId];

  const { data: siblings } = await supabase
    .from("customers")
    .select("id")
    .eq("store_id", customer.store_id)
    .in("wa_phone", variants);
  const customerIds = [...new Set((siblings ?? []).map(row => String(row.id)))];
  if (customerIds.length <= 1) return [conversationId];

  const { data: convs } = await supabase.from("conversations").select("id").in("customer_id", customerIds);
  return [...new Set([conversationId, ...(convs ?? []).map(row => String(row.id))])];
}

export async function listConversationMessages(
  conversationId: string,
  options: {
    limit?: number;
    beforeAt?: string | null;
    beforeId?: string | null;
  } = {},
) {
  const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 40) || 40));
  const beforeAt = options.beforeAt?.trim() || null;
  const beforeId = options.beforeId?.trim() || null;
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.listConversationMessages(conversationId, {
      limit,
      beforeAt,
      beforeId,
    });
  }

  const threadIds = await conversationIdsForSamePhone(conversationId);

  // Mais recentes primeiro; depois invertimos para ordem cronológica.
  // `before` busca mensagens mais antigas que o cursor (infinite scroll para cima).
  let query = supabase
    .from("conversation_messages")
    .select("*")
    .in("conversation_id", threadIds);

  if (beforeAt && beforeId) {
    query = query.or(
      `created_at.lt."${beforeAt}",and(created_at.eq."${beforeAt}",id.lt.${beforeId})`,
    );
  } else if (beforeAt) {
    query = query.lt("created_at", beforeAt);
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);

  if (error) {
    if (error.message?.includes("conversation_messages")) {
      throw new Error("Rode a migration 037_conversation_messages.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  const rows = data ?? [];
  const hasMore = rows.length > limit;
  const pageRows = (hasMore ? rows.slice(0, limit) : rows).slice().reverse();
  const items = pageRows.map((row) =>
    mapConversationMessage(row as Record<string, unknown>),
  );
  const oldest = items[0] ?? null;

  return {
    items,
    hasMore,
    nextBefore: hasMore && oldest
      ? { createdAt: oldest.createdAt, id: oldest.id }
      : null,
  };
}

export async function saveChatMedia(input: {
  storeId: string;
  conversationId: string;
  bytes: Buffer;
  mime: string;
  fileName: string;
}) {
  const supabase = getSupabase();
  // WhatsApp manda "audio/ogg; codecs=opus" — o Storage só aceita o tipo base.
  const mime = String(input.mime ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() || "application/octet-stream";
  if (!supabase) {
    return `data:${mime};base64,${input.bytes.toString("base64")}`;
  }
  const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = `${input.storeId}/${input.conversationId}/${Date.now()}-${safeName}`;
  const { error } = await supabase.storage.from("chat-media").upload(path, input.bytes, {
    upsert: false,
    contentType: mime,
  });
  if (error) {
    throw new Error(
      error.message.includes("chat-media") || error.message.includes("Bucket")
        ? "Rode a migration 041_conversation_message_media.sql no Supabase."
        : error.message,
    );
  }
  const { data } = supabase.storage.from("chat-media").getPublicUrl(path);
  return data.publicUrl;
}

export async function appendConversationMessage(input: {
  conversationId: string;
  customerId: string;
  storeId: string;
  direction: ConversationMessageDirection;
  author: ConversationMessageAuthor;
  body: string;
  msgType?: string;
  actions?: ConversationMessageActions | null;
  mediaUrl?: string | null;
  mediaMime?: string | null;
  waMessageId?: string | null;
  /** false = grava no chat sem reiniciar o relógio de ociosidade (aviso idle). */
  bumpLastMessageAt?: boolean;
}) {
  const supabase = getSupabase();
  const body = String(input.body ?? "").trim();
  const msgType = input.msgType ?? "text";
  const hasMedia = Boolean(input.mediaUrl);
  if (!body && msgType !== "location" && !hasMedia) return null;
  const preview = previewText(
    msgType === "location"
      ? "📍 Localização"
      : body ||
          (msgType === "audio"
            ? "🎤 Áudio"
            : msgType === "image"
              ? "📷 Imagem"
              : msgType === "document"
                ? "📎 Documento"
                : msgType === "video"
                  ? "🎬 Vídeo"
                  : msgType === "sticker"
                    ? "🧩 Figurinha"
                    : hasMedia
                      ? "[mídia]"
                      : "[mídia]"),
  );
  const now = new Date().toISOString();

  if (!supabase) {
    return memoryStore.appendConversationMessage({
      ...input,
      body: body || (msgType === "audio" ? "🎤 Áudio" : "[mídia]"),
      preview,
      now,
    });
  }

  const insertPayload: Record<string, unknown> = {
    store_id: input.storeId,
    conversation_id: input.conversationId,
    customer_id: input.customerId,
    direction: input.direction,
    author: input.author,
    body: body || (msgType === "audio" ? "🎤 Áudio" : "[mídia]"),
    msg_type: msgType,
    actions: input.actions ?? null,
    media_url: input.mediaUrl ?? null,
    media_mime: input.mediaMime ?? null,
    wa_message_id: input.waMessageId ?? null,
    created_at: now,
  };

  const { data, error } = await supabase
    .from("conversation_messages")
    .insert(insertPayload)
    .select("*")
    .single();

  let messageRow = data;
  if (error) {
    if (error.message?.includes("media_url") || error.message?.includes("media_mime")) {
      delete insertPayload.media_url;
      delete insertPayload.media_mime;
      const { data: fallbackData, error: fallbackError } = await supabase
        .from("conversation_messages")
        .insert(insertPayload)
        .select("*")
        .single();
      if (fallbackError) {
        if (fallbackError.message?.includes("actions")) {
          delete insertPayload.actions;
          const { data: plain, error: plainError } = await supabase
            .from("conversation_messages")
            .insert(insertPayload)
            .select("*")
            .single();
          if (plainError) {
            if (plainError.message?.includes("conversation_messages")) {
              console.warn(
                "Mensagem não salva: rode a migration 037_conversation_messages.sql no Supabase.",
              );
              return null;
            }
            throw new Error(plainError.message);
          }
          console.warn(
            "Rode a migration 041_conversation_message_media.sql no Supabase.",
          );
          messageRow = plain;
        } else if (fallbackError.message?.includes("conversation_messages")) {
          console.warn(
            "Mensagem não salva: rode a migration 037_conversation_messages.sql no Supabase.",
          );
          return null;
        } else {
          throw new Error(fallbackError.message);
        }
      } else {
        console.warn(
          "Rode a migration 041_conversation_message_media.sql no Supabase.",
        );
        messageRow = fallbackData;
      }
    } else if (error.message?.includes("actions")) {
      const { data: fallbackData, error: fallbackError } = await supabase
        .from("conversation_messages")
        .insert({
          store_id: input.storeId,
          conversation_id: input.conversationId,
          customer_id: input.customerId,
          direction: input.direction,
          author: input.author,
          body: body || (msgType === "audio" ? "🎤 Áudio" : "[mídia]"),
          msg_type: msgType,
          media_url: input.mediaUrl ?? null,
          media_mime: input.mediaMime ?? null,
          wa_message_id: input.waMessageId ?? null,
          created_at: now,
        })
        .select("*")
        .single();
      if (fallbackError) {
        if (
          fallbackError.message?.includes("media_url") ||
          fallbackError.message?.includes("media_mime")
        ) {
          const { data: plain, error: plainError } = await supabase
            .from("conversation_messages")
            .insert({
              store_id: input.storeId,
              conversation_id: input.conversationId,
              customer_id: input.customerId,
              direction: input.direction,
              author: input.author,
              body: body || (msgType === "audio" ? "🎤 Áudio" : "[mídia]"),
              msg_type: msgType,
              wa_message_id: input.waMessageId ?? null,
              created_at: now,
            })
            .select("*")
            .single();
          if (plainError) {
            if (plainError.message?.includes("conversation_messages")) {
              console.warn(
                "Mensagem não salva: rode a migration 037_conversation_messages.sql no Supabase.",
              );
              return null;
            }
            throw new Error(plainError.message);
          }
          console.warn(
            "Rode as migrations 039 e 041 no Supabase (actions + media).",
          );
          messageRow = plain;
        } else if (fallbackError.message?.includes("conversation_messages")) {
          console.warn(
            "Mensagem não salva: rode a migration 037_conversation_messages.sql no Supabase.",
          );
          return null;
        } else {
          throw new Error(fallbackError.message);
        }
      } else {
        console.warn(
          "Rode a migration 039_conversation_message_actions.sql no Supabase.",
        );
        messageRow = fallbackData;
      }
    } else if (error.message?.includes("conversation_messages")) {
      console.warn(
        "Mensagem não salva: rode a migration 037_conversation_messages.sql no Supabase.",
      );
      return null;
    } else {
      throw new Error(error.message);
    }
  }

  if (!messageRow) return null;

  const bumpLastMessageAt = input.bumpLastMessageAt !== false;
  const conversationPatch: Record<string, unknown> = {
    last_message_preview: preview,
    last_message_direction: input.direction,
    ...(bumpLastMessageAt
      ? { last_message_at: now, idle_warning_at: null }
      : {}),
    ...(input.direction === "inbound" && bumpLastMessageAt
      ? { last_inbound_at: now }
      : {}),
  };

  const { error: convError } = await supabase
    .from("conversations")
    .update(conversationPatch)
    .eq("id", input.conversationId);

  if (convError?.message?.includes("idle_warning_at")) {
    delete conversationPatch.idle_warning_at;
    const { error: retryError } = await supabase
      .from("conversations")
      .update(conversationPatch)
      .eq("id", input.conversationId);
    if (retryError?.message?.includes("last_inbound_at")) {
      delete conversationPatch.last_inbound_at;
      const { error: directionFallbackError } = await supabase
        .from("conversations")
        .update(conversationPatch)
        .eq("id", input.conversationId);
      if (directionFallbackError?.message?.includes("last_message_direction")) {
        const minimal: Record<string, unknown> = {
          last_message_preview: preview,
          ...(bumpLastMessageAt ? { last_message_at: now } : {}),
        };
        const { error: fallbackError } = await supabase
          .from("conversations")
          .update(minimal)
          .eq("id", input.conversationId);
        if (fallbackError) {
          console.warn(
            "[message-log] falha ao atualizar conversa:",
            fallbackError.message,
          );
        } else {
          console.warn(
            "Rode a migration 038_conversation_last_message_direction.sql no Supabase.",
          );
        }
      } else if (directionFallbackError) {
        console.warn(
          "[message-log] falha ao atualizar conversa:",
          directionFallbackError.message,
        );
      } else {
        console.warn(
          "Rode a migration 040_conversation_last_inbound_at.sql no Supabase.",
        );
      }
    } else if (retryError) {
      console.warn("[message-log] falha ao atualizar conversa:", retryError.message);
    } else {
      console.warn(
        "Rode a migration 045_conversation_idle_warning.sql no Supabase.",
      );
    }
  } else if (convError?.message?.includes("last_inbound_at")) {
    const { error: directionFallbackError } = await supabase
      .from("conversations")
      .update({
        last_message_preview: preview,
        last_message_direction: input.direction,
        ...(bumpLastMessageAt
          ? { last_message_at: now, idle_warning_at: null }
          : {}),
      })
      .eq("id", input.conversationId);
    if (directionFallbackError?.message?.includes("last_message_direction")) {
      const { error: fallbackError } = await supabase
        .from("conversations")
        .update({
          last_message_preview: preview,
          ...(bumpLastMessageAt ? { last_message_at: now } : {}),
        })
        .eq("id", input.conversationId);
      if (fallbackError) {
        console.warn(
          "[message-log] falha ao atualizar conversa:",
          fallbackError.message,
        );
      } else {
        console.warn(
          "Rode a migration 038_conversation_last_message_direction.sql no Supabase.",
        );
      }
    } else if (directionFallbackError) {
      console.warn("[message-log] falha ao atualizar conversa:", directionFallbackError.message);
    } else {
      console.warn(
        "Rode a migration 040_conversation_last_inbound_at.sql no Supabase.",
      );
    }
  } else if (convError?.message?.includes("last_message_direction")) {
    const { error: fallbackError } = await supabase
      .from("conversations")
      .update({
        last_message_preview: preview,
        ...(bumpLastMessageAt ? { last_message_at: now } : {}),
      })
      .eq("id", input.conversationId);
    if (fallbackError) {
      console.warn(
        "[message-log] falha ao atualizar conversa:",
        fallbackError.message,
      );
    } else {
      console.warn(
        "Rode a migration 038_conversation_last_message_direction.sql no Supabase.",
      );
    }
  } else if (convError) {
    console.warn("[message-log] falha ao atualizar conversa:", convError.message);
  }

  return mapConversationMessage(messageRow as Record<string, unknown>);
}

export async function findConversationByCustomerPhone(waPhone: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.findConversationByCustomerPhone(waPhone);

  const digits = waPhone.replace(/\D/g, "");
  const variants = waPhoneVariants(digits);
  if (!variants.length) return null;
  const store = await getStore();
  const { data: customers } = await supabase
    .from("customers")
    .select("id, store_id, wa_phone")
    .eq("store_id", store.id)
    .in("wa_phone", variants);

  const customer =
    (customers ?? []).find(row => String(row.wa_phone ?? "").replace(/\D/g, "") === digits) ??
    (customers ?? []).find(row => sameWaPhone(String(row.wa_phone ?? ""), digits)) ??
    null;

  if (!customer) return null;

  const { data: conversation } = await supabase
    .from("conversations")
    .select("*")
    .eq("customer_id", customer.id)
    .maybeSingle();

  if (!conversation) return null;
  return {
    conversation: mapConversation(conversation as Record<string, unknown>),
    customerId: String(customer.id),
    storeId: String(customer.store_id),
    phone: String(customer.wa_phone ?? ""),
  };
}

/** Histórico = conversas encerradas pelo atendente. */
export async function listConversationHistory(options: {
  limit?: number;
  offset?: number;
} = {}) {
  const limit = Math.min(100, Math.max(1, Math.round(Number(options.limit) || 30)));
  const offset = Math.max(0, Math.round(Number(options.offset) || 0));
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listConversationHistory({ limit, offset });

  const { data, error, count } = await supabase
    .from("conversations")
    .select(
      "*, customers(id, name, wa_phone, avatar_url), orders!last_order_id(id, code, status, total_cents)",
      { count: "exact" },
    )
    .not("closed_at", "is", null)
    .order("closed_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    if (error.message?.includes("closed_at")) {
      throw new Error("Rode a migration 031_conversation_closed.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  const rows = data ?? [];
  const missingDirectionIds = rows
    .filter((row) => !parseLastMessageDirection(row.last_message_direction))
    .map((row) => String(row.id));
  const fallbackDirections = await latestMessageDirectionsForConversations(
    missingDirectionIds,
  );

  const items = rows.map((row) => {
    const customer = Array.isArray(row.customers) ? row.customers[0] : row.customers;
    const order = Array.isArray(row.orders) ? row.orders[0] : row.orders;
    const context = (row.context ?? { cart: [] }) as ConversationContext;
    const lastMessageAt = String(
      row.last_message_at ?? row.closed_at ?? new Date().toISOString(),
    );
    const id = String(row.id);
    return {
      id,
      customerId: String(row.customer_id ?? customer?.id ?? ""),
      customerName: customer?.name ?? null,
      customerPhone: String(customer?.wa_phone ?? ""),
      customerAvatarUrl:
        customer?.avatar_url != null ? String(customer.avatar_url) : null,
      state: String(row.state ?? "welcome"),
      handoffMode:
        row.handoff_mode === "human" ? ("human" as const) : ("bot" as const),
      handoffAt: row.handoff_at ? String(row.handoff_at) : null,
      handoffBy: row.handoff_by != null ? String(row.handoff_by) : null,
      lastMessageAt,
      activatedAt: String(row.activated_at ?? lastMessageAt),
      cartItemCount: Array.isArray(context.cart) ? context.cart.length : 0,
      lastOrderCode:
        order?.code != null
          ? String(order.code)
          : row.last_order_code != null
            ? String(row.last_order_code)
            : null,
      lastMessagePreview:
        row.last_message_preview != null
          ? String(row.last_message_preview)
          : null,
      lastMessageDirection:
        parseLastMessageDirection(row.last_message_direction) ??
        fallbackDirections.get(id) ??
        null,
      lastInboundAt: row.last_inbound_at ? String(row.last_inbound_at) : null,
      orderId: order?.id != null ? String(order.id) : null,
      orderCode:
        order?.code != null
          ? String(order.code)
          : row.last_order_code != null
            ? String(row.last_order_code)
            : null,
      orderStatus: order?.status ?? null,
      totalCents: order?.total_cents != null ? Number(order.total_cents) : null,
      closedAt: String(row.closed_at ?? new Date().toISOString()),
    };
  });

  const total = count ?? offset + items.length;
  const hasMore = offset + items.length < total;
  return {
    items,
    hasMore,
    nextOffset: hasMore ? offset + items.length : null,
    total,
  };
}

export async function setConversationHandoff(
  id: string,
  mode: "bot" | "human",
  by?: string | null,
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.setConversationHandoff(id, mode, by);

  const now = new Date().toISOString();
  const payload =
    mode === "human"
      ? {
          handoff_mode: "human",
          handoff_at: now,
          handoff_by: by?.trim() || null,
          last_message_at: now,
          idle_warning_at: null,
          closed_at: null,
        }
      : {
          handoff_mode: "bot",
          handoff_at: null,
          handoff_by: null,
          last_message_at: now,
          idle_warning_at: null,
          closed_at: null,
        };

  const { data, error } = await supabase
    .from("conversations")
    .update(payload)
    .eq("id", id)
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.message?.includes("idle_warning_at")) {
      const { idle_warning_at: _drop, ...withoutWarning } = payload as Record<
        string,
        unknown
      > & { idle_warning_at?: unknown };
      void _drop;
      const { data: retryData, error: retryError } = await supabase
        .from("conversations")
        .update(withoutWarning)
        .eq("id", id)
        .select("*")
        .maybeSingle();
      if (retryError?.message?.includes("handoff_mode")) {
        throw new Error("Rode a migration 030_conversation_handoff.sql no Supabase.");
      }
      if (retryError) throw new Error(retryError.message);
      console.warn(
        "Rode a migration 045_conversation_idle_warning.sql no Supabase.",
      );
      return retryData
        ? mapConversation(retryData as Record<string, unknown>)
        : null;
    }
    if (error.message?.includes("handoff_mode")) {
      throw new Error("Rode a migration 030_conversation_handoff.sql no Supabase.");
    }
    throw new Error(error.message);
  }
  if (!data) return null;
  if (mode === "human") {
    await setConversationAssisted(id, now);
    // Assumiu depois do pedido feito (ainda em andamento): o pedido conta como intervenção.
    if (data.last_order_id) await markOrderHumanAssisted(String(data.last_order_id), true);
  }
  return mapConversation(data as Record<string, unknown>);
}

export async function saveConversation(
  customer: Customer,
  state: ConversationState,
  context: ConversationContext,
  options?: SaveConversationOptions,
) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.saveConversation(customer, state, context, options);

  const current = await getConversation(customer.id);
  const now = new Date().toISOString();
  // Reabre Ativas no fluxo de pedido / reopen; fecha em despedida (close) ou mantém.
  const closedAt = options?.close
    ? now
    : options?.reopen || isOrderFlowState(state)
      ? null
      : (current?.closedAt ?? null);
  const activatedAt = nextActivatedAt(current, closedAt, now);

  if (current) {
    const { error } = await supabase
      .from("conversations")
      .update({
        state,
        context,
        last_message_at: now,
        closed_at: closedAt,
        activated_at: activatedAt,
        idle_warning_at: null,
      })
      .eq("id", current.id);
    if (error) {
      if (error.message?.includes("idle_warning_at")) {
        const { error: retryError } = await supabase
          .from("conversations")
          .update({
            state,
            context,
            last_message_at: now,
            closed_at: closedAt,
            activated_at: activatedAt,
          })
          .eq("id", current.id);
        if (retryError?.message?.includes("activated_at")) {
          throw new Error("Rode a migration 035_conversation_activated_at.sql no Supabase.");
        }
        if (retryError) throw new Error(retryError.message);
        console.warn(
          "Rode a migration 045_conversation_idle_warning.sql no Supabase.",
        );
      } else if (error.message?.includes("activated_at")) {
        throw new Error("Rode a migration 035_conversation_activated_at.sql no Supabase.");
      } else {
        throw new Error(error.message);
      }
    }
    return {
      ...current,
      state,
      context,
      lastMessageAt: now,
      activatedAt,
      closedAt,
      idleWarningAt: null,
    };
  }

  const { data, error } = await supabase
    .from("conversations")
    .insert({
      store_id: customer.storeId,
      customer_id: customer.id,
      state,
      context,
      handoff_mode: "bot",
      closed_at: closedAt,
      activated_at: activatedAt,
    })
    .select("*")
    .single();
  if (error) {
    if (error.message?.includes("activated_at")) {
      throw new Error("Rode a migration 035_conversation_activated_at.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  return mapConversation(
    (data ?? {
      id: `conv-${customer.id}`,
      store_id: customer.storeId,
      customer_id: customer.id,
      state,
      context,
      last_message_at: now,
      activated_at: activatedAt,
      handoff_mode: "bot",
      closed_at: closedAt,
    }) as Record<string, unknown>,
  );
}

export async function createOrder(input: {
  customer: Customer;
  fulfillment: Fulfillment;
  paymentMethod: PaymentMethod;
  paymentMethodLabel?: string | null;
  changeForCents?: number | null;
  contactName?: string | null;
  addressText?: string;
  notes?: string | null;
  items: {
    productId?: string;
    name: string;
    quantity: number;
    unitPriceCents: number;
    extras?: CartItem["extras"];
    notes?: string | null;
  }[];
  deliveryFeeCents: number;
  neighborhoodId?: string | null;
  neighborhoodName?: string | null;
}) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.createOrder(input);

  const contactName = input.contactName?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  const paymentMethodLabel =
    input.paymentMethodLabel?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  if (contactName) {
    await updateCustomerName(input.customer.id, contactName);
  }
  const subtotalCents = input.items.reduce(
    (sum, item) => sum + item.quantity * item.unitPriceCents,
    0,
  );
  const payload = {
    store_id: input.customer.storeId,
    customer_id: input.customer.id,
    code: createOrderCode(),
    status: "received",
    fulfillment: input.fulfillment,
    payment_method: input.paymentMethod,
    payment_method_label: paymentMethodLabel,
    change_for_cents:
      input.paymentMethod === "cash" ? (input.changeForCents ?? 0) : null,
    contact_name: contactName,
    address_text: input.addressText ?? null,
    neighborhood_id: input.neighborhoodId ?? null,
    neighborhood_name: input.neighborhoodName?.trim() || null,
    notes: input.notes?.trim() || null,
    subtotal_cents: subtotalCents,
    delivery_fee_cents: input.deliveryFeeCents,
    total_cents: subtotalCents + input.deliveryFeeCents,
  };

  const { data, error } = await supabase
    .from("orders")
    .insert(payload)
    .select("*")
    .single();
  let row = data;
  if (error || !row) {
    const missingContact = Boolean(error?.message?.includes("contact_name"));
    const missingNeighborhood = Boolean(
      error?.message?.includes("neighborhood_name") ||
        error?.message?.includes("neighborhood_id"),
    );
    const missingPaymentLabel = Boolean(
      error?.message?.includes("payment_method_label"),
    );
    if (missingContact || missingNeighborhood || missingPaymentLabel) {
      const {
        neighborhood_id: _id,
        neighborhood_name: _name,
        contact_name: _contact,
        payment_method_label: _label,
        ...base
      } = payload;
      const legacy = {
        ...base,
        ...(missingNeighborhood
          ? {}
          : {
              neighborhood_id: payload.neighborhood_id,
              neighborhood_name: payload.neighborhood_name,
            }),
        ...(missingContact ? {} : { contact_name: payload.contact_name }),
        ...(missingPaymentLabel
          ? {}
          : { payment_method_label: payload.payment_method_label }),
      };
      const retry = await supabase.from("orders").insert(legacy).select("*").single();
      row = retry.data;
      if (retry.error || !row) return memoryStore.createOrder(input);
    } else {
      return memoryStore.createOrder(input);
    }
  }

  await supabase.from("order_items").insert(
    input.items.map((item) => ({
      order_id: row.id,
      product_id: item.productId ?? null,
      name: item.name,
      quantity: item.quantity,
      unit_price_cents: item.unitPriceCents,
      extras: "extras" in item ? item.extras ?? [] : [],
      notes: item.notes?.trim() || null,
    })),
  );

  const order = mapOrder({
    ...row,
    contact_name:
      (row as Record<string, unknown>).contact_name ?? contactName ?? null,
    neighborhood_name:
      (row as Record<string, unknown>).neighborhood_name ??
      input.neighborhoodName ??
      null,
    customers: {
      wa_phone: input.customer.waPhone,
      name: contactName || input.customer.name,
    },
    order_items: input.items,
  });
  await createNotification({
    storeId: order.storeId,
    type: "order_created",
    orderId: order.id,
    orderCode: order.code,
    title: `Pedido #${order.code} criado`,
    changeSummary: null,
    actorName: contactName || input.customer.name?.trim() || "Cliente WhatsApp",
  });
  await createOrderLog({
    storeId: order.storeId,
    orderId: order.id,
    action: "order_created",
    actorName: contactName || input.customer.name?.trim() || "Cliente WhatsApp",
    summary: "Pedido criado",
    beforeData: null,
    afterData: {
      items: orderItemsSnapshot(
        input.items.map((item) => ({
          name: item.name,
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents,
          extras: item.extras,
          notes: item.notes ?? null,
        })),
      ),
      subtotalCents: order.subtotalCents,
      deliveryFeeCents: order.deliveryFeeCents,
      totalCents: order.totalCents,
      paymentMethod: order.paymentMethod,
      paymentMethodLabel: order.paymentMethodLabel,
      status: order.status,
    },
  });
  return order;
}

export async function listOrders() {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listOrders();

  const { data, error } = await supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)")
    .order("created_at", { ascending: false });
  if (error || !data) return memoryStore.listOrders();
  return data.map((row) => mapOrder(row as Record<string, unknown>));
}

export async function listOrdersPage(
  page: number,
  limit: number,
  filter: OrderFilter = {},
): Promise<PageResult<Order>> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listOrdersPage(page, limit, filter);

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  let query = supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)", { count: "exact" })
    .order("created_at", { ascending: false });
  if (filter.lifecycle === "cancelled") {
    query = query.eq("status", "cancelled");
  } else if (filter.status && filter.status !== "cancelled") {
    query = query.eq("status", filter.status);
  } else {
    // Padrão (ativos): exclui cancelados.
    query = query.neq("status", "cancelled");
  }
  if (filter.fulfillment) query = query.eq("fulfillment", filter.fulfillment);
  if (filter.createdFrom) {
    query = query.gte("created_at", filter.createdFrom);
  }
  if (filter.createdTo) {
    query = query.lte("created_at", filter.createdTo);
  }
  if (filter.q) {
    query = query.or(
      `code.ilike.%${filter.q}%,address_text.ilike.%${filter.q}%`,
    );
  }

  const { data, error, count } = await query.range(from, to);
  if (error) return memoryStore.listOrdersPage(page, limit, filter);
  return {
    items: (data ?? []).map((row) => mapOrder(row as Record<string, unknown>)),
    total: count ?? 0,
    page,
    limit,
  };
}

const SALES_REPORT_LIMIT = 5000;

const PAYMENT_FALLBACK_LABEL: Record<string, string> = {
  pix: "Pix",
  cash: "Dinheiro",
  card: "Cartão",
  credit: "Crédito",
  debit: "Débito",
  mixed: "Misto",
  other: "Outro",
};

function paymentMethodsMatching(kind: string): string[] {
  const key = kind.trim().toLowerCase();
  if (key === "credit") return ["credit", "card"];
  if (key === "card") return ["card", "credit"];
  return [key];
}

function expandPaymentMethodFilters(kinds: string[]): string[] {
  const set = new Set<string>();
  for (const kind of kinds) {
    for (const item of paymentMethodsMatching(kind)) set.add(item);
  }
  return [...set];
}

function salesPaymentLabel(
  method: string | null | undefined,
  customLabel: string | null | undefined,
) {
  const custom = String(customLabel ?? "").trim();
  if (custom) return custom;
  if (!method) return "Sem pagamento";
  return PAYMENT_FALLBACK_LABEL[method] ?? method;
}

export type SalesByPaymentReportRow = {
  id: string;
  code: string;
  createdAt: string;
  status: Order["status"];
  paymentMethod: PaymentMethod | null;
  paymentMethodLabel: string | null;
  displayPaymentLabel: string;
  totalCents: number;
  customerName: string | null;
};

export type SalesByPaymentSummaryRow = {
  paymentMethod: string | null;
  paymentMethodLabel: string;
  orderCount: number;
  totalCents: number;
};

export type SalesByPaymentReport = {
  from: string | null;
  to: string | null;
  paymentMethods: string[];
  summary: SalesByPaymentSummaryRow[];
  orders: SalesByPaymentReportRow[];
  totals: { orderCount: number; totalCents: number };
};

/** Relatório de vendas agrupado por forma de pagamento (exclui cancelados). */
export async function getSalesByPaymentReport(input: {
  createdFrom?: string;
  createdTo?: string;
  paymentMethods?: string[];
}): Promise<SalesByPaymentReport> {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.getSalesByPaymentReport(input);
  }

  const paymentFilter = expandPaymentMethodFilters(input.paymentMethods ?? []);

  let query = supabase
    .from("orders")
    .select(
      "id, code, created_at, status, payment_method, payment_method_label, total_cents, contact_name, customers(name)",
    )
    .neq("status", "cancelled")
    .order("created_at", { ascending: true })
    .limit(SALES_REPORT_LIMIT);

  if (input.createdFrom) {
    query = query.gte("created_at", input.createdFrom);
  }
  if (input.createdTo) {
    query = query.lte("created_at", input.createdTo);
  }
  if (paymentFilter.length) {
    query = query.in("payment_method", paymentFilter);
  }

  const { data, error } = await query;
  if (error) {
    return memoryStore.getSalesByPaymentReport(input);
  }

  const orders: SalesByPaymentReportRow[] = (data ?? []).map((row) => {
    const record = row as Record<string, unknown>;
    const customers = record.customers as { name?: string } | null;
    const method = (record.payment_method as PaymentMethod | null) ?? null;
    const label =
      record.payment_method_label != null
        ? String(record.payment_method_label).trim() || null
        : null;
    return {
      id: String(record.id),
      code: String(record.code ?? ""),
      createdAt: String(record.created_at ?? ""),
      status: String(record.status ?? "received") as Order["status"],
      paymentMethod: method,
      paymentMethodLabel: label,
      displayPaymentLabel: salesPaymentLabel(method, label),
      totalCents: Number(record.total_cents ?? 0),
      customerName:
        String(record.contact_name ?? "").trim() ||
        String(customers?.name ?? "").trim() ||
        null,
    };
  });

  return buildSalesByPaymentReport(orders, {
    createdFrom: input.createdFrom,
    createdTo: input.createdTo,
    paymentMethods: input.paymentMethods ?? [],
  });
}

function buildSalesByPaymentReport(
  orders: SalesByPaymentReportRow[],
  input: {
    createdFrom?: string;
    createdTo?: string;
    paymentMethods?: string[];
  },
): SalesByPaymentReport {
  const buckets = new Map<string, SalesByPaymentSummaryRow>();
  for (const order of orders) {
    const key = `${order.paymentMethod ?? ""}::${order.displayPaymentLabel}`;
    const current = buckets.get(key);
    if (current) {
      current.orderCount += 1;
      current.totalCents += order.totalCents;
    } else {
      buckets.set(key, {
        paymentMethod: order.paymentMethod,
        paymentMethodLabel: order.displayPaymentLabel,
        orderCount: 1,
        totalCents: order.totalCents,
      });
    }
  }

  const summary = [...buckets.values()].sort((a, b) =>
    a.paymentMethodLabel.localeCompare(b.paymentMethodLabel, "pt-BR"),
  );
  const totals = orders.reduce(
    (acc, order) => {
      acc.orderCount += 1;
      acc.totalCents += order.totalCents;
      return acc;
    },
    { orderCount: 0, totalCents: 0 },
  );

  return {
    from: input.createdFrom ?? null,
    to: input.createdTo ?? null,
    paymentMethods: input.paymentMethods ?? [],
    summary,
    orders,
    totals,
  };
}

export async function getOrder(id: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getOrder(id);

  const { data, error } = await supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return memoryStore.getOrder(id);
  return mapOrder(data as Record<string, unknown>);
}

/** Pedidos do dia (todos vêm do WhatsApp): feitos só pelo bot × com intervenção do atendente. */
export async function getBotPerformanceReport(input: {
  day: string;
  createdFrom: string;
  createdTo: string;
}): Promise<BotPerformanceReport> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getBotPerformanceReport(input);

  const range = (columns: string) =>
    supabase
      .from("orders")
      .select(columns)
      .gte("created_at", input.createdFrom)
      .lte("created_at", input.createdTo)
      .limit(SALES_REPORT_LIMIT);

  const { data, error } = await range("status, human_assisted");
  if (error?.message?.includes("human_assisted")) {
    const legacy = await range("status");
    if (legacy.error) throw new Error(legacy.error.message);
    return summarizeBotPerformance(
      input.day,
      ((legacy.data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
        status: String(row.status ?? "received"),
        humanAssisted: false,
      })),
      false,
    );
  }
  if (error) throw new Error(error.message);

  const rows = ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
    status: String(row.status ?? "received"),
    humanAssisted: Boolean(row.human_assisted),
  }));

  const interventions = await listBotInterventionsForDay(input);
  return summarizeBotPerformance(input.day, rows, true, interventions);
}

/** Pedidos com intervenção + conversas assumidas no dia (telefone para consultar). */
async function listBotInterventionsForDay(input: {
  createdFrom: string;
  createdTo: string;
}) {
  const supabase = getSupabase();
  if (!supabase) return [];

  type CustomerEmbed = { wa_phone?: string; name?: string | null } | null;

  const [{ data: orderData, error: orderError }, { data: convData, error: convError }] =
    await Promise.all([
      supabase
        .from("orders")
        .select("id, code, status, created_at, customers(wa_phone, name)")
        .eq("human_assisted", true)
        .gte("created_at", input.createdFrom)
        .lte("created_at", input.createdTo)
        .order("created_at", { ascending: false })
        .limit(SALES_REPORT_LIMIT),
      supabase
        .from("conversations")
        .select("id, handoff_at, handoff_by, customers(wa_phone, name)")
        .not("handoff_at", "is", null)
        .gte("handoff_at", input.createdFrom)
        .lte("handoff_at", input.createdTo)
        .order("handoff_at", { ascending: false })
        .limit(SALES_REPORT_LIMIT),
    ]);

  if (orderError && !orderError.message?.includes("human_assisted")) {
    console.warn("[bot-performance] falha ao listar pedidos:", orderError.message);
  }
  if (convError && !convError.message?.includes("handoff_at")) {
    console.warn("[bot-performance] falha ao listar conversas:", convError.message);
  }

  const orders = ((orderError ? [] : orderData) ?? []).map((row) => {
    const typed = row as Record<string, unknown>;
    const customer = typed.customers as CustomerEmbed;
    return {
      id: String(typed.id),
      code: String(typed.code ?? ""),
      status: String(typed.status ?? "received"),
      createdAt: String(typed.created_at ?? ""),
      phone: customer?.wa_phone ? String(customer.wa_phone) : "",
      customerName: customer?.name != null ? String(customer.name).trim() || null : null,
    };
  });

  const conversations = ((convError ? [] : convData) ?? []).map((row) => {
    const typed = row as Record<string, unknown>;
    const customer = typed.customers as CustomerEmbed;
    return {
      id: String(typed.id),
      phone: customer?.wa_phone ? String(customer.wa_phone) : "",
      customerName: customer?.name != null ? String(customer.name).trim() || null : null,
      handoffBy: typed.handoff_by != null ? String(typed.handoff_by).trim() || null : null,
      at: String(typed.handoff_at ?? ""),
    };
  });

  return mergeBotInterventions(orders, conversations);
}

const ORDER_STATS_PAGE = 1000;

export async function getOrderStats(day?: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.getOrderStats(day);

  const store = await getStore();
  const timeZone = store.timezone || DEFAULT_TIMEZONE;
  const resolvedDay = isValidDayKey(day) ? day : localDayKey(new Date(), timeZone);
  const createdFrom = parseDateDay(resolvedDay, false);
  const createdTo = parseDateDay(resolvedDay, true);
  if (!createdFrom || !createdTo) return memoryStore.getOrderStats(day);

  // PostgREST devolve no máximo 1000 linhas: busca só o dia e pagina se passar disso.
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += ORDER_STATS_PAGE) {
    const { data, error } = await supabase
      .from("orders")
      .select("status, fulfillment, prep_minutes, created_at")
      .gte("created_at", createdFrom)
      .lte("created_at", createdTo)
      .order("created_at", { ascending: true })
      .range(offset, offset + ORDER_STATS_PAGE - 1);
    if (error || !data) {
      if (!rows.length) return memoryStore.getOrderStats(day);
      break;
    }
    rows.push(...(data as Record<string, unknown>[]));
    if (data.length < ORDER_STATS_PAGE) break;
  }

  return buildOrderStats(
    rows.map((row) => ({
      status: String(row.status ?? "received"),
      fulfillment: String(row.fulfillment ?? "delivery"),
      prepMinutes:
        row.prep_minutes == null ? null : Number(row.prep_minutes),
      createdAt: String(row.created_at ?? new Date().toISOString()),
    })),
    timeZone,
    resolvedDay,
  );
}

export async function findOrderByCode(code: string, customerId?: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.findOrderByCode(code, customerId);

  let query = supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)")
    .ilike("code", code);
  if (customerId) query = query.eq("customer_id", customerId);

  const { data } = await query.maybeSingle();
  return data ? mapOrder(data as Record<string, unknown>) : null;
}

export async function findLatestOrder(customerId: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.findLatestOrder(customerId);

  const { data } = await supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)")
    .eq("customer_id", customerId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ? mapOrder(data as Record<string, unknown>) : null;
}

export async function updateOrderStatus(
  id: string,
  status: OrderStatus,
  actorName = "Equipe",
  prepMinutes?: number | null,
  cancelReason?: string | null,
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.updateOrderStatus(
      id,
      status,
      actorName,
      prepMinutes,
      cancelReason,
    );
  }

  const { data: current } = await supabase
    .from("orders")
    .select("id, code, status, store_id, fulfillment")
    .eq("id", id)
    .maybeSingle();
  if (!current) return null;
  if (!isAllowedOrderStatus(current.fulfillment as Fulfillment, status)) {
    throw new Error("Pedido de retirada não sai para entrega.");
  }

  const previous = current.status as OrderStatus;
  if (status === "cancelled") {
    if (previous === "delivered") {
      throw new Error("Pedido entregue não pode ser cancelado.");
    }
    if (previous === "cancelled") {
      throw new Error("Pedido já está cancelado.");
    }
  }

  let normalizedCancelReason: string | null = null;
  if (status === "cancelled") {
    const reason = String(cancelReason ?? "").replace(/\s+/g, " ").trim();
    if (reason.length >= 3) {
      normalizedCancelReason = reason.slice(0, 240);
    }
  }

  if (status === "accepted") {
    let minutes = Math.round(Number(prepMinutes));
    if (!Number.isFinite(minutes) || minutes < 1) {
      try {
        const store = await getStore();
        minutes = Math.round(Number(store.defaultAcceptMinutes));
      } catch {
        minutes = NaN;
      }
    }
    prepMinutes = Number.isFinite(minutes) && minutes >= 1 ? minutes : null;
  }

  const payload: Record<string, unknown> = {
    status,
    updated_at: new Date().toISOString(),
  };
  if (status === "accepted" && prepMinutes != null) {
    payload.prep_minutes = prepMinutes;
  }
  if (previous !== status && status === "accepted") {
    const now = new Date().toISOString();
    markAutoPrintQueuePending();
    payload.auto_print_requested_at = now;
    payload.auto_print_claimed_at = null;
    payload.auto_print_claimed_by = null;
    payload.auto_printed_at = null;
  }
  if (status === "cancelled" && normalizedCancelReason) {
    payload.cancel_reason = normalizedCancelReason;
  }

  const { data, error } = await supabase
    .from("orders")
    .update(payload)
    .eq("id", id)
    .select("*, customers(wa_phone, name), order_items(*)")
    .single();
  if (error || !data) {
    if (error?.message?.includes("prep_minutes")) {
      throw new Error("Rode a migration 019_order_prep_minutes.sql no Supabase.");
    }
    if (error?.message?.includes("auto_print_")) {
      throw new Error("Rode a migration 047_order_auto_print.sql no Supabase.");
    }
    if (error?.message?.includes("cancel_reason")) {
      throw new Error("Rode a migration 051_order_cancel_reason.sql no Supabase.");
    }
    return null;
  }
  // De novo após gravar: uma consulta da fila em andamento durante o update pode ter zerado a flag.
  if (previous !== status && status === "accepted") markAutoPrintQueuePending();
  const order = mapOrder(data as Record<string, unknown>);
  if (previous !== status) {
    const summary = normalizedCancelReason
      ? `Status: ${STATUS_LABEL[previous]} → ${STATUS_LABEL[status]} — ${normalizedCancelReason}`
      : `Status: ${STATUS_LABEL[previous]} → ${STATUS_LABEL[status]}`;
    await createNotification({
      storeId: String(current.store_id),
      type: "order_updated",
      orderId: order.id,
      orderCode: order.code,
      title: `Pedido #${order.code} alterado`,
      changeSummary: summary,
      actorName,
    });
    await createOrderLog({
      storeId: String(current.store_id),
      orderId: order.id,
      action: "status_updated",
      actorName,
      summary,
      beforeData: { status: previous },
      afterData: {
        status,
        ...(normalizedCancelReason
          ? { cancelReason: normalizedCancelReason }
          : {}),
      },
    });
  }
  return order;
}

const PAYMENT_METHOD_FALLBACK: Record<PaymentMethod, string> = {
  pix: "Pix",
  cash: "Dinheiro",
  card: "Cartão",
  credit: "Crédito",
  debit: "Débito",
  mixed: "Misto",
  other: "Outro",
};

export async function updateOrderPayment(
  id: string,
  input: {
    paymentMethod: PaymentMethod;
    paymentMethodLabel?: string | null;
    changeForCents?: number | null;
    actorName?: string;
  },
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.updateOrderPayment(id, input);
  }

  const { data: current } = await supabase
    .from("orders")
    .select("id, code, store_id, status, payment_method, payment_method_label")
    .eq("id", id)
    .maybeSingle();
  if (!current) return null;
  if (String(current.status) === "delivered") {
    throw new Error("Pedido entregue não pode ter a forma de pagamento alterada.");
  }
  if (String(current.status) === "cancelled") {
    throw new Error("Pedido cancelado não pode ter a forma de pagamento alterada.");
  }

  const label =
    input.paymentMethodLabel?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  const prevMethod = (current.payment_method as PaymentMethod | null) ?? null;
  const prevLabel =
    current.payment_method_label != null
      ? String(current.payment_method_label).trim() || null
      : null;
  const prevDisplay =
    prevLabel ||
    (prevMethod ? PAYMENT_METHOD_FALLBACK[prevMethod] : null) ||
    "—";

  let changeForCents: number | null = null;
  if (input.paymentMethod === "cash") {
    if (input.changeForCents === undefined) {
      const { data: full } = await supabase
        .from("orders")
        .select("change_for_cents")
        .eq("id", id)
        .maybeSingle();
      changeForCents =
        full?.change_for_cents == null ? null : Number(full.change_for_cents);
    } else if (input.changeForCents == null) {
      changeForCents = null;
    } else {
      const raw = Number(input.changeForCents);
      changeForCents = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : null;
    }
  }

  const payload: Record<string, unknown> = {
    payment_method: input.paymentMethod,
    payment_method_label: label,
    change_for_cents: changeForCents,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from("orders")
    .update(payload)
    .eq("id", id)
    .select("*, customers(wa_phone, name), order_items(*)")
    .single();

  if (error || !data) {
    if (error?.message?.includes("payment_method_label")) {
      throw new Error("Rode a migration de payment_method_label no banco.");
    }
    return null;
  }

  const order = mapOrder(data as Record<string, unknown>);
  const nextDisplay =
    label || PAYMENT_METHOD_FALLBACK[input.paymentMethod] || input.paymentMethod;
  if (prevDisplay !== nextDisplay) {
    const actorName = input.actorName?.trim() || "Equipe";
    const summary = `Pagamento: ${prevDisplay} → ${nextDisplay}`;
    await createNotification({
      storeId: String(current.store_id),
      type: "order_updated",
      orderId: order.id,
      orderCode: order.code,
      title: `Pedido #${order.code} alterado`,
      changeSummary: summary,
      actorName,
    });
    await createOrderLog({
      storeId: String(current.store_id),
      orderId: order.id,
      action: "payment_updated",
      actorName,
      summary,
      beforeData: {
        paymentMethod: prevMethod,
        paymentMethodLabel: prevLabel,
      },
      afterData: {
        paymentMethod: order.paymentMethod,
        paymentMethodLabel: order.paymentMethodLabel,
        changeForCents: order.changeForCents,
      },
    });
  }
  return order;
}

const FULFILLMENT_LABEL: Record<Fulfillment, string> = {
  delivery: "Entrega",
  pickup: "Retirada",
};

function remapStatusForFulfillment(
  status: OrderStatus,
  fulfillment: Fulfillment,
): OrderStatus {
  if (!isAllowedOrderStatus(fulfillment, status)) {
    // Status incompatível com o novo tipo → volta para aceito.
    return "accepted";
  }
  return status;
}

export async function updateOrderFulfillment(
  id: string,
  input: {
    fulfillment: Fulfillment;
    neighborhoodId?: string | null;
    addressText?: string | null;
    actorName?: string;
  },
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.updateOrderFulfillment(id, input);
  }

  const { data: currentRow, error: currentError } = await supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)")
    .eq("id", id)
    .maybeSingle();
  if (currentError || !currentRow) return null;

  const before = mapOrder(currentRow as Record<string, unknown>);
  if (before.status === "delivered") {
    throw new Error("Pedido entregue não pode ter o tipo alterado.");
  }
  if (before.status === "cancelled") {
    throw new Error("Pedido cancelado não pode ter o tipo alterado.");
  }

  const fulfillment = input.fulfillment;
  const actorName = input.actorName?.trim() || "Equipe";
  let deliveryFeeCents = 0;
  let neighborhoodId: string | null = null;
  let neighborhoodName: string | null = null;
  let addressText: string | null = null;
  let nextStatus = remapStatusForFulfillment(before.status, fulfillment);

  if (fulfillment === "pickup") {
    deliveryFeeCents = 0;
    neighborhoodId = null;
    neighborhoodName = null;
    addressText = null;
  } else {
    const store = await getStore();
    if (!store.deliveryEnabled) {
      throw new Error("Entrega está desativada nesta loja.");
    }
    const zones = store.neighborhoods ?? [];
    const requestedId = String(input.neighborhoodId ?? "").trim() || null;
    if (zones.length && !requestedId) {
      throw new Error("Selecione o bairro da entrega.");
    }
    const resolved = resolveDeliveryFee(store, {
      neighborhoodId: requestedId ?? undefined,
      address: String(input.addressText ?? before.addressText ?? ""),
    });
    if (zones.length && !resolved.neighborhood) {
      throw new Error("Bairro de entrega inválido.");
    }
    deliveryFeeCents = resolved.cents;
    neighborhoodId = resolved.neighborhood?.id ?? null;
    neighborhoodName = resolved.neighborhood?.name ?? null;
    addressText =
      input.addressText !== undefined
        ? String(input.addressText ?? "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 280) || null
        : before.addressText;
  }

  const totalCents = before.subtotalCents + deliveryFeeCents;
  const nextChangeForCents = recalculateCashChangeForCents({
    paymentMethod: before.paymentMethod,
    previousChangeForCents: before.changeForCents,
    previousTotalCents: before.totalCents,
    nextTotalCents: totalCents,
  });
  const payload: Record<string, unknown> = {
    fulfillment,
    delivery_fee_cents: deliveryFeeCents,
    total_cents: totalCents,
    neighborhood_id: neighborhoodId,
    neighborhood_name: neighborhoodName,
    address_text: addressText,
    status: nextStatus,
    updated_at: new Date().toISOString(),
  };
  if (before.paymentMethod === "cash" && nextChangeForCents != null) {
    payload.change_for_cents = nextChangeForCents;
  }

  const { data, error } = await supabase
    .from("orders")
    .update(payload)
    .eq("id", id)
    .select("*, customers(wa_phone, name), order_items(*)")
    .single();
  if (error || !data) {
    if (error?.message?.includes("neighborhood_")) {
      throw new Error("Rode a migration 024_order_neighborhood.sql no Supabase.");
    }
    throw new Error(error?.message || "Não foi possível atualizar o tipo.");
  }

  const order = mapOrder(data as Record<string, unknown>);
  const changed =
    before.fulfillment !== order.fulfillment ||
    before.deliveryFeeCents !== order.deliveryFeeCents ||
    before.neighborhoodName !== order.neighborhoodName ||
    (before.addressText ?? null) !== (order.addressText ?? null) ||
    before.status !== order.status ||
    before.changeForCents !== order.changeForCents;

  if (changed) {
    const feePart =
      before.deliveryFeeCents !== order.deliveryFeeCents
        ? ` · taxa ${(before.deliveryFeeCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} → ${(order.deliveryFeeCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}`
        : "";
    const statusPart =
      before.status !== order.status
        ? ` · status ${STATUS_LABEL[before.status]} → ${STATUS_LABEL[order.status]}`
        : "";
    const summary = `Tipo: ${FULFILLMENT_LABEL[before.fulfillment]} → ${FULFILLMENT_LABEL[order.fulfillment]}${feePart}${statusPart}`;
    await createNotification({
      storeId: order.storeId,
      type: "order_updated",
      orderId: order.id,
      orderCode: order.code,
      title: `Pedido #${order.code} alterado`,
      changeSummary: summary,
      actorName,
    });
    try {
      await createOrderLog({
        storeId: order.storeId,
        orderId: order.id,
        action: "fulfillment_updated",
        actorName,
        summary,
        beforeData: {
          fulfillment: before.fulfillment,
          deliveryFeeCents: before.deliveryFeeCents,
          totalCents: before.totalCents,
          changeForCents: before.changeForCents,
          neighborhoodId: before.neighborhoodId ?? null,
          neighborhoodName: before.neighborhoodName,
          addressText: before.addressText,
          status: before.status,
        },
        afterData: {
          fulfillment: order.fulfillment,
          deliveryFeeCents: order.deliveryFeeCents,
          totalCents: order.totalCents,
          changeForCents: order.changeForCents,
          neighborhoodId: order.neighborhoodId ?? null,
          neighborhoodName: order.neighborhoodName,
          addressText: order.addressText,
          status: order.status,
        },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes("fulfillment_updated") ||
          error.message.includes("order_logs_action_check"))
      ) {
        throw new Error(
          "Rode a migration 052_order_fulfillment_log.sql no Supabase.",
        );
      }
      throw error;
    }
  }

  return order;
}

function missingOrderLogsTable(message?: string) {
  return Boolean(message?.includes("order_logs"));
}

function orderItemsSnapshot(items: OrderItem[] | undefined) {
  return (items ?? []).map((item) => ({
    id: item.id ?? null,
    name: item.name,
    quantity: item.quantity,
    unitPriceCents: item.unitPriceCents,
    notes: item.notes ?? null,
    lineTotalCents: item.quantity * item.unitPriceCents,
    extras: item.extras ?? [],
  }));
}

function orderMoneySnapshot(order: Order) {
  return {
    items: orderItemsSnapshot(order.items),
    subtotalCents: order.subtotalCents,
    deliveryFeeCents: order.deliveryFeeCents,
    totalCents: order.totalCents,
    paymentMethod: order.paymentMethod,
    paymentMethodLabel: order.paymentMethodLabel,
    status: order.status,
  };
}

function summarizeItemsChange(
  before: ReturnType<typeof orderItemsSnapshot>,
  after: ReturnType<typeof orderItemsSnapshot>,
) {
  const parts: string[] = [];
  const beforeByName = new Map(before.map((item) => [item.name, item]));
  const afterByName = new Map(after.map((item) => [item.name, item]));

  for (const item of after) {
    const prev = beforeByName.get(item.name);
    if (!prev) {
      parts.push(`+ ${item.quantity}x ${item.name}`);
    } else if (prev.quantity !== item.quantity || prev.unitPriceCents !== item.unitPriceCents) {
      parts.push(
        `${item.name}: ${prev.quantity}x → ${item.quantity}x`,
      );
    }
  }
  for (const item of before) {
    if (!afterByName.has(item.name)) {
      parts.push(`− ${item.quantity}x ${item.name}`);
    }
  }

  if (!parts.length) {
    return `Itens atualizados (${before.length} → ${after.length}) · total recalculado`;
  }
  return parts.slice(0, 8).join("; ");
}

export async function createOrderLog(input: {
  storeId: string;
  orderId: string;
  action: OrderLogAction;
  actorName: string;
  summary: string;
  beforeData?: Record<string, unknown> | null;
  afterData?: Record<string, unknown> | null;
}): Promise<OrderLog | null> {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.createOrderLog(input);
  }

  const { data, error } = await supabase
    .from("order_logs")
    .insert({
      store_id: input.storeId,
      order_id: input.orderId,
      action: input.action,
      actor_name: input.actorName.trim() || "Equipe",
      summary: input.summary.slice(0, 500),
      before_data: input.beforeData ?? null,
      after_data: input.afterData ?? null,
    })
    .select("*")
    .single();

  if (error || !data) {
    if (missingOrderLogsTable(error?.message)) {
      console.warn("order_logs ausente — rode a migration 050_order_logs.sql");
      return null;
    }
    console.error("Falha ao gravar order_log", error?.message);
    return null;
  }

  return {
    id: String(data.id),
    orderId: String(data.order_id),
    action: data.action as OrderLogAction,
    actorName: String(data.actor_name),
    summary: String(data.summary),
    beforeData: (data.before_data as Record<string, unknown> | null) ?? null,
    afterData: (data.after_data as Record<string, unknown> | null) ?? null,
    createdAt: String(data.created_at),
  };
}

export async function listOrderLogs(orderId: string): Promise<OrderLog[]> {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listOrderLogs(orderId);

  const { data, error } = await supabase
    .from("order_logs")
    .select("*")
    .eq("order_id", orderId)
    .order("created_at", { ascending: false });

  if (error) {
    if (missingOrderLogsTable(error.message)) {
      throw new Error("Rode a migration 050_order_logs.sql no banco.");
    }
    throw new Error(error.message);
  }

  return (data ?? []).map((row) => ({
    id: String(row.id),
    orderId: String(row.order_id),
    action: row.action as OrderLogAction,
    actorName: String(row.actor_name),
    summary: String(row.summary),
    beforeData: (row.before_data as Record<string, unknown> | null) ?? null,
    afterData: (row.after_data as Record<string, unknown> | null) ?? null,
    createdAt: String(row.created_at),
  }));
}

export async function updateOrderItems(
  id: string,
  input: {
    items: {
      id?: string;
      productId?: string | null;
      name: string;
      quantity: number;
      unitPriceCents: number;
      extras?: OrderItem["extras"];
      notes?: string | null;
    }[];
    actorName?: string;
    customerName?: string | null;
  },
) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.updateOrderItems(id, input);
  }
  const nextCustomerName =
    input.customerName != null
      ? String(input.customerName).replace(/\s+/g, " ").trim().slice(0, 80)
      : "";

  if (!input.items.length) {
    throw new Error("O pedido precisa ter pelo menos 1 item.");
  }

  const normalized = input.items.map((item) => {
    const quantity = Math.round(Number(item.quantity));
    const unitPriceCents = Math.round(Number(item.unitPriceCents));
    const name = String(item.name ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    if (!name) throw new Error("Informe o nome de cada item.");
    if (!Number.isFinite(quantity) || quantity < 1) {
      throw new Error("Quantidade inválida.");
    }
    if (!Number.isFinite(unitPriceCents) || unitPriceCents < 0) {
      throw new Error("Preço unitário inválido.");
    }
    return {
      productId: item.productId ?? null,
      name,
      quantity,
      unitPriceCents,
      extras: item.extras ?? [],
      notes: item.notes?.replace(/\s+/g, " ").trim().slice(0, 200) || null,
    };
  });

  const { data: currentRow, error: currentError } = await supabase
    .from("orders")
    .select("*, customers(wa_phone, name), order_items(*)")
    .eq("id", id)
    .maybeSingle();
  if (currentError || !currentRow) return null;
  if (String(currentRow.status) === "delivered") {
    throw new Error("Pedido entregue não pode ter os itens alterados.");
  }
  if (String(currentRow.status) === "cancelled") {
    throw new Error("Pedido cancelado não pode ter os itens alterados.");
  }

  const before = mapOrder(currentRow as Record<string, unknown>);
  const beforeSnap = orderMoneySnapshot(before);
  const subtotalCents = normalized.reduce(
    (sum, item) => sum + item.quantity * item.unitPriceCents,
    0,
  );
  const totalCents = subtotalCents + before.deliveryFeeCents;
  const nextChangeForCents = recalculateCashChangeForCents({
    paymentMethod: before.paymentMethod,
    previousChangeForCents: before.changeForCents,
    previousTotalCents: before.totalCents,
    nextTotalCents: totalCents,
  });

  const { error: deleteError } = await supabase
    .from("order_items")
    .delete()
    .eq("order_id", id);
  if (deleteError) throw new Error(deleteError.message);

  const { error: insertError } = await supabase.from("order_items").insert(
    normalized.map((item) => ({
      order_id: id,
      product_id: item.productId,
      name: item.name,
      quantity: item.quantity,
      unit_price_cents: item.unitPriceCents,
      extras: item.extras ?? [],
      notes: item.notes,
    })),
  );
  if (insertError) throw new Error(insertError.message);

  const orderUpdate: Record<string, unknown> = {
    subtotal_cents: subtotalCents,
    total_cents: totalCents,
    updated_at: new Date().toISOString(),
  };
  if (before.paymentMethod === "cash" && nextChangeForCents != null) {
    orderUpdate.change_for_cents = nextChangeForCents;
  }
  const beforeCustomerName = String(currentRow.contact_name ?? "").trim();
  const customerNameChanged = Boolean(nextCustomerName) && nextCustomerName !== beforeCustomerName;
  if (customerNameChanged) {
    orderUpdate.contact_name = nextCustomerName;
  }

  const { data: updated, error: updateError } = await supabase
    .from("orders")
    .update(orderUpdate)
    .eq("id", id)
    .select("*, customers(wa_phone, name), order_items(*)")
    .single();

  if (updateError || !updated) {
    throw new Error(updateError?.message || "Falha ao atualizar totais do pedido.");
  }

  // Nome corrigido no pedido fica salvo no cliente (próximos pedidos / conversas).
  if (customerNameChanged && currentRow.customer_id) {
    await updateCustomerName(String(currentRow.customer_id), nextCustomerName);
  }

  const order = mapOrder(updated as Record<string, unknown>);
  const afterSnap = orderMoneySnapshot(order);
  const actorName = input.actorName?.trim() || "Equipe";
  const itemsChanged = JSON.stringify(beforeSnap.items) !== JSON.stringify(afterSnap.items);
  const summary = [
    customerNameChanged ? `Cliente: ${beforeCustomerName || "—"} → ${nextCustomerName}` : null,
    itemsChanged || !customerNameChanged ? summarizeItemsChange(beforeSnap.items, afterSnap.items) : null,
  ]
    .filter(Boolean)
    .join("; ");

  await createNotification({
    storeId: order.storeId,
    type: "order_updated",
    orderId: order.id,
    orderCode: order.code,
    title: `Pedido #${order.code} alterado`,
    changeSummary: summary,
    actorName,
  });
  await createOrderLog({
    storeId: order.storeId,
    orderId: order.id,
    action: "items_updated",
    actorName,
    summary,
    beforeData: beforeSnap,
    afterData: afterSnap,
  });

  return order;
}

const AUTO_PRINT_CLAIM_TTL_MS = 90_000;

function isAutoPrintClaimStale(claimedAt: string | null | undefined) {
  if (!claimedAt) return true;
  const ms = Date.parse(claimedAt);
  if (!Number.isFinite(ms)) return true;
  return Date.now() - ms >= AUTO_PRINT_CLAIM_TTL_MS;
}

/**
 * O agente consulta a fila a cada poucos segundos; sem pedido pendente, responde vazio sem ir ao
 * Supabase (cada consulta gera log cobrado). Aceite/falha marcam a fila; a cada 60 s confere mesmo assim
 * (claim expirado, alteração direta no banco).
 */
const AUTO_PRINT_RECHECK_MS = 60_000;
let autoPrintQueuePending = true;
let autoPrintQueueCheckedAt = 0;

export function markAutoPrintQueuePending() {
  autoPrintQueuePending = true;
}

/** Pedidos aceitos ainda sem cupom impresso (claim livre ou expirado). */
export async function listAutoPrintQueue(limit = 20) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listAutoPrintQueue(limit);

  if (!autoPrintQueuePending && Date.now() - autoPrintQueueCheckedAt < AUTO_PRINT_RECHECK_MS) {
    return [];
  }

  const { data, error } = await supabase
    .from("orders")
    .select("id, code, auto_print_requested_at, auto_print_claimed_at, auto_print_claimed_by")
    .not("auto_print_requested_at", "is", null)
    .is("auto_printed_at", null)
    .order("auto_print_requested_at", { ascending: true })
    .limit(Math.min(50, Math.max(1, limit)));

  if (error) {
    if (error.message?.includes("auto_print_")) {
      throw new Error("Rode a migration 047_order_auto_print.sql no Supabase.");
    }
    throw new Error(error.message);
  }

  autoPrintQueueCheckedAt = Date.now();
  // Enquanto houver cupom não impresso (mesmo reservado), segue consultando até concluir.
  autoPrintQueuePending = (data ?? []).length > 0;

  const staleBefore = Date.now() - AUTO_PRINT_CLAIM_TTL_MS;
  return (data ?? [])
    .filter((row) => {
      const claimedAt = row.auto_print_claimed_at
        ? Date.parse(String(row.auto_print_claimed_at))
        : NaN;
      if (!Number.isFinite(claimedAt)) return true;
      return claimedAt <= staleBefore;
    })
    .map((row) => ({
      id: String(row.id),
      code: String(row.code),
      requestedAt: String(row.auto_print_requested_at),
    }));
}

/** Reserva exclusiva do cupom (multi-PC / agente + painel). Claim atômico. */
export async function claimAutoPrint(id: string, claimedBy: string) {
  const by = claimedBy.trim().slice(0, 120) || "station";
  const supabase = getSupabase();
  if (!supabase) return memoryStore.claimAutoPrint(id, by);

  const now = new Date().toISOString();
  const staleIso = new Date(Date.now() - AUTO_PRINT_CLAIM_TTL_MS).toISOString();
  // Valores do filtro .or não podem ter vírgula; aspas protegem ':' do station id.
  const safeBy = by.replace(/[",]/g, "");

  const { data, error } = await supabase
    .from("orders")
    .update({
      auto_print_claimed_at: now,
      auto_print_claimed_by: by,
      updated_at: now,
    })
    .eq("id", id)
    .is("auto_printed_at", null)
    .not("auto_print_requested_at", "is", null)
    .or(
      `auto_print_claimed_at.is.null,auto_print_claimed_by.eq."${safeBy}",auto_print_claimed_at.lt.${staleIso}`,
    )
    .select("*, customers(wa_phone, name), order_items(*)")
    .maybeSingle();

  if (error) {
    if (error.message?.includes("auto_print_")) {
      throw new Error("Rode a migration 047_order_auto_print.sql no Supabase.");
    }
    throw new Error(error.message);
  }
  if (!data) return null;
  if (String(data.auto_print_claimed_by ?? "") !== by) return null;
  return mapOrder(data as Record<string, unknown>);
}

export async function completeAutoPrint(id: string, claimedBy?: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.completeAutoPrint(id, claimedBy);

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("orders")
    .update({
      auto_printed_at: now,
      auto_print_claimed_at: now,
      auto_print_claimed_by: claimedBy?.trim() || "station",
      updated_at: now,
    })
    .eq("id", id)
    .is("auto_printed_at", null)
    .not("auto_print_requested_at", "is", null)
    .select("*, customers(wa_phone, name), order_items(*)")
    .maybeSingle();

  if (error) {
    if (error.message?.includes("auto_print_")) {
      throw new Error("Rode a migration 047_order_auto_print.sql no Supabase.");
    }
    throw new Error(error.message);
  }
  return data ? mapOrder(data as Record<string, unknown>) : null;
}

export async function failAutoPrint(id: string, claimedBy: string) {
  const by = claimedBy.trim();
  const supabase = getSupabase();
  if (!supabase) return memoryStore.failAutoPrint(id, by);
  markAutoPrintQueuePending();

  const { data, error } = await supabase
    .from("orders")
    .update({
      auto_print_claimed_at: null,
      auto_print_claimed_by: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("auto_print_claimed_by", by)
    .is("auto_printed_at", null)
    .select("id")
    .maybeSingle();

  if (error) {
    if (error.message?.includes("auto_print_")) {
      throw new Error("Rode a migration 047_order_auto_print.sql no Supabase.");
    }
    throw new Error(error.message);
  }
  markAutoPrintQueuePending();
  return Boolean(data);
}

function mapNotification(
  row: Record<string, unknown>,
  read: boolean,
): AppNotification {
  return {
    id: String(row.id),
    type: row.type as NotificationType,
    orderId: String(row.order_id ?? ""),
    orderCode: String(row.order_code),
    title: String(row.title),
    changeSummary: (row.change_summary as string | null) ?? null,
    actorName: String(row.actor_name),
    createdAt: String(row.created_at),
    read,
  };
}

export async function createNotification(input: {
  storeId: string;
  type: NotificationType;
  orderId: string;
  orderCode: string;
  title: string;
  changeSummary: string | null;
  actorName: string;
}) {
  const supabase = getSupabase();
  if (!supabase) {
    return memoryStore.createNotification(input);
  }

  const { error } = await supabase.from("notifications").insert({
    store_id: input.storeId,
    type: input.type,
    order_id: input.orderId,
    order_code: input.orderCode,
    title: input.title,
    change_summary: input.changeSummary,
    actor_name: input.actorName,
  });
  if (error) {
    console.error("Falha ao gravar notificação", error.message);
  }
}

export async function listNotifications(
  readerKey: string,
  options: { limit?: number; offset?: number } = {},
) {
  const limit = Math.min(50, Math.max(1, Math.round(Number(options.limit) || 20)));
  const offset = Math.max(0, Math.round(Number(options.offset) || 0));
  const supabase = getSupabase();
  if (!supabase) return memoryStore.listNotifications(readerKey, { limit, offset });

  const { data, error, count } = await supabase
    .from("notifications")
    .select("*", { count: "exact" })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);
  if (error || !data) {
    return memoryStore.listNotifications(readerKey, { limit, offset });
  }

  const ids = data.map((row) => String(row.id));
  const readIds = new Set<string>();
  if (ids.length) {
    const { data: reads } = await supabase
      .from("notification_reads")
      .select("notification_id")
      .eq("reader_key", readerKey)
      .in("notification_id", ids);
    for (const row of reads ?? []) {
      readIds.add(String(row.notification_id));
    }
  }

  const items = data.map((row) =>
    mapNotification(
      row as Record<string, unknown>,
      readIds.has(String(row.id)),
    ),
  );

  const total = count ?? offset + items.length;
  const hasMore = offset + items.length < total;
  const unread = await countUnreadNotifications(readerKey);

  return {
    items,
    hasMore,
    nextOffset: hasMore ? offset + items.length : null,
    total,
    unread,
  };
}

async function countUnreadNotifications(readerKey: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.countUnreadNotifications(readerKey);

  const { data: rows, error } = await supabase.from("notifications").select("id");
  if (error || !rows?.length) return 0;

  const ids = rows.map((row) => String(row.id));
  const { data: reads } = await supabase
    .from("notification_reads")
    .select("notification_id")
    .eq("reader_key", readerKey)
    .in("notification_id", ids);
  const readCount = new Set(
    (reads ?? []).map((row) => String(row.notification_id)),
  ).size;
  return Math.max(0, ids.length - readCount);
}

export async function markNotificationRead(id: string, readerKey: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.markNotificationRead(id, readerKey);

  const { error } = await supabase.from("notification_reads").upsert({
    notification_id: id,
    reader_key: readerKey,
  });
  if (error) {
    console.error("Falha ao marcar notificação como lida", error.message);
    return false;
  }
  return true;
}

export async function markAllNotificationsRead(readerKey: string) {
  const supabase = getSupabase();
  if (!supabase) return memoryStore.markAllNotificationsRead(readerKey);

  const { data: rows, error: listError } = await supabase
    .from("notifications")
    .select("id");
  if (listError || !rows?.length) return 0;

  const ids = rows.map((row) => String(row.id));
  const { data: reads } = await supabase
    .from("notification_reads")
    .select("notification_id")
    .eq("reader_key", readerKey)
    .in("notification_id", ids);
  const readIds = new Set(
    (reads ?? []).map((row) => String(row.notification_id)),
  );
  const unread = ids.filter((id) => !readIds.has(id));
  if (!unread.length) return 0;

  const { error } = await supabase.from("notification_reads").upsert(
    unread.map((id) => ({
      notification_id: id,
      reader_key: readerKey,
    })),
  );
  if (error) {
    console.error("Falha ao marcar notificações como lidas", error.message);
    return 0;
  }
  return unread.length;
}

export function usingSupabase() {
  return flags.supabaseReady;
}
