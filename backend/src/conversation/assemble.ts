import { formatReais } from "../lib/money.js";
import type {
  CartItem,
  CartSelection,
  Product,
  ProductOptionGroup,
} from "../types.js";

function normalizeName(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();
}

export function isSizeGroup(group: ProductOptionGroup | undefined) {
  return Boolean(group?.exclusiveSet?.trim());
}

export function activeGroups(product: Product): ProductOptionGroup[] {
  return (product.optionGroups ?? [])
    .filter(
      (group) =>
        isSizeGroup(group) || group.options.some((option) => option.active),
    )
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((group) => ({
      ...group,
      options: group.options
        .filter((option) => option.active)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    }));
}

export function isCustomizable(product: Product) {
  return Boolean(product.customizable && activeGroups(product).length);
}

/** Tamanhos de pizza pedem sabores do cardápio (outras pizzas). */
export function usesCatalogFlavors(group: ProductOptionGroup | undefined) {
  return Boolean(group && isSizeGroup(group) && group.maxSelect >= 1);
}

function optionNames(group: ProductOptionGroup) {
  return new Set(group.options.map((option) => normalizeName(option.name)));
}

function jaccard(left: Set<string>, right: Set<string>) {
  if (!left.size || !right.size) return 0;
  let inter = 0;
  for (const name of left) if (right.has(name)) inter += 1;
  return inter / new Set([...left, ...right]).size;
}

