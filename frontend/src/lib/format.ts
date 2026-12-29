import dayjs from "dayjs";
import type { Order, OrderStatus } from "../types";

export function formatBRL(cents: number) {
  return formatReais(cents / 100);
}

const SIZE_TAIL = /\s+((?:P|M|G|F)\s*-\s*\d+\s*Fatias)\s*$/i;

/** Comanda: pizza com 2+ sabores usa "Pizza {tamanho}" e lista as frações uma vez só. */
export function formatKitchenItemName(name: string) {
  const raw = String(name ?? "").trim();
  const sep = " — ";
  const at = raw.indexOf(sep);
  if (at < 0) return raw;
  const title = raw.slice(0, at).trim();
  const detail = raw.slice(at + sep.length).trim();
  if (!title || !detail) return raw;

  const flavorPart = detail.split(" · ")[0]?.trim() ?? "";
  const multi = /(?:^|\s)1\/[2-9]\s/.test(flavorPart) && flavorPart.includes("+");
  if (multi) {
    const size = title.match(SIZE_TAIL)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    const pizzaTitle = size ? `Pizza ${size}` : /^pizza\b/i.test(title) ? title : "Pizza";
    return `${pizzaTitle} — ${detail}`;
  }

  if (
    flavorPart &&
    !flavorPart.includes("+") &&
    title.toLowerCase().startsWith(flavorPart.toLowerCase()) &&
    detail === flavorPart
  ) {
    return title;
  }
  return raw;
}

const ADDON_GROUP_ID = "__addon__";
const CRUST_GROUP_ID = "__crust__";

export function addonLabel(
  extras?: { groupId: string; options?: { name: string }[] }[] | null,
) {
  const names = (extras ?? [])
    .filter((item) => item.groupId === ADDON_GROUP_ID)
    .flatMap((item) => (item.options ?? []).map((option) => option.name).filter(Boolean));
  if (!names.length) return null;
  return `Adicionais: ${names.join(", ")}`;
}

/** Preço unitário sem adicionais (extras entram no subtotal/total). */
export function baseUnitPriceCents(
  unitPriceCents: number,
  extras?:
    | {
        groupId: string;
        options?: { name?: string; extraPrice?: number }[] | null;
      }[]
    | null,
) {
  const addonCents = (extras ?? [])
    .filter((item) => item.groupId === ADDON_GROUP_ID)
    .reduce(
      (sum, item) =>
        sum +
        (item.options ?? []).reduce(
          (line, option) => line + Math.round(Number(option.extraPrice || 0) * 100),
          0,
        ),
      0,
    );
  return Math.max(0, Math.round(Number(unitPriceCents) || 0) - addonCents);
}

export function crustLabel(
  extras?:
    | {
        groupId: string;
        skipped?: boolean;
        options?: { name: string }[] | null;
      }[]
    | null,
) {
  const crust = (extras ?? []).find((item) => item.groupId === CRUST_GROUP_ID);
  if (!crust) return null;
  const names = (crust.options ?? []).map((option) => option.name).filter(Boolean);
  if (
    crust.skipped ||
    !names.length ||
    (names.length === 1 && /^sem(\s+borda)?$/i.test(names[0]!))
  ) {
    return "Sem borda";
  }
  return `Borda: ${names.join(", ")}`;
}

export function formatReais(value: number) {
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

export function catalogPriceLabel(product: {
  price: number;
  customizable: boolean;
  optionGroups?: {
    exclusiveSet?: string | null;
    price?: number;
    options: { extraPrice: number }[];
  }[];
}) {
  if (!product.customizable) return formatReais(product.price);
  const sizePrices = (product.optionGroups ?? [])
    .filter((group) => group.exclusiveSet)
    .map((group) => Number(group.price ?? 0))
    .filter((value) => value > 0);
  if (sizePrices.length) {
    const from = Math.min(...sizePrices);
    const varied = sizePrices.some((value) => value !== from);
    return varied ? `a partir de ${formatReais(from)}` : formatReais(from);
  }
  if (product.price > 0) return formatReais(product.price);
  const extras = (product.optionGroups ?? []).flatMap((group) =>
    group.options.map((option) => option.extraPrice),
  );
  const candidates = [product.price, ...extras].filter((value) => value > 0);
  const from = candidates.length ? Math.min(...candidates) : 0;
  return `a partir de ${formatReais(from)}`;
}

export function formatPrepDuration(minutes: number) {
  const value = Math.max(1, Math.round(minutes));
  if (value < 60) return `${value} min`;
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  if (!rest) return hours === 1 ? "1 hora" : `${hours} horas`;
  return `${hours} h ${rest} min`;
}

export function formatDate(value: string) {
  return dayjs(value).format("DD/MM HH:mm");
}

export function formatReceiptDate(value: string) {
  return dayjs(value).format("DD/MM/YYYY HH:mm");
}

export function cnpjDigits(value: string) {
  return value.replace(/\D/g, "").slice(0, 14);
}

export function formatCnpj(value: string) {
  const digits = cnpjDigits(value);
  if (!digits) return "";
  if (digits.length <= 2) return digits;
  if (digits.length <= 5) return `${digits.slice(0, 2)}.${digits.slice(2)}`;
  if (digits.length <= 8) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5)}`;
  }
  if (digits.length <= 12) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8)}`;
  }
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
}

export const STATUS_LABEL: Record<OrderStatus, string> = {
  received: "Recebido",
  accepted: "Aceito",
  ready: "Pronto p/ retirada",
  out_for_delivery: "Saiu p/ entrega",
  delivered: "Entregue",
  cancelled: "Cancelado",
};

/** Rótulo do botão/ação que avança para o status. */
export function statusActionLabel(status: OrderStatus) {
  if (status === "accepted") return "Aceitar";
  if (status === "ready") return "Pronto p/ retirada";
  if (status === "out_for_delivery") return "Saiu p/ entrega";
  return STATUS_LABEL[status];
}

const CONVERSATION_STATE_LABEL: Record<string, string> = {
  welcome: "Início",
  awaiting_product: "Escolhendo item",
  awaiting_addon: "Adicionais",
  awaiting_crust: "Borda",
  awaiting_option: "Montando item",
  awaiting_batch_size: "Tamanho (lote)",
  awaiting_batch_count: "Qtd. (lote)",
  awaiting_quantity: "Quantidade",
  awaiting_item_note: "Obs. do item",
  awaiting_drinks_upsell: "Bebidas?",
  cart: "Carrinho",
  awaiting_order_note: "Obs. da entrega",
  awaiting_fulfillment: "Entrega ou retirada",
  awaiting_neighborhood: "Endereço",
  awaiting_address: "Endereço",
  awaiting_saved_address: "Confirmando endereço",
  awaiting_payment: "Pagamento",
  awaiting_change: "Troco",
  awaiting_contact_name: "Nome p/ contato",
  awaiting_order_code: "Consultando pedido",
  awaiting_new_order: "Novo pedido?",
  awaiting_ai_order: "Digitando pedido",
  awaiting_fee_confirm: "Confirmando taxa",
  awaiting_ai_drink: "Escolhendo bebida",
  awaiting_ai_change: "Alterando pedido",
  awaiting_ai_crust: "Escolhendo borda",
  awaiting_ai_addon: "Escolhendo adicionais",
  awaiting_ai_note: "Observação do item",
};

export function conversationStateLabel(state: string) {
  return CONVERSATION_STATE_LABEL[state] ?? state;
}

export function formatPhoneDisplay(raw?: string | null) {
  const digits = (raw ?? "").replace(/\D/g, "");
  if (!digits) return "";
  const local = digits.startsWith("55") && digits.length >= 12 ? digits.slice(2) : digits;
  const ddd = local.slice(0, 2);
  const subscriber = local.slice(2);
  // Celular com 9º dígito: (77) 99817-0218
  if (local.length === 11 && subscriber.startsWith("9")) {
    return `(${ddd}) ${subscriber.slice(0, 5)}-${subscriber.slice(5)}`;
  }
  // Formato antigo sem o 9: (77) 9 9817-0218
  if (local.length === 10) {
    return `(${ddd}) 9 ${subscriber.slice(0, 4)}-${subscriber.slice(4)}`;
  }
  return raw?.trim() || digits;
}

export const STATUS_COLOR: Record<OrderStatus, string> = {
  received: "orange",
  accepted: "blue",
  ready: "green",
  out_for_delivery: "cyan",
  delivered: "success",
  cancelled: "red",
};

export function nextStatus(
  status: OrderStatus,
  fulfillment: "delivery" | "pickup",
): OrderStatus | undefined {
  if (status === "received") return "accepted";
  if (status === "accepted") {
    // Entrega: aceito → saiu p/ entrega (sem "pronto").
    // Retirada: aceito → pronto p/ retirada.
    return fulfillment === "delivery" ? "out_for_delivery" : "ready";
  }
  if (status === "ready") {
    // Legacy: entrega que ainda esteja em "ready" avança para saiu p/ entrega.
    return fulfillment === "pickup" ? "delivered" : "out_for_delivery";
  }
  if (status === "out_for_delivery") return "delivered";
  return undefined;
}

export const PAYMENT_LABEL: Record<NonNullable<Order["paymentMethod"]>, string> = {
  pix: "Pix",
  cash: "Dinheiro",
  card: "Cartão",
  credit: "Crédito",
  debit: "Débito",
  mixed: "Misto",
  other: "Outro",
};

export const PAYMENT_KIND_LABEL: Record<
  import("../types").PaymentMethodKind,
  string
> = {
  pix: "Pix",
  cash: "Dinheiro (pede troco)",
  credit: "Cartão crédito",
  debit: "Cartão débito",
  mixed: "Misto (sem troco)",
  other: "Outro",
};

export function orderPaymentLabel(order: Order) {
  const custom = order.paymentMethodLabel?.trim();
  if (custom) return custom;
  if (!order.paymentMethod) return null;
  return PAYMENT_LABEL[order.paymentMethod] ?? order.paymentMethod;
}

export function cashChangeLabel(changeForCents: number, totalCents: number) {
  if (!changeForCents) return "Sem troco";
  const dueCents = Math.max(0, changeForCents - totalCents);
  return `Troco p/ ${formatBRL(changeForCents)} = ${formatBRL(dueCents)}`;
}

export const PAYMENT_COLOR: Record<NonNullable<Order["paymentMethod"]>, string> = {
  pix: "cyan",
  cash: "green",
  card: "purple",
  credit: "purple",
  debit: "blue",
  mixed: "magenta",
  other: "default",
};