export function exclusiveClusters(groups: ProductOptionGroup[]) {
  const used = new Set<string>();
  const clusters: ProductOptionGroup[][] = [];
  const bySet = new Map<string, ProductOptionGroup[]>();

  for (const group of groups) {
    const key = group.exclusiveSet?.trim();
    if (!key) continue;
    const list = bySet.get(key) ?? [];
    list.push(group);
    bySet.set(key, list);
  }

  for (const group of groups) {
    if (used.has(group.id)) continue;
    const key = group.exclusiveSet?.trim();
    if (key) {
      const cluster = bySet.get(key) ?? [group];
      cluster.forEach((item) => used.add(item.id));
      clusters.push(cluster);
      continue;
    }
    const names = optionNames(group);
    const cluster = [group];
    used.add(group.id);
    for (const other of groups) {
      if (used.has(other.id) || other.exclusiveSet?.trim()) continue;
      if (jaccard(names, optionNames(other)) >= 0.5) {
        cluster.push(other);
        used.add(other.id);
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

export type AssemblyNext =
  | { type: "variant"; groups: ProductOptionGroup[] }
  | { type: "options"; group: ProductOptionGroup }
  | { type: "done" };

function sizeFlavorsPending(
  group: ProductOptionGroup,
  draft: CartSelection | undefined,
): boolean {
  if (!usesCatalogFlavors(group)) return false;
  if (draft?.skipped) return false;
  const count = draft?.options.length ?? 0;
  if (count >= group.maxSelect) return false;
  // Ainda não escolheu sabor e não pulou → pedir lista de pizzas.
  if (!draft || count === 0) return true;
  // Já tem sabor(es) mas pode marcar mais — a UI trata com Mais um / Pronto.
  return false;
}

export function nextAssembly(
  product: Product,
  drafts: CartSelection[],
): AssemblyNext {
  const groups = activeGroups(product);
  const clusters = exclusiveClusters(groups);

  for (const cluster of clusters) {
    if (cluster.length > 1) {
      const chosen = cluster.find((group) =>
        drafts.some((draft) => draft.groupId === group.id),
      );
      if (!chosen) return { type: "variant", groups: cluster };
      const group = chosen;
      const draft = drafts.find((item) => item.groupId === group.id);
      if (sizeFlavorsPending(group, draft)) {
        return { type: "options", group };
      }
      if (draft?.skipped && !group.required) continue;
      const count = draft?.options.length ?? 0;
      const need = Math.max(group.required ? 1 : 0, group.minSelect);
      if (usesCatalogFlavors(group)) continue;
      if (count < need) {
        if (!group.options.length) continue;
        return { type: "options", group };
      }
      if (count === 0 && group.options.length > 1 && !draft?.skipped) {
        return { type: "options", group };
      }
      continue;
    }

    const group = cluster[0];
    const draft = drafts.find((item) => item.groupId === group.id);
    if (cluster.length === 1 && isSizeGroup(group) && !draft) {
      return { type: "variant", groups: [group] };
    }
    if (sizeFlavorsPending(group, draft)) {
      return { type: "options", group };
    }
    const count = draft?.options.length ?? 0;
    if (usesCatalogFlavors(group)) continue;
    if (draft?.skipped && !group.required) continue;
    if (draft && count === 0 && !group.required) continue;
    if (count >= Math.max(group.required ? 1 : 0, group.minSelect) && count > 0) {
      continue;
    }
    if (group.required && count < Math.max(1, group.minSelect)) {
      return { type: "options", group };
    }
    if (!group.required && !draft) return { type: "options", group };
  }

  return { type: "done" };
}

function cheapestSum(group: ProductOptionGroup, count: number) {
  const take = Math.max(1, count);
  return group.options
    .map((option) => option.extraPrice)
    .sort((a, b) => a - b)
    .slice(0, take)
    .reduce((sum, value) => sum + value, 0);
}

export const ADDON_GROUP_ID = "__addon__";
export const CRUST_GROUP_ID = "__crust__";
export const NO_CRUST_OPTION_ID = "__no_crust__";
export const NO_CRUST_LABEL = "Sem borda";

/** Marca explícita de “sem borda” (aparece no pedido, cupom e impressão). */
export function noCrustSelection(): CartSelection {
  return {
    groupId: CRUST_GROUP_ID,
    groupName: "Borda",
    priceMode: "addon",
    options: [{ id: NO_CRUST_OPTION_ID, name: NO_CRUST_LABEL, extraPrice: 0 }],
    skipped: true,
  };
}

function isCatalogExtraGroup(groupId: string) {
  return groupId === ADDON_GROUP_ID || groupId === CRUST_GROUP_ID;
}

function isFlavorOrSizeGroup(group: ProductOptionGroup | undefined) {
  if (!group) return false;
  return group.maxSelect > 1 || isSizeGroup(group);
}

export function sizePrice(product: Product, group: ProductOptionGroup) {
  return group.price > 0 ? group.price : product.price;
}

function resolveSizeSelection(
  product: Product,
  selections: CartSelection[],
): {
  group?: ProductOptionGroup;
  selection?: CartSelection;
  baseReais: number;
} {
  const groups = activeGroups(product);

  for (const selection of selections) {
    if (isCatalogExtraGroup(selection.groupId)) continue;
    const group = groups.find((item) => item.id === selection.groupId);
    if (isSizeGroup(group)) {
      const fromGroup = sizePrice(product, group!);
      const fromDraft =
        typeof selection.basePrice === "number" && selection.basePrice > 0
          ? selection.basePrice
          : 0;
      return {
        group,
        selection,
        baseReais: fromGroup > 0 ? fromGroup : fromDraft > 0 ? fromDraft : product.price,
      };
    }
  }

  // Fallback: id do grupo mudou (re-save) — casa pelo nome do tamanho.
  for (const selection of selections) {
    if (isCatalogExtraGroup(selection.groupId)) continue;
    const draftBase =
      typeof selection.basePrice === "number" && selection.basePrice > 0
        ? selection.basePrice
        : 0;
    if (selection.priceMode !== "replace" && draftBase <= 0) continue;
    const group = groups.find(
      (item) =>
        isSizeGroup(item) &&
        normalizeName(item.name) === normalizeName(selection.groupName),
    );
    if (!group) continue;
    const fromGroup = sizePrice(product, group);
    return {
      group,
      selection,
      baseReais: fromGroup > 0 ? fromGroup : draftBase > 0 ? draftBase : product.price,
    };
  }

  const withBase = selections.find(
    (selection) =>
      !isCatalogExtraGroup(selection.groupId) &&
      typeof selection.basePrice === "number" &&
      selection.basePrice > 0,
  );
  if (withBase) {
    return { selection: withBase, baseReais: withBase.basePrice! };
  }

  return { baseReais: product.price };
}

export function variantStartingPrice(product: Product, group: ProductOptionGroup) {
  if (isSizeGroup(group)) return sizePrice(product, group);
  if (product.price > 0) return product.price;
  return Math.max(0, cheapestSum(group, Math.max(1, group.minSelect)));
}

export function variantPriceLabel(product: Product, group: ProductOptionGroup) {
  const price = variantStartingPrice(product, group);
  const formatted = formatReais(price);
  if (isSizeGroup(group) || product.price > 0) return formatted;
  const extras = group.options.map((option) => option.extraPrice);
  const varied = extras.length > 1 && extras.some((value) => value !== extras[0]);
  return varied ? `a partir de ${formatted}` : formatted;
}

export function soleGroupPick(group: ProductOptionGroup) {
  if (group.options.length !== 1) return [];
  const option = group.options[0];
  return [{ id: option.id, name: option.name, extraPrice: option.extraPrice }];
}

export function unitPriceCents(product: Product, selections: CartSelection[]) {
  const groups = activeGroups(product);
  const size = resolveSizeSelection(product, selections);
  // Com tamanho escolhido, o preço-base já veio do tamanho — replace não pode zerar.
  const sizeLocked = Boolean(size.selection || size.group);

  let cents = Math.round(size.baseReais * 100);

  for (const selection of selections) {
    if (size.selection && selection.groupId === size.selection.groupId) continue;
    if (
      size.group &&
      normalizeName(selection.groupName) === normalizeName(size.group.name) &&
      selection.priceMode === "replace"
    ) {
      continue;
    }

    const group = groups.find((item) => item.id === selection.groupId);
    if (isFlavorOrSizeGroup(group) || isSizeGroup(group)) continue;
    if (!group && !isCatalogExtraGroup(selection.groupId)) continue;

    const extra = selection.options.reduce((total, option) => {
      const optionCents = Math.round(option.extraPrice * 100);
      return isCatalogExtraGroup(selection.groupId)
        ? total + optionCents
        : Math.max(total, optionCents);
    }, 0);

    // replace só substitui o preço-base do produto quando NÃO há tamanho.
    if (selection.priceMode === "replace" && !sizeLocked) {
      cents = extra;
    } else {
      cents += extra;
    }
  }
  return Math.max(0, cents);
}

/** Remove prefixo "Pizza" / "Pizza Salgada" do sabor para o rótulo curto. */
export function cleanFlavorName(name: string) {
  const cleaned = name
    .replace(/^pizza\s+salgada\s+/i, "")
    .replace(/^pizza\s+doce\s+/i, "")
    .replace(/^pizza\s+/i, "")
    // Remove prefixo de código do cardápio se já veio colado no nome.
    .replace(/^\d{1,3}\s*[-–./]\s*/, "")
    .trim();
  return cleaned || name.trim();
}

/**
 * Rótulo interno/admin com nº do cardápio. Não usar em mensagens ao cliente.
 * Ex.: "27 - ROMEU E JULIETA"
 */
export function menuFlavorLabel(product: Pick<Product, "name" | "menuCode">) {
  const name = cleanFlavorName(product.name);
  const code = product.menuCode;
  if (code == null || !Number.isFinite(code) || code <= 0) return name;
  return `${String(Math.round(code)).padStart(2, "0")} - ${name}`;
}

/** "Pizza Cangaceiro" → "Pizza"; demais produtos mantêm o nome. */
export function productBaseLabel(productName: string) {
  if (/^pizza(?:\s+(?:salgada|doce))?(\s|$)/i.test(productName.trim())) {
    return "Pizza";
  }
  return productName.trim();
}

/**
 * Sabores do cardápio excluem a pizza escolhida no menu — ela é o 1º sabor.
 * Ex.: produto Cangaceiro + opções [Atum, Calabresa] → [Cangaceiro, Atum, Calabresa]
 */
export function resolveFlavorShareNames(productName: string, selectedNames: string[]) {
  const selected = selectedNames.map(cleanFlavorName).filter(Boolean);
  const original = cleanFlavorName(productName);
  if (!original) return selected;

  const selectedNorm = new Set(selected.map(normalizeName));
  if (!selectedNorm.has(normalizeName(original))) {
    return [original, ...selected];
  }
  return selected;
}

/** 1 sabor: "Cangaceiro"; 2+: "1/2 Cangaceiro + 1/2 Calabresa" (ASCII p/ cupom térmico). */
export function formatFlavorShares(names: string[]) {
  const cleaned = names.map(cleanFlavorName).filter(Boolean);
  if (!cleaned.length) return "";
  if (cleaned.length === 1) return cleaned[0];
  const slices = cleaned.length;
  return cleaned.map((name) => `1/${slices} ${name}`).join(" + ");
}

export function flavorShareLine(productName: string, names: string[]) {
  return formatFlavorShares(resolveFlavorShareNames(productName, names));
}

function isShareGroup(group: ProductOptionGroup | undefined) {
  if (!group) return false;
  return group.maxSelect > 1 || Boolean(group.exclusiveSet?.trim());
}

export type AssembledParts = {
  /** Ex.: "Pizza F - Família" */
  title: string;
  /** Ex.: "1/2 Cangaceiro + 1/2 Calabresa" */
  flavors: string;
  extras: string[];
  flavorCount: number;
  isPizza: boolean;
};

const SIZE_TAIL = /\s+((?:P|M|G|F)\s*-\s*\d+\s*Fatias)\s*$/i;

/**
 * Comanda/carrinho: pizza com 2+ sabores não repete o 1º sabor no título.
 * "Quatro Queijos F - 12 Fatias — 1/2 Quatro Queijos + 1/2 Calabresa"
 * → "Pizza F - 12 Fatias — 1/2 Quatro Queijos + 1/2 Calabresa"
 * Pizza inteira permanece "Quatro Queijos F - 12 Fatias".
 */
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

  // Sabor único repetido: "Cangaceira P - 4 Fatias — Cangaceira" → só o título.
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

export function assembledParts(
  product: Product,
  selections: CartSelection[],
): AssembledParts {
  const groups = activeGroups(product);
  const size = resolveSizeSelection(product, selections);
  const flavorNames: string[] = [];
  const otherParts: string[] = [];
  let sizeName = size.selection?.groupName || size.group?.name || "";
  let usedCatalogFlavors = false;

  for (const selection of selections) {
    if (isCatalogExtraGroup(selection.groupId)) continue;
    const group = groups.find((item) => item.id === selection.groupId);
    const isSize =
      isSizeGroup(group) ||
      (size.selection != null && selection.groupId === size.selection.groupId) ||
      (typeof selection.basePrice === "number" &&
        selection.basePrice > 0 &&
        selection.priceMode === "replace");

    if (!selection.options.length) {
      if (isSize && !sizeName) sizeName = selection.groupName;
      if (isSize && usesCatalogFlavors(group)) usedCatalogFlavors = true;
      continue;
    }

    const names = selection.options.map((option) => option.name);
    if (isShareGroup(group) || isSize) {
      flavorNames.push(...names);
      if (isSize || group?.exclusiveSet?.trim()) sizeName = selection.groupName;
      if (usesCatalogFlavors(group) || (isSize && usesCatalogFlavors(size.group))) {
        usedCatalogFlavors = true;
      }
      continue;
    }
    otherParts.push(names.join(" + "));
  }

  // Tamanho de pizza do cardápio: mesmo sem opção extra ("Só este sabor"),
  // o sabor original conta.
  if (
    !usedCatalogFlavors &&
    size.group &&
    usesCatalogFlavors(size.group) &&
    (size.selection || sizeName)
  ) {
    usedCatalogFlavors = true;
  }

  const shareNames = (
    usedCatalogFlavors
      ? resolveFlavorShareNames(cleanFlavorName(product.name), flavorNames.map(cleanFlavorName))
      : flavorNames.map(cleanFlavorName)
  ).filter(Boolean);
  const flavors = formatFlavorShares(shareNames);
  const isPizza = Boolean(product.pizzaKind) || Boolean(size.group && isSizeGroup(size.group));

  let title: string;
  if (isPizza && shareNames.length >= 2) {
    title = ["Pizza", sizeName].filter(Boolean).join(" ").trim() || "Pizza";
  } else if (isPizza && shareNames.length === 1) {
    title = [shareNames[0], sizeName].filter(Boolean).join(" ").trim() || product.name.trim();
  } else {
    const kind = productBaseLabel(product.name);
    title = [kind, sizeName].filter(Boolean).join(" ").trim() || product.name.trim();
  }

  return { title, flavors, extras: otherParts, flavorCount: shareNames.length, isPizza };
}

export function assembledName(product: Product, selections: CartSelection[]) {
  const { title, flavors, extras, flavorCount, isPizza } = assembledParts(product, selections);
  // Pizza inteira: o sabor já está no título — não repetir depois do travessão.
  const flavorDetail = isPizza && flavorCount <= 1 ? "" : flavors;
  const detail = [flavorDetail, ...extras].filter(Boolean).join(" · ");
  if (detail) return `${title} — ${detail}`;
  return title;
}

export function addonOptionLabel(option: { name: string; extraPrice: number }) {
  const price = formatReais(option.extraPrice).replace(/\s/g, "");
  return `${option.name}(${price})`;
}

export function addonLabel(selections?: CartSelection[]) {
  const names = (selections ?? [])
    .filter((item) => item.groupId === ADDON_GROUP_ID)
    .flatMap((item) => item.options.map(addonOptionLabel));
  if (!names.length) return null;
  return `Adicionais: ${names.join(", ")}`;
}

/** Soma só o preço dos adicionais (em centavos), sem borda/tamanho. */
export function addonExtraCents(selections?: CartSelection[]) {
  return (selections ?? [])
    .filter((item) => item.groupId === ADDON_GROUP_ID)
    .reduce(
      (sum, item) =>
        sum +
        item.options.reduce(
          (line, option) => line + Math.round(Number(option.extraPrice || 0) * 100),
          0,
        ),
      0,
    );
}

/** Preço unitário da pizza/produto sem adicionais (para exibir na linha do item). */
export function baseUnitPriceCents(
  unitPriceCents: number,
  selections?: CartSelection[],
) {
  return Math.max(0, Math.round(Number(unitPriceCents) || 0) - addonExtraCents(selections));
}

export function crustLabel(selections?: CartSelection[]) {
  const crust = (selections ?? []).find((item) => item.groupId === CRUST_GROUP_ID);
  if (!crust) return null;
  const names = crust.options.map((option) => option.name).filter(Boolean);
  if (
    crust.skipped ||
    !names.length ||
    (names.length === 1 && /^sem(\s+borda)?$/i.test(names[0]!))
  ) {
    return NO_CRUST_LABEL;
  }
  return `Borda: ${names.join(", ")}`;
}

export function selectionKey(
  item: Pick<CartItem, "productId" | "extras" | "notes">,
) {
  const extras = (item.extras ?? []).map((selection) => ({
    groupId: selection.groupId,
    optionIds: selection.options.map((option) => option.id).sort(),
  }));
  return `${item.productId}:${JSON.stringify(extras)}:${item.notes ?? ""}`;
}

export function variantPrompt(product: Product) {
  return `*${product.name}*\n📏 Escolha o tamanho.`;
}

export function groupPrompt(
  product: Product,
  group: ProductOptionGroup,
  picked: string[],
  pickedNames: string[] = [],
) {
  const chosen =
    pickedNames.length > 0
      ? pickedNames
      : group.options
          .filter((option) => picked.includes(option.id))
          .map((option) => option.name);
  const shares = flavorShareLine(product.name, chosen);
  const catalogFlavors = usesCatalogFlavors(group);
  const heading = catalogFlavors
    ? `*${productBaseLabel(product.name)} ${group.name}*`
    : `*${product.name}*`;

  // Pizza base (1º) + sabores extras do tamanho (maxSelect).
  const totalFlavors = Math.max(1, group.maxSelect) + 1;
  // Próximo a escolher: base já conta como 1º.
  const nextFlavor = chosen.length + 2;

  const lines = [
    heading,
    catalogFlavors
      ? `📏 Tamanho *${group.name}*`
      : `✨ Escolha: *${group.name}*`,
    catalogFlavors
      ? nextFlavor <= totalFlavors
        ? `🍕 Escolha o *${nextFlavor}º* sabor de *${totalFlavors}*:`
        : `🍕 Combine até *${totalFlavors}* sabores.`
      : group.maxSelect > 1
        ? `Pode marcar até ${group.maxSelect}${group.minSelect > 1 ? ` (mínimo ${group.minSelect})` : ""}.`
        : group.required
          ? "Escolha 1 opção."
          : "Opcional — pode pular.",
    chosen.length ? `✅ Já escolheu: ${shares || formatFlavorShares(chosen)}.` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

export function optionDescription(extraPrice: number) {
  if (extraPrice <= 0) return "Incluído";
  return `+ ${formatReais(extraPrice)}`;
}
