"use server";

import { revalidatePath } from "next/cache";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { normalizeMasterText } from "@/lib/master-normalization";
import { isAmbiguousColombianThousandsInput, parseColombianDecimal, parseColombianInteger } from "@/lib/number-format";
import { getAdjustedSourceStock } from "@/lib/inventory-stock";
import { defaultPrintTemplate, normalizePrintTemplate, type PrintTemplate, type PrintTemplateKind } from "@/lib/print-templates";
import { formatStockQuantity, type StockUnit } from "@/lib/units";

const validRoles = new Set(["vendedor", "mesero", "cocina", "mensajero", "gerente", "admin_sistema"]);
const productImageBucket = "product-images";
const profileImageBucket = "profile-images";
const purchaseInvoiceBucket = "purchase-invoices";
const productImageMaxSize = 400 * 1024;
const purchaseInvoiceMaxSize = 4 * 1024 * 1024;
const productImageTypes = new Map([
  ["image/webp", "webp"]
]);
const posPizzaImageTypes = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"]
]);
const posPizzaImageMaxSize = 1024 * 1024;
const purchaseInvoiceTypes = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"]
]);

export type FormActionState = {
  status: "idle" | "success" | "error";
  message: string;
};

function menuFamilySlug(value: string) {
  return normalizeMasterText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function nextMenuFamilyItemSku(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  familyId: string
) {
  const { data: family, error: familyError } = await supabase
    .from("menu_families")
    .select("slug")
    .eq("id", familyId)
    .maybeSingle();
  if (familyError || !family) throw new Error(familyError?.message ?? "No se encontró la familia.");

  const prefix = (menuFamilySlug(family.slug).replace(/-/g, "").slice(0, 3) || "REC").toUpperCase();
  const { data: existing, error: existingError } = await supabase
    .from("menu_family_items")
    .select("sku")
    .ilike("sku", `${prefix}-%`);
  if (existingError) throw new Error(existingError.message);
  const next = (existing ?? []).reduce((highest, item) => {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(item.sku ?? "");
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0) + 1;
  return `${prefix}-${String(next).padStart(3, "0")}`;
}

export async function saveMenuFamily(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";
  const description = getOptionalString(formData, "description");
  const slug = menuFamilySlug(name);

  if (!name || !slug) return { status: "error", message: "Ingresa un nombre válido para la familia." };

  const { error } = await supabase.rpc("create_menu_family", {
    p_name: name,
    p_slug: slug,
    p_description: description
  });
  if (error) {
    if (/create_menu_family|menu_families|schema cache|does not exist/i.test(error.message)) {
      return { status: "error", message: "La arquitectura de familias aún no está instalada. Aplica primero la migración 0157." };
    }
    return { status: "error", message: /duplicate|unique/i.test(error.message) ? "Ya existe una familia con ese nombre." : error.message };
  }

  revalidatePath("/panel/menu/familias");
  return { status: "success", message: "Familia creada. Ahora puedes configurar recetas, presentaciones, precios, combos, adiciones y empaques." };
}

export async function updateMenuFamily(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const familyId = getString(formData, "family_id");
  const description = getOptionalString(formData, "description");
  const isActive = formData.get("is_active") === "on";
  if (!familyId) return { status: "error", message: "La familia no es válida." };

  const { error } = await supabase
    .from("menu_families")
    .update({ description, is_active: isActive })
    .eq("id", familyId);
  if (error) return { status: "error", message: universalMenuSchemaMessage(error.message) };

  revalidatePath("/panel/menu/familias");
  revalidatePath(`/panel/menu/familias/${familyId}`);
  return { status: "success", message: isActive ? "Familia activada." : "Familia desactivada." };
}

const universalMenuEntities = new Set([
  "presentation",
  "item",
  "recipe_component",
  "recipe_substitution",
  "price",
  "addition",
  "addition_item",
  "combo",
  "combo_variant",
  "combo_component",
  "combo_component_option",
  "packaging_rule"
]);

function universalMenuSchemaMessage(message: string) {
  return /menu_family_|menu_families|schema cache|does not exist/i.test(message)
    ? "La arquitectura universal aún no está instalada. Aplica primero la migración 0157."
    : message;
}

function universalMenuSource(formData: FormData, prefix = "") {
  const sourceKind = getString(formData, `${prefix}source_kind`);
  const sourceId = getString(formData, `${prefix}source_id`);
  if (!(["inventory_item", "preparation"] as string[]).includes(sourceKind) || !sourceId) return null;
  return {
    source_kind: sourceKind,
    inventory_item_id: sourceKind === "inventory_item" ? sourceId : null,
    source_preparation_id: sourceKind === "preparation" ? sourceId : null
  };
}

export async function saveUniversalMenuRecord(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const entity = getString(formData, "entity");
  const familyId = getString(formData, "family_id");
  if (!universalMenuEntities.has(entity) || !familyId) return { status: "error", message: "La configuración de familia no es válida." };

  const recordId = getOptionalString(formData, "record_id");
  const name = upperText(getOptionalString(formData, "name")) ?? "";
  const presentationId = getOptionalString(formData, "presentation_id");
  const quantity = getDecimal(formData, "quantity_base", 0);
  const unit = getString(formData, "base_unit");
  const source = universalMenuSource(formData);
  let table = "";
  let payload: Record<string, unknown> = {};

  if (entity === "presentation") {
    if (!name) return { status: "error", message: "Indica el nombre de la presentación." };
    table = "menu_family_presentations";
    payload = { family_id: familyId, name, description: getOptionalString(formData, "description") };
  } else if (entity === "item") {
    if (!name) return { status: "error", message: "Indica el nombre de la receta." };
    let sku = upperText(getOptionalString(formData, "sku")) ?? "";
    if (!recordId && !sku) {
      try {
        sku = await nextMenuFamilyItemSku(supabase, familyId);
      } catch (error) {
        return { status: "error", message: error instanceof Error ? error.message : "No fue posible generar el SKU." };
      }
    }
    table = "menu_family_items";
    payload = recordId
      ? { name, commercial_description: getOptionalString(formData, "description"), is_active: formData.get("is_active") === "on" }
      : { family_id: familyId, name, sku, commercial_description: getOptionalString(formData, "description"), is_active: formData.get("is_active") === "on" };
  } else if (entity === "recipe_component" || entity === "recipe_substitution") {
    const itemId = getString(formData, "family_item_id");
    if (!itemId || !source || quantity <= 0 || !(["g", "ml", "unit"] as string[]).includes(unit)) return { status: "error", message: "Completa el plato, insumo, cantidad y unidad de la receta." };
    table = entity === "recipe_component" ? "menu_family_recipe_components" : "menu_family_recipe_substitutions";
    let sortOrder: number | undefined;
    if (entity === "recipe_component" && !recordId) {
      const { data: lastComponent, error: orderError } = await supabase
        .from("menu_family_recipe_components")
        .select("sort_order")
        .eq("family_item_id", itemId)
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (orderError) return { status: "error", message: universalMenuSchemaMessage(orderError.message) };
      sortOrder = (lastComponent?.sort_order ?? -1) + 1;
    }
    payload = entity === "recipe_component"
      ? { family_item_id: itemId, presentation_id: presentationId, ...source, quantity_base: quantity, base_unit: unit, option_group: getOptionalString(formData, "option_group"), is_required: formData.get("is_required") === "on", ...(sortOrder === undefined ? {} : { sort_order: sortOrder }) }
      : { component_id: getString(formData, "component_id"), ...source, quantity_base: quantity, base_unit: unit, is_active: formData.get("is_active") !== "off" };
    if (entity === "recipe_substitution" && !getString(formData, "component_id")) return { status: "error", message: "Selecciona el componente que se puede sustituir." };
  } else if (entity === "price") {
    const itemId = getString(formData, "family_item_id");
    const price = getDecimal(formData, "sale_price_cop", -1);
    if (!itemId || price < 0) return { status: "error", message: "Completa plato y precio de venta." };
    table = "menu_family_prices";
    payload = { family_item_id: itemId, presentation_id: presentationId, sale_price_cop: price, is_active: formData.get("is_active") !== "off" };
  } else if (entity === "addition") {
    const sku = upperText(getOptionalString(formData, "sku")) ?? "";
    const price = getDecimal(formData, "sale_price_cop", -1);
    if (!name || !sku || !source || quantity <= 0 || price < 0 || !(["g", "ml", "unit"] as string[]).includes(unit)) return { status: "error", message: "Completa nombre, código, insumo, cantidad, unidad y precio de la adición." };
    table = "menu_family_additions";
    payload = { family_id: familyId, name, sku, ...source, quantity_base: quantity, base_unit: unit, sale_price_cop: price, max_allowed: Math.max(1, getInteger(formData, "max_allowed", 1)), is_active: formData.get("is_active") !== "off", is_available: formData.get("is_available") !== "off" };
  } else if (entity === "addition_item") {
    const additionId = getString(formData, "addition_id");
    const itemId = getString(formData, "family_item_id");
    if (!additionId || !itemId) return { status: "error", message: "Selecciona adición y plato compatibles." };
    table = "menu_family_addition_items";
    payload = { addition_id: additionId, family_item_id: itemId, presentation_id: presentationId };
  } else if (entity === "combo") {
    const sku = upperText(getOptionalString(formData, "sku")) ?? "";
    if (!name || !sku) return { status: "error", message: "Indica nombre y código del combo." };
    table = "menu_family_combos";
    payload = { family_id: familyId, name, sku, description: getOptionalString(formData, "description"), is_active: formData.get("is_active") !== "off" };
  } else if (entity === "combo_variant") {
    const comboId = getString(formData, "combo_id");
    const price = getDecimal(formData, "sale_price_cop", -1);
    if (!comboId || !name || price < 0) return { status: "error", message: "Completa combo, variante y precio." };
    table = "menu_family_combo_variants";
    payload = { combo_id: comboId, name, sale_price_cop: price, is_active: formData.get("is_active") !== "off" };
  } else if (entity === "combo_component" || entity === "combo_component_option") {
    const sourceKind = getString(formData, "source_kind");
    const sourceId = getString(formData, "source_id");
    const quantityValue = Math.max(1, getInteger(formData, "quantity", 1));
    if (!sourceId || !(["family_item", "inventory_item"] as string[]).includes(sourceKind)) return { status: "error", message: "Selecciona el componente del combo." };
    table = entity === "combo_component" ? "menu_family_combo_components" : "menu_family_combo_component_options";
    payload = entity === "combo_component"
      ? { variant_id: getString(formData, "variant_id"), name: name || "COMPONENTE", source_kind: sourceKind, family_item_id: sourceKind === "family_item" ? sourceId : null, inventory_item_id: sourceKind === "inventory_item" ? sourceId : null, presentation_id: presentationId, quantity: quantityValue, is_required: formData.get("is_required") !== "off" }
      : { component_id: getString(formData, "component_id"), source_kind: sourceKind, family_item_id: sourceKind === "family_item" ? sourceId : null, inventory_item_id: sourceKind === "inventory_item" ? sourceId : null, presentation_id: presentationId, quantity: quantityValue, is_active: formData.get("is_active") !== "off" };
    if (!getString(formData, entity === "combo_component" ? "variant_id" : "component_id")) return { status: "error", message: "Selecciona el grupo del combo." };
  } else if (entity === "packaging_rule") {
    const itemId = getString(formData, "family_item_id");
    const packagingId = getString(formData, "packaging_inventory_item_id");
    const serviceKind = getString(formData, "service_kind");
    if (!itemId || !packagingId || quantity <= 0 || !(["local", "pickup", "takeaway", "delivery"] as string[]).includes(serviceKind)) return { status: "error", message: "Completa plato, modalidad, empaque y cantidad." };
    table = "menu_family_packaging_rules";
    payload = { family_item_id: itemId, presentation_id: presentationId, packaging_inventory_item_id: packagingId, service_kind: serviceKind, quantity_base: quantity, is_active: formData.get("is_active") !== "off" };
  }

  const result = recordId
    ? await supabase.from(table).update(payload).eq("id", recordId).select("id").maybeSingle()
    : await supabase.from(table).insert(payload).select("id").maybeSingle();
  if (result.error || !result.data) {
    const message = universalMenuSchemaMessage(result.error?.message ?? "No fue posible guardar la configuración.");
    return { status: "error", message: entity === "item" && /duplicate|unique/i.test(message) ? "Ya existe una receta con ese nombre en esta familia." : message };
  }
  revalidatePath(`/panel/menu/familias/${familyId}`);
  revalidatePath("/panel/menu/familias");
  return { status: "success", message: "Configuración guardada." };
}

export async function reorderUniversalMenuRecipeComponent(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const familyId = getString(formData, "family_id");
  const componentId = getString(formData, "component_id");
  const swapComponentId = getString(formData, "swap_component_id");
  if (!familyId || !componentId || !swapComponentId) return { status: "error", message: "No se pudo ordenar el ingrediente." };

  const { data: components, error } = await supabase
    .from("menu_family_recipe_components")
    .select("id, family_item_id, sort_order, menu_family_items!inner(family_id)")
    .in("id", [componentId, swapComponentId]);
  if (error || !components || components.length !== 2) return { status: "error", message: universalMenuSchemaMessage(error?.message ?? "Los ingredientes ya no están disponibles.") };

  const [current, target] = components as Array<{ id: string; family_item_id: string; sort_order: number; menu_family_items: Array<{ family_id: string }> }>;
  if (current.family_item_id !== target.family_item_id || current.menu_family_items[0]?.family_id !== familyId || target.menu_family_items[0]?.family_id !== familyId) {
    return { status: "error", message: "Los ingredientes no pertenecen a la misma receta." };
  }

  const { data: siblings, error: siblingsError } = await supabase
    .from("menu_family_recipe_components")
    .select("id, sort_order")
    .eq("family_item_id", current.family_item_id)
    .order("sort_order")
    .order("id");
  if (siblingsError || !siblings) return { status: "error", message: universalMenuSchemaMessage(siblingsError?.message ?? "No fue posible ordenar los ingredientes.") };
  const currentIndex = siblings.findIndex((component) => component.id === componentId);
  const targetIndex = siblings.findIndex((component) => component.id === swapComponentId);
  if (currentIndex < 0 || targetIndex < 0) return { status: "error", message: "Los ingredientes ya no están disponibles." };
  [siblings[currentIndex], siblings[targetIndex]] = [siblings[targetIndex], siblings[currentIndex]];
  const updates = await Promise.all(siblings.map((component, index) => supabase.from("menu_family_recipe_components").update({ sort_order: index }).eq("id", component.id)));
  const failed = updates.find((result) => result.error);
  if (failed?.error) return { status: "error", message: universalMenuSchemaMessage(failed.error.message) };

  revalidatePath(`/panel/menu/familias/${familyId}`);
  return { status: "success", message: "Orden actualizado." };
}

export async function copyUniversalMenuRecipeBaseComponents(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const familyId = getString(formData, "family_id");
  const itemId = getString(formData, "family_item_id");
  const presentationId = getString(formData, "presentation_id");
  if (!familyId || !itemId || !presentationId) return { status: "error", message: "Selecciona receta y presentación." };

  const [{ data: item, error: itemError }, { data: presentation, error: presentationError }] = await Promise.all([
    supabase.from("menu_family_items").select("id").eq("id", itemId).eq("family_id", familyId).maybeSingle(),
    supabase.from("menu_family_presentations").select("id").eq("id", presentationId).eq("family_id", familyId).maybeSingle()
  ]);
  if (itemError || presentationError || !item || !presentation) return { status: "error", message: universalMenuSchemaMessage(itemError?.message ?? presentationError?.message ?? "La receta o presentación no pertenece a esta familia.") };

  const [{ data: baseComponents, error: baseError }, { data: existingComponents, error: existingError }] = await Promise.all([
    supabase.from("menu_family_recipe_components").select("family_item_id, source_kind, inventory_item_id, source_preparation_id, quantity_base, base_unit, option_group, is_required, sort_order").eq("family_item_id", itemId).is("presentation_id", null).order("sort_order"),
    supabase.from("menu_family_recipe_components").select("source_kind, inventory_item_id, source_preparation_id").eq("family_item_id", itemId).eq("presentation_id", presentationId)
  ]);
  if (baseError || existingError) return { status: "error", message: universalMenuSchemaMessage(baseError?.message ?? existingError?.message ?? "No fue posible consultar los ingredientes base.") };
  if (!baseComponents?.length) return { status: "error", message: "Esta receta todavía no tiene ingredientes base para copiar." };

  const existingKeys = new Set((existingComponents ?? []).map((component) => `${component.source_kind}:${component.inventory_item_id ?? component.source_preparation_id}`));
  const copies = baseComponents
    .filter((component) => !existingKeys.has(`${component.source_kind}:${component.inventory_item_id ?? component.source_preparation_id}`))
    .map((component) => ({ ...component, presentation_id: presentationId }));
  if (!copies.length) return { status: "error", message: "Esta presentación ya contiene los ingredientes base." };

  const { error } = await supabase.from("menu_family_recipe_components").insert(copies);
  if (error) return { status: "error", message: universalMenuSchemaMessage(error.message) };
  revalidatePath(`/panel/menu/familias/${familyId}`);
  return { status: "success", message: "Ingredientes base copiados. Ahora ajusta las cantidades." };
}

export async function deleteUniversalMenuRecord(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const table = getString(formData, "table");
  const id = getString(formData, "id");
  const familyId = getString(formData, "family_id");
  const allowedTables = new Set([
    "menu_family_presentations", "menu_family_items", "menu_family_recipe_components", "menu_family_recipe_substitutions",
    "menu_family_prices", "menu_family_additions", "menu_family_addition_items", "menu_family_combos", "menu_family_combo_variants",
    "menu_family_combo_components", "menu_family_combo_component_options", "menu_family_packaging_rules"
  ]);
  if (!allowedTables.has(table) || !id || !familyId) return { status: "error", message: "El registro no es válido." };
  if (table === "menu_family_items") {
    const { data: recipe, error: recipeError } = await supabase
      .from("menu_family_items")
      .select("id, is_active")
      .eq("id", id)
      .eq("family_id", familyId)
      .maybeSingle();
    if (recipeError || !recipe) return { status: "error", message: universalMenuSchemaMessage(recipeError?.message ?? "La receta no pertenece a esta familia.") };
    if (recipe.is_active) return { status: "error", message: "Desactiva la receta antes de eliminarla." };

    const { data: soldDetail, error: soldDetailError } = await supabase
      .from("pos_order_temporary_menu_details")
      .select("id")
      .eq("family_item_id", id)
      .limit(1)
      .maybeSingle();
    if (soldDetailError) return { status: "error", message: universalMenuSchemaMessage(soldDetailError.message) };
    if (soldDetail) return { status: "error", message: "No se puede eliminar una receta vinculada a ventas registradas." };

    const cleanupTables = [
      "menu_family_combo_component_options",
      "menu_family_combo_components",
      "menu_family_prices",
      "pos_temporary_menu_catalog"
    ];
    for (const cleanupTable of cleanupTables) {
      const { error: cleanupError } = await supabase.from(cleanupTable).delete().eq("family_item_id", id);
      if (cleanupError) return { status: "error", message: universalMenuSchemaMessage(cleanupError.message) };
    }
  }
  const { error } = await supabase.from(table).delete().eq("id", id);
  if (error) return { status: "error", message: universalMenuSchemaMessage(error.message) };
  revalidatePath(`/panel/menu/familias/${familyId}`);
  return { status: "success", message: "Registro eliminado." };
}

export async function savePosPackagingRule(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const ruleId = getString(formData, "rule_id");
  const targetKind = getString(formData, "target_kind");
  const targetId = getString(formData, "target_id");
  const serviceKind = getString(formData, "service_kind");
  const packagingItemId = getString(formData, "packaging_inventory_item_id");
  const quantity = getDecimal(formData, "quantity_base", 0);
  if (!(["pizza_size", "sale_product"] as string[]).includes(targetKind) || !targetId || !(["local", "pickup", "takeaway", "delivery"] as string[]).includes(serviceKind) || !packagingItemId || quantity <= 0) {
    return { status: "error", message: "Completa un destino, modalidad, empaque y cantidad válidos." };
  }
  const { data: packagingItem, error: packagingError } = await supabase.from("inventory_items").select("id").eq("id", packagingItemId).eq("item_kind", "supply").eq("unit", "unit").maybeSingle();
  if (packagingError || !packagingItem) return { status: "error", message: packagingError?.message ?? "Selecciona un insumo de empaque válido." };
  const targetQuery = targetKind === "pizza_size"
    ? supabase.from("pizza_sizes").select("id").eq("id", targetId).maybeSingle()
    : supabase.from("inventory_items").select("id").eq("id", targetId).eq("item_kind", "sale_product").maybeSingle();
  const { data: target, error: targetError } = await targetQuery;
  if (targetError || !target) return { status: "error", message: targetError?.message ?? "El producto configurado ya no está disponible." };
  const payload = {
    target_kind: targetKind,
    pizza_size_id: targetKind === "pizza_size" ? targetId : null,
    sale_product_id: targetKind === "sale_product" ? targetId : null,
    service_kind: serviceKind,
    packaging_inventory_item_id: packagingItemId,
    quantity_base: quantity
  };
  const { data: savedRule, error } = ruleId
    ? await supabase.from("pos_packaging_rules").update(payload).eq("id", ruleId).select("id").maybeSingle()
    : await supabase.from("pos_packaging_rules").insert(payload).select("id").maybeSingle();
  if (error || !savedRule) {
    const message = error?.message ?? "No fue posible confirmar el guardado del empaque.";
    return { status: "error", message: /duplicate/i.test(message) ? "Ese empaque ya está configurado para este destino y modalidad." : message };
  }
  revalidatePath("/panel/menu/empaques");
  revalidatePath("/panel/pedidos/nuevo");
  return { status: "success", message: ruleId ? "Empaque actualizado." : "Empaque configurado." };
}

export async function deletePosPackagingRule(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "rule_id");
  if (!id) return { status: "error", message: "Selecciona una regla válida." };
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.from("pos_packaging_rules").delete().eq("id", id);
  if (error) return { status: "error", message: error.message };
  revalidatePath("/panel/menu/empaques");
  revalidatePath("/panel/pedidos/nuevo");
  return { status: "success", message: "Empaque eliminado." };
}

export async function regularizePendingInventoryDebtsFifo(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const requestedSourceId = getString(formData, "regularize_source_id");
  const selectedSourceIds = requestedSourceId
    ? [requestedSourceId]
    : Array.from(new Set(formData.getAll("selected_source_ids").map(String).filter(Boolean)));
  if (selectedSourceIds.length === 0) return { status: "error", message: "Selecciona al menos un producto para regularizar." };

  const allowShortage = Boolean(requestedSourceId) || formData.get("allow_shortage") === "true";
  const { data, error } = await supabase.rpc("regularize_pending_pos_inventory_debts_fifo_selected", {
    p_source_ids: selectedSourceIds,
    p_allow_shortage: allowShortage,
    p_notes: "REGULARIZACION TECNICA FIFO DE FALTANTES POS. ASIGNACION A LOTES EXISTENTES SIN CREAR COMPRAS NUEVAS."
  });
  if (error) return { status: "error", message: error.message };

  const result = data as { regularized_count?: number; partial_count?: number; total_cop?: number } | null;
  revalidatePath("/panel/compras");
  revalidatePath("/panel/inventario");
  revalidatePath("/panel/reportes");
  revalidatePath("/panel/pedidos");
  return {
    status: "success",
    message: `Regularización FIFO registrada: ${result?.regularized_count ?? 0} faltantes cubiertos${result?.partial_count ? ` y ${result.partial_count} con saldo pendiente` : ""}. Costo asignado ${new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", minimumFractionDigits: 0 }).format(Number(result?.total_cop ?? 0))}.`
  };
}

export async function regularizePendingInventoryDebts(_previousState: FormActionState, _formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return { status: "error", message: "Debes iniciar sesión." };

  const { data, error } = await supabase.rpc("regularize_pending_pos_inventory_debts", {
    p_notes: "REGULARIZACION TECNICA DE FALTANTES POS. COSTOS TOMADOS DEL ULTIMO PRECIO REGISTRADO. SIN CAMBIO DE STOCK FISICO."
  });
  if (error) return { status: "error", message: error.message };

  const result = data as { debt_count?: number; item_count?: number; total_cop?: number } | null;
  revalidatePath("/panel/compras");
  revalidatePath("/panel/inventario");
  revalidatePath("/panel/reportes");
  revalidatePath("/panel/pedidos");
  return {
    status: "success",
    message: `Factura técnica registrada: ${result?.item_count ?? 0} líneas y ${result?.debt_count ?? 0} faltantes asociados. Total ${new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", minimumFractionDigits: 0 }).format(Number(result?.total_cop ?? 0))}.`
  };
}

export type KitchenTicket = {
  order: { id: string; code: string; kind: string; ordered_at: string; table_name: string | null; notes: string | null };
  items: Array<{
    id: string;
    kind: "pizza" | "sale_product" | "temporary_menu" | "free_sale" | "unknown";
    quantity: number;
    name: string;
    notes: string | null;
    size: string | null;
    presentation: { quantity: number; unit: StockUnit } | null;
    requires_preparation: boolean;
    base: {
      mode: "purchased_base" | "production_dough" | string;
      name: string | null;
      size: string | null;
      quantity: number;
      unit: StockUnit;
      production_batches: Array<{ production_number: number | null; elaborated_at: string | null; expiration_date: string | null; quantity: number; unit: StockUnit }>;
    } | null;
    components: Array<{
      type: "ingredient" | "preparation" | "addition";
      name: string;
      quantity: number;
      unit: StockUnit;
      addition_name: string | null;
      addition_scope: "whole" | "left" | "right" | null;
      addition_scope_label: string | null;
    }>;
  }>;
  summary: {
    pizza_count: number;
    bases: Array<{ mode: "purchased_base" | "production_dough" | string; name: string; size: string | null; quantity: number; unit: StockUnit }>;
    components: Array<{ type: "ingredient" | "preparation" | "addition"; name: string; quantity: number; unit: StockUnit }>;
  };
};

export type KitchenTicketState = {
  status: "success" | "error";
  message: string;
  ticket?: KitchenTicket;
};
export type PosOrderReceipt = {
  order: {
    id: string;
    code: string;
    kind: string;
    table_name: string | null;
    subtotal_cop: number;
    combo_price_adjustment_cop: number;
    discount_cop: number;
    delivery_cop: number;
    total_cop: number;
    payment_method: string;
    ordered_at: string;
  };
  items: Array<{
    id: string;
    kind: "pizza" | "sale_product";
    quantity: number;
    name: string;
    presentation: string | null;
    unit_price_cop: number;
    line_subtotal_cop: number;
    additions: Array<{ quantity: number; name: string; unit_price_cop: number; line_subtotal_cop: number }>;
  }>;
  payments: Array<{ method: string; amount_cop: number; cash_received_cop: number | null; cash_change_cop: number | null }>;
};

export type PosOrderReceiptState = {
  status: "success" | "error";
  message: string;
  receipt?: PosOrderReceipt;
};

export type ThermalPrinterSettings = {
  ip_address: string;
  port: number;
  model: string;
  paper_width_mm: number;
  printable_width_mm: number;
  preferred_print_method: "auto" | "browser";
};

export type ThermalPrinterSettingsState = {
  status: "success" | "error";
  message: string;
  settings?: ThermalPrinterSettings;
};

export type PrintTemplatesState = {
  status: "success" | "error";
  message: string;
  templates?: Record<PrintTemplateKind, PrintTemplate>;
};

export type PosOrderTestDeletionPreview = {
  order_id: string;
  order_code: string;
  consumptions: Array<{
    allocation_id: string;
    consumption_id: string;
    order_item_id: string | null;
    order_item_addition_id: string | null;
    item_name: string;
    item_kind: "pizza" | "sale_product" | null;
    quantity_base: number;
    base_unit: StockUnit;
    cost_cop: number;
    source_kind: "inventory_item" | "preparation";
    source_name: string;
    purchase_item_id: string | null;
    production_batch_id: string | null;
    origin_label: string;
    combo_name: string | null;
  }>;
};

export type PosOrderTestDeletionPreviewState = {
  status: "success" | "error";
  message: string;
  preview?: PosOrderTestDeletionPreview;
};

export type PosInventoryConsumptionPreview = {
  status: "ok" | "insufficient";
  shortages: PosStockShortage[];
  packaging: Array<{
    inventory_item_id: string;
    name: string;
    stock_before: number;
    consumption_quantity: number;
    stock_after: number;
  }>;
  consolidated: Array<{
    source_kind: "inventory_item" | "preparation";
    source_id: string;
    source_name: string;
    unit: StockUnit;
    stock_before: number;
    consumption_quantity: number;
    stock_after: number;
    origins: Array<{
      origin_label: string;
      purchase_item_id: string | null;
      production_batch_id: string | null;
      purchased_at: string | null;
      purchase_expiration_date: string | null;
      elaborated_at: string | null;
      production_expiration_date: string | null;
      stock_before: number;
      consumption_quantity: number;
      stock_after: number;
    }>;
  }>;
  lines: Array<{
    order_item_id: string;
    item_kind: "pizza" | "sale_product";
    name: string;
    quantity: number;
    cart_line_key: string | null;
    notes: string | null;
    consumptions: Array<{
      source_name: string;
      source_kind: "inventory_item" | "preparation";
      source_id: string;
      quantity_base: number;
      base_unit: StockUnit;
      origin_label: string;
      purchase_item_id: string | null;
      production_batch_id: string | null;
      purchased_at: string | null;
      purchase_expiration_date: string | null;
      elaborated_at: string | null;
      production_expiration_date: string | null;
      origin_stock_before: number;
      origin_consumption: number;
      origin_stock_after: number;
    }>;
  }>;
};

export type PosInventoryConsumptionPreviewState = {
  status: "success" | "error";
  message: string;
  preview?: PosInventoryConsumptionPreview;
};

export type ConservationProfileActionState = FormActionState & {
  profile?: {
    id: string;
    sku: string;
    name: string;
    description: string | null;
    sort_order: number;
    temperature_min: number | null;
    temperature_max: number | null;
    is_active: boolean;
    conservation_profile_rules: Array<{
      id: string;
      storage_method: "ambient" | "refrigerated" | "frozen";
      duration_value: number;
      duration_unit: "hours" | "days";
      temperature_min: number | null;
      temperature_max: number | null;
      notes: string | null;
    }>;
  };
};

export type CategoryActionState = FormActionState & {
  category?: {
    id: string;
    name: string;
    is_active: boolean;
  };
};

export type ProductionActionState = FormActionState & {
  production?: {
    id: string;
    code: string;
    total_cost_cop: number;
    unit_cost_cop: number;
    expiration_date: string;
    actual_quantity_base: number;
    base_unit: string;
  };
};

export type PosOrderActionState = FormActionState & {
  requiresCashSession?: boolean;
  confirmationOutcomeUnknown?: boolean;
  stockShortages?: PosStockShortage[];
  order?: {
    id: string;
    code: string;
    total_cop: number;
    cash_received_cop?: number;
    cash_change_cop?: number;
  };
};

export type PosStockShortage = {
  source_kind: "inventory_item" | "preparation";
  source_id: string;
  source_name: string;
  source_category: "inventory_item" | "sale_product" | "preparation";
  unit: "g" | "ml" | "unit";
  requested_quantity: number;
  available_quantity: number;
  missing_quantity: number;
  usages: Array<{
    line_position: number;
    line_kind: "pizza" | "sale_product";
    line_label: string;
    line_quantity: number;
    requested_quantity: number;
  }>;
};

export type PhysicalInventoryActionState = FormActionState & {
  count?: {
    id: string;
    adjustment_kind: "waste" | "adjustment_in";
    difference_quantity_base: number;
    base_unit: string;
  };
};

export type HistoricalPreparationStockActionState = FormActionState & {
  entry?: {
    production_id: string;
    production_batch_id: string;
    code: string;
    quantity_base: number;
    base_unit: string;
    total_cost_cop: number;
    unit_cost_cop: number;
    expiration_date: string;
  };
};

type PhysicalInventoryCountRecord = {
  id: string;
  source_kind: "inventory_item" | "preparation";
  inventory_item_id: string | null;
  source_preparation_id: string | null;
  theoretical_quantity_base: number;
  physical_quantity_base: number;
  difference_quantity_base: number;
  base_unit: string;
  average_cost_cop: number;
  adjustment_kind: "waste" | "adjustment_in";
  created_at: string;
};

type FlavorIngredientInput = {
  source_kind: "inventory_item" | "preparation";
  source_id: string;
};

type PosComboCartChoice = {
  variant_id?: string;
  applied_variant_id?: string;
  applied_variant_name?: string;
  group_id: string;
  option_id: string;
  kind: "pizza" | "sale_product";
  id: string;
  name: string;
  unit_price_cop: number;
  pizza_slot_order?: number;
  is_half?: boolean;
  line_key?: string;
};

type PosComboCartItem = {
  line_key?: string;
  kind: "combo";
  id: string;
  quantity: number;
  unit_price_cop: number;
  combo_choices?: PosComboCartChoice[];
  combo_normal_price_cop?: number;
  combo_savings_cop?: number;
  combo_price_adjustment_cop?: number;
};

type PosComboComponentCartItem = {
  line_key?: string;
  kind: "pizza" | "sale_product";
  id: string;
  quantity?: number;
  unit_price_cop?: number;
  combo_instance_id?: string | null;
  combo_config_id?: string | null;
  combo_choices?: PosComboCartChoice[];
  combo_unit_price_cop?: number;
  combo_normal_price_cop?: number;
  combo_savings_cop?: number;
  combo_price_adjustment_cop?: number;
  combo_component_normal_price_cop?: number;
};

type PosExpandedComboComponent = {
  primary: PosComboCartChoice;
  secondary_id: string | null;
  normal_price_cop: number;
};

function collapseComboPizzaHalfChoices(choices: PosComboCartChoice[]): PosExpandedComboComponent[] {
  const handledSlots = new Set<number>();
  const components: PosExpandedComboComponent[] = [];
  for (const choice of choices) {
    if (choice.kind !== "pizza" || !choice.is_half || choice.pizza_slot_order === undefined) {
      components.push({ primary: choice, secondary_id: null, normal_price_cop: Number(choice.unit_price_cop ?? 0) });
      continue;
    }
    if (handledSlots.has(choice.pizza_slot_order)) continue;
    const pair = choices.filter((candidate) => candidate.kind === "pizza" && candidate.is_half && candidate.pizza_slot_order === choice.pizza_slot_order);
    if (pair.length !== 2 || pair[0].id === pair[1].id) throw new Error("Selecciona dos sabores distintos para la pizza mitad y mitad.");
    handledSlots.add(choice.pizza_slot_order);
    components.push({
      primary: pair[0],
      secondary_id: pair[1].id,
      normal_price_cop: Math.max(Number(pair[0].unit_price_cop ?? 0), Number(pair[1].unit_price_cop ?? 0))
    });
  }
  return components;
}

function getString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function getOptionalString(formData: FormData, key: string) {
  const value = getString(formData, key);
  return value.length > 0 ? value : null;
}

function getInteger(formData: FormData, key: string, fallback = 0) {
  const parsed = parseColombianInteger(getString(formData, key));
  return parsed !== null && Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : fallback;
}

function getDecimal(formData: FormData, key: string, fallback = 0) {
  const parsed = parseColombianDecimal(getString(formData, key));
  return parsed !== null && Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}

function getSignedDecimal(formData: FormData, key: string) {
  const rawValue = getOptionalString(formData, key);
  if (!rawValue) return null;
  const parsed = parseColombianDecimal(rawValue);
  return parsed !== null && Number.isFinite(parsed) ? parsed : null;
}

function getMachineDecimal(formData: FormData, key: string, fallback = 0) {
  const value = getString(formData, key);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}

function getBoolean(formData: FormData, key: string) {
  return formData.get(key) === "on";
}

function upperText(value: string | null) {
  return value ? value.toUpperCase() : null;
}

function getStockUnit(formData: FormData, key = "unit") {
  const value = getString(formData, key);
  return ["g", "kg", "ml", "l", "unit"].includes(value) ? value : "unit";
}

function getStockUnitFromValue(value: unknown): StockUnit {
  return value === "g" || value === "kg" || value === "ml" || value === "l" || value === "unit" ? value : "unit";
}

function getInventoryItemKind(formData: FormData, key = "item_kind") {
  const value = getString(formData, key);
  if (value === "ingredient" || value === "sale_product" || value === "supply") return value;
  return "";
}

function getPurchaseMode(formData: FormData, key = "purchase_mode") {
  return getString(formData, key) === "packages" ? "packages" : "total_weight";
}

function canonicalStockUnit(unit: string) {
  if (unit === "kg" || unit === "g") return "g";
  if (unit === "l" || unit === "ml") return "ml";
  return "unit";
}

function convertStockQuantity(quantity: number, fromUnit: string, toUnit: string) {
  if (fromUnit === toUnit) return quantity;
  if (fromUnit === "g" && toUnit === "kg") return quantity / 1000;
  if (fromUnit === "kg" && toUnit === "g") return quantity * 1000;
  if (fromUnit === "ml" && toUnit === "l") return quantity / 1000;
  if (fromUnit === "l" && toUnit === "ml") return quantity * 1000;
  throw new Error("La unidad elegida no es compatible con la unidad del producto.");
}

function normalizeStockQuantityToBase(quantity: number, unit: string) {
  const baseUnit = canonicalStockUnit(unit);
  return {
    quantity: convertStockQuantity(quantity, unit, baseUnit),
    unit: baseUnit
  };
}

function normalizeSkuName(value: string) {
  const normalized = value
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]/g, "");
  return normalized.padEnd(3, "X").slice(0, 3);
}

function presentationCode(quantity: number, unit: string) {
  const displayUnit = unit === "ml" && quantity >= 1000 ? "l" : unit === "g" && quantity >= 1000 ? "kg" : unit;
  const displayQuantity = displayUnit === "l" || displayUnit === "kg" ? quantity / 1000 : quantity;
  const normalizedQuantity = new Intl.NumberFormat("es-CO", {
    maximumFractionDigits: 3,
    useGrouping: false
  })
    .format(displayQuantity)
    .replace(",", "");
  const normalizedUnit = displayUnit === "unit" ? "UND" : displayUnit.toUpperCase();
  return `${normalizedQuantity}${normalizedUnit}`;
}

function buildReferenceSku(name: string, quantity: number, unit: string) {
  const tokens = name
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const isCocaColaZero = tokens[0] === "COCA" && tokens[1] === "COLA" && tokens.includes("ZERO");
  const stem = isCocaColaZero ? "COZ" : normalizeSkuName(name);
  return `${stem}${presentationCode(quantity, unit)}`;
}

function normalizeReferenceSku(value: string | null) {
  if (!value) return null;
  const normalized = value
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]+/g, "");
  return normalized || null;
}

async function insertReferenceWithUniqueSku(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  payload: Record<string, unknown>,
  preferredSku: string
) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const sku = attempt === 0 ? preferredSku : `${preferredSku}${String(attempt + 1).padStart(2, "0")}`;
    const { data: existingSku, error: existingSkuError } = await supabase.from("inventory_items").select("id").ilike("sku", sku).limit(1).maybeSingle();
    if (existingSkuError) throw new Error(existingSkuError.message);
    if (existingSku) continue;

    const { data, error } = await supabase
      .from("inventory_items")
      .insert({ ...payload, sku })
      .select("id, name, sku, unit, item_kind, category_id, brand_id, purchase_mode, presentation_quantity, presentation_unit, is_active")
      .single();

    if (!error) return data;
    if (error.code !== "23505") throw new Error(error.message);
  }

  throw new Error("No se pudo generar un SKU único para esta presentación.");
}

function getFormFile(formData: FormData, key: string) {
  return formData.getAll(key).find((value): value is File => value instanceof File && value.size > 0) ?? null;
}

function getFlavorIngredientInputs(formData: FormData) {
  const rawValue = getString(formData, "characteristic_ingredients");
  if (!rawValue) return [];
  try {
    const parsed = JSON.parse(rawValue) as FlavorIngredientInput[];
    const seen = new Set<string>();
    return parsed.filter((item) => {
      if (!item || (item.source_kind !== "inventory_item" && item.source_kind !== "preparation") || !item.source_id) return false;
      const key = `${item.source_kind}:${item.source_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch {
    return [];
  }
}

async function uploadProductImage(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, file: File, folder = "productos") {
  const extension = productImageTypes.get(file.type);
  if (!extension) throw new Error("La imagen debe estar optimizada en formato WebP.");
  if (file.size > productImageMaxSize) throw new Error("No fue posible optimizar la imagen por debajo de 400 KB. Selecciona una imagen más pequeña.");

  const path = `${folder}/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage.from(productImageBucket).upload(path, file, {
    cacheControl: "3600",
    contentType: file.type,
    upsert: false
  });
  if (error) throw new Error(error.message);
  return path;
}

async function uploadPosPizzaImage(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, file: File) {
  const extension = posPizzaImageTypes.get(file.type);
  if (!extension) throw new Error("La foto debe ser JPG, PNG o WEBP.");
  if (file.size > posPizzaImageMaxSize) throw new Error("La foto no puede superar 1 MB.");

  const path = `pos-pizzas/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage.from(productImageBucket).upload(path, file, {
    cacheControl: "3600",
    contentType: file.type,
    upsert: false
  });
  if (error) throw new Error(error.message);
  return path;
}

async function uploadProfileImage(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, file: File, userId: string) {
  const extension = productImageTypes.get(file.type);
  if (!extension) throw new Error("La imagen debe estar optimizada en formato WebP.");
  if (file.size > productImageMaxSize) throw new Error("No fue posible optimizar la imagen por debajo de 400 KB. Selecciona una imagen más pequeña.");

  const path = `profiles/${userId}/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage.from(profileImageBucket).upload(path, file, {
    cacheControl: "3600",
    contentType: file.type,
    upsert: false
  });
  if (error) throw new Error(error.message);
  return path;
}

async function uploadPurchaseInvoicePhoto(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, file: File, userId: string) {
  const extension = purchaseInvoiceTypes.get(file.type);
  if (!extension) throw new Error("La foto de factura debe ser JPG, PNG o WEBP.");
  if (file.size > purchaseInvoiceMaxSize) throw new Error("La foto de factura no puede superar 4 MB.");

  const path = `purchases/${userId}/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage.from(purchaseInvoiceBucket).upload(path, file, {
    cacheControl: "3600",
    contentType: file.type,
    upsert: false
  });
  if (error) throw new Error(error.message);
  return path;
}

async function removeProfileImage(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, imageUrl: string | null) {
  if (imageUrl) await supabase.storage.from(profileImageBucket).remove([imageUrl]);
}

async function removeStoredImageIfUnreferenced(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, imageUrl: string | null) {
  if (!imageUrl) return;
  const tables = ["inventory_items", "preparations", "pizza_flavors", "combo_configs"] as const;
  for (const table of tables) {
    const { count, error } = await supabase.from(table).select("id", { count: "exact", head: true }).eq("image_url", imageUrl);
    if (error || (count ?? 0) > 0) return;
  }
  await supabase.storage.from(productImageBucket).remove([imageUrl]);
}

function revalidateInventory() {
  revalidatePath("/panel");
  revalidatePath("/panel/inventario");
  revalidatePath("/panel/productos");
  revalidatePath("/panel/compras");
  revalidatePath("/panel/proveedores");
  revalidatePath("/panel/marcas");
  revalidatePath("/panel/categorias");
  revalidatePath("/panel/perfiles-conservacion");
  revalidatePath("/panel/configuracion");
  revalidatePath("/panel/configuracion/cocina");
  revalidatePath("/panel/produccion");
  revalidatePath("/panel/produccion/registrar");
  revalidatePath("/panel/menu/pizzas");
  revalidatePath("/panel/menu/empaques");
  revalidatePath("/panel/menu/precios/adiciones");
  revalidatePath("/panel/menu/precios/pizzas");
  revalidatePath("/panel/menu/precios/productos");
  revalidatePath("/panel/menu/precios/combos");
  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/pedidos/nuevo");
}

function revalidateOrderMutation() {
  revalidatePath("/panel/inventario");
  revalidatePath("/panel/compras");
  revalidatePath("/panel/produccion");
  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/pedidos/nuevo");
  revalidatePath("/panel/cocina");
  revalidatePath("/panel/caja");
  revalidatePath("/panel/reportes");
}

async function relationCount(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, table: string, column: string, value: string) {
  const { count, error } = await supabase.from(table).select("id", { count: "exact", head: true }).eq(column, value);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function physicalCountSourceStockBase(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  sourceKind: "inventory_item" | "preparation",
  sourceId: string,
  baseUnit: StockUnit
) {
  const { stock } = await getAdjustedSourceStock(supabase, sourceKind, sourceId, baseUnit);
  return Number(stock.toFixed(3));
}

async function getEditablePhysicalCount(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, countId: string) {
  const { data: count, error } = await supabase
    .from("physical_inventory_counts")
    .select("id, source_kind, inventory_item_id, source_preparation_id, theoretical_quantity_base, physical_quantity_base, difference_quantity_base, base_unit, average_cost_cop, adjustment_kind, created_at")
    .eq("id", countId)
    .is("voided_at", null)
    .single();
  if (error || !count) throw new Error(error?.message ?? "Ajuste no encontrado.");

  const record = count as PhysicalInventoryCountRecord;
  const sourceId = record.source_kind === "inventory_item" ? record.inventory_item_id : record.source_preparation_id;
  if (!sourceId) throw new Error("El ajuste no tiene una fuente valida.");

  const sourceColumn = record.source_kind === "inventory_item" ? "inventory_item_id" : "source_preparation_id";
  const { data: latest, error: latestError } = await supabase
    .from("physical_inventory_counts")
    .select("id")
    .eq("source_kind", record.source_kind)
    .eq(sourceColumn, sourceId)
    .is("voided_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();
  if (latestError) throw new Error(latestError.message);
  if (latest?.id !== record.id) {
    throw new Error("Solo se puede editar o eliminar el ultimo ajuste de este producto para no dejar conteos posteriores inconsistentes.");
  }

  return { count: record, sourceId };
}

async function hasDuplicateName(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  table:
    | "product_categories"
    | "brands"
    | "suppliers"
    | "conservation_profiles"
    | "preparations"
    | "menu_categories"
    | "pizza_sizes"
    | "pizza_flavors"
    | "pizza_additions",
  name: string,
  currentId?: string | null
) {
  const { data, error } = await supabase.from(table).select("id, name");
  if (error) throw new Error(error.message);
  const normalizedName = normalizeMasterText(name);
  return (data ?? []).some((item) => item.id !== currentId && normalizeMasterText(item.name ?? "") === normalizedName);
}

async function reserveMenuSku(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  section: "menu_categories" | "pizza_sizes" | "pizza_flavors" | "pizza_additions",
  name: string
) {
  const { data, error } = await supabase.rpc("reserve_menu_sku", { p_section: section, p_name: name });
  if (error) throw new Error(error.message);
  return String(data);
}

async function reservePizzaPriceSku(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, flavorId: string, sizeId: string) {
  const { data, error } = await supabase.rpc("reserve_pizza_price_sku", { p_flavor_id: flavorId, p_size_id: sizeId });
  if (error) throw new Error(error.message);
  return String(data);
}

async function nextMenuSortOrder(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  table: "menu_categories" | "pizza_sizes" | "pizza_flavors" | "pizza_additions"
) {
  const { data, error } = await supabase.from(table).select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  return Number(data?.sort_order ?? 0) + 1;
}

async function saveFlavorIngredients(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  flavorId: string,
  ingredients: FlavorIngredientInput[]
) {
  const { data: baseSources, error: baseSourcesError } = await supabase
    .from("pizza_size_base_sources")
    .select("source_kind, inventory_item_id, source_preparation_id")
    .eq("is_active", true);
  if (baseSourcesError) throw new Error(baseSourcesError.message);
  const reservedBaseKeys = new Set(
    (baseSources ?? []).map((source) => `${source.source_kind}:${source.source_kind === "inventory_item" ? source.inventory_item_id : source.source_preparation_id}`)
  );

  for (const ingredient of ingredients) {
    const key = `${ingredient.source_kind}:${ingredient.source_id}`;
    if (reservedBaseKeys.has(key)) throw new Error("La base comun por tamano no puede agregarse como ingrediente caracteristico.");
    if (ingredient.source_kind === "preparation") {
      const { data, error } = await supabase.from("preparations").select("name").eq("id", ingredient.source_id).single();
      if (error) throw new Error(error.message);
      if (isDoughBaseName(data.name)) throw new Error("La masa se configura unicamente como base comun por tamano.");
    }
  }

  const { error: deleteError } = await supabase.from("pizza_flavor_ingredients").delete().eq("flavor_id", flavorId);
  if (deleteError) throw new Error(deleteError.message);
  if (ingredients.length === 0) return;

  const payload = ingredients.map((ingredient) => ({
    flavor_id: flavorId,
    source_kind: ingredient.source_kind,
    inventory_item_id: ingredient.source_kind === "inventory_item" ? ingredient.source_id : null,
    source_preparation_id: ingredient.source_kind === "preparation" ? ingredient.source_id : null
  }));
  const { error } = await supabase.from("pizza_flavor_ingredients").insert(payload);
  if (error) throw new Error(error.message);
}

type PizzaAdditionSizeInput = {
  pizza_size_id: string;
  quantity: number;
  unit: string;
  price_cop: number;
};

type PizzaSizeBaseSourceKind = "inventory_item" | "preparation";

function isDoughBaseName(name: string | null | undefined) {
  return normalizeMasterText(name ?? "").includes("MASA");
}

function getPizzaAdditionSizeInputs(formData: FormData) {
  const rawValue = getString(formData, "addition_sizes");
  if (!rawValue) return [];
  try {
    const parsed = JSON.parse(rawValue) as PizzaAdditionSizeInput[];
    const seen = new Set<string>();
    return parsed.filter((item) => {
      if (!item?.pizza_size_id || !item.unit || Number(item.quantity) <= 0) return false;
      if (seen.has(item.pizza_size_id)) return false;
      seen.add(item.pizza_size_id);
      return true;
    });
  } catch {
    return [];
  }
}

function getJsonStringArray(formData: FormData, key: string) {
  const rawValue = getString(formData, key);
  if (!rawValue) return [];
  try {
    const parsed = JSON.parse(rawValue) as string[];
    return [...new Set(parsed.filter((item) => typeof item === "string" && item))];
  } catch {
    return [];
  }
}

export async function savePizzaSizeBaseSource(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const pizzaSizeId = getString(formData, "pizza_size_id");
  const sourceKind = getString(formData, "source_kind") as PizzaSizeBaseSourceKind;
  const sourceId = getString(formData, "source_id");
  const quantity = getDecimal(formData, "quantity", 0);
  const displayUnit = getStockUnit(formData, "unit");
  const alternativePreparationId = getString(formData, "alternative_preparation_id");
  const alternativeQuantity = getDecimal(formData, "alternative_preparation_quantity", 0);
  const alternativeDisplayUnit = getStockUnit(formData, "alternative_preparation_unit");
  const supabase = await createServerSupabaseClient();

  if (!pizzaSizeId) return { status: "error", message: "Selecciona un tamano." };
  if (sourceKind !== "inventory_item" && sourceKind !== "preparation") return { status: "error", message: "Selecciona el tipo de base." };
  if (!sourceId) return { status: "error", message: "Selecciona el componente base." };
  if (quantity <= 0) return { status: "error", message: "La cantidad de base debe ser mayor a cero." };

  const { data: size, error: sizeError } = await supabase.from("pizza_sizes").select("id, is_active").eq("id", pizzaSizeId).single();
  if (sizeError || !size?.is_active) return { status: "error", message: sizeError?.message ?? "Selecciona un tamano activo." };

  let baseUnit: string;
  if (sourceKind === "inventory_item") {
    const { data, error } = await supabase
      .from("inventory_items")
      .select("id, unit, item_kind, is_active, presentation_quantity")
      .eq("id", sourceId)
      .single();
    if (error || !data) return { status: "error", message: error?.message ?? "Ingrediente no encontrado." };
    if (!data.is_active || data.item_kind !== "ingredient" || data.presentation_quantity !== null) {
      return { status: "error", message: "La base comprada debe ser un ingrediente activo sin presentacion comercial." };
    }
    baseUnit = canonicalStockUnit(data.unit);
  } else {
    const { data, error } = await supabase.from("preparations").select("id, base_unit, is_active").eq("id", sourceId).single();
    if (error || !data) return { status: "error", message: error?.message ?? "Preparacion no encontrada." };
    if (!data.is_active) return { status: "error", message: "Selecciona una preparacion activa." };
    baseUnit = canonicalStockUnit(data.base_unit);
  }

  if (canonicalStockUnit(displayUnit) !== baseUnit) {
    return { status: "error", message: "La unidad no es compatible con el componente base." };
  }

  let alternativePreparationQuantityBase: number | null = null;
  let alternativePreparationUnit: string | null = null;
  if (alternativePreparationId) {
    if (alternativeQuantity <= 0) return { status: "error", message: "Ingresa la cantidad de masa producida alternativa." };
    const { data, error } = await supabase.from("preparations").select("id, base_unit, is_active").eq("id", alternativePreparationId).single();
    if (error || !data?.is_active) return { status: "error", message: error?.message ?? "La masa producida alternativa no esta disponible." };
    alternativePreparationUnit = canonicalStockUnit(data.base_unit);
    if (canonicalStockUnit(alternativeDisplayUnit) !== alternativePreparationUnit) return { status: "error", message: "La unidad de la masa producida alternativa no es compatible." };
    alternativePreparationQuantityBase = convertStockQuantity(alternativeQuantity, alternativeDisplayUnit, alternativePreparationUnit as StockUnit);
  }

  const {
    data: { user }
  } = await supabase.auth.getUser();
  const quantityBase = convertStockQuantity(quantity, displayUnit, baseUnit);
  const { data: existing, error: existingError } = await supabase
    .from("pizza_size_base_sources")
    .select("id")
    .eq("pizza_size_id", pizzaSizeId)
    .maybeSingle();
  if (existingError) return { status: "error", message: existingError.message };

  const payload = {
    pizza_size_id: pizzaSizeId,
    source_kind: sourceKind,
    inventory_item_id: sourceKind === "inventory_item" ? sourceId : null,
    source_preparation_id: sourceKind === "preparation" ? sourceId : null,
    quantity_base: quantityBase,
    unit: baseUnit,
    display_quantity: quantity,
    display_unit: displayUnit,
    alternative_preparation_id: alternativePreparationId || null,
    alternative_preparation_quantity_base: alternativePreparationQuantityBase,
    alternative_preparation_unit: alternativePreparationUnit,
    is_active: true,
    updated_by: user?.id ?? null,
    updated_at: new Date().toISOString()
  };

  const { error } = existing
    ? await supabase.from("pizza_size_base_sources").update(payload).eq("id", existing.id)
    : await supabase.from("pizza_size_base_sources").insert({ ...payload, created_by: user?.id ?? null });

  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Base por tamano guardada correctamente." };
}

export async function savePizzaSizeComponentQuantities(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const rawRows = getString(formData, "rows");
  let rows: Array<{ pizza_size_id?: string; source_kind?: string; source_id?: string; unit?: string; quantity_base?: string }>;
  try {
    rows = JSON.parse(rawRows || "[]") as Array<{ pizza_size_id?: string; source_kind?: string; source_id?: string; unit?: string; quantity_base?: string }>;
  } catch {
    return { status: "error", message: "Los gramajes enviados no son validos." };
  }

  const normalizedRows = rows.map((row) => ({
    pizza_size_id: row.pizza_size_id ?? "",
    source_kind: row.source_kind ?? "",
    source_id: row.source_id ?? "",
    unit: row.unit ?? "",
    quantity_base: parseColombianDecimal(String(row.quantity_base ?? ""))
  }));
  if (normalizedRows.some((row) => !row.pizza_size_id || !row.source_id || !["inventory_item", "preparation"].includes(row.source_kind) || !["g", "ml", "unit"].includes(row.unit) || row.quantity_base === null || row.quantity_base < 0)) {
    return { status: "error", message: "Cada gramaje configurado debe tener una cantidad igual o mayor que cero y una unidad base valida." };
  }

  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("save_pizza_size_component_quantities", {
    p_rows: normalizedRows.map((row) => ({ ...row, quantity_base: row.quantity_base }))
  });
  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Gramajes por tamano guardados correctamente." };
}

async function savePizzaAdditionRelations(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  additionId: string,
  sizes: Array<PizzaAdditionSizeInput & { quantity_base: number; base_unit: string }>,
  flavorIds: string[],
  categoryIds: string[]
) {
  const [sizesDelete, flavorsDelete, categoriesDelete] = await Promise.all([
    supabase.from("pizza_addition_sizes").delete().eq("addition_id", additionId),
    supabase.from("pizza_addition_flavors").delete().eq("addition_id", additionId),
    supabase.from("pizza_addition_categories").delete().eq("addition_id", additionId)
  ]);
  const deleteError = sizesDelete.error ?? flavorsDelete.error ?? categoriesDelete.error;
  if (deleteError) throw new Error(deleteError.message);

  if (sizes.length > 0) {
    const { error } = await supabase.from("pizza_addition_sizes").insert(
      sizes.map((item) => ({
        addition_id: additionId,
        pizza_size_id: item.pizza_size_id,
        quantity_base: item.quantity_base,
        unit: item.base_unit,
        display_quantity: item.quantity,
        display_unit: item.unit,
        price_cop: item.price_cop
      }))
    );
    if (error) throw new Error(error.message);
  }

  if (flavorIds.length > 0) {
    const { error } = await supabase.from("pizza_addition_flavors").insert(flavorIds.map((flavor_id) => ({ addition_id: additionId, flavor_id })));
    if (error) throw new Error(error.message);
  }

  if (categoryIds.length > 0) {
    const { error } = await supabase
      .from("pizza_addition_categories")
      .insert(categoryIds.map((menu_category_id) => ({ addition_id: additionId, menu_category_id })));
    if (error) throw new Error(error.message);
  }
}

async function recalculateInventoryItem(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, inventoryItemId: string) {
  const { data: lines, error } = await supabase
    .from("purchase_items")
    .select("quantity, line_total_cop")
    .eq("inventory_item_id", inventoryItemId);

  if (error) throw new Error(error.message);

  const quantity = (lines ?? []).reduce((sum, line) => sum + Number(line.quantity ?? 0), 0);
  const total = (lines ?? []).reduce((sum, line) => sum + Number(line.line_total_cop ?? 0), 0);
  const average = quantity > 0 ? Math.round((total / quantity) * 100) / 100 : 0;

  const { error: updateError } = await supabase
    .from("inventory_items")
    .update({ current_quantity: quantity, average_cost_cop: average })
    .eq("id", inventoryItemId);

  if (updateError) throw new Error(updateError.message);
}

export async function saveInventoryItem(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const itemKind = getInventoryItemKind(formData);
  const productName = upperText(getOptionalString(formData, "name")) ?? "";

  if (!itemKind) return { status: "error", message: "Selecciona un tipo de producto." };
  if (!productName) return { status: "error", message: "Ingresa el nombre del producto." };

  const { data: existingItems, error: existingItemsError } = await supabase
    .from("inventory_items")
    .select("id, name")
    .is("presentation_quantity", null);

  if (existingItemsError) return { status: "error", message: existingItemsError.message };

  const normalizedName = normalizeMasterText(productName);
  const duplicateItem = (existingItems ?? []).find((item) => item.id !== id && normalizeMasterText(item.name ?? "") === normalizedName);
  if (duplicateItem) return { status: "error", message: "Ya existe un producto con ese nombre." };

  const payload: {
    name: string;
    unit: string;
    item_kind: "ingredient" | "sale_product" | "supply";
    purchase_mode: "total_weight" | "packages";
    is_active: boolean;
    category_id?: string | null;
    brand_id?: string | null;
    image_url?: string | null;
    presentation_quantity: number | null;
    presentation_unit: string | null;
  } = {
    name: productName,
    unit: getStockUnit(formData),
    item_kind: itemKind,
    purchase_mode: getPurchaseMode(formData),
    is_active: getBoolean(formData, "is_active"),
    presentation_quantity: null,
    presentation_unit: null
  };

  if (formData.has("category_id")) payload.category_id = getOptionalString(formData, "category_id");
  if (formData.has("brand_id")) payload.brand_id = getOptionalString(formData, "brand_id");

  const imageFile = getFormFile(formData, "product_image");
  const shouldRemoveImage = getString(formData, "remove_image") === "1";
  if (imageFile) {
    try {
      payload.image_url = await uploadProductImage(supabase, imageFile);
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : "No se pudo subir la foto." };
    }
  } else if (shouldRemoveImage) {
    payload.image_url = null;
  }

  const result = id
    ? await supabase.from("inventory_items").update(payload).eq("id", id)
    : await supabase.from("inventory_items").insert({ ...payload, current_quantity: 0, average_cost_cop: 0 });

  if (result.error) return { status: "error", message: result.error.message };
  revalidateInventory();
  return { status: "success", message: "Guardado correctamente" };
}

export type CommercialInventoryReference = {
  id: string;
  name: string;
  sku: string | null;
  unit: "g" | "kg" | "ml" | "l" | "unit";
  item_kind: "ingredient" | "sale_product" | "supply" | null;
  purchase_mode: "total_weight" | "packages" | null;
  brand_id: string | null;
  presentation_quantity: number | null;
  presentation_unit: "g" | "kg" | "ml" | "l" | "unit" | null;
  is_active: boolean;
};

export type CommercialCodeLookupResult =
  | { status: "found"; message: string; code: string; association_id: string; symbology: string; reference: CommercialInventoryReference }
  | { status: "not_found"; message: string; code: string }
  | { status: "error"; message: string };

async function currentUserCan(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, permission: string) {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return false;
  const { data, error } = await supabase.rpc("current_user_has_permission", { p_permission_code: permission });
  if (error) throw new Error(error.message);
  return Boolean(data);
}

export async function lookupPurchaseCommercialCode(value: string): Promise<CommercialCodeLookupResult> {
  const code = value.trim();
  if (!code || code.length > 500) return { status: "error", message: "El código escaneado no es válido." };
  const supabase = await createServerSupabaseClient();
  try {
    const canRead = await Promise.all(["compras.view", "compras.create", "compras.edit"].map((permission) => currentUserCan(supabase, permission)));
    if (!canRead.some(Boolean)) return { status: "error", message: "No tienes permiso para consultar códigos comerciales desde Compras." };
    const { data, error } = await supabase
      .from("inventory_item_commercial_codes")
      .select("id, code, symbology, inventory_items!inner(id, name, sku, unit, item_kind, purchase_mode, brand_id, presentation_quantity, presentation_unit, is_active)")
      .eq("code", code)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return { status: "not_found", message: "Código no registrado.", code };
    const reference = data.inventory_items as unknown as CommercialInventoryReference;
    if (!reference.is_active) return { status: "error", message: "El código está asociado a una referencia inactiva. Corrígela desde Productos." };
    return { status: "found", message: "Referencia identificada.", code, association_id: data.id, symbology: data.symbology, reference };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo consultar el código." };
  }
}

export async function saveCommercialCodeAssociation(input: { code: string; inventory_item_id: string; symbology?: string; confirmed_reassignment?: boolean }): Promise<{ status: "success" | "error" | "confirmation_required"; message: string; association_id?: string; current_reference?: CommercialInventoryReference }> {
  const code = input.code.trim();
  const referenceId = input.inventory_item_id.trim();
  if (!code || code.length > 500 || !referenceId) return { status: "error", message: "Selecciona una referencia e ingresa un código válido." };
  const supabase = await createServerSupabaseClient();
  try {
    const [canEditProducts, canCreatePurchase, canEditPurchase] = await Promise.all([
      currentUserCan(supabase, "productos.edit"),
      currentUserCan(supabase, "compras.create"),
      currentUserCan(supabase, "compras.edit")
    ]);
    if (!canEditProducts && !canCreatePurchase && !canEditPurchase) return { status: "error", message: "No tienes permiso para asociar códigos comerciales." };

    const { data: reference, error: referenceError } = await supabase.from("inventory_items").select("id, is_active").eq("id", referenceId).maybeSingle();
    if (referenceError) throw new Error(referenceError.message);
    if (!reference?.is_active) return { status: "error", message: "La referencia seleccionada no existe o está inactiva." };

    const { data: existing, error: lookupError } = await supabase
      .from("inventory_item_commercial_codes")
      .select("id, inventory_item_id, symbology, inventory_items!inner(id, name, sku, unit, item_kind, purchase_mode, brand_id, presentation_quantity, presentation_unit, is_active)")
      .eq("code", code)
      .maybeSingle();
    if (lookupError) throw new Error(lookupError.message);
    if (existing?.inventory_item_id === referenceId) return { status: "success", message: "El código ya está asociado a esta referencia.", association_id: existing.id };
    if (existing) {
      if (!input.confirmed_reassignment) return { status: "confirmation_required", message: "Este código ya identifica otra referencia. Confirma explícitamente el cambio.", association_id: existing.id, current_reference: existing.inventory_items as unknown as CommercialInventoryReference };
      if (!canEditProducts) return { status: "error", message: "Solo un usuario con permiso de edición de Productos puede corregir una asociación existente." };
      const { data, error } = await supabase.from("inventory_item_commercial_codes").update({ inventory_item_id: referenceId, symbology: input.symbology ?? existing.symbology, updated_by: (await supabase.auth.getUser()).data.user?.id }).eq("id", existing.id).select("id").single();
      if (error) throw new Error(error.message);
      revalidatePath("/panel/productos");
      return { status: "success", message: "Asociación corregida y registrada en auditoría.", association_id: data.id };
    }
    const { data, error } = await supabase.from("inventory_item_commercial_codes").insert({ code, inventory_item_id: referenceId, symbology: input.symbology ?? "unknown", created_by: (await supabase.auth.getUser()).data.user?.id, updated_by: (await supabase.auth.getUser()).data.user?.id }).select("id").single();
    if (error) throw new Error(error.message);
    revalidatePath("/panel/compras");
    revalidatePath("/panel/productos");
    return { status: "success", message: "Código comercial asociado.", association_id: data.id };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo guardar la asociación." };
  }
}

export async function deleteCommercialCodeAssociation(id: string): Promise<FormActionState> {
  const associationId = id.trim();
  if (!associationId) return { status: "error", message: "La asociación no es válida." };
  const supabase = await createServerSupabaseClient();
  try {
    if (!(await currentUserCan(supabase, "productos.edit"))) return { status: "error", message: "No tienes permiso para administrar códigos comerciales." };
    const { error } = await supabase.from("inventory_item_commercial_codes").delete().eq("id", associationId);
    if (error) throw new Error(error.message);
    revalidatePath("/panel/productos");
    revalidatePath("/panel/compras");
    return { status: "success", message: "Código comercial eliminado; la auditoría se conserva." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar la asociación." };
  }
}

export async function createInventoryItemWithCommercialCode(input: { name: string; item_kind: "ingredient" | "sale_product" | "supply"; unit: "g" | "kg" | "ml" | "l" | "unit"; purchase_mode: "total_weight" | "packages"; code: string; symbology?: string; brand_id?: string | null }): Promise<{ status: "success" | "error"; message: string; reference?: CommercialInventoryReference }> {
  const name = upperText(input.name);
  const code = input.code.trim();
  if (!name || !code) return { status: "error", message: "Completa el nombre del producto y el código comercial." };
  const supabase = await createServerSupabaseClient();
  try {
    if (!(await currentUserCan(supabase, "productos.create"))) return { status: "error", message: "No tienes permiso para crear productos." };
    const { data, error } = await supabase.rpc("create_inventory_item_with_commercial_code", {
      p_name: name,
      p_item_kind: input.item_kind,
      p_unit: input.unit,
      p_purchase_mode: input.purchase_mode,
      p_code: code,
      p_symbology: input.symbology ?? "unknown",
      p_brand_id: input.brand_id ?? null
    });
    if (error) throw new Error(error.message);
    const reference = data as unknown as CommercialInventoryReference;
    revalidateInventory();
    revalidatePath("/panel/productos");
    revalidatePath("/panel/compras");
    return { status: "success", message: "Producto creado y código asociado.", reference };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo crear el producto." };
  }
}

export async function saveProductCategoryInline(_previousState: CategoryActionState, formData: FormData): Promise<CategoryActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";

  if (!name) return { status: "error", message: "Ingresa el nombre de la categoria." };

  try {
    if (await hasDuplicateName(supabase, "product_categories", name, id)) {
      return { status: "error", message: "Esta categoria ya esta registrada." };
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la categoria." };
  }

  const payload = {
    name,
    description: upperText(getOptionalString(formData, "description")),
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };
  const query = id ? supabase.from("product_categories").update(payload).eq("id", id) : supabase.from("product_categories").insert(payload);
  const { data, error } = await query.select("id, name, is_active").single();

  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Categoria guardada correctamente", category: data };
}

export async function saveProductCategoryState(_previousState: CategoryActionState, formData: FormData): Promise<CategoryActionState> {
  return saveProductCategoryInline(_previousState, formData);
}

export async function saveBrandState(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";

  if (!name) return { status: "error", message: "Ingresa el nombre de la marca." };

  try {
    if (await hasDuplicateName(supabase, "brands", name, id)) return { status: "error", message: "Ya existe una marca con ese nombre." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la marca." };
  }

  const payload = {
    name,
    category: getOptionalString(formData, "category"),
    notes: getOptionalString(formData, "notes"),
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };
  const query = id ? supabase.from("brands").update(payload).eq("id", id) : supabase.from("brands").insert(payload);
  const { error } = await query;

  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Marca guardada correctamente." };
}

export async function saveSupplierState(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";

  if (!name) return { status: "error", message: "Ingresa el nombre del proveedor." };

  try {
    if (await hasDuplicateName(supabase, "suppliers", name, id)) return { status: "error", message: "Ya existe un proveedor con ese nombre." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el proveedor." };
  }

  const payload = {
    name,
    phone: getOptionalString(formData, "phone"),
    notes: getOptionalString(formData, "notes"),
    is_active: getBoolean(formData, "is_active")
  };
  const query = id ? supabase.from("suppliers").update(payload).eq("id", id) : supabase.from("suppliers").insert(payload);
  const { error } = await query;

  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Proveedor guardado correctamente." };
}

export async function saveMenuCategory(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";

  if (!name) return { status: "error", message: "Ingresa el nombre de la categoria." };

  try {
    if (await hasDuplicateName(supabase, "menu_categories", name, id)) {
      return { status: "error", message: "Esta categoria ya esta registrada." };
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la categoria." };
  }

  const payload = {
    name,
    description: getOptionalString(formData, "description"),
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };
  let query;
  try {
    query = id
      ? supabase.from("menu_categories").update(payload).eq("id", id)
      : supabase.from("menu_categories").insert({
          ...payload,
          sku: await reserveMenuSku(supabase, "menu_categories", name),
          sort_order: await nextMenuSortOrder(supabase, "menu_categories")
        });
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo generar el SKU." };
  }
  const { error } = await query;

  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Categoria guardada correctamente." };
}

export async function savePizzaSize(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";
  const diameterCm = getDecimal(formData, "diameter_cm");
  const slicesCount = getInteger(formData, "slices_count");

  if (!name) return { status: "error", message: "Ingresa el nombre del tamano." };
  if (diameterCm <= 0) return { status: "error", message: "Ingresa un diametro mayor a cero." };
  if (slicesCount <= 0) return { status: "error", message: "Ingresa el numero de porciones." };

  try {
    if (await hasDuplicateName(supabase, "pizza_sizes", name, id)) {
      return { status: "error", message: "Este tamano ya esta registrado." };
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el tamano." };
  }

  const payload = {
    name,
    diameter_cm: diameterCm,
    slices_count: slicesCount,
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };
  let query;
  try {
    query = id
      ? supabase.from("pizza_sizes").update(payload).eq("id", id)
      : supabase.from("pizza_sizes").insert({
          ...payload,
          sku: await reserveMenuSku(supabase, "pizza_sizes", name),
          sort_order: await nextMenuSortOrder(supabase, "pizza_sizes")
        });
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo generar el SKU." };
  }
  const { error } = await query;

  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Tamano guardado correctamente." };
}

export async function savePizzaFlavor(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";
  const ingredients = getFlavorIngredientInputs(formData);

  if (!name) return { status: "error", message: "Ingresa el nombre del sabor." };

  try {
    if (await hasDuplicateName(supabase, "pizza_flavors", name, id)) {
      return { status: "error", message: "Este sabor ya esta registrado." };
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el sabor." };
  }

  let imageUrl = getOptionalString(formData, "existing_image_url");
  const previousImageUrl = imageUrl;
  if (getString(formData, "remove_image") === "1") {
    imageUrl = null;
  }

  const imageFile = getFormFile(formData, "flavor_image");
  if (imageFile) {
    try {
      imageUrl = await uploadProductImage(supabase, imageFile, "sabores");
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : "No se pudo subir la foto." };
    }
  }

  const payload = {
    name,
    commercial_description: getOptionalString(formData, "commercial_description") ?? "",
    image_url: imageUrl,
    allows_half_and_half: getBoolean(formData, "allows_half_and_half"),
    menu_category_id: getOptionalString(formData, "menu_category_id"),
    allergens: upperText(getOptionalString(formData, "allergens")),
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };
  let query;
  try {
    query = id
      ? supabase.from("pizza_flavors").update(payload).eq("id", id)
      : supabase.from("pizza_flavors").insert({
          ...payload,
          sku: await reserveMenuSku(supabase, "pizza_flavors", name),
          sort_order: await nextMenuSortOrder(supabase, "pizza_flavors")
        });
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo generar el SKU." };
  }
  const { data, error } = await query.select("id").single();

  if (error) return { status: "error", message: error.message };
  try {
    await saveFlavorIngredients(supabase, data.id, ingredients);
    if (previousImageUrl && previousImageUrl !== imageUrl) {
      await removeStoredImageIfUnreferenced(supabase, previousImageUrl);
    }
  } catch (saveError) {
    return { status: "error", message: saveError instanceof Error ? saveError.message : "No se pudieron guardar los ingredientes." };
  }
  revalidateInventory();
  return { status: "success", message: "Sabor guardado correctamente." };
}

export async function savePosPizzaImage(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "menu.pizzas");

  const flavorId = getString(formData, "flavor_id");
  if (!flavorId) return { status: "error", message: "Selecciona una pizza." };

  const { data: flavor, error: flavorError } = await supabase.from("pizza_flavors").select("pos_image_url").eq("id", flavorId).single();
  if (flavorError || !flavor) return { status: "error", message: flavorError?.message ?? "La pizza no existe." };

  const removeImage = getBoolean(formData, "remove_pos_image");
  const imageFile = getFormFile(formData, "pos_pizza_image");
  if (!removeImage && !imageFile) return { status: "error", message: "Selecciona una foto o indica que deseas restablecerla." };

  let imageUrl: string | null = removeImage ? null : flavor.pos_image_url;
  try {
    if (imageFile) imageUrl = await uploadPosPizzaImage(supabase, imageFile);
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo subir la foto." };
  }

  const { error } = await supabase.from("pizza_flavors").update({ pos_image_url: imageUrl, updated_at: new Date().toISOString() }).eq("id", flavorId);
  if (error) {
    if (imageFile && imageUrl) await supabase.storage.from(productImageBucket).remove([imageUrl]);
    return { status: "error", message: error.message };
  }

  if (flavor.pos_image_url && flavor.pos_image_url !== imageUrl && flavor.pos_image_url.startsWith("pos-pizzas/")) {
    await supabase.storage.from(productImageBucket).remove([flavor.pos_image_url]);
  }
  revalidatePath("/panel/pedidos/nuevo");
  return { status: "success", message: removeImage ? "Foto interna restablecida." : "Foto interna actualizada." };
}

type PosProductViewSettingsInput = {
  showCost: boolean;
  showStock: boolean;
  showSoldOut: boolean;
  showSearch: boolean;
  showPizzaPhoto: boolean;
  showPizzaFlavor: boolean;
  showPizzaCategory: boolean;
  showPizzaPrice: boolean;
  showPrintPreview: boolean;
  cashViewMode: "floating" | "section";
};

function parsePosProductViewSettings(value: unknown): PosProductViewSettingsInput | null {
  if (!value || typeof value !== "object") return null;
  const settings = value as Record<string, unknown>;
  const keys = ["showCost", "showStock", "showSoldOut", "showPizzaPhoto", "showPizzaFlavor", "showPizzaCategory", "showPizzaPrice"] as const;
  if (keys.some((key) => typeof settings[key] !== "boolean")) return null;
  return {
    showCost: settings.showCost as boolean,
    showStock: settings.showStock as boolean,
    showSoldOut: settings.showSoldOut as boolean,
    showSearch: typeof settings.showSearch === "boolean" ? settings.showSearch : true,
    showPizzaPhoto: settings.showPizzaPhoto as boolean,
    showPizzaFlavor: settings.showPizzaFlavor as boolean,
    showPizzaCategory: settings.showPizzaCategory as boolean,
    showPizzaPrice: settings.showPizzaPrice as boolean,
    showPrintPreview: typeof settings.showPrintPreview === "boolean" ? settings.showPrintPreview : true,
    cashViewMode: settings.cashViewMode === "section" ? "section" : "floating"
  };
}

export async function savePosProductViewSettings(value: unknown): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const user = await requireUserPermission(supabase, "pedidos");
  const settings = parsePosProductViewSettings(value);
  if (!settings) return { status: "error", message: "La configuración visual no es válida." };

  const { error } = await supabase
    .from("pos_user_product_view_settings")
    .upsert({ profile_id: user.id, settings }, { onConflict: "profile_id" });
  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Configuración guardada." };
}

export async function savePizzaAddition(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const alternateName = upperText(getOptionalString(formData, "alternate_name"));
  const useAlternateName = getBoolean(formData, "use_alternate_name");
  const sourceKind = getString(formData, "source_kind");
  const sourceId = getString(formData, "source_id");
  const maxAllowed = getInteger(formData, "max_allowed", 1);
  const sizeInputs = getPizzaAdditionSizeInputs(formData);
  const flavorIds = getJsonStringArray(formData, "compatible_flavor_ids");
  const categoryIds = getJsonStringArray(formData, "compatible_category_ids");

  if (sourceKind !== "inventory_item") return { status: "error", message: "Selecciona un ingrediente valido." };
  if (!sourceId) return { status: "error", message: "Selecciona el ingrediente que consume la adicion." };
  if (maxAllowed <= 0) return { status: "error", message: "El maximo permitido debe ser mayor a cero." };
  if (sizeInputs.length === 0) return { status: "error", message: "Configura cantidad y precio para al menos un tamano." };

  let baseUnit = "unit";
  const { data: ingredient, error: ingredientError } = await supabase
    .from("inventory_items")
    .select("id, name, unit, item_kind, is_active, presentation_quantity")
    .eq("id", sourceId)
    .single();
  if (ingredientError || !ingredient) return { status: "error", message: ingredientError?.message ?? "Ingrediente no encontrado." };
  if (!ingredient.is_active || ingredient.item_kind !== "ingredient" || ingredient.presentation_quantity !== null) {
    return { status: "error", message: "Las adiciones solo pueden consumir ingredientes activos." };
  }
  baseUnit = canonicalStockUnit(ingredient.unit);

  const name = useAlternateName && alternateName ? alternateName : upperText(ingredient.name) ?? "";
  if (!name) return { status: "error", message: "Selecciona el ingrediente de la adicion." };

  const { data: existingAdditions, error: existingAdditionsError } = await supabase
    .from("pizza_additions")
    .select("id, name")
    .eq("inventory_item_id", sourceId);
  if (existingAdditionsError) return { status: "error", message: existingAdditionsError.message };
  const normalizedAdditionName = normalizeMasterText(name);
  const duplicateAddition = (existingAdditions ?? []).find((addition) => addition.id !== id && normalizeMasterText(addition.name ?? "") === normalizedAdditionName);
  if (duplicateAddition) {
    return { status: "error", message: "Ya existe una adicion con este ingrediente y nombre mostrado." };
  }

  const normalizedSizes: Array<PizzaAdditionSizeInput & { quantity_base: number; base_unit: string }> = [];
  try {
    for (const item of sizeInputs) {
      const submittedUnit = ["g", "kg", "ml", "l", "unit"].includes(item.unit) ? item.unit : "unit";
      if (canonicalStockUnit(submittedUnit) !== baseUnit) throw new Error("Hay una unidad incompatible con el ingrediente seleccionado.");
      const quantityBase = convertStockQuantity(Number(item.quantity), submittedUnit, baseUnit);
      normalizedSizes.push({
        ...item,
        unit: submittedUnit,
        price_cop: Math.max(0, Number(item.price_cop ?? 0)),
        quantity_base: quantityBase,
        base_unit: baseUnit
      });
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "Hay una unidad incompatible." };
  }

  const payload = {
    name,
    source_kind: "inventory_item",
    inventory_item_id: sourceId,
    source_preparation_id: null,
    max_allowed: maxAllowed,
    is_active: getBoolean(formData, "is_active"),
    is_available: getBoolean(formData, "is_available"),
    updated_at: new Date().toISOString()
  };
  const query = id
    ? supabase.from("pizza_additions").update(payload).eq("id", id)
    : supabase.from("pizza_additions").insert({
        ...payload,
        sku: await reserveMenuSku(supabase, "pizza_additions", name),
        sort_order: await nextMenuSortOrder(supabase, "pizza_additions")
      });
  const { data, error } = await query.select("id").single();
  if (error) return { status: "error", message: error.message };

  try {
    await savePizzaAdditionRelations(supabase, data.id, normalizedSizes, flavorIds, categoryIds);
  } catch (saveError) {
    return { status: "error", message: saveError instanceof Error ? saveError.message : "No se pudieron guardar los detalles de la adicion." };
  }

  revalidateInventory();
  return { status: "success", message: "Adicion guardada correctamente." };
}

export async function savePizzaPrice(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const flavorId = getString(formData, "flavor_id");
  const sizeId = getString(formData, "size_id");
  const salePriceCop = getInteger(formData, "sale_price_cop", 0);
  const estimatedCostCop = getMachineDecimal(formData, "estimated_cost_cop", 0);
  const marginPercent = getMachineDecimal(formData, "margin_percent", 0);
  const supabase = await createServerSupabaseClient();

  if (!flavorId) return { status: "error", message: "Selecciona un sabor." };
  if (!sizeId) return { status: "error", message: "Selecciona un tamano." };
  if (salePriceCop <= 0) return { status: "error", message: "Ingresa el precio de venta." };
  const { data: flavor, error: flavorError } = await supabase.from("pizza_flavors").select("id, is_active").eq("id", flavorId).single();
  if (flavorError || !flavor?.is_active) return { status: "error", message: flavorError?.message ?? "Selecciona un sabor activo." };
  const { data: size, error: sizeError } = await supabase.from("pizza_sizes").select("id, is_active").eq("id", sizeId).single();
  if (sizeError || !size?.is_active) return { status: "error", message: sizeError?.message ?? "Selecciona un tamano activo." };

  const { data: baseSources, error: baseSourceError } = await supabase
    .from("pizza_size_base_sources")
    .select("pizza_size_id, source_kind, inventory_item_id, source_preparation_id, is_active")
    .eq("is_active", true);
  if (baseSourceError) return { status: "error", message: baseSourceError.message };
  const baseSource = (baseSources ?? []).find((source) => source.pizza_size_id === sizeId);
  if (!baseSource) return { status: "error", message: "Configura la base comun para este tamano antes de guardar el precio." };
  const baseSourceId = baseSource.source_kind === "inventory_item" ? baseSource.inventory_item_id : baseSource.source_preparation_id;
  if (!baseSourceId) return { status: "error", message: "La base comun del tamano no es valida." };
  const [flavorIngredientsResult, quantityRowsResult] = await Promise.all([
    supabase.from("pizza_flavor_ingredients").select("source_kind, inventory_item_id, source_preparation_id").eq("flavor_id", flavorId),
    supabase.from("pizza_size_component_quantities").select("source_kind, inventory_item_id, source_preparation_id, quantity_base").eq("pizza_size_id", sizeId)
  ]);
  if (flavorIngredientsResult.error) return { status: "error", message: flavorIngredientsResult.error.message };
  if (quantityRowsResult.error) return { status: "error", message: quantityRowsResult.error.message };
  const reservedBaseKeys = new Set(
    (baseSources ?? []).map((source) => `${source.source_kind}:${source.source_kind === "inventory_item" ? source.inventory_item_id : source.source_preparation_id}`)
  );
  const quantityByKey = new Map(
    (quantityRowsResult.data ?? []).map((row) => [
      `${row.source_kind}:${row.source_kind === "inventory_item" ? row.inventory_item_id : row.source_preparation_id}`,
      Number(row.quantity_base ?? 0)
    ])
  );
  const missingQuantity = (flavorIngredientsResult.data ?? []).some((ingredient) => {
    const key = `${ingredient.source_kind}:${ingredient.source_kind === "inventory_item" ? ingredient.inventory_item_id : ingredient.source_preparation_id}`;
    return !reservedBaseKeys.has(key) && (quantityByKey.get(key) ?? 0) <= 0;
  });
  if (missingQuantity) return { status: "error", message: "Configura los gramajes globales de todos los ingredientes del sabor para este tamano." };
  const { data: duplicate, error: duplicateError } = await supabase
    .from("pizza_price_configs")
    .select("id")
    .eq("flavor_id", flavorId)
    .eq("size_id", sizeId)
    .maybeSingle();
  if (duplicateError) return { status: "error", message: duplicateError.message };
  if (duplicate && duplicate.id !== id) return { status: "error", message: "Ya existe un precio para este sabor y tamano." };

  const {
    data: { user }
  } = await supabase.auth.getUser();

  const payload = {
    flavor_id: flavorId,
    size_id: sizeId,
    sale_price_cop: salePriceCop,
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };
  let query;
  try {
    query = id
      ? supabase.from("pizza_price_configs").update(payload).eq("id", id)
      : supabase.from("pizza_price_configs").insert({
          ...payload,
          sku: await reservePizzaPriceSku(supabase, flavorId, sizeId),
          created_by: user?.id ?? null
        });
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo generar el SKU." };
  }
  const { data: savedConfig, error } = await query.select("id").single();
  if (error) return { status: "error", message: error.message };

  try {
    const { error: syncError } = await supabase.rpc("sync_pizza_price_components_for_config", { p_price_config_id: savedConfig.id });
    if (syncError) throw new Error(syncError.message);
    const { error: historyError } = await supabase.from("pizza_price_history").insert({
      price_config_id: savedConfig.id,
      estimated_cost_cop: estimatedCostCop > 0 ? estimatedCostCop : null,
      sale_price_cop: salePriceCop,
      margin_percent: marginPercent > 0 ? marginPercent : null,
      created_by: user?.id ?? null
    });
    if (historyError) throw new Error(historyError.message);
  } catch (saveError) {
    return { status: "error", message: saveError instanceof Error ? saveError.message : "No se pudo guardar la receta del precio." };
  }

  revalidateInventory();
  return { status: "success", message: "Precio guardado correctamente." };
}

export async function saveSaleProductPrice(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  const salePriceCop = getInteger(formData, "sale_price_cop", 0);
  const currentCostCop = getMachineDecimal(formData, "current_cost_cop", 0);
  const saleIsEnabled = getBoolean(formData, "sale_is_enabled");
  const supabase = await createServerSupabaseClient();

  if (!id) return { status: "error", message: "Referencia no valida." };
  if (salePriceCop <= 0) return { status: "error", message: "Ingresa un precio de venta mayor que cero." };

  const { data: reference, error: referenceError } = await supabase
    .from("pos_sale_product_references")
    .select("id, sale_price_cop, sale_is_enabled")
    .eq("id", id)
    .maybeSingle();

  if (referenceError) return { status: "error", message: referenceError.message };
  if (!reference) return { status: "error", message: "La referencia no esta disponible para configurar precio." };

  const {
    data: { user }
  } = await supabase.auth.getUser();

  const { error: updateError } = await supabase
    .from("inventory_items")
    .update({
      sale_price_cop: salePriceCop,
      sale_is_enabled: saleIsEnabled
    })
    .eq("id", id);

  if (updateError) return { status: "error", message: updateError.message };

  const { error: historyError } = await supabase.from("sale_product_price_history").insert({
    inventory_item_id: id,
    previous_price_cop: Number(reference.sale_price_cop ?? 0),
    new_price_cop: salePriceCop,
    cost_cop: currentCostCop > 0 ? currentCostCop : null,
    sale_is_enabled: saleIsEnabled,
    created_by: user?.id ?? null
  });

  if (historyError) return { status: "error", message: historyError.message };

  revalidateInventory();
  return { status: "success", message: "Precio de producto guardado correctamente." };
}

type ComboGroupInput = {
  id?: string | null;
  name?: string;
  group_kind?: "pizza" | "sale_product";
  quantity_to_choose?: number;
  is_required?: boolean;
  pizza_size_id?: string | null;
  allow_all_flavors?: boolean;
  sort_order?: number;
  options?: Array<{
    id?: string | null;
    pizza_flavor_id?: string | null;
    inventory_item_id?: string | null;
    is_active?: boolean;
    sort_order?: number;
  }>;
};

type ComboVariantInput = {
  id?: string | null;
  name?: string;
  sale_price_cop?: number;
  sort_order?: number;
  is_active?: boolean;
  groups?: ComboGroupInput[];
};

function parseComboGroups(rawValue: string) {
  try {
    const parsed = JSON.parse(rawValue) as ComboGroupInput[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((group, groupIndex) => ({
      id: group.id || null,
      name: upperText(String(group.name ?? "").trim()) ?? "",
      group_kind: group.group_kind === "sale_product" ? "sale_product" as const : "pizza" as const,
      quantity_to_choose: Math.max(1, Math.round(Number(group.quantity_to_choose ?? 1))),
      is_required: group.is_required !== false,
      pizza_size_id: group.group_kind === "sale_product" ? null : group.pizza_size_id || null,
      allow_all_flavors: group.group_kind === "pizza" ? Boolean(group.allow_all_flavors) : false,
      sort_order: Number.isFinite(Number(group.sort_order)) ? Number(group.sort_order) : groupIndex,
      options: Array.isArray(group.options)
        ? group.options.map((option, optionIndex) => ({
            id: option.id || null,
            pizza_flavor_id: option.pizza_flavor_id || null,
            inventory_item_id: option.inventory_item_id || null,
            is_active: option.is_active !== false,
            sort_order: Number.isFinite(Number(option.sort_order)) ? Number(option.sort_order) : optionIndex
          }))
        : []
    }));
  } catch {
    return [];
  }
}

function parseComboVariants(rawValue: string) {
  try {
    const parsed = JSON.parse(rawValue) as ComboVariantInput[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((variant, variantIndex) => ({
      id: variant.id || null,
      name: upperText(String(variant.name ?? `GRUPO ${variantIndex + 1}`).trim()),
      sale_price_cop: Math.max(0, Math.round(Number(variant.sale_price_cop ?? 0))),
      sort_order: Number.isFinite(Number(variant.sort_order)) ? Number(variant.sort_order) : variantIndex,
      is_active: variant.is_active !== false,
      groups: parseComboGroups(JSON.stringify(variant.groups ?? []))
    }));
  } catch {
    return [];
  }
}

export async function saveComboConfig(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return { status: "error", message: "Debes iniciar sesion." };

  const id = getString(formData, "id");
  const name = upperText(getString(formData, "name"));
  const description = upperText(getOptionalString(formData, "description"));
  const sortOrder = getInteger(formData, "sort_order", 0);
  const isActive = getBoolean(formData, "is_active");
  const variants = parseComboVariants(getString(formData, "variants_payload"));
  const imageFile = getFormFile(formData, "image");

  if (!name) return { status: "error", message: "Ingresa el nombre del combo." };
  if (variants.length === 0) return { status: "error", message: "Configura al menos un grupo de precio." };
  if (variants.some((variant) => !variant.name || variant.sale_price_cop <= 0)) return { status: "error", message: "Cada grupo de sabores necesita nombre y precio fijo." };
  for (const variant of variants) {
    if (variant.groups.length === 0) return { status: "error", message: `${variant.name} no tiene componentes.` };
    for (const group of variant.groups) {
      if (!group.name) return { status: "error", message: "Cada componente debe tener nombre." };
      if (group.group_kind === "pizza" && !group.pizza_size_id) return { status: "error", message: `Selecciona el tamano para ${group.name}.` };
      if (!group.allow_all_flavors && group.options.length < group.quantity_to_choose) return { status: "error", message: `${group.name} no tiene suficientes opciones.` };
      if (group.group_kind === "sale_product" && group.options.length < group.quantity_to_choose) return { status: "error", message: `${group.name} no tiene suficientes productos.` };
    }
  }

  try {
    const previous = id
      ? await supabase.from("combo_configs").select("image_url, sku").eq("id", id).maybeSingle()
      : { data: null, error: null };
    if (previous.error) return { status: "error", message: previous.error.message };

    let imageUrl = previous.data?.image_url ?? null;
    if (imageFile) imageUrl = await uploadProductImage(supabase, imageFile, "combos");

    let sku = previous.data?.sku ?? null;
    if (!id) {
      const { data: nextSku, error: skuError } = await supabase.rpc("reserve_combo_sku", { p_name: name });
      if (skuError) return { status: "error", message: skuError.message };
      sku = String(nextSku);
    }

    const comboResult = id
      ? await supabase
          .from("combo_configs")
          .update({ sku, name, description, image_url: imageUrl, sale_price_cop: Math.min(...variants.map((variant) => variant.sale_price_cop)), is_active: isActive, sort_order: sortOrder })
          .eq("id", id)
          .select("id")
          .single()
      : await supabase
          .from("combo_configs")
          .insert({ sku, name, description, image_url: imageUrl, sale_price_cop: Math.min(...variants.map((variant) => variant.sale_price_cop)), is_active: isActive, sort_order: sortOrder, created_by: user.id })
          .select("id")
          .single();
    if (comboResult.error) return { status: "error", message: comboResult.error.message };
    const comboId = comboResult.data.id;

    const { error: deleteGroupsError } = await supabase.from("combo_groups").delete().eq("combo_id", comboId);
    if (deleteGroupsError) return { status: "error", message: deleteGroupsError.message };
    const { error: deleteVariantsError } = await supabase.from("combo_variants").delete().eq("combo_config_id", comboId);
    if (deleteVariantsError) return { status: "error", message: deleteVariantsError.message };
    for (const variant of variants) {
      const variantResult = await supabase.from("combo_variants").insert({ combo_config_id: comboId, name: variant.name, sale_price_cop: variant.sale_price_cop, sort_order: variant.sort_order, is_active: variant.is_active }).select("id").single();
      if (variantResult.error) return { status: "error", message: variantResult.error.message };
      for (const group of variant.groups) {
        const groupResult = await supabase.from("combo_groups").insert({ combo_id: comboId, variant_id: variantResult.data.id, name: group.name, group_kind: group.group_kind, quantity_to_choose: group.quantity_to_choose, is_required: group.is_required, pizza_size_id: group.pizza_size_id, allow_all_flavors: group.allow_all_flavors, sort_order: group.sort_order }).select("id").single();
        if (groupResult.error) return { status: "error", message: groupResult.error.message };
        if (group.options.length > 0) {
          const optionResult = await supabase.from("combo_group_options").insert(group.options.map((option) => ({ group_id: groupResult.data.id, pizza_flavor_id: group.group_kind === "pizza" ? option.pizza_flavor_id : null, inventory_item_id: group.group_kind === "sale_product" ? option.inventory_item_id : null, is_active: option.is_active, sort_order: option.sort_order })));
          if (optionResult.error) return { status: "error", message: optionResult.error.message };
        }
      }
    }

    if (imageFile && previous.data?.image_url && previous.data.image_url !== imageUrl) await removeStoredImageIfUnreferenced(supabase, previous.data.image_url);
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo guardar el combo." };
  }

  revalidateInventory();
  return { status: "success", message: "Combo guardado correctamente." };
}

export async function deleteComboConfig(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Selecciona un combo valido." };

  const { count, error: countError } = await supabase.from("pos_order_combo_snapshots").select("id", { count: "exact", head: true }).eq("combo_config_id", id);
  if (countError) return { status: "error", message: countError.message };
  if ((count ?? 0) > 0) {
    const { error } = await supabase.from("combo_configs").update({ is_active: false }).eq("id", id);
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Combo inactivado porque ya tiene ventas historicas." };
  }

  const { data: combo, error: comboError } = await supabase.from("combo_configs").select("image_url").eq("id", id).maybeSingle();
  if (comboError) return { status: "error", message: comboError.message };
  const { error } = await supabase.from("combo_configs").delete().eq("id", id);
  if (error) return { status: "error", message: error.message };
  await removeStoredImageIfUnreferenced(supabase, combo?.image_url ?? null);
  revalidateInventory();
  return { status: "success", message: "Combo eliminado correctamente." };
}

function isComboCartItem(item: unknown): item is PosComboCartItem {
  return Boolean(item && typeof item === "object" && (item as { kind?: unknown }).kind === "combo");
}

function isComboComponentCartItem(item: unknown): item is PosComboComponentCartItem {
  if (!item || typeof item !== "object") return false;
  const record = item as { kind?: unknown; combo_instance_id?: unknown; combo_config_id?: unknown };
  return (record.kind === "pizza" || record.kind === "sale_product") && typeof record.combo_instance_id === "string" && typeof record.combo_config_id === "string";
}

async function expandComboItemsForPos(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  items: unknown[]
) {
  const expandedItems: unknown[] = [];
  const snapshots: Array<{
    combo_config_id: string;
    cart_line_key: string | null;
    sku: string | null;
    name: string;
    quantity: number;
    unit_price_cop: number;
    normal_price_cop: number;
    savings_cop: number;
    price_adjustment_cop: number;
    choices: PosComboCartChoice[];
  }> = [];
  const comboComponentItems = items.filter(isComboComponentCartItem);
  const processedComboComponentKeys = new Set<string>();

  for (const item of comboComponentItems) {
    if (!item.combo_instance_id || processedComboComponentKeys.has(item.combo_instance_id)) continue;
    const components = comboComponentItems.filter((component) => component.combo_instance_id === item.combo_instance_id);
    components.forEach((component) => processedComboComponentKeys.add(component.combo_instance_id!));
    const choices = Array.isArray(item.combo_choices) ? item.combo_choices : [];
    if (!item.combo_config_id || choices.length === 0) throw new Error("Selecciona las opciones del combo.");

    const { data: combo, error: comboError } = await supabase
      .from("combo_configs")
      .select("id, sku, name, sale_price_cop, is_active, combo_variants(id, name, sale_price_cop, is_active, combo_groups(id, name, group_kind, quantity_to_choose, is_required, pizza_size_id, sort_order, combo_group_options(id, pizza_flavor_id, inventory_item_id, is_active)))")
      .eq("id", item.combo_config_id)
      .maybeSingle();
    if (comboError) throw new Error(comboError.message);
    if (!combo || !combo.is_active) throw new Error("El combo ya no esta activo.");

    const allGroups = (combo.combo_variants ?? []).flatMap((candidate) =>
      (candidate.combo_groups ?? []).map((group) => ({ candidate, group }))
    );
    const selectedPizzaSources = choices.flatMap((choice) => {
      const found = allGroups.find(({ group }) => group.id === choice.group_id && group.group_kind === "pizza");
      return found ? [found] : [];
    });
    const variant = selectedPizzaSources.sort((left, right) => Number(right.candidate.sale_price_cop ?? 0) - Number(left.candidate.sale_price_cop ?? 0))[0]?.candidate;
    if (!variant) throw new Error("Selecciona las pizzas del combo.");
    const groups = Array.isArray(variant.combo_groups) ? variant.combo_groups : [];
    const expectedChoices: PosComboCartChoice[] = [];
    for (const group of groups) {
      const selected = group.group_kind === "pizza"
        ? choices.filter((choice) => allGroups.some(({ group: sourceGroup }) => sourceGroup.id === choice.group_id && sourceGroup.group_kind === "pizza" && Number(sourceGroup.sort_order ?? 0) === Number(group.sort_order ?? 0)))
        : choices.filter((choice) => choice.group_id === group.id);
      const selectedByPizzaSlot = group.group_kind === "pizza"
        ? selected.reduce((slots, choice) => {
            const sourceGroup = allGroups.find(({ group: candidate }) => candidate.id === choice.group_id)?.group;
            const slotOrder = Number(choice.pizza_slot_order ?? sourceGroup?.sort_order ?? group.sort_order ?? 0);
            slots.set(slotOrder, [...(slots.get(slotOrder) ?? []), choice]);
            return slots;
          }, new Map<number, PosComboCartChoice[]>())
        : new Map<number, PosComboCartChoice[]>();
      const halfSlots = new Set<number>();
      for (const [slotOrder, slotChoices] of selectedByPizzaSlot) {
        const isHalfSlot = slotChoices.length === 2 && slotChoices.every((choice) => choice.is_half === true);
        if (isHalfSlot) halfSlots.add(slotOrder);
      }
      const effectiveSelectedCount = group.group_kind === "pizza"
        ? [...selectedByPizzaSlot.values()].reduce((count, slotChoices) => count + (slotChoices.length === 2 && slotChoices.every((choice) => choice.is_half === true) ? 1 : slotChoices.length), 0)
        : selected.length;
      if (group.is_required && effectiveSelectedCount !== Number(group.quantity_to_choose ?? 1)) throw new Error(`Selecciona ${group.quantity_to_choose} opcion(es) en ${group.name}.`);
      if (group.group_kind === "pizza" && [...selectedByPizzaSlot.values()].some((slotChoices) => slotChoices.length > 2 || (slotChoices.length === 2 && !slotChoices.every((choice) => choice.is_half === true)))) {
        throw new Error(`Hay demasiadas opciones en ${group.name}.`);
      }
      if (group.group_kind !== "pizza" && selected.length > Number(group.quantity_to_choose ?? 1)) throw new Error(`Hay demasiadas opciones en ${group.name}.`);
      for (const slotOrder of halfSlots) {
        const slotChoices = selectedByPizzaSlot.get(slotOrder) ?? [];
        const flavorIds = slotChoices.map((choice) => choice.id).filter(Boolean);
        const { data: halfFlavors, error: halfFlavorsError } = await supabase
          .from("pizza_price_configs")
          .select("id, pizza_flavors(allows_half_and_half)")
          .in("id", flavorIds);
        if (halfFlavorsError) throw new Error(halfFlavorsError.message);
        const allAllowHalf = (halfFlavors ?? []).length === 2 && (halfFlavors ?? []).every((price) => {
          const flavor = Array.isArray(price.pizza_flavors) ? price.pizza_flavors[0] : price.pizza_flavors;
          return flavor?.allows_half_and_half === true;
        });
        if (!allAllowHalf) throw new Error("Los sabores seleccionados no permiten mitad y mitad.");
      }
      const resolvedChoices = await Promise.all(selected.map(async (choice) => {
        const sourceGroup = allGroups.find(({ group: candidate }) => candidate.id === choice.group_id)?.group ?? group;
        const option = (sourceGroup.combo_group_options ?? []).find((candidate: { id: string; is_active: boolean }) => candidate.id === choice.option_id && candidate.is_active);
        if (!option) throw new Error(`Una opcion de ${group.name} ya no esta disponible.`);
        if (group.group_kind === "pizza") {
          const { data: price, error: priceError } = await supabase
            .from("pizza_price_configs")
            .select("id, sale_price_cop")
            .eq("flavor_id", option.pizza_flavor_id)
            .eq("size_id", group.pizza_size_id)
            .eq("is_active", true)
            .maybeSingle();
          if (priceError) throw new Error(priceError.message);
          if (!price) throw new Error(`La pizza seleccionada en ${group.name} no tiene precio activo.`);
          const sourceVariant = allGroups.find(({ group: candidate }) => candidate.id === sourceGroup.id)?.candidate;
          return { ...choice, variant_id: sourceVariant?.id ?? variant.id, applied_variant_id: variant.id, applied_variant_name: variant.name, kind: "pizza" as const, id: price.id, unit_price_cop: Number(price.sale_price_cop ?? 0), pizza_slot_order: Number(choice.pizza_slot_order ?? sourceGroup.sort_order ?? 0), is_half: halfSlots.has(Number(choice.pizza_slot_order ?? sourceGroup.sort_order ?? 0)), line_key: choice.line_key };
        }
        const { data: product, error: productError } = await supabase
          .from("pos_sale_product_references")
          .select("id, sale_price_cop, sale_is_enabled")
          .eq("id", option.inventory_item_id)
          .maybeSingle();
        if (productError) throw new Error(productError.message);
        if (!product?.sale_is_enabled || Number(product.sale_price_cop ?? 0) <= 0) throw new Error(`El producto seleccionado en ${group.name} no esta vendible.`);
        return { ...choice, variant_id: variant.id, applied_variant_id: variant.id, applied_variant_name: variant.name, kind: "sale_product" as const, id: product.id, unit_price_cop: Number(product.sale_price_cop ?? 0), line_key: choice.line_key };
      }));
      expectedChoices.push(...resolvedChoices);
    }

    const expectedComponents = collapseComboPizzaHalfChoices(expectedChoices);
    const normalPriceCop = expectedComponents.reduce((sum, component) => sum + component.normal_price_cop, 0);
    const comboUnitPrice = Number(variant.sale_price_cop ?? combo.sale_price_cop ?? 0);
    const comboSavingsCop = Math.max(0, normalPriceCop - comboUnitPrice);
    const comboPriceAdjustmentCop = comboUnitPrice - normalPriceCop;
    const comboQuantity = Math.max(1, Math.round(Number(item.quantity ?? 1)));
    if (components.some((component) => Math.max(1, Math.round(Number(component.quantity ?? 1))) !== comboQuantity)) {
      throw new Error("Los componentes del combo deben conservar la misma cantidad.");
    }
    const weightedTotal = expectedComponents.reduce((sum, component) => sum + Math.max(1, component.normal_price_cop), 0);
    let allocated = 0;
    const expectedByLineKey = new Map<string, number>();
    expectedComponents.forEach((component, index) => {
      const isLast = index === expectedComponents.length - 1;
      const netPrice = isLast ? comboUnitPrice - allocated : Math.round((comboUnitPrice * Math.max(1, component.normal_price_cop)) / Math.max(1, weightedTotal));
      allocated += netPrice;
      if (component.primary.line_key) expectedByLineKey.set(component.primary.line_key, netPrice);
    });

    for (const [componentIndex, component] of components.entries()) {
      const expected = expectedComponents.find((choice) => choice.primary.line_key === component.line_key) ?? expectedComponents.find((choice) => choice.primary.kind === component.kind && choice.primary.id === component.id && choice.secondary_id === (component as { secondary_id?: string | null }).secondary_id);
      if (!expected) throw new Error("Los componentes del combo no coinciden con la configuracion vigente.");
      if (component.kind !== expected.primary.kind || component.id !== expected.primary.id || (component as { secondary_id?: string | null }).secondary_id !== expected.secondary_id) throw new Error("Los componentes del combo no coinciden con la configuracion vigente.");
      const netPrice = component.line_key && expectedByLineKey.has(component.line_key) ? expectedByLineKey.get(component.line_key)! : Math.max(0, Math.round(Number(component.unit_price_cop ?? 0)));
      const componentRecord = component as Record<string, unknown>;
      const componentNotes = typeof componentRecord.notes === "string" && componentRecord.notes ? componentRecord.notes : `COMBO ${combo.sku}`;
      expandedItems.push({
        ...componentRecord,
        combo_config_id: combo.id,
        combo_variant_id: variant.id,
        combo_normal_price_cop: normalPriceCop,
        combo_unit_price_cop: comboUnitPrice,
        combo_savings_cop: comboSavingsCop,
        combo_price_adjustment_cop: comboPriceAdjustmentCop,
        combo_is_primary: componentIndex === 0,
        unit_price_cop: netPrice,
        secondary_id: expected.secondary_id,
        notes: componentNotes
      });
    }

    snapshots.push({
      combo_config_id: combo.id,
      cart_line_key: item.combo_instance_id,
      sku: combo.sku,
      name: combo.name,
      quantity: comboQuantity,
      unit_price_cop: comboUnitPrice,
      normal_price_cop: normalPriceCop,
      savings_cop: comboSavingsCop,
      price_adjustment_cop: comboPriceAdjustmentCop,
      choices: expectedChoices.map((choice) => ({
        ...choice,
        combo_instance_id: item.combo_instance_id,
        component_line_keys: components.map((component) => component.line_key).filter(Boolean)
      })) as PosComboCartChoice[]
    });
  }

  for (const item of items) {
    if (isComboComponentCartItem(item)) continue;
    if (!isComboCartItem(item)) {
      expandedItems.push(item);
      continue;
    }

    const quantity = Math.max(1, Math.round(Number(item.quantity ?? 1)));
    const choices = Array.isArray(item.combo_choices) ? item.combo_choices : [];
    if (!item.id || choices.length === 0) throw new Error("Selecciona las opciones del combo.");

    const { data: combo, error: comboError } = await supabase
      .from("combo_configs")
      .select("id, sku, name, sale_price_cop, is_active, combo_variants(id, sale_price_cop, is_active, combo_groups(id, name, group_kind, quantity_to_choose, is_required, pizza_size_id, combo_group_options(id, pizza_flavor_id, inventory_item_id, is_active)))")
      .eq("id", item.id)
      .maybeSingle();
    if (comboError) throw new Error(comboError.message);
    if (!combo || !combo.is_active) throw new Error("El combo ya no esta activo.");

    const variant = (combo.combo_variants ?? []).find((candidate: { id: string }) => candidate.id === choices[0]?.variant_id) ?? combo.combo_variants?.[0];
    if (!variant) throw new Error("Selecciona un grupo de precio del combo.");
    const groups = Array.isArray(variant.combo_groups) ? variant.combo_groups : [];
    const expandedForCombo: Array<Record<string, unknown>> = [];
    const snapshotChoices: PosComboCartChoice[] = [];
    let normalPriceCop = 0;

    for (const group of groups) {
      const selected = choices.filter((choice) => choice.group_id === group.id);
      if (group.is_required && selected.length !== Number(group.quantity_to_choose ?? 1)) throw new Error(`Selecciona ${group.quantity_to_choose} opcion(es) en ${group.name}.`);
      if (selected.length > Number(group.quantity_to_choose ?? 1)) throw new Error(`Hay demasiadas opciones en ${group.name}.`);

      const resolvedChoices = await Promise.all(selected.map(async (choice) => {
        const option = (group.combo_group_options ?? []).find((candidate: { id: string; is_active: boolean }) => candidate.id === choice.option_id && candidate.is_active);
        if (!option) throw new Error(`Una opcion de ${group.name} ya no esta disponible.`);
        if (group.group_kind === "pizza") {
          const { data: price, error: priceError } = await supabase
            .from("pizza_price_configs")
            .select("id, sale_price_cop")
            .eq("flavor_id", option.pizza_flavor_id)
            .eq("size_id", group.pizza_size_id)
            .eq("is_active", true)
            .maybeSingle();
          if (priceError) throw new Error(priceError.message);
          if (!price) throw new Error(`La pizza seleccionada en ${group.name} no tiene precio activo.`);
          return {
            price: Number(price.sale_price_cop ?? 0),
            snapshot: { ...choice, variant_id: variant.id, kind: "pizza" as const, id: price.id, unit_price_cop: Number(price.sale_price_cop ?? 0) },
            item: {
              line_key: `${item.line_key ?? crypto.randomUUID()}:${group.id}:${choice.option_id}`,
              kind: "pizza",
              id: price.id,
              secondary_id: null,
              quantity: 1,
              unit_price_cop: 0,
              notes: `COMBO ${combo.sku}`,
              removed_components: [],
              base_override: null,
              additions: []
            }
          };
        }
        const { data: product, error: productError } = await supabase
          .from("pos_sale_product_references")
          .select("id, sale_price_cop, sale_is_enabled")
          .eq("id", option.inventory_item_id)
          .maybeSingle();
        if (productError) throw new Error(productError.message);
        if (!product?.sale_is_enabled || Number(product.sale_price_cop ?? 0) <= 0) throw new Error(`El producto seleccionado en ${group.name} no esta vendible.`);
        return {
          price: Number(product.sale_price_cop ?? 0),
          snapshot: { ...choice, variant_id: variant.id, kind: "sale_product" as const, id: product.id, unit_price_cop: Number(product.sale_price_cop ?? 0) },
          item: {
            line_key: `${item.line_key ?? crypto.randomUUID()}:${group.id}:${choice.option_id}`,
            kind: "sale_product",
            id: product.id,
            quantity: 1,
            unit_price_cop: 0,
            notes: `COMBO ${combo.sku}`,
            additions: []
          }
        };
      }));
      for (const resolved of resolvedChoices) {
        normalPriceCop += resolved.price;
        snapshotChoices.push(resolved.snapshot);
        expandedForCombo.push(resolved.item);
      }
    }

    const comboUnitPrice = Number(variant.sale_price_cop ?? combo.sale_price_cop ?? 0);
    const comboPriceAdjustmentCop = comboUnitPrice - normalPriceCop;
    const weightedTotal = expandedForCombo.reduce((sum, expanded, index) => sum + Math.max(1, snapshotChoices[index]?.unit_price_cop ?? 0), 0);
    let allocated = 0;
    const pricedItems = expandedForCombo.map((expanded, index) => {
      const isLast = index === expandedForCombo.length - 1;
      const weight = Math.max(1, snapshotChoices[index]?.unit_price_cop ?? 0);
      const unitPrice = isLast ? comboUnitPrice - allocated : Math.round((comboUnitPrice * weight) / weightedTotal);
      allocated += unitPrice;
      return {
        ...expanded,
        quantity,
        unit_price_cop: unitPrice,
        combo_normal_price_cop: normalPriceCop,
        combo_savings_cop: Math.max(0, -comboPriceAdjustmentCop),
        combo_price_adjustment_cop: comboPriceAdjustmentCop,
        combo_unit_price_cop: comboUnitPrice,
        combo_is_primary: index === 0
      };
    });
    expandedItems.push(...pricedItems);
    snapshots.push({
      combo_config_id: combo.id,
      cart_line_key: item.line_key ?? null,
      sku: combo.sku,
      name: combo.name,
      quantity,
      unit_price_cop: comboUnitPrice,
      normal_price_cop: normalPriceCop,
      savings_cop: Math.max(0, normalPriceCop - comboUnitPrice),
      price_adjustment_cop: comboPriceAdjustmentCop,
      choices: snapshotChoices
    });
  }

  return { expandedItems, snapshots };
}

function parsePreviewStockUnit(value: unknown): StockUnit {
  return value === "g" || value === "kg" || value === "ml" || value === "l" || value === "unit" ? value : "unit";
}

function parsePosInventoryConsumptionPreview(value: unknown): PosInventoryConsumptionPreview | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const status = raw.status === "insufficient" ? "insufficient" : raw.status === "ok" ? "ok" : null;
  if (!status) return null;
  const shortages = Array.isArray(raw.shortages) ? raw.shortages as PosStockShortage[] : [];
  const consolidated = (Array.isArray(raw.consolidated) ? raw.consolidated : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.source_id !== "string" || typeof item.source_name !== "string") return [];
    return [{
      source_kind: item.source_kind === "preparation" ? "preparation" as const : "inventory_item" as const,
      source_id: item.source_id,
      source_name: item.source_name,
      unit: parsePreviewStockUnit(item.unit),
      stock_before: Number(item.stock_before ?? 0),
      consumption_quantity: Number(item.consumption_quantity ?? 0),
      stock_after: Number(item.stock_after ?? 0),
      origins: (Array.isArray(item.origins) ? item.origins : []).flatMap((origin) => {
        if (!origin || typeof origin !== "object") return [];
        const source = origin as Record<string, unknown>;
        return [{
          origin_label: String(source.origin_label ?? "Origen sin registro"),
          purchase_item_id: typeof source.purchase_item_id === "string" ? source.purchase_item_id : null,
          production_batch_id: typeof source.production_batch_id === "string" ? source.production_batch_id : null,
          purchased_at: typeof source.purchased_at === "string" ? source.purchased_at : null,
          purchase_expiration_date: typeof source.purchase_expiration_date === "string" ? source.purchase_expiration_date : null,
          elaborated_at: typeof source.elaborated_at === "string" ? source.elaborated_at : null,
          production_expiration_date: typeof source.production_expiration_date === "string" ? source.production_expiration_date : null,
          stock_before: Number(source.stock_before ?? 0),
          consumption_quantity: Number(source.consumption_quantity ?? 0),
          stock_after: Number(source.stock_after ?? 0)
        }];
      })
    }];
  });
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.order_item_id !== "string" || typeof item.name !== "string") return [];
    return [{
      order_item_id: item.order_item_id,
      item_kind: item.item_kind === "sale_product" ? "sale_product" as const : "pizza" as const,
      name: item.name,
      quantity: Number(item.quantity ?? 0),
      cart_line_key: typeof item.cart_line_key === "string" ? item.cart_line_key : null,
      notes: typeof item.notes === "string" ? item.notes : null,
      consumptions: (Array.isArray(item.consumptions) ? item.consumptions : []).flatMap((consumption) => {
        if (!consumption || typeof consumption !== "object") return [];
        const source = consumption as Record<string, unknown>;
        return [{
          source_name: String(source.source_name ?? "Fuente sin registro"),
          source_kind: source.source_kind === "preparation" ? "preparation" as const : "inventory_item" as const,
          source_id: String(source.source_id ?? ""),
          quantity_base: Number(source.quantity_base ?? 0),
          base_unit: parsePreviewStockUnit(source.base_unit),
          origin_label: String(source.origin_label ?? "Origen sin registro"),
          purchase_item_id: typeof source.purchase_item_id === "string" ? source.purchase_item_id : null,
          production_batch_id: typeof source.production_batch_id === "string" ? source.production_batch_id : null,
          purchased_at: typeof source.purchased_at === "string" ? source.purchased_at : null,
          purchase_expiration_date: typeof source.purchase_expiration_date === "string" ? source.purchase_expiration_date : null,
          elaborated_at: typeof source.elaborated_at === "string" ? source.elaborated_at : null,
          production_expiration_date: typeof source.production_expiration_date === "string" ? source.production_expiration_date : null,
          origin_stock_before: Number(source.origin_stock_before ?? 0),
          origin_consumption: Number(source.origin_consumption ?? 0),
          origin_stock_after: Number(source.origin_stock_after ?? 0)
        }];
      })
    }];
  });
  return { status, shortages, packaging: [], consolidated, lines };
}

export async function getPosInventoryConsumptionPreview(itemsRaw: string, packagingRaw = "[]"): Promise<PosInventoryConsumptionPreviewState> {
  const supabase = await createServerSupabaseClient();
  let items: unknown;
  let packagingEntries: Array<{ inventory_item_id: string; quantity_base: number }>;
  try {
    items = JSON.parse(itemsRaw);
    const parsedPackaging = JSON.parse(packagingRaw);
    if (!Array.isArray(parsedPackaging)) throw new Error();
    packagingEntries = parsedPackaging.map((entry) => {
      const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
      const inventoryItemId = typeof record?.inventory_item_id === "string" ? record.inventory_item_id : "";
      const quantity = Number(record?.quantity_base);
      if (!inventoryItemId || !Number.isFinite(quantity) || quantity < 0) throw new Error();
      return { inventory_item_id: inventoryItemId, quantity_base: quantity };
    }).filter((entry) => entry.quantity_base > 0);
  } catch {
    return { status: "error", message: "El pedido o sus empaques no son válidos." };
  }
  if (!Array.isArray(items) || items.length === 0) return { status: "error", message: "Agrega al menos un producto al pedido." };

  try {
    const expanded = await expandComboItemsForPos(supabase, items);
    const { data, error } = await supabase.rpc("get_pos_inventory_consumption_preview", { p_items: expanded.expandedItems });
    if (error) return { status: "error", message: error.message };
    const preview = parsePosInventoryConsumptionPreview(data);
    if (!preview) return { status: "error", message: "La vista previa de inventario no devolvió datos válidos." };
    const stockClient = createSupabaseAdminClient() ?? supabase;
    if (preview.status === "ok") {
      for (const row of preview.consolidated) {
        const adjusted = await getAdjustedSourceStock(stockClient, row.source_kind, row.source_id, row.unit);
        row.stock_before = adjusted.stock;
        row.stock_after = Number((adjusted.stock - row.consumption_quantity).toFixed(3));
        for (const origin of row.origins) {
          const originId = origin.purchase_item_id ?? origin.production_batch_id;
          if (!originId || !adjusted.originStock.has(originId)) continue;
          origin.stock_before = adjusted.originStock.get(originId) ?? 0;
          origin.stock_after = Number((origin.stock_before - origin.consumption_quantity).toFixed(3));
        }
      }
    }
    preview.packaging = [];
    if (packagingEntries.length > 0) {
      const itemIds = [...new Set(packagingEntries.map((entry) => entry.inventory_item_id))];
      const { data: packagingItems, error: packagingError } = await stockClient
        .from("inventory_items")
        .select("id, name")
        .in("id", itemIds)
        .eq("item_kind", "supply")
        .eq("unit", "unit");
      if (packagingError || (packagingItems?.length ?? 0) !== itemIds.length) throw new Error(packagingError?.message ?? "No fue posible consultar los empaques del pedido.");
      const namesById = new Map((packagingItems ?? []).map((item) => [item.id, item.name]));
      for (const entry of packagingEntries) {
        const adjusted = await getAdjustedSourceStock(stockClient, "inventory_item", entry.inventory_item_id, "unit");
        preview.packaging.push({
          inventory_item_id: entry.inventory_item_id,
          name: namesById.get(entry.inventory_item_id) ?? "Empaque",
          stock_before: adjusted.stock,
          consumption_quantity: entry.quantity_base,
          stock_after: Number((adjusted.stock - entry.quantity_base).toFixed(3))
        });
      }
    }
    return { status: "success", message: preview.status === "insufficient" ? "El pedido tiene faltantes de inventario." : "Consumo de inventario calculado.", preview };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo calcular el consumo de inventario." };
  }
}

export async function moveMenuPizzaItem(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const section = getString(formData, "section");
  const id = getString(formData, "id");
  const direction = getString(formData, "direction");
  if (!id) return { status: "error", message: "Registro no valido." };
  if (!["menu_categories", "pizza_sizes", "pizza_flavors", "pizza_additions"].includes(section)) return { status: "error", message: "Seccion no valida." };
  if (direction !== "up" && direction !== "down") return { status: "error", message: "Direccion no valida." };

  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("move_menu_item", { p_section: section, p_id: id, p_direction: direction });
  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Orden actualizado." };
}

export async function deleteMenuCategory(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Categoria no valida." };
  const supabase = await createServerSupabaseClient();
  try {
    const { error } = await supabase.rpc("delete_menu_item", { p_section: "menu_categories", p_id: id });
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Categoria eliminada correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la categoria." };
  }
}

export async function deletePizzaSize(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Tamano no valido." };
  const supabase = await createServerSupabaseClient();
  try {
    const { error } = await supabase.rpc("delete_menu_item", { p_section: "pizza_sizes", p_id: id });
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Tamano eliminado correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar el tamano." };
  }
}

export async function deletePizzaFlavor(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Sabor no valido." };
  const supabase = await createServerSupabaseClient();
  try {
    const { data: flavor, error: flavorError } = await supabase.from("pizza_flavors").select("image_url").eq("id", id).single();
    if (flavorError) return { status: "error", message: flavorError.message };

    const { error } = await supabase.rpc("delete_menu_item", { p_section: "pizza_flavors", p_id: id });
    if (error) return { status: "error", message: error.message };
    await removeStoredImageIfUnreferenced(supabase, flavor.image_url);
    revalidateInventory();
    return { status: "success", message: "Sabor eliminado correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el sabor." };
  }
}

export async function deletePizzaAddition(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Adicion no valida." };
  const supabase = await createServerSupabaseClient();
  try {
    const { error } = await supabase.rpc("delete_menu_item", { p_section: "pizza_additions", p_id: id });
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Adicion eliminada correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar la adicion." };
  }
}

export async function deletePizzaPrice(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Precio no valido." };
  const supabase = await createServerSupabaseClient();
  try {
    const { error } = await supabase.from("pizza_price_configs").delete().eq("id", id);
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Precio eliminado correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar el precio." };
  }
}

export async function deleteProductCategory(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Categoria no valida." };
  const supabase = await createServerSupabaseClient();
  try {
    if ((await relationCount(supabase, "inventory_items", "category_id", id)) > 0) {
      return { status: "error", message: "No se puede eliminar esta categoria porque esta siendo utilizada en Productos." };
    }
    const { error } = await supabase.from("product_categories").delete().eq("id", id);
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Categoria eliminada correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la categoria." };
  }
}

export async function deleteBrand(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Marca no valida." };
  const supabase = await createServerSupabaseClient();
  try {
    const usedIn: string[] = [];
    if ((await relationCount(supabase, "inventory_items", "brand_id", id)) > 0) usedIn.push("Productos");
    if ((await relationCount(supabase, "purchases", "brand_id", id)) > 0) usedIn.push("Compras");
    if ((await relationCount(supabase, "purchase_items", "brand_id", id)) > 0) usedIn.push("Líneas de compra");
    if (usedIn.length > 0) return { status: "error", message: `No se puede eliminar esta marca porque esta siendo utilizada en ${usedIn.join(" y ")}.` };

    const { error } = await supabase.from("brands").delete().eq("id", id);
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Marca eliminada correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la marca." };
  }
}

export async function deleteSupplier(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Proveedor no valido." };
  const supabase = await createServerSupabaseClient();
  try {
    if ((await relationCount(supabase, "purchases", "supplier_id", id)) > 0) {
      return { status: "error", message: "No se puede eliminar este proveedor porque esta siendo utilizado en Compras." };
    }
    const { error } = await supabase.from("suppliers").delete().eq("id", id);
    if (error) return { status: "error", message: error.message };
    revalidateInventory();
    return { status: "success", message: "Proveedor eliminado correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el proveedor." };
  }
}

export async function deleteInventoryItem(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Producto no valido." };
  const supabase = await createServerSupabaseClient();
  try {
    const { data: item, error: itemError } = await supabase.from("inventory_items").select("image_url").eq("id", id).single();
    if (itemError) return { status: "error", message: itemError.message };

    const { data, error } = await supabase.rpc("delete_inventory_item_safely", { p_item_id: id });
    if (error) return { status: "error", message: error.message };

    const result = data as { deleted?: boolean; message?: string; used_in?: string[] } | null;
    if (!result?.deleted) {
      return {
        status: "error",
        message: result?.message ?? "No se puede eliminar este producto porque tiene relaciones. Puedes desactivarlo."
      };
    }

    await removeStoredImageIfUnreferenced(supabase, item.image_url);
    revalidateInventory();
    return { status: "success", message: result.message ?? "Producto eliminado correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el uso del producto." };
  }
}

async function resolvePurchaseInventoryItem(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  masterItemId: string,
  purchaseKind: string,
  presentationQuantity: number,
  presentationUnit: string,
  referenceSku: string | null
) {
  const { data: masterItem, error: masterItemError } = await supabase
    .from("inventory_items")
    .select("id, name, sku, unit, item_kind, category_id, brand_id, purchase_mode, presentation_quantity, presentation_unit, is_active")
    .eq("id", masterItemId)
    .single();

  if (masterItemError) throw new Error(masterItemError.message);
  if (purchaseKind === "ingredient" || presentationQuantity <= 0) return masterItem;

  const { data: existingReference, error: existingReferenceError } = await supabase
    .from("inventory_items")
    .select("id, name, sku, unit, item_kind, category_id, brand_id, purchase_mode, presentation_quantity, presentation_unit, is_active")
    .eq("item_kind", purchaseKind)
    .eq("presentation_quantity", presentationQuantity)
    .eq("presentation_unit", presentationUnit)
    .eq("name", masterItem.name.toUpperCase())
    .maybeSingle();

  if (existingReferenceError) throw new Error(existingReferenceError.message);
  if (existingReference) return existingReference;

  const preferredSku = normalizeReferenceSku(referenceSku) ?? buildReferenceSku(masterItem.name, presentationQuantity, presentationUnit);
  return insertReferenceWithUniqueSku(
    supabase,
    {
      name: masterItem.name.toUpperCase(),
      unit: "unit",
      item_kind: purchaseKind,
      category_id: masterItem.category_id,
      brand_id: masterItem.brand_id,
      purchase_mode: purchaseKind === "ingredient" ? masterItem.purchase_mode ?? "packages" : "packages",
      presentation_quantity: presentationQuantity,
      presentation_unit: presentationUnit,
      is_active: true,
      current_quantity: 0,
      average_cost_cop: 0
    },
    preferredSku
  );
}

export async function registerPurchase(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const purchaseId = getOptionalString(formData, "purchase_id");
  const purchaseDate = getString(formData, "purchase_date");
  const transportCost = getInteger(formData, "transport_cost_cop", 0);
  const rawLines = getString(formData, "purchase_lines_json");
  const invoicePhoto = getFormFile(formData, "invoice_photo");
  const requestedInvoicePhotoAction = getString(formData, "invoice_photo_action");
  const invoicePhotoAction = invoicePhoto
    ? "replace"
    : requestedInvoicePhotoAction === "remove"
      ? "remove"
      : "keep";
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) return { status: "error", message: "Debes iniciar sesion." };
  if (transportCost < 0) return { status: "error", message: "El domicilio no puede ser negativo." };
  if (requestedInvoicePhotoAction === "replace" && !invoicePhoto) {
    return { status: "error", message: "Selecciona una foto de factura para reemplazar la actual." };
  }

  let submittedLines: Array<Record<string, unknown>>;
  try {
    const parsed = JSON.parse(rawLines);
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("Agrega al menos un producto.");
    submittedLines = parsed;
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudieron leer las líneas de la compra." };
  }

  let photoWarning = "";
  try {
    let previousInvoicePhotoPath: string | null = null;
    if (purchaseId && invoicePhotoAction !== "keep") {
      const { data, error } = await supabase.from("purchases").select("invoice_photo_path").eq("id", purchaseId).maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error("La compra que deseas editar no existe.");
      previousInvoicePhotoPath = data.invoice_photo_path ?? null;
    }

    const resolvedLines = [];
    for (const rawLine of submittedLines) {
      const inventoryItemId = String(rawLine.inventory_item_id ?? "");
      let purchaseKind = String(rawLine.purchase_kind ?? "");
      const rawQuantity = String(rawLine.quantity ?? "");
      const enteredQuantity = parseColombianDecimal(rawQuantity) ?? 0;
      const confirmsAmbiguousQuantity = rawLine.confirm_ambiguous_quantity === true;
      const submittedPurchaseMode = rawLine.purchase_mode === "packages" ? "packages" : "total_weight";
      const packageContentQuantity = parseColombianDecimal(String(rawLine.package_content_quantity ?? "")) ?? 0;
      const rawPresentationUnit = String(rawLine.presentation_unit ?? "unit");
      const presentationUnit = rawPresentationUnit === "g" || rawPresentationUnit === "kg" || rawPresentationUnit === "ml" || rawPresentationUnit === "l" || rawPresentationUnit === "unit"
        ? rawPresentationUnit
        : "unit";
      const presentationQuantity = parseColombianDecimal(String(rawLine.presentation_quantity ?? "")) ?? 0;
      const merchandiseTotal = parseColombianDecimal(String(rawLine.merchandise_total_cop ?? "")) ?? 0;
      if (!inventoryItemId || enteredQuantity <= 0 || merchandiseTotal <= 0) throw new Error("Cada línea requiere producto, cantidad y valor de mercancía.");
      if (isAmbiguousColombianThousandsInput(rawQuantity) && !confirmsAmbiguousQuantity) {
        throw new Error(`La cantidad \"${rawQuantity}\" es ambigua. Usa punto para miles (por ejemplo, 17.360) o confirma que deseas registrar ${enteredQuantity} como valor decimal.`);
      }
      if (!purchaseKind) {
        const { data: selectedItem, error } = await supabase.from("inventory_items").select("item_kind").eq("id", inventoryItemId).single();
        if (error) throw new Error(error.message);
        purchaseKind = selectedItem?.item_kind === "sale_product" || selectedItem?.item_kind === "supply" ? selectedItem.item_kind : "ingredient";
      }
      const isSaleProductPackage = purchaseKind === "sale_product" && submittedPurchaseMode === "packages";
      const effectivePresentationQuantity = isSaleProductPackage
        ? presentationQuantity
        : submittedPurchaseMode === "packages" ? packageContentQuantity : presentationQuantity;
      const normalizedPresentation = effectivePresentationQuantity > 0
        ? normalizeStockQuantityToBase(effectivePresentationQuantity, presentationUnit)
        : { quantity: 0, unit: canonicalStockUnit(presentationUnit) };
      const item = await resolvePurchaseInventoryItem(
        supabase,
        inventoryItemId,
        purchaseKind,
        normalizedPresentation.quantity,
        normalizedPresentation.unit,
        normalizeReferenceSku(String(rawLine.reference_sku ?? ""))
      );
      const isUnitStockItem = item.unit === "unit" && purchaseKind !== "sale_product";
      const targetUnit = purchaseKind === "ingredient" || isUnitStockItem ? canonicalStockUnit(presentationUnit) : "unit";
      const itemPurchaseMode = purchaseKind === "ingredient" && !isUnitStockItem && (item.purchase_mode === "packages" || item.purchase_mode === "total_weight")
        ? item.purchase_mode
        : submittedPurchaseMode;
      if (itemPurchaseMode === "packages" && packageContentQuantity <= 0) {
        throw new Error(isSaleProductPackage ? "Ingresa las unidades por paquete en cada línea." : "Ingresa el contenido por paquete en cada línea.");
      }
      if (isSaleProductPackage && presentationQuantity <= 0) throw new Error("Ingresa la presentación de cada unidad en cada línea.");
      const ingredientEntryQuantity = purchaseKind === "ingredient" && itemPurchaseMode === "packages" ? enteredQuantity * packageContentQuantity : enteredQuantity;
      const normalizedQuantity = purchaseKind === "sale_product"
        ? itemPurchaseMode === "packages" ? enteredQuantity * packageContentQuantity : enteredQuantity
        : isUnitStockItem
          ? itemPurchaseMode === "packages" ? enteredQuantity * packageContentQuantity : enteredQuantity
          : purchaseKind === "supply"
            ? enteredQuantity
            : convertStockQuantity(ingredientEntryQuantity, presentationUnit, targetUnit);
      resolvedLines.push({
        inventory_item_id: item.id,
        brand_id: rawLine.brand_id || item.brand_id || null,
        purchased_quantity: enteredQuantity,
        quantity: normalizedQuantity,
        unit: targetUnit,
        presentation_quantity: itemPurchaseMode === "packages"
          ? normalizedPresentation.quantity
        : purchaseKind === "ingredient" && targetUnit !== "unit" ? enteredQuantity : normalizedPresentation.quantity || null,
        presentation_unit: itemPurchaseMode === "packages"
          ? normalizedPresentation.unit
          : purchaseKind === "ingredient" && targetUnit !== "unit" ? presentationUnit : normalizedPresentation.quantity > 0 ? normalizedPresentation.unit : null,
        merchandise_total_cop: merchandiseTotal,
        expiration_date: rawLine.expiration_date || null
      });
    }
    const uploadedInvoicePhotoPath = invoicePhotoAction === "replace" && invoicePhoto
      ? await uploadPurchaseInvoicePhoto(supabase, invoicePhoto, user.id)
      : null;
    const { data: savedPurchaseId, error } = await supabase.rpc("save_purchase_with_items", {
      p_purchase_id: purchaseId || null,
      p_supplier_id: getOptionalString(formData, "supplier_id"),
      p_notes: upperText(getOptionalString(formData, "notes")),
      p_purchased_at: purchaseDate ? `${purchaseDate}T12:00:00-05:00` : new Date().toISOString(),
      p_transport_cost_cop: transportCost,
      p_lines: resolvedLines
    });
    if (error) {
      if (uploadedInvoicePhotoPath) await supabase.storage.from(purchaseInvoiceBucket).remove([uploadedInvoicePhotoPath]);
      throw new Error(error.message);
    }
    if (!savedPurchaseId) {
      if (uploadedInvoicePhotoPath) await supabase.storage.from(purchaseInvoiceBucket).remove([uploadedInvoicePhotoPath]);
      throw new Error("No se pudo identificar la compra guardada.");
    }

    if (invoicePhotoAction !== "keep") {
      const { error: photoUpdateError } = await supabase
        .from("purchases")
        .update({ invoice_photo_path: invoicePhotoAction === "remove" ? null : uploadedInvoicePhotoPath })
        .eq("id", savedPurchaseId);
      if (photoUpdateError) {
        if (uploadedInvoicePhotoPath) await supabase.storage.from(purchaseInvoiceBucket).remove([uploadedInvoicePhotoPath]);
        photoWarning = " La compra se guardo, pero no fue posible asociar la foto.";
      } else if (previousInvoicePhotoPath && previousInvoicePhotoPath !== uploadedInvoicePhotoPath) {
        await supabase.storage.from(purchaseInvoiceBucket).remove([previousInvoicePhotoPath]);
      }
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo guardar la compra." };
  }

  revalidateInventory();
  return { status: "success", message: `${purchaseId ? "Compra actualizada correctamente." : "Compra registrada correctamente."}${photoWarning}` };
}

export async function deletePurchase(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const purchaseId = getString(formData, "purchase_id");
  if (!purchaseId) return { status: "error", message: "Compra no valida." };
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) return { status: "error", message: "Debes iniciar sesion." };

  try {
    const { data: purchase, error: purchaseError } = await supabase.from("purchases").select("invoice_photo_path").eq("id", purchaseId).maybeSingle();
    if (purchaseError && !purchaseError.message.includes("invoice_photo_path")) {
      return { status: "error", message: purchaseError.message };
    }
    const { error } = await supabase.rpc("delete_purchase_safely", { p_purchase_id: purchaseId });
    if (error) return { status: "error", message: error.message };
    if (!purchaseError && purchase?.invoice_photo_path) await supabase.storage.from(purchaseInvoiceBucket).remove([purchase.invoice_photo_path]);
    revalidateInventory();
    return { status: "success", message: "Compra eliminada y stock revertido correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar la compra." };
  }
}

function getConservationDurationUnit(formData: FormData, key: string) {
  const value = getString(formData, key);
  return value === "hours" || value === "days" ? value : "days";
}

function getStorageMethod(value: string) {
  return ["ambient", "refrigerated", "frozen"].includes(value) ? value : "";
}

function getUnitKind(formData: FormData) {
  const value = getString(formData, "unit_kind");
  if (value === "weight" || value === "volume" || value === "unit") return value;
  return "";
}

function canonicalUnitForKind(unitKind: string) {
  if (unitKind === "weight") return "g";
  if (unitKind === "volume") return "ml";
  return "unit";
}

function unitKindForStockUnit(unit: string) {
  if (unit === "g" || unit === "kg") return "weight";
  if (unit === "ml" || unit === "l") return "volume";
  return "unit";
}

function isUnitCompatibleWithKind(unitKind: string, unit: string) {
  if (unitKind === "weight") return unit === "g" || unit === "kg";
  if (unitKind === "volume") return unit === "ml" || unit === "l";
  return unit === "unit";
}

function getIndexedStrings(formData: FormData, prefix: string) {
  const indexes = new Set<number>();
  for (const key of formData.keys()) {
    const match = key.match(new RegExp(`^${prefix}\\[(\\d+)\\]`));
    if (match) indexes.add(Number(match[1]));
  }
  return [...indexes].sort((a, b) => a - b);
}

export async function saveConservationProfile(_previousState: ConservationProfileActionState, formData: FormData): Promise<ConservationProfileActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";

  if (!name) return { status: "error", message: "Ingresa el nombre del perfil." };

  try {
    if (await hasDuplicateName(supabase, "conservation_profiles", name, id)) {
      return { status: "error", message: "Ya existe un perfil con ese nombre." };
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el perfil." };
  }

  const rules = getIndexedStrings(formData, "rules")
    .map((index) => {
      const enabled = formData.get(`rules[${index}][enabled]`) === "on";
      const storageMethod = getStorageMethod(getString(formData, `rules[${index}][storage_method]`));
      const durationValue = getInteger(formData, `rules[${index}][duration_value]`, 0);
      const temperatureMin = getSignedDecimal(formData, `rules[${index}][temperature_min]`);
      const temperatureMax = getSignedDecimal(formData, `rules[${index}][temperature_max]`);
      return {
        enabled,
        storage_method: storageMethod,
        duration_value: durationValue,
        duration_unit: getConservationDurationUnit(formData, `rules[${index}][duration_unit]`),
        temperature_min: temperatureMin,
        temperature_max: temperatureMax
      };
    })
    .filter((rule) => rule.enabled);

  if (rules.length === 0) return { status: "error", message: "Habilita al menos un metodo de conservacion." };
  if (rules.some((rule) => !rule.storage_method || rule.duration_value <= 0)) {
    return { status: "error", message: "Cada metodo habilitado necesita duracion mayor que cero." };
  }
  if (rules.some((rule) => rule.temperature_min !== null && rule.temperature_max !== null && rule.temperature_min > rule.temperature_max)) {
    return { status: "error", message: "La temperatura minima no puede superar la maxima." };
  }
  if (new Set(rules.map((rule) => rule.storage_method)).size !== rules.length) {
    return { status: "error", message: "No puedes repetir metodos de conservacion en el mismo perfil." };
  }

  const payload = {
    name,
    description: upperText(getOptionalString(formData, "description")),
    temperature_min: null,
    temperature_max: null,
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };

  let profileResult;
  if (id) {
    profileResult = await supabase.from("conservation_profiles").update(payload).eq("id", id).select("id").single();
  } else {
    const [{ data: skuData, error: skuError }, { data: sortData, error: sortError }] = await Promise.all([
      supabase.rpc("reserve_conservation_profile_sku", { p_name: name }),
      supabase.from("conservation_profiles").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle()
    ]);
    if (skuError) return { status: "error", message: skuError.message };
    if (sortError) return { status: "error", message: sortError.message };
    profileResult = await supabase
      .from("conservation_profiles")
      .insert({ ...payload, sku: skuData, sort_order: Number(sortData?.sort_order ?? 0) + 1 })
      .select("id")
      .single();
  }

  if (profileResult.error) return { status: "error", message: profileResult.error.message };
  const profileId = profileResult.data?.id;
  if (!profileId) return { status: "error", message: "No se pudo guardar el perfil." };

  const { error: deleteRulesError } = await supabase.from("conservation_profile_rules").delete().eq("profile_id", profileId);
  if (deleteRulesError) return { status: "error", message: deleteRulesError.message };

  const { error: rulesError } = await supabase.from("conservation_profile_rules").insert(
    rules.map((rule) => ({
      profile_id: profileId,
      storage_method: rule.storage_method,
      duration_value: rule.duration_value,
      duration_unit: rule.duration_unit,
      temperature_min: rule.temperature_min,
      temperature_max: rule.temperature_max,
      notes: null
    }))
  );
  if (rulesError) return { status: "error", message: rulesError.message };

  const { data: savedProfile, error: savedProfileError } = await supabase
    .from("conservation_profiles")
    .select("id, sku, name, description, sort_order, temperature_min, temperature_max, is_active, conservation_profile_rules(id, storage_method, duration_value, duration_unit, temperature_min, temperature_max, notes)")
    .eq("id", profileId)
    .single();
  if (savedProfileError) return { status: "error", message: savedProfileError.message };

  revalidateInventory();
  return { status: "success", message: "Perfil guardado correctamente.", profile: savedProfile as ConservationProfileActionState["profile"] };
}

export async function moveConservationProfile(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  const direction = getString(formData, "direction");
  if (!id) return { status: "error", message: "Perfil no valido." };
  if (direction !== "up" && direction !== "down") return { status: "error", message: "Direccion no valida." };

  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("move_conservation_profile", { p_id: id, p_direction: direction });
  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Orden actualizado." };
}

export async function deleteConservationProfile(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Perfil no valido." };

  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("delete_conservation_profile", { p_id: id });
  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: "Perfil eliminado correctamente." };
}

export async function savePreparation(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getOptionalString(formData, "id");
  const supabase = await createServerSupabaseClient();
  const name = upperText(getOptionalString(formData, "name")) ?? "";
  const unitKind = getUnitKind(formData);
  const baseUnit = canonicalUnitForKind(unitKind);
  const submittedYieldUnit = getStockUnit(formData, "base_yield_unit");
  const submittedYieldQuantity = getDecimal(formData, "base_yield_quantity", 0);
  const alternativeUnitRaw = getOptionalString(formData, "alternative_unit");
  const alternativeUnit = alternativeUnitRaw ? getStockUnit(formData, "alternative_unit") : null;
  const conversionEnabled = getString(formData, "conversion_enabled") === "on";
  const density = conversionEnabled ? getDecimal(formData, "density", 0) : 0;

  if (!name) return { status: "error", message: "Ingresa el nombre de la preparacion." };
  if (!unitKind) return { status: "error", message: "Selecciona la unidad principal." };
  if (!isUnitCompatibleWithKind(unitKind, submittedYieldUnit)) return { status: "error", message: "El rendimiento no es compatible con la unidad principal." };
  if (submittedYieldQuantity <= 0) return { status: "error", message: "Ingresa un rendimiento mayor a cero." };
  if (conversionEnabled && unitKind === "unit") return { status: "error", message: "La conversion peso-volumen no aplica para unidad." };
  if (conversionEnabled && density <= 0) {
    return { status: "error", message: "Ingresa densidad para convertir entre peso y volumen." };
  }

  try {
    if (await hasDuplicateName(supabase, "preparations", name, id)) {
      return { status: "error", message: "Ya existe una preparacion con ese nombre." };
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar la preparacion." };
  }

  const baseYieldQuantity = convertStockQuantity(submittedYieldQuantity, submittedYieldUnit, baseUnit);
  const payload: {
    name: string;
    image_url?: string | null;
    unit_kind: string;
    base_unit: string;
    alternative_unit: string | null;
    density: number | null;
    conservation_profile_id: string | null;
    base_yield_quantity: number;
    base_yield_unit: string;
    is_active: boolean;
    updated_at: string;
  } = {
    name,
    unit_kind: unitKind,
    base_unit: baseUnit,
    alternative_unit: alternativeUnit,
    density: conversionEnabled && density > 0 ? density : null,
    conservation_profile_id: getOptionalString(formData, "conservation_profile_id"),
    base_yield_quantity: baseYieldQuantity,
    base_yield_unit: baseUnit,
    is_active: getBoolean(formData, "is_active"),
    updated_at: new Date().toISOString()
  };

  const imageFile = getFormFile(formData, "preparation_image");
  const shouldRemoveImage = getString(formData, "remove_image") === "1";
  if (imageFile) {
    try {
      payload.image_url = await uploadProductImage(supabase, imageFile, "preparaciones");
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : "No se pudo subir la foto." };
    }
  } else if (shouldRemoveImage) {
    payload.image_url = null;
  }

  const preparationResult = id
    ? await supabase.from("preparations").update(payload).eq("id", id).select("id").single()
    : await supabase.from("preparations").insert(payload).select("id").single();

  if (preparationResult.error) return { status: "error", message: preparationResult.error.message };
  const preparationId = preparationResult.data?.id;
  if (!preparationId) return { status: "error", message: "No se pudo guardar la preparacion." };

  if (id) {
    const { error: deleteRecipeError } = await supabase.from("preparation_recipe_items").delete().eq("preparation_id", preparationId);
    if (deleteRecipeError) return { status: "error", message: deleteRecipeError.message };
  }

  const indexes = getIndexedStrings(formData, "recipe");
  const recipeRows = [];
  for (const index of indexes) {
    const sourceKind = getString(formData, `recipe[${index}][source_kind]`);
    const sourceId = getString(formData, `recipe[${index}][source_id]`);
    const quantity = getDecimal(formData, `recipe[${index}][quantity]`, 0);
    const unit = getStockUnit(formData, `recipe[${index}][unit]`);
    if (!sourceId || quantity <= 0) continue;

    if (sourceKind === "preparation") {
      if (sourceId === preparationId) return { status: "error", message: "Una preparacion no puede usarse como ingrediente de si misma." };
      const { data: sourcePreparation, error: sourcePreparationError } = await supabase.from("preparations").select("unit_kind, base_unit, is_active").eq("id", sourceId).single();
      if (sourcePreparationError) return { status: "error", message: sourcePreparationError.message };
      if (!sourcePreparation.is_active) return { status: "error", message: "Solo puedes usar preparaciones activas en la receta." };
      if (!isUnitCompatibleWithKind(sourcePreparation.unit_kind, unit)) return { status: "error", message: "Hay una unidad incompatible en la receta." };
      recipeRows.push({
        preparation_id: preparationId,
        source_kind: "preparation",
        source_preparation_id: sourceId,
        inventory_item_id: null,
        quantity: convertStockQuantity(quantity, unit, sourcePreparation.base_unit),
        unit: sourcePreparation.base_unit
      });
      continue;
    }

    const { data: inventoryItem, error: inventoryItemError } = await supabase
      .from("inventory_items")
      .select("unit, item_kind, is_active, presentation_quantity")
      .eq("id", sourceId)
      .single();
    if (inventoryItemError) return { status: "error", message: inventoryItemError.message };
    if (!inventoryItem.is_active || inventoryItem.item_kind !== "ingredient" || inventoryItem.presentation_quantity !== null) {
      return { status: "error", message: "La receta base solo puede usar ingredientes activos." };
    }
    const targetUnit = canonicalStockUnit(inventoryItem.unit);
    if (!isUnitCompatibleWithKind(unitKindForStockUnit(targetUnit), unit)) return { status: "error", message: "Hay una unidad incompatible en la receta." };
    recipeRows.push({
      preparation_id: preparationId,
      source_kind: "inventory_item",
      inventory_item_id: sourceId,
      source_preparation_id: null,
      quantity: convertStockQuantity(quantity, unit, targetUnit),
      unit: targetUnit
    });
  }

  if (recipeRows.length > 0) {
    const { error: recipeError } = await supabase.from("preparation_recipe_items").insert(recipeRows);
    if (recipeError) return { status: "error", message: recipeError.message };
  }

  revalidateInventory();
  return { status: "success", message: "Preparacion guardada correctamente." };
}

export async function togglePreparationState(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const id = getString(formData, "id");
  const isActive = getString(formData, "is_active") === "true";
  if (!id) return { status: "error", message: "Preparacion no valida." };
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.from("preparations").update({ is_active: isActive, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) return { status: "error", message: error.message };
  revalidateInventory();
  return { status: "success", message: isActive ? "Preparacion activada." : "Preparacion desactivada." };
}

export async function registerProduction(_previousState: ProductionActionState, formData: FormData): Promise<ProductionActionState> {
  const supabase = await createServerSupabaseClient();
  const preparationId = getString(formData, "preparation_id");
  const storageMethod = getString(formData, "storage_method");
  const elaboratedAt = getString(formData, "elaborated_at");
  const expirationDate = getString(formData, "expiration_date");
  const actualQuantity = getDecimal(formData, "actual_quantity", 0);
  const actualUnit = getStockUnit(formData, "actual_unit");
  const submittedExpectedQuantity = getDecimal(formData, "expected_quantity", 0);
  const submittedExpectedUnit = getStockUnit(formData, "expected_unit");
  const expectedQuantity = submittedExpectedQuantity > 0 ? submittedExpectedQuantity : actualQuantity;
  const expectedUnit = submittedExpectedQuantity > 0 ? submittedExpectedUnit : actualUnit;
  const itemsRaw = getString(formData, "items");

  if (!preparationId) return { status: "error", message: "Selecciona una preparacion." };
  if (!["ambient", "refrigerated", "frozen"].includes(storageMethod)) return { status: "error", message: "Selecciona un metodo de conservacion valido." };
  if (!elaboratedAt) return { status: "error", message: "Ingresa la fecha de elaboracion." };
  if (!expirationDate) return { status: "error", message: "Ingresa la fecha de vencimiento." };
  if (actualQuantity <= 0) return { status: "error", message: "La cantidad real debe ser mayor a cero." };

  let items: unknown;
  try {
    items = JSON.parse(itemsRaw);
  } catch {
    return { status: "error", message: "La receta confirmada no es valida." };
  }

  if (!Array.isArray(items) || items.length === 0) {
    return { status: "error", message: "La produccion necesita al menos un ingrediente." };
  }

  const { data: activeProfileRule, error: activeProfileRuleError } = await supabase
    .from("preparations")
    .select("id, conservation_profiles!inner(is_active, conservation_profile_rules(storage_method))")
    .eq("id", preparationId)
    .eq("conservation_profiles.is_active", true)
    .single();
  if (activeProfileRuleError || !activeProfileRule) {
    return { status: "error", message: activeProfileRuleError?.message ?? "La preparacion no tiene un perfil de conservacion activo." };
  }

  const { data, error } = await supabase.rpc("create_production", {
    p_preparation_id: preparationId,
    p_storage_method: storageMethod,
    p_elaborated_at: elaboratedAt,
    p_expiration_date: expirationDate,
    p_expected_quantity: expectedQuantity,
    p_expected_unit: expectedUnit,
    p_actual_quantity: actualQuantity,
    p_actual_unit: actualUnit,
    p_items: items
  });

  if (error) return { status: "error", message: error.message };

  revalidateInventory();
  return {
    status: "success",
    message: "Produccion registrada correctamente.",
    production: data as ProductionActionState["production"]
  };
}

export async function updateProduction(_previousState: ProductionActionState, formData: FormData): Promise<ProductionActionState> {
  const supabase = await createServerSupabaseClient();
  const productionId = getString(formData, "production_id");
  const preparationId = getString(formData, "preparation_id");
  const storageMethod = getString(formData, "storage_method");
  const elaboratedAt = getString(formData, "elaborated_at");
  const expirationDate = getString(formData, "expiration_date");
  const actualQuantity = getDecimal(formData, "actual_quantity", 0);
  const actualUnit = getStockUnit(formData, "actual_unit");
  const submittedExpectedQuantity = getDecimal(formData, "expected_quantity", 0);
  const submittedExpectedUnit = getStockUnit(formData, "expected_unit");
  const expectedQuantity = submittedExpectedQuantity > 0 ? submittedExpectedQuantity : actualQuantity;
  const expectedUnit = submittedExpectedQuantity > 0 ? submittedExpectedUnit : actualUnit;
  const itemsRaw = getString(formData, "items");

  if (!productionId) return { status: "error", message: "Producción no válida." };
  if (!preparationId) return { status: "error", message: "Selecciona una preparación." };
  if (!["ambient", "refrigerated", "frozen"].includes(storageMethod)) return { status: "error", message: "Selecciona un método de conservación válido." };
  if (!elaboratedAt || !expirationDate) return { status: "error", message: "Ingresa las fechas de producción." };
  if (actualQuantity <= 0) return { status: "error", message: "La cantidad real debe ser mayor a cero." };

  let items: unknown;
  try {
    items = JSON.parse(itemsRaw);
  } catch {
    return { status: "error", message: "La receta confirmada no es válida." };
  }
  if (!Array.isArray(items) || items.length === 0) return { status: "error", message: "La producción necesita al menos un ingrediente." };

  const { data, error } = await supabase.rpc("update_production", {
    p_production_id: productionId,
    p_preparation_id: preparationId,
    p_storage_method: storageMethod,
    p_elaborated_at: elaboratedAt,
    p_expiration_date: expirationDate,
    p_expected_quantity: expectedQuantity,
    p_expected_unit: expectedUnit,
    p_actual_quantity: actualQuantity,
    p_actual_unit: actualUnit,
    p_items: items
  });
  if (error) return { status: "error", message: error.message };

  revalidateInventory();
  return {
    status: "success",
    message: "Producción actualizada correctamente.",
    production: data as ProductionActionState["production"]
  };
}

export async function deleteProduction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const productionId = getString(formData, "production_id");
  if (!productionId) return { status: "error", message: "Produccion no valida." };

  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) return { status: "error", message: "Debes iniciar sesion." };

  try {
    const { data: batches, error: batchesError } = await supabase
      .from("production_batches")
      .select("id")
      .eq("production_id", productionId);
    if (batchesError) return { status: "error", message: batchesError.message };

    const batchIds = (batches ?? []).map((batch) => batch.id);
    if (batchIds.length > 0) {
      const { count, error: allocationsError } = await supabase
        .from("production_consumption_allocations")
        .select("id", { count: "exact", head: true })
        .in("production_batch_id", batchIds);

      if (allocationsError) return { status: "error", message: allocationsError.message };
      if ((count ?? 0) > 0) {
        return {
          status: "error",
          message: "No se puede eliminar esta produccion porque su lote ya fue consumido por otra produccion."
        };
      }
    }

    const { error } = await supabase.from("productions").delete().eq("id", productionId);
    if (error) return { status: "error", message: error.message };

    revalidateInventory();
    revalidatePath("/panel/produccion/registrar");
    return { status: "success", message: "Produccion eliminada correctamente." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar la produccion." };
  }
}

export async function recordPhysicalInventoryCount(
  _previousState: PhysicalInventoryActionState,
  formData: FormData
): Promise<PhysicalInventoryActionState> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) return { status: "error", message: "Debes iniciar sesion." };

  const sourceKind = getString(formData, "source_kind");
  const sourceId = getString(formData, "source_id");
  const theoreticalQuantity = getMachineDecimal(formData, "theoretical_quantity_base", 0);
  const averageCost = getMachineDecimal(formData, "average_cost_cop", 0);
  const physicalQuantity = getDecimal(formData, "physical_quantity", 0);
  const physicalUnit = getStockUnit(formData, "physical_unit");
  const reason = getString(formData, "reason");

  if (sourceKind !== "inventory_item" && sourceKind !== "preparation") {
    return { status: "error", message: "Selecciona un producto o preparacion valida." };
  }
  if (!sourceId) return { status: "error", message: "Selecciona un registro para contar." };
  if (physicalQuantity < 0) return { status: "error", message: "El stock fisico no puede ser negativo." };
  if (!reason) return { status: "error", message: "Ingresa el motivo del conteo." };

  let baseUnit = "unit";
  if (sourceKind === "inventory_item") {
    const { data: item, error } = await supabase.from("inventory_items").select("unit").eq("id", sourceId).single();
    if (error || !item) return { status: "error", message: error?.message ?? "Producto no encontrado." };
    baseUnit = canonicalStockUnit(item.unit);
  } else {
    const { data: preparation, error } = await supabase.from("preparations").select("base_unit").eq("id", sourceId).single();
    if (error || !preparation) return { status: "error", message: error?.message ?? "Preparacion no encontrada." };
    baseUnit = canonicalStockUnit(preparation.base_unit);
  }

  let physicalBase = 0;
  try {
    physicalBase = convertStockQuantity(physicalQuantity, physicalUnit, baseUnit);
  } catch {
    return { status: "error", message: "La unidad del conteo no es compatible con el producto seleccionado." };
  }

  const difference = Number((physicalBase - theoreticalQuantity).toFixed(3));
  if (difference === 0) {
    return { status: "error", message: "No hay diferencia entre el stock teorico y el stock fisico." };
  }

  const adjustmentKind = difference > 0 ? "adjustment_in" : "waste";
  const payload = {
    source_kind: sourceKind,
    inventory_item_id: sourceKind === "inventory_item" ? sourceId : null,
    source_preparation_id: sourceKind === "preparation" ? sourceId : null,
    theoretical_quantity_base: theoreticalQuantity,
    physical_quantity_base: physicalBase,
    difference_quantity_base: difference,
    base_unit: baseUnit,
    average_cost_cop: averageCost,
    adjustment_kind: adjustmentKind,
    reason: upperText(reason),
    created_by: user.id
  };

  const { data, error } = await supabase
    .from("physical_inventory_counts")
    .insert(payload)
    .select("id, adjustment_kind, difference_quantity_base, base_unit")
    .single();

  if (error) return { status: "error", message: error.message };

  revalidateInventory();
  return {
    status: "success",
    message: "Conteo fisico registrado correctamente.",
    count: data as PhysicalInventoryActionState["count"]
  };
}

export async function updatePhysicalInventoryCount(
  _previousState: PhysicalInventoryActionState,
  formData: FormData
): Promise<PhysicalInventoryActionState> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) return { status: "error", message: "Debes iniciar sesion." };

  const countId = getString(formData, "count_id");
  const physicalQuantity = getDecimal(formData, "physical_quantity", 0);
  const physicalUnit = getStockUnit(formData, "physical_unit");
  const reason = getString(formData, "reason");

  if (!countId) return { status: "error", message: "Selecciona un ajuste valido." };
  if (physicalQuantity < 0) return { status: "error", message: "El stock fisico no puede ser negativo." };
  if (!reason) return { status: "error", message: "Ingresa el motivo del ajuste." };

  try {
    const { count, sourceId } = await getEditablePhysicalCount(supabase, countId);
    const currentStock = await physicalCountSourceStockBase(supabase, count.source_kind, sourceId, getStockUnitFromValue(count.base_unit));
    const previousDifference = Number(count.difference_quantity_base ?? 0);
    const revertedStock = Number((currentStock - previousDifference).toFixed(3));
    if (revertedStock < 0) {
      return { status: "error", message: "No se puede revertir el ajuste anterior sin dejar stock negativo." };
    }

    const physicalBase = convertStockQuantity(physicalQuantity, physicalUnit, count.base_unit);
    const difference = Number((physicalBase - revertedStock).toFixed(3));
    if (difference === 0) return { status: "error", message: "No hay diferencia entre el stock teorico y el stock fisico." };
    if (physicalBase < 0) return { status: "error", message: "El stock final no puede ser negativo." };

    const adjustmentKind = difference > 0 ? "adjustment_in" : "waste";
    const { data, error } = await supabase
      .from("physical_inventory_counts")
      .update({
        theoretical_quantity_base: revertedStock,
        physical_quantity_base: physicalBase,
        difference_quantity_base: difference,
        adjustment_kind: adjustmentKind,
        reason: upperText(reason),
        updated_at: new Date().toISOString(),
        updated_by: user.id
      })
      .eq("id", count.id)
      .select("id, adjustment_kind, difference_quantity_base, base_unit")
      .single();

    if (error) return { status: "error", message: error.message };

    revalidateInventory();
    return {
      status: "success",
      message: "Ajuste de inventario actualizado correctamente.",
      count: data as PhysicalInventoryActionState["count"]
    };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo actualizar el ajuste." };
  }
}

export async function voidPhysicalInventoryCount(
  _previousState: PhysicalInventoryActionState,
  formData: FormData
): Promise<PhysicalInventoryActionState> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) return { status: "error", message: "Debes iniciar sesion." };

  const countId = getString(formData, "count_id");
  if (!countId) return { status: "error", message: "Selecciona un ajuste valido." };

  try {
    const { count, sourceId } = await getEditablePhysicalCount(supabase, countId);
    const currentStock = await physicalCountSourceStockBase(supabase, count.source_kind, sourceId, getStockUnitFromValue(count.base_unit));
    const revertedStock = Number((currentStock - Number(count.difference_quantity_base ?? 0)).toFixed(3));
    if (revertedStock < 0) {
      return { status: "error", message: "No se puede eliminar este ajuste porque la reversion dejaria stock negativo." };
    }

    const { data, error } = await supabase
      .from("physical_inventory_counts")
      .update({
        voided_at: new Date().toISOString(),
        voided_by: user.id,
        void_reason: "ANULADO DESDE INVENTARIO"
      })
      .eq("id", count.id)
      .select("id, adjustment_kind, difference_quantity_base, base_unit")
      .single();

    if (error) return { status: "error", message: error.message };

    revalidateInventory();
    return {
      status: "success",
      message: "Ajuste de inventario eliminado correctamente.",
      count: data as PhysicalInventoryActionState["count"]
    };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo eliminar el ajuste." };
  }
}

function withPosTaskTimeout<T>(promise: PromiseLike<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`La actualización posterior tardó más de ${timeoutMs / 1000} segundos.`)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); }
    );
  });
}

export async function createPosOrder(_previousState: PosOrderActionState, formData: FormData): Promise<PosOrderActionState> {
  const performanceStartedAt = performance.now();
  let confirmationStage: "validation" | "commit" | "post_commit" = "validation";
  try {
  const supabase = await createServerSupabaseClient({ requestTimeoutMs: 45_000 });
  const kind = getString(formData, "kind");
  const paymentMethod = getString(formData, "payment_method");
  const itemsRaw = getString(formData, "items");
  const customerName = getString(formData, "customer_name");
  const customerPhone = getString(formData, "customer_phone");
  const discountType = getString(formData, "discount_type") || "none";
  const discountValue = getDecimal(formData, "discount_value", 0);
  const discountCop = getDecimal(formData, "discount_cop", 0);
  const deliveryCop = getDecimal(formData, "delivery_cop", 0);
  const cashReceivedCop = getDecimal(formData, "cash_received_cop", 0);
  const cashChangeCop = getDecimal(formData, "cash_change_cop", 0);
  const mixedCashCop = getDecimal(formData, "mixed_cash_cop", 0);
  const mixedTransferCop = getDecimal(formData, "mixed_transfer_cop", 0);
  const mixedCashReceivedCop = getDecimal(formData, "mixed_cash_received_cop", 0);
  const notes = getString(formData, "notes");
  const tableId = getOptionalString(formData, "table_id");
  const saleDate = getString(formData, "sale_date");
  const sourceChannel = getString(formData, "source_channel") || "direct";
  const collectionParty = getString(formData, "collection_party") || "business";
  const platformService = getString(formData, "platform_service") || "none";
  const platformLinePricingRaw = getString(formData, "platform_line_pricing");
  const packagingAdjustmentsRaw = getString(formData, "packaging_adjustments");
  const pickupMode = getString(formData, "pickup_mode") || "pickup";
  const allowPendingStock = getString(formData, "allow_pending_stock") === "true";
  const replacePendingOrderId = getOptionalString(formData, "replace_pending_order_id");
  const paidOrderEdit = getString(formData, "paid_order_edit") === "true";
  const paidEditAdjustmentMethod = getString(formData, "paid_edit_adjustment_method");
  const paidEditCashReceivedCop = getDecimal(formData, "paid_edit_cash_received_cop", 0);
  const reintegratePreparedIngredients = getString(formData, "reintegrate_prepared_ingredients") === "true";

  if (!["local", "pickup", "delivery"].includes(kind)) return { status: "error", message: "Selecciona el tipo de pedido." };
  if (tableId && kind !== "local") return { status: "error", message: "La mesa solo aplica para consumo en local." };
  if (!["cash", "card", "transfer", "mixed", "pending", "rappi", "didi"].includes(paymentMethod)) return { status: "error", message: "Selecciona la forma de pago." };
  if (!["direct", "rappi", "didi"].includes(sourceChannel) || !["business", "platform"].includes(collectionParty)) return { status: "error", message: "Selecciona el canal de recaudo." };
  if (!["none", "rappi_standard", "didi_standard", "didi_tu_negocio"].includes(platformService)) return { status: "error", message: "Selecciona el servicio de plataforma." };
  if (sourceChannel === "direct" && (collectionParty !== "business" || platformService !== "none")) return { status: "error", message: "El recaudo directo no admite un servicio de plataforma." };
  if (sourceChannel === "rappi" && (collectionParty !== "platform" || paymentMethod !== "rappi" || platformService !== "rappi_standard")) return { status: "error", message: "La configuración de Rappi no es válida." };
  if (sourceChannel === "didi" && !["didi_standard", "didi_tu_negocio"].includes(platformService)) return { status: "error", message: "Selecciona el servicio de DiDi." };
  if (sourceChannel === "didi" && collectionParty === "platform" && paymentMethod !== "didi") return { status: "error", message: "DiDi debe recaudar este pedido cuando paga el cliente." };
  if (sourceChannel === "didi" && collectionParty === "business" && !["cash", "card", "transfer", "mixed", "pending"].includes(paymentMethod)) return { status: "error", message: "Selecciona la forma de pago recibida por la tienda." };
  if (paidOrderEdit && (!replacePendingOrderId || paymentMethod !== "pending" || sourceChannel !== "direct" || collectionParty !== "business")) return { status: "error", message: "La edición de un pedido cobrado debe conservar su registro financiero directo." };
  if (paidOrderEdit && !["", "cash", "transfer", "refund_cash"].includes(paidEditAdjustmentMethod)) return { status: "error", message: "El ajuste de pago seleccionado no es válido." };
  if (paidOrderEdit && paidEditCashReceivedCop < 0) return { status: "error", message: "El efectivo recibido no es válido." };
  if (!["none", "percentage", "amount"].includes(discountType)) return { status: "error", message: "El tipo de descuento no es válido." };
  if (discountType === "none" && (discountValue !== 0 || discountCop !== 0)) return { status: "error", message: "El descuento no es válido." };
  if (discountType === "percentage" && (discountValue <= 0 || discountValue >= 100)) return { status: "error", message: "El descuento porcentual debe ser mayor que cero y menor al 100%." };
  if (discountType === "amount" && (discountValue <= 0 || discountCop <= 0)) return { status: "error", message: "El descuento debe ser mayor que cero." };

  let items: unknown;
  try {
    items = JSON.parse(itemsRaw);
  } catch {
    return { status: "error", message: "El pedido no tiene productos validos." };
  }

  if (!Array.isArray(items) || items.length === 0) return { status: "error", message: "Agrega al menos un producto al pedido." };
  if (paymentMethod === "cash" && cashReceivedCop <= 0) return { status: "error", message: "Confirma el cobro en efectivo." };
  if (paymentMethod === "mixed" && (mixedCashCop <= 0 || mixedTransferCop <= 0 || mixedCashReceivedCop < mixedCashCop)) {
    return { status: "error", message: "Ingresa efectivo y transferencia; el efectivo recibido debe cubrir su parte." };
  }
  if (paymentMethod === "cash" || paymentMethod === "mixed") {
    const { data: cashSession, error: cashSessionError } = await supabase
      .from("cash_sessions")
      .select("id")
      .eq("status", "open")
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (cashSessionError) return { status: "error", message: cashSessionError.message };
    if (!cashSession) {
      return {
        status: "error",
        message: "Abre caja antes de confirmar pagos en efectivo.",
        requiresCashSession: true
      };
    }
  }
  if (allowPendingStock) {
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return { status: "error", message: "Tu sesión expiró. Ingresa nuevamente." };
    const { data: regularizationRole, error: regularizationRoleError } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .in("role", ["admin_sistema", "gerente"])
      .limit(1)
      .maybeSingle();
    if (regularizationRoleError) return { status: "error", message: regularizationRoleError.message };
    if (!regularizationRole) return { status: "error", message: "Solo Gerente o Administrador del sistema puede registrar faltantes pendientes." };
  }

  let operationalSaleAt: string | null = null;
  if (saleDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate)) return { status: "error", message: "La fecha de venta no es válida." };
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return { status: "error", message: "Tu sesión expiró. Ingresa nuevamente." };
    const { data: operationalDateRole, error: operationalDateRoleError } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .in("role", ["admin_sistema", "gerente"])
      .limit(1)
      .maybeSingle();
    if (operationalDateRoleError) return { status: "error", message: operationalDateRoleError.message };
    if (!operationalDateRole) return { status: "error", message: "Solo Gerente o Administrador del sistema puede registrar una fecha de venta manual." };

    const dateParts = saleDate.split("-").map(Number);
    const calendarDate = new Date(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2]));
    if (calendarDate.getUTCFullYear() !== dateParts[0] || calendarDate.getUTCMonth() !== dateParts[1] - 1 || calendarDate.getUTCDate() !== dateParts[2]) {
      return { status: "error", message: "La fecha de venta no es válida." };
    }
    const nowParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Bogota",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }).formatToParts(new Date());
    const timePart = (type: Intl.DateTimeFormatPartTypes) => nowParts.find((part) => part.type === type)?.value ?? "00";
    const currentBogotaDate = `${timePart("year")}-${timePart("month")}-${timePart("day")}`;
    if (saleDate !== currentBogotaDate) {
      operationalSaleAt = new Date(`${saleDate}T${timePart("hour")}:${timePart("minute")}:${timePart("second")}-05:00`).toISOString();
      if (new Date(operationalSaleAt).getTime() > Date.now() + 5 * 60 * 1000) return { status: "error", message: "La fecha de venta no puede estar en el futuro." };
    }
  }

  let platformLinePricing: unknown[] = [];
  if (collectionParty === "platform") {
    try {
      const parsed = JSON.parse(platformLinePricingRaw);
      if (!Array.isArray(parsed) || parsed.length === 0) return { status: "error", message: "Revisa los precios de plataforma del pedido." };
      platformLinePricing = parsed;
    } catch {
      return { status: "error", message: "Revisa los precios de plataforma del pedido." };
    }
  }

  let packagingQuantities: Array<{ inventory_item_id: string; quantity_base: number }> = [];
  try {
    const parsed = JSON.parse(packagingAdjustmentsRaw || "[]");
    if (!Array.isArray(parsed)) throw new Error();
    packagingQuantities = parsed.map((entry) => {
      const value = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
      const inventoryItemId = typeof value?.inventory_item_id === "string" ? value.inventory_item_id : "";
      const quantity = Number(value?.quantity_base);
      if (!inventoryItemId || !Number.isFinite(quantity) || quantity < 0) throw new Error();
      return { inventory_item_id: inventoryItemId, quantity_base: quantity };
    });
  } catch {
    return { status: "error", message: "Los empaques del pedido no son válidos." };
  }

  let rpcItems = items;
  let comboSnapshots: Awaited<ReturnType<typeof expandComboItemsForPos>>["snapshots"] = [];
  try {
    const expanded = await expandComboItemsForPos(supabase, items);
    rpcItems = expanded.expandedItems;
    comboSnapshots = expanded.snapshots;
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No se pudo validar el combo." };
  }

  const directSaleItems = (rpcItems as unknown[]).filter((item) => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : null;
    return record?.kind === "direct_sale";
  });
  const operationalItems = (rpcItems as unknown[]).filter((item) => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : null;
    return record?.kind !== "direct_sale";
  });
  const hasTemporaryMenuItems = (rpcItems as unknown[]).some((item) => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : null;
    return record?.kind === "temporary_menu";
  });
  if (directSaleItems.length > 0 && sourceChannel !== "direct") return { status: "error", message: "La venta libre no puede liquidarse como Rappi o DiDi." };

  const directSalesPayload = directSaleItems.map((item) => {
    const line = item && typeof item === "object" ? item as Record<string, unknown> : null;
    const directSale = line?.direct_sale && typeof line.direct_sale === "object" ? line.direct_sale as Record<string, unknown> : null;
    if (!directSale) return { payload: null, invalidFields: ["datos de compra"] };
    const quantity = Number(line?.quantity);
    const unitPrice = Number(line?.unit_price_cop);
    const acquisitionUnitCost = Number(directSale?.acquisition_unit_cost_cop);
    const fundsOrigin = directSale?.funds_origin;
    const name = typeof line?.name === "string" ? line.name.trim() : "";
    const invalidFields = [
      !name ? "producto" : "",
      !Number.isFinite(quantity) || quantity <= 0 ? "cantidad" : "",
      !Number.isFinite(unitPrice) || unitPrice < 0 ? "precio" : "",
      !Number.isFinite(acquisitionUnitCost) || acquisitionUnitCost < 0 ? "costo" : "",
      fundsOrigin !== "cash_session" && fundsOrigin !== "external" ? "origen del dinero" : ""
    ].filter(Boolean);

    if (invalidFields.length > 0) return { payload: null, invalidFields };

    return {
      invalidFields,
      payload: {
        line_key: typeof line?.line_key === "string" ? line.line_key : null,
        name,
        quantity,
        unit_price_cop: unitPrice,
        direct_sale: {
          inventory_item_id: typeof directSale.inventory_item_id === "string" && directSale.inventory_item_id ? directSale.inventory_item_id : null,
          acquisition_unit_cost_cop: acquisitionUnitCost,
          funds_origin: fundsOrigin,
          observation: typeof directSale.observation === "string" ? directSale.observation.trim() : ""
        }
      }
    };
  });
  const invalidDirectSale = directSalesPayload.find((item) => item.payload === null);
  if (invalidDirectSale) return { status: "error", message: `La venta libre tiene campos inválidos: ${invalidDirectSale.invalidFields.join(", ")}.` };
  const platformPaymentArgs = {
    p_kind: kind,
    p_customer_name: upperText(customerName),
    p_customer_phone: customerPhone,
    p_discount_type: discountType,
    p_discount_value: discountValue,
    p_discount_cop: discountCop,
    p_delivery_cop: deliveryCop,
    p_payment_method: paymentMethod,
    p_source_channel: sourceChannel,
    p_collection_party: collectionParty,
    p_notes: upperText(notes),
    p_items: rpcItems,
    p_cash_received_cop: paymentMethod === "cash" ? cashReceivedCop : null,
    p_cash_change_cop: paymentMethod === "cash" ? cashChangeCop : null
  };
  const platformServiceArgs = { ...platformPaymentArgs, p_platform_service: platformService };
  const validationCompletedAt = performance.now();
  confirmationStage = "commit";
  let data: unknown;
  let error: { code?: string; message: string; details?: string | null } | null;
  if (replacePendingOrderId) {
    ({ data, error } = await supabase.rpc("replace_pos_order_with_paid_pending_dispatch", {
      p_original_order_id: replacePendingOrderId,
      ...platformServiceArgs,
      p_items: directSaleItems.length > 0 ? operationalItems : rpcItems,
      p_pickup_mode: pickupMode,
      p_line_pricing: platformLinePricing,
      p_direct_sales: directSalesPayload.flatMap((item) => item.payload ? [item.payload] : []),
      p_allow_pending_stock: allowPendingStock,
      p_packaging_quantities: packagingQuantities,
      p_paid_edit: paidOrderEdit,
      p_adjustment_method: paidOrderEdit ? paidEditAdjustmentMethod || null : null,
      p_adjustment_cash_received: paidOrderEdit && paidEditCashReceivedCop ? paidEditCashReceivedCop : null,
      p_reintegrate_prepared: reintegratePreparedIngredients
    }));
    if (error?.code === "PGRST202") return { status: "error", message: "La edición financiera de pedidos pendientes de entrega estará disponible cuando se aplique la actualización pendiente." };
  } else if (replacePendingOrderId) {
    ({ data, error } = await supabase.rpc("replace_pending_pos_order_with_packaging", {
      p_original_order_id: replacePendingOrderId,
      ...platformServiceArgs,
      p_items: directSaleItems.length > 0 ? operationalItems : rpcItems,
      p_pickup_mode: pickupMode,
      p_line_pricing: platformLinePricing,
      p_direct_sales: directSalesPayload.flatMap((item) => item.payload ? [item.payload] : []),
      p_allow_pending_stock: allowPendingStock,
      p_packaging_quantities: packagingQuantities
    }));
    if (error?.code === "PGRST202") return { status: "error", message: "La edición de pedidos pendientes estará disponible cuando se aplique la actualización pendiente." };
  } else if (paymentMethod === "mixed") {
    ({ data, error } = await supabase.rpc("create_pos_order_with_mixed_payment", {
      ...platformPaymentArgs,
      p_items: directSaleItems.length > 0 ? operationalItems : rpcItems,
      p_pickup_mode: pickupMode,
      p_platform_service: platformService,
      p_line_pricing: platformLinePricing,
      p_direct_sales: directSalesPayload.flatMap((item) => item.payload ? [item.payload] : []),
      p_allow_pending_stock: allowPendingStock,
      p_packaging_quantities: packagingQuantities,
      p_mixed_cash_cop: mixedCashCop,
      p_mixed_transfer_cop: mixedTransferCop,
      p_mixed_cash_received_cop: mixedCashReceivedCop
    }));
    if (error?.code === "PGRST202") return { status: "error", message: "El registro de pago mixto requiere aplicar la actualización pendiente." };
  } else if (packagingQuantities.length > 0) {
    ({ data, error } = await supabase.rpc("create_pos_order_with_packaging", {
      ...platformServiceArgs,
      p_items: directSaleItems.length > 0 ? operationalItems : rpcItems,
      p_pickup_mode: pickupMode,
      p_line_pricing: platformLinePricing,
      p_direct_sales: directSalesPayload.flatMap((item) => item.payload ? [item.payload] : []),
      p_allow_pending_stock: allowPendingStock,
      p_packaging_quantities: packagingQuantities
    }));
    if (error?.code === "PGRST202") return { status: "error", message: "Los empaques estarán disponibles cuando se aplique la actualización pendiente." };
  } else if (sourceChannel === "didi" && collectionParty === "business") {
    ({ data, error } = await supabase.rpc("create_pos_order_with_platform_payment_service", platformServiceArgs));
    if (error?.code === "PGRST202") return { status: "error", message: "DiDi estará disponible cuando se aplique la actualización pendiente." };
  } else if (sourceChannel === "didi" && collectionParty === "platform") {
    ({ data, error } = await supabase.rpc(allowPendingStock ? "create_pos_order_with_platform_line_pricing_service_and_pending_stock" : "create_pos_order_with_platform_line_pricing_service", { ...platformServiceArgs, p_line_pricing: platformLinePricing }));
    if (error?.code === "PGRST202") return { status: "error", message: "DiDi estará disponible cuando se aplique la actualización pendiente." };
  } else if (directSaleItems.length > 0) {
    ({ data, error } = await supabase.rpc("create_pos_order_with_direct_sales", {
      ...platformPaymentArgs,
      p_items: operationalItems,
      p_direct_sales: directSalesPayload.flatMap((item) => item.payload ? [item.payload] : []),
      p_allow_pending_stock: allowPendingStock
    }));
    if (error?.code === "PGRST202") return { status: "error", message: "La venta libre estará disponible cuando se aplique la actualización pendiente." };
  } else if (collectionParty === "platform") {
    ({ data, error } = await supabase.rpc(allowPendingStock ? "create_pos_order_with_platform_line_pricing_and_pending_stock" : "create_pos_order_with_platform_line_pricing", {
      ...platformPaymentArgs,
      p_line_pricing: platformLinePricing
    }));
    if (error?.code === "PGRST202") return { status: "error", message: "La edición de precios por plataforma estará disponible cuando se aplique la actualización pendiente." };
  } else if (allowPendingStock) {
    ({ data, error } = await supabase.rpc("create_pos_order_with_pending_stock", platformPaymentArgs));
    if (error?.code === "PGRST202") return { status: "error", message: "La excepción temporal estará disponible cuando se aplique la actualización pendiente." };
  } else {
    ({ data, error } = await supabase.rpc("create_pos_order_with_platform_payment", platformPaymentArgs));
  }

  if (error) {
    if (confirmationStage === "commit" && /abort|timeout|timed out|fetch failed|network|connection/i.test(error.message)) {
      console.error("[pos-order-confirmation]", JSON.stringify({ stage: confirmationStage, timedOut: /abort|timeout|timed out/i.test(error.message) }));
      return {
        status: "error",
        confirmationOutcomeUnknown: true,
        message: "No llegó confirmación del servidor. Verifica Cobros del día o Listado de pedidos antes de volver a enviarlo."
      };
    }
    if (paidOrderEdit && /abre caja|caja.*abierta/i.test(error.message)) {
      return { status: "error", message: error.message, requiresCashSession: true };
    }
    if (hasTemporaryMenuItems && (error.code === "PGRST202" || /producto temporal|temporary_menu|pos_temporary_menu|tipo de item no valido/i.test(error.message))) {
      return { status: "error", message: "Las ventas temporales de Alitas y Lasañas requieren aplicar la actualización pendiente de POS." };
    }
    const errorWithDetails = error as typeof error & { details?: string | null };
    let stockShortages: PosStockShortage[] = [];
    if (error.message === "POS_STOCK_SHORTAGE" && errorWithDetails.details) {
      try {
        const parsed = JSON.parse(errorWithDetails.details);
        if (Array.isArray(parsed)) stockShortages = parsed as PosStockShortage[];
      } catch {
        stockShortages = [];
      }
    }

    if (stockShortages.length === 0 && /stock insuficiente/i.test(error.message)) {
      const { data: currentShortages } = await supabase.rpc("get_pos_order_stock_shortages", { p_items: rpcItems });
      if (Array.isArray(currentShortages)) stockShortages = currentShortages as PosStockShortage[];
    }

    if (stockShortages.length > 0) {
      return {
        status: "error",
        message: "No hay suficiente stock para elaborar este pedido.",
        stockShortages
      };
    }
    return { status: "error", message: error.message };
  }
  const order = data as PosOrderActionState["order"];
  confirmationStage = "post_commit";
  const transactionCompletedAt = performance.now();
  let postCreateWarning: string | null = null;
  const postCreateTasks: Array<{
    kind: "table" | "cashier" | "date" | "combo";
    promise: PromiseLike<{ error: { message: string } | null }>;
  }> = [];
  if (order?.id && tableId) postCreateTasks.push({
    kind: "table",
    promise: supabase.rpc("assign_pos_order_table", { p_order_id: order.id, p_table_id: tableId })
  });
  if (order?.id) {
    const serviceMode = kind === "local" ? "local" : kind === "delivery" ? "delivery" : pickupMode;
    postCreateTasks.push({
      kind: "cashier",
      promise: supabase.rpc("update_pos_order_cashier_controls", {
        p_order_id: order.id,
        p_service_mode: serviceMode,
        p_dispatch_status: null
      })
    });
  }
  if (order?.id && operationalSaleAt && !replacePendingOrderId) {
    postCreateTasks.push({
      kind: "date",
      promise: supabase.rpc("update_pos_order_operational_date", {
        p_order_id: order.id,
        p_ordered_at: operationalSaleAt
      })
    });
  }
  if (order?.id && comboSnapshots.length > 0) {
    postCreateTasks.push({
      kind: "combo",
      promise: supabase.from("pos_order_combo_snapshots").insert(
        comboSnapshots.map((snapshot) => ({
          order_id: order.id,
          combo_config_id: snapshot.combo_config_id,
          cart_line_key: snapshot.cart_line_key,
          sku: snapshot.sku,
          name: snapshot.name,
          quantity: snapshot.quantity,
          unit_price_cop: snapshot.unit_price_cop,
          normal_price_cop: snapshot.normal_price_cop,
          savings_cop: snapshot.savings_cop,
          price_adjustment_cop: snapshot.price_adjustment_cop,
          choices: snapshot.choices
        }))
      )
    });
  }
  const settledPostCreateTasks = await Promise.allSettled(postCreateTasks.map(({ promise }) => withPosTaskTimeout(promise, 8_000)));
  const postCreateFailure = settledPostCreateTasks.flatMap((result, index) => {
    if (result.status === "rejected") {
      const reason = result.reason;
      return [{ kind: postCreateTasks[index].kind, error: { message: reason instanceof Error ? reason.message : "Error de conexión." } }];
    }
    return result.value.error ? [{ kind: postCreateTasks[index].kind, error: result.value.error }] : [];
  })[0];
  const postCreateError = postCreateFailure?.error;
  const postCreateErrorKind = postCreateFailure?.kind;
  if (postCreateError && postCreateErrorKind === "table") postCreateWarning = `El pedido fue confirmado, pero no se pudo asignar la mesa: ${postCreateError.message}`;
  if (postCreateError && postCreateErrorKind === "cashier") postCreateWarning = `El pedido fue confirmado, pero no se pudo guardar su modalidad de entrega: ${postCreateError.message}`;
  if (postCreateError && postCreateErrorKind === "date") postCreateWarning = `El pedido fue confirmado, pero no se pudo aplicar la fecha de venta: ${postCreateError.message}`;
  if (postCreateError && postCreateErrorKind === "combo") postCreateWarning = `El pedido fue confirmado, pero no se pudo guardar el resumen del combo: ${postCreateError.message}`;

  const postWriteCompletedAt = performance.now();
  revalidateOrderMutation();
  const revalidationCompletedAt = performance.now();
  if (process.env.NODE_ENV !== "production" || process.env.POS_ORDER_PERFORMANCE_LOGS === "true") {
    // Optional operational telemetry: no order, customer, or inventory identifiers are logged.
    console.info("[pos-order-performance]", JSON.stringify({
      event: "confirmation",
      validation_ms: Math.round(validationCompletedAt - performanceStartedAt),
      atomic_write_ms: Math.round(transactionCompletedAt - validationCompletedAt),
      post_write_ms: Math.round(postWriteCompletedAt - transactionCompletedAt),
      revalidation_ms: Math.round(revalidationCompletedAt - postWriteCompletedAt),
      total_ms: Math.round(revalidationCompletedAt - performanceStartedAt)
    }));
  }
  return {
    status: "success",
    message: postCreateWarning ?? (replacePendingOrderId ? "Pedido pendiente actualizado correctamente." : "Pedido confirmado correctamente."),
    order
  };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    console.error("[pos-order-confirmation]", JSON.stringify({ stage: confirmationStage, timedOut }));
    if (confirmationStage === "commit" || confirmationStage === "post_commit") {
      return {
        status: "error",
        confirmationOutcomeUnknown: true,
        message: confirmationStage === "post_commit"
          ? "El pedido se guardó, pero una actualización adicional no respondió a tiempo. Verifica el pedido antes de volver a intentarlo."
          : "No llegó confirmación del servidor. Verifica Cobros del día o Listado de pedidos antes de volver a enviarlo."
      };
    }
    return {
      status: "error",
      message: timedOut
        ? "La conexión con el servidor de datos tardó demasiado. Revisa tu conexión e inténtalo nuevamente."
        : error instanceof Error ? error.message : "No se pudo validar el pedido."
    };
  }
}

export async function getPublicOrderInbox() {
  const supabase = await createServerSupabaseClient();
  const { data: allowed, error: permissionError } = await supabase.rpc("current_user_can_access_module", { p_module_key: "pedidos" });
  if (permissionError || !allowed) return { ok: false as const, requests: [] };
  const today = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const dayStart = new Date(`${today}T00:00:00-05:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const { data, error } = await supabase.from("public_order_requests")
    .select("id, channel, status, kind, customer_name, customer_phone, delivery_address, delivery_complement, notes, items, total_cop, created_at")
    .in("status", ["pending", "whatsapp_opened"]).gte("created_at", dayStart.toISOString()).lt("created_at", dayEnd.toISOString())
    .order("created_at", { ascending: false }).limit(100);
  if (error) return { ok: false as const, requests: [] };
  const requests = (data ?? []) as Array<{ id: string; channel: string; kind: string; customer_name: string; customer_phone: string; delivery_address: string | null; delivery_complement: string | null; notes: string | null; total_cop: number; created_at: string; items: Array<{ kind: string; id: string; secondary_id?: string | null; temporary_menu?: { selection_mode: string; beverage_inventory_item_id?: string | null } | null; quantity: number; unit_price_cop: number; combo_price_adjustment_cop?: number; combo_is_primary?: boolean }> }>;
  const items = requests.flatMap((request) => Array.isArray(request.items) ? request.items : []);
  const pizzaIds = [...new Set(items.filter((item) => item.kind === "pizza").flatMap((item) => [item.id, item.secondary_id].filter((id): id is string => Boolean(id))))];
  const productIds = [...new Set(items.flatMap((item) => item.kind === "sale_product" ? [item.id] : item.temporary_menu?.beverage_inventory_item_id ? [item.temporary_menu.beverage_inventory_item_id] : []))];
  const menuCodes = [...new Set(items.filter((item) => item.kind === "temporary_menu").map((item) => item.id))];
  const catalog = createSupabaseAdminClient() ?? supabase;
  const [pizzas, products, menu] = await Promise.all([
    pizzaIds.length ? catalog.from("pizza_price_configs").select("id, pizza_flavors(name), pizza_sizes(name)").in("id", pizzaIds) : Promise.resolve({ data: [] }),
    productIds.length ? catalog.from("inventory_items").select("id, name").in("id", productIds) : Promise.resolve({ data: [] }),
    menuCodes.length ? catalog.from("pos_temporary_menu_catalog").select("code, menu_family_items(name)").in("code", menuCodes) : Promise.resolve({ data: [] })
  ]);
  const relationLabel = (value: unknown) => {
    const row = Array.isArray(value) ? value[0] : value;
    return row && typeof row === "object" && "name" in row ? String(row.name) : "";
  };
  const names = new Map<string, string>();
  for (const row of pizzas.data ?? []) names.set(row.id, [relationLabel(row.pizza_flavors), relationLabel(row.pizza_sizes)].filter(Boolean).join(" · "));
  for (const row of products.data ?? []) names.set(row.id, row.name);
  for (const row of menu.data ?? []) names.set(row.code, relationLabel(row.menu_family_items));
  return { ok: true as const, requests: requests.map((request) => ({ ...request, total_cop: Number(request.total_cop), items: (request.items ?? []).map((item) => ({
    name: [names.get(item.id) || "Producto", item.secondary_id ? names.get(item.secondary_id) : null,
      item.temporary_menu?.selection_mode === "fries" ? "Papas adicionales" : item.temporary_menu?.beverage_inventory_item_id ? names.get(item.temporary_menu.beverage_inventory_item_id) : null
    ].filter(Boolean).join(" / "),
    quantity: Number(item.quantity), unit_price_cop: Number(item.unit_price_cop),
    adjustment_cop: item.combo_is_primary ? Number(item.combo_price_adjustment_cop ?? 0) : 0
  })) })) };
}

export async function submitPublicWhatsappRequest(input: {
  kind: "pickup" | "delivery"; customerName: string; phone: string; address: string; complement: string;
  notes: string; requestId: string; items: Array<Record<string, unknown>>;
}): Promise<FormActionState> {
  try {
    const admin = createSupabaseAdminClient();
    if (!admin) return { status: "error", message: "El registro de pedidos web no está configurado." };
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) return { status: "error", message: "El pedido no es válido." };
    const supabase = await createServerSupabaseClient();
    const { data: { user } } = await supabase.auth.getUser();
    const profile = user ? await admin.from("profiles").select("account_type, is_active").eq("id", user.id).maybeSingle() : null;
    const customerId = profile?.data?.account_type === "client" && profile.data.is_active !== false ? user!.id : null;
    const items = input.items.map((item) => ({
      kind: item.kind, id: item.id, secondary_id: item.secondary_id ?? null, quantity: item.quantity,
      additions: item.additions ?? [], removed_components: item.removed_components ?? [], line_key: item.line_key,
      temporary_menu: item.temporary_menu ?? null,
      combo_instance_id: item.combo_instance_id ?? null, combo_config_id: item.combo_config_id ?? null,
      combo_choices: item.combo_choices ?? [], unit_price_cop: 0
    }));
    const keys = new Set(items.map((item) => item.line_key));
    if (keys.size !== items.length || items.some((item) => typeof item.line_key !== "string" || !Number.isInteger(item.quantity) || Number(item.quantity) < 1 || Number(item.quantity) > 99)) {
      return { status: "error", message: "Las líneas del pedido no son válidas." };
    }
    for (const item of items.filter((entry) => entry.combo_instance_id)) {
      const components = items.filter((entry) => entry.combo_instance_id === item.combo_instance_id);
      const choices = components.flatMap((entry) => Array.isArray(entry.combo_choices) ? entry.combo_choices as Array<{ line_key?: string }> : []);
      if (choices.length !== components.length || choices.some((choice) => !components.some((component) => component.line_key === choice.line_key)) || new Set(choices.map((choice) => choice.line_key)).size !== choices.length) {
        return { status: "error", message: "Las opciones del combo están incompletas." };
      }
    }
    const expanded = await expandComboItemsForPos(admin, items);
    const { error } = await admin.rpc("create_web_whatsapp_order_request", {
      p_channel: "whatsapp", p_kind: input.kind, p_customer_name: input.customerName, p_customer_phone: input.phone,
      p_delivery_address: input.kind === "delivery" ? input.address : null,
      p_delivery_complement: input.kind === "delivery" ? input.complement : null, p_notes: input.notes,
      p_items: expanded.expandedItems, p_client_request_id: input.requestId, p_customer_id: customerId, p_combo_snapshots: expanded.snapshots
    });
    if (error) return { status: "error", message: error.code === "PGRST202" ? "La bandeja de pedidos web requiere la actualización pendiente." : error.message };
    return { status: "success", message: "Solicitud registrada." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No fue posible registrar la solicitud." };
  }
}

export async function acceptPublicOrderRequest(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const requestId = getString(formData, "request_id");
  if (!requestId) return { status: "error", message: "Selecciona una solicitud válida." };
  try {
    const supabase = await createServerSupabaseClient();
    const { error } = await supabase.rpc("accept_public_order_request", { p_request_id: requestId });
    if (error) return { status: "error", message: error.message };
    revalidatePath("/panel/pedidos");
    revalidatePath("/panel/pedidos/nuevo");
    revalidatePath("/panel/caja");
    revalidatePath("/panel/cocina");
    revalidateInventory();
    return { status: "success", message: "Solicitud aceptada y convertida en pedido." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No fue posible aceptar la solicitud." };
  }
}

export async function rejectPublicOrderRequest(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const requestId = getString(formData, "request_id");
  const reason = getString(formData, "reason");
  if (!requestId) return { status: "error", message: "Selecciona una solicitud válida." };
  try {
    const supabase = await createServerSupabaseClient();
    const { error } = await supabase.rpc("reject_public_order_request", { p_request_id: requestId, p_reason: reason || null });
    if (error) return { status: "error", message: error.message };
    revalidatePath("/panel/pedidos");
    revalidatePath("/panel/pedidos/nuevo");
    return { status: "success", message: "Solicitud rechazada." };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "No fue posible rechazar la solicitud." };
  }
}

export async function cancelPosOrder(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const orderId = getString(formData, "order_id");
  const reason = getString(formData, "reason");
  const reintegrateStockValue = getString(formData, "reintegrate_stock");
  if (!orderId) return { status: "error", message: "Pedido no valido." };
  if (reintegrateStockValue !== "true" && reintegrateStockValue !== "false") {
    return { status: "error", message: "Indica si deseas reponer el inventario al cancelar." };
  }

  const { data, error } = await supabase.rpc("cancel_pos_order_with_stock_decision", {
    p_order_id: orderId,
    p_reason: upperText(reason),
    p_reintegrate_stock: reintegrateStockValue === "true"
  });

  if (error) return { status: "error", message: error.message };
  revalidateOrderMutation();
  revalidateInventory();
  const result = (data ?? {}) as { already_cancelled?: boolean; reintegrated?: boolean; inventory_adjustment_count?: number };
  if (result.already_cancelled) return { status: "success", message: "El pedido ya estaba cancelado; no se duplicaron movimientos de inventario." };
  return {
    status: "success",
    message: result.reintegrated
      ? "Pedido cancelado y consumos repuestos al inventario."
      : `Pedido cancelado sin reponer inventario. Se registraron ${Number(result.inventory_adjustment_count ?? 0)} ajustes de salida auditables.`
  };
}

export async function getKitchenTicket(orderId: string): Promise<KitchenTicketState> {
  if (!orderId) return { status: "error", message: "Pedido no válido." };

  const supabase = await createServerSupabaseClient();
  const [{ data, error }, orderDetailsResult] = await Promise.all([
    supabase.rpc("get_kitchen_ticket", { p_order_id: orderId }),
    supabase
      .from("pos_orders")
      .select("table_name_snapshot, notes, pos_order_items(id, item_kind, inventory_item:inventory_items!pos_order_items_inventory_item_id_fkey(presentation_quantity, presentation_unit))")
      .eq("id", orderId)
      .maybeSingle()
  ]);
  if (error || !data) return { status: "error", message: error?.message ?? "No se pudo cargar la comanda de cocina." };

  const asRecord = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const asArray = (value: unknown) => Array.isArray(value) ? value : [];
  const text = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
  const optionalText = (value: unknown) => typeof value === "string" ? value : null;
  const quantity = (value: unknown) => {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const componentType = (value: unknown): "ingredient" | "preparation" | "addition" => value === "addition" || value === "preparation" ? value : "ingredient";
  const scope = (value: unknown): "whole" | "left" | "right" | null => value === "whole" || value === "left" || value === "right" ? value : null;
  const sourceMode = (value: unknown) => text(value, "purchased_base");
  const parseComponents = (value: unknown) => asArray(value).map((entry) => {
    const raw = asRecord(entry);
    return {
      type: componentType(raw.type),
      name: text(raw.name, "Ingrediente sin nombre"),
      quantity: quantity(raw.quantity),
      unit: getStockUnitFromValue(raw.unit),
      addition_name: optionalText(raw.addition_name),
      addition_scope: scope(raw.addition_scope),
      addition_scope_label: optionalText(raw.addition_scope_label)
    };
  });

  const raw = asRecord(data);
  const rawOrder = asRecord(raw.order);
  if (!text(rawOrder.id) || !text(rawOrder.code)) {
    return { status: "error", message: "La comanda recibida no tiene un pedido válido." };
  }

  const orderDetails = asRecord(orderDetailsResult.data);
  const presentationByOrderItemId = new Map(asArray(orderDetails.pos_order_items).map((entry) => {
    const inventoryItem = asRecord(asRecord(entry).inventory_item);
    const unit = text(inventoryItem.presentation_unit) as StockUnit;
    const presentationQuantity = quantity(inventoryItem.presentation_quantity);
    const presentation = asRecord(entry).item_kind === "sale_product" && presentationQuantity > 0 && ["g", "kg", "ml", "l", "unit"].includes(unit)
      ? { quantity: presentationQuantity, unit }
      : null;
    return [text(asRecord(entry).id), presentation] as const;
  }));

  const items = asArray(raw.items).map((entry) => {
    const item = asRecord(entry);
    const rawBase = asRecord(item.base);
    const hasBase = Object.keys(rawBase).length > 0;
    const kind: KitchenTicket["items"][number]["kind"] = item.kind === "pizza" || item.kind === "sale_product" || item.kind === "temporary_menu" || item.kind === "free_sale" ? item.kind : "unknown";
    return {
      id: text(item.id),
      kind,
      quantity: quantity(item.quantity),
      name: text(item.name, "Producto sin nombre"),
      notes: item.kind === "temporary_menu" && text(item.notes).trim().toUpperCase() === "PENDIENTE DE INTEGRACIÓN DE COSTOS Y CONSUMOS" ? null : optionalText(item.notes),
      size: optionalText(item.size),
      presentation: presentationByOrderItemId.get(text(item.id)) ?? null,
      requires_preparation: item.requires_preparation === true,
      base: hasBase ? {
        mode: sourceMode(rawBase.mode),
        name: optionalText(rawBase.name),
        size: optionalText(rawBase.size),
        quantity: quantity(rawBase.quantity),
        unit: getStockUnitFromValue(rawBase.unit),
        production_batches: asArray(rawBase.production_batches).map((batch) => {
          const source = asRecord(batch);
          return {
            production_number: Number.isFinite(Number(source.production_number)) ? Number(source.production_number) : null,
            elaborated_at: optionalText(source.elaborated_at),
            expiration_date: optionalText(source.expiration_date),
            quantity: quantity(source.quantity),
            unit: getStockUnitFromValue(source.unit)
          };
        })
      } : null,
      components: parseComponents(item.components)
    };
  });

  const rawSummary = asRecord(raw.summary);
  const bases = asArray(rawSummary.bases).map((entry) => {
    const base = asRecord(entry);
    return {
      mode: sourceMode(base.mode),
      name: text(base.name, "Base sin nombre"),
      size: optionalText(base.size),
      quantity: quantity(base.quantity),
      unit: getStockUnitFromValue(base.unit)
    };
  });

  return {
    status: "success",
    message: "Comanda de cocina cargada.",
    ticket: {
      order: {
        id: text(rawOrder.id),
        code: text(rawOrder.code),
        kind: text(rawOrder.kind),
        ordered_at: text(rawOrder.ordered_at),
        table_name: optionalText(orderDetails.table_name_snapshot) ?? optionalText(rawOrder.table_name_snapshot),
        notes: optionalText(orderDetails.notes)
      },
      items,
      summary: {
        pizza_count: quantity(rawSummary.pizza_count),
        bases,
        components: parseComponents(rawSummary.components).map(({ addition_name: _additionName, addition_scope: _additionScope, addition_scope_label: _additionScopeLabel, ...component }) => component)
      }
    }
  };
}
export async function getPosOrderReceipt(orderId: string): Promise<PosOrderReceiptState> {
  if (!orderId) return { status: "error", message: "Pedido no válido." };

  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("pos_orders")
    .select(`
      id, code, kind, table_name_snapshot, status, subtotal_cop, combo_price_adjustment_cop, discount_cop, delivery_cop, total_cop, payment_method, ordered_at,
      pos_order_payments(method, amount_cop, cash_received_cop, cash_change_cop),
      pos_order_items(
        id, item_kind, quantity, product_name_snapshot, unit_price_cop, line_subtotal_cop,
        inventory_item:inventory_items!pos_order_items_inventory_item_id_fkey(presentation_quantity, presentation_unit),
        pos_order_item_additions(quantity, name_snapshot, unit_price_cop, line_subtotal_cop)
      )
    `)
    .eq("id", orderId)
    .neq("status", "cancelled")
    .maybeSingle();

  if (error || !data) return { status: "error", message: error?.message ?? "No se pudo cargar el ticket del pedido." };

  const record = data as unknown as Record<string, unknown>;
  const numberValue = (value: unknown) => {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const text = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
  const asArray = (value: unknown) => Array.isArray(value) ? value as Array<Record<string, unknown>> : [];

  return {
    status: "success",
    message: "Ticket de cliente cargado.",
    receipt: {
      order: {
        id: text(record.id),
        code: text(record.code),
        kind: text(record.kind),
        table_name: typeof record.table_name_snapshot === "string" ? record.table_name_snapshot : null,
        subtotal_cop: numberValue(record.subtotal_cop),
        combo_price_adjustment_cop: numberValue(record.combo_price_adjustment_cop),
        discount_cop: numberValue(record.discount_cop),
        delivery_cop: numberValue(record.delivery_cop),
        total_cop: numberValue(record.total_cop),
        payment_method: text(record.payment_method),
        ordered_at: text(record.ordered_at)
      },
      items: asArray(record.pos_order_items).map((item) => ({
        id: text(item.id),
        kind: item.item_kind === "sale_product" ? "sale_product" as const : "pizza" as const,
        quantity: numberValue(item.quantity),
        name: text(item.product_name_snapshot, "Producto sin nombre"),
        presentation: (() => {
          if (item.item_kind !== "sale_product" || !item.inventory_item || typeof item.inventory_item !== "object") return null;
          const inventoryItem = item.inventory_item as Record<string, unknown>;
          const presentationQuantity = numberValue(inventoryItem.presentation_quantity);
          const presentationUnit = text(inventoryItem.presentation_unit) as StockUnit;
          if (presentationQuantity <= 0 || !["g", "kg", "ml", "l", "unit"].includes(presentationUnit)) return null;
          return formatStockQuantity(presentationQuantity, presentationUnit).replace(/,00 (?=(?:G|KG|ML|L|UND)$)/, " ");
        })(),
        unit_price_cop: numberValue(item.unit_price_cop),
        line_subtotal_cop: numberValue(item.line_subtotal_cop),
        additions: asArray(item.pos_order_item_additions).map((addition) => ({
          quantity: numberValue(addition.quantity),
          name: text(addition.name_snapshot, "Adición"),
          unit_price_cop: numberValue(addition.unit_price_cop),
          line_subtotal_cop: numberValue(addition.line_subtotal_cop)
        }))
      })),
      payments: asArray(record.pos_order_payments).map((payment) => ({
        method: text(payment.method),
        amount_cop: numberValue(payment.amount_cop),
        cash_received_cop: payment.cash_received_cop === null || payment.cash_received_cop === undefined ? null : numberValue(payment.cash_received_cop),
        cash_change_cop: payment.cash_change_cop === null || payment.cash_change_cop === undefined ? null : numberValue(payment.cash_change_cop)
      }))
    }
  };
}
export async function getPosOrderTestDeletionPreview(orderId: string): Promise<PosOrderTestDeletionPreviewState> {
  if (!orderId) return { status: "error", message: "Pedido no válido." };
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("get_pos_order_test_deletion_preview", { p_order_id: orderId });
  if (error || !data) return { status: "error", message: error?.message ?? "No se pudieron cargar los consumos reales del pedido." };

  const raw = data as Record<string, unknown>;
  const rawConsumptions = Array.isArray(raw.consumptions) ? raw.consumptions : [];
  const consumptions = rawConsumptions
    .map((entry) => entry as Record<string, unknown>)
    .filter((entry) => typeof entry.allocation_id === "string")
    .map((entry) => {
      const itemKind: "pizza" | "sale_product" | null = entry.item_kind === "pizza" || entry.item_kind === "sale_product" ? entry.item_kind : null;
      const sourceKind: "inventory_item" | "preparation" = entry.source_kind === "preparation" ? "preparation" : "inventory_item";
      return {
        allocation_id: String(entry.allocation_id),
        consumption_id: String(entry.consumption_id ?? ""),
        order_item_id: typeof entry.order_item_id === "string" ? entry.order_item_id : null,
        order_item_addition_id: typeof entry.order_item_addition_id === "string" ? entry.order_item_addition_id : null,
        item_name: String(entry.item_name ?? "Consumo sin línea"),
        item_kind: itemKind,
        quantity_base: Number(entry.quantity_base ?? 0),
        base_unit: getStockUnitFromValue(entry.base_unit),
        cost_cop: Number(entry.cost_cop ?? 0),
        source_kind: sourceKind,
        source_name: String(entry.source_name ?? "Fuente sin registro"),
        purchase_item_id: typeof entry.purchase_item_id === "string" ? entry.purchase_item_id : null,
        production_batch_id: typeof entry.production_batch_id === "string" ? entry.production_batch_id : null,
        origin_label: String(entry.origin_label ?? "Origen sin registro"),
        combo_name: typeof entry.combo_name === "string" ? entry.combo_name : null
      };
    });

  return {
    status: "success",
    message: "Consumos reales cargados.",
    preview: {
      order_id: String(raw.order_id ?? orderId),
      order_code: String(raw.order_code ?? ""),
      consumptions
    }
  };
}

export async function deletePosOrderForTesting(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const orderId = getString(formData, "order_id");
  if (!orderId) return { status: "error", message: "Pedido no válido." };

  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase.rpc("delete_pos_order_reintegrating_stock", {
    p_order_id: orderId,
    p_reason: getOptionalString(formData, "reason")
  });
  if (error) return { status: "error", message: error.message };

  const result = (data ?? {}) as { reintegrated_allocation_count?: number; retained_allocation_count?: number };
  revalidateInventory();
  revalidatePath("/panel/caja");
  revalidatePath("/panel/cocina");
  revalidatePath("/panel/reportes");
  return {
    status: "success",
    message: `Pedido eliminado. Se reintegraron ${Number(result.reintegrated_allocation_count ?? 0)} consumo(s); la operación y sus pagos quedaron auditados.`
  };
}

export async function updatePosOrderOperationalDate(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const orderId = getString(formData, "order_id");
  const date = getString(formData, "ordered_date");
  const time = getString(formData, "ordered_time");
  if (!orderId || !date || !time) return { status: "error", message: "Ingresa una fecha y hora válidas." };

  const orderedAt = new Date(`${date}T${time}:00-05:00`);
  if (Number.isNaN(orderedAt.getTime())) return { status: "error", message: "Ingresa una fecha y hora válidas." };
  if (orderedAt.getTime() > Date.now() + 5 * 60 * 1000) return { status: "error", message: "La fecha operativa no puede estar en el futuro." };

  const { error } = await supabase.rpc("update_pos_order_operational_date", {
    p_order_id: orderId,
    p_ordered_at: orderedAt.toISOString()
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/reportes");
  revalidatePath("/panel/caja");
  return { status: "success", message: "Fecha operativa actualizada." };
}

export async function updatePosOrderPaymentMethod(_previousState: FormActionState, formData: FormData): Promise<PosOrderActionState> {
  const supabase = await createServerSupabaseClient();
  const orderId = getString(formData, "order_id");
  const paymentMethod = getString(formData, "payment_method");
  const totalCop = getDecimal(formData, "total_cop", 0);
  const reason = getString(formData, "reason");
  if (!orderId) return { status: "error", message: "Pedido no valido." };
  if (!["cash", "transfer", "mixed", "pending"].includes(paymentMethod)) return { status: "error", message: "Selecciona el metodo de pago." };

  let payments: Array<Record<string, number | string>> = [];
  if (paymentMethod === "cash") {
    const cashReceived = getDecimal(formData, "cash_received_cop", totalCop);
    if (cashReceived < totalCop) return { status: "error", message: "El efectivo recibido no cubre el total." };
    payments = [{ method: "cash", amount_cop: totalCop, cash_received_cop: cashReceived, cash_change_cop: Math.max(0, cashReceived - totalCop) }];
  } else if (paymentMethod === "mixed") {
    const cashAmount = getDecimal(formData, "mixed_cash_cop", 0);
    const transferAmount = getDecimal(formData, "mixed_transfer_cop", 0);
    const cashReceived = getDecimal(formData, "mixed_cash_received_cop", cashAmount);
    if (cashAmount <= 0 || transferAmount <= 0) return { status: "error", message: "El pago mixto debe incluir efectivo y transferencia." };
    if (Math.round(cashAmount + transferAmount) !== Math.round(totalCop)) return { status: "error", message: "El desglose mixto debe sumar exactamente el total." };
    if (cashReceived < cashAmount) return { status: "error", message: "El efectivo recibido no cubre la parte en efectivo." };
    payments = [
      { method: "cash", amount_cop: cashAmount, cash_received_cop: cashReceived, cash_change_cop: Math.max(0, cashReceived - cashAmount) },
      { method: "transfer", amount_cop: transferAmount }
    ];
  } else {
    payments = [{ method: paymentMethod, amount_cop: totalCop }];
  }

  const requiresCashSession = paymentMethod === "cash" || (paymentMethod === "mixed" && getDecimal(formData, "mixed_cash_cop", 0) > 0);
  if (requiresCashSession) {
    const { data: cashSession, error: cashSessionError } = await supabase
      .from("cash_sessions")
      .select("id")
      .eq("status", "open")
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (cashSessionError) return { status: "error", message: cashSessionError.message };
    if (!cashSession) return { status: "error", message: "Abre caja antes de registrar pagos en efectivo.", requiresCashSession: true };
  }

  const { error } = await supabase.rpc("correct_pos_order_payment_method", {
    p_order_id: orderId,
    p_payment_method: paymentMethod,
    p_payments: payments,
    p_reason: upperText(reason)
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/caja");
  revalidatePath("/panel/reportes");
  return { status: "success", message: "Metodo de pago actualizado." };
}

export async function updatePendingPosOrderTable(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const orderId = getString(formData, "order_id");
  const tableId = getOptionalString(formData, "table_id");
  if (!orderId) return { status: "error", message: "Pedido no válido." };

  const { data: order, error: orderError } = await supabase
    .from("pos_orders")
    .select("id, kind, status")
    .eq("id", orderId)
    .maybeSingle();
  if (orderError || !order) return { status: "error", message: orderError?.message ?? "El pedido ya no está disponible." };
  if (order.kind !== "local") return { status: "error", message: "La mesa solo aplica para consumo en local." };
  if (order.status === "cancelled" || order.status === "delivered") return { status: "error", message: "No puedes cambiar la mesa de un pedido cancelado o entregado." };

  const { error } = await supabase.rpc("assign_pos_order_table", {
    p_order_id: orderId,
    p_table_id: tableId
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/pedidos/nuevo");
  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/cocina");
  return { status: "success", message: tableId ? "Mesa actualizada." : "Mesa quitada del pedido." };
}

export async function markPosOrderDelivered(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const orderId = getString(formData, "order_id");
  if (!orderId) return { status: "error", message: "Pedido no válido." };

  const { error } = await supabase.rpc("mark_pos_order_delivered", { p_order_id: orderId });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/pedidos/nuevo");
  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/cocina");
  return { status: "success", message: "Pedido marcado como despachado." };
}

export async function updatePosOrderCashierControls(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const orderId = getString(formData, "order_id");
  const serviceMode = getString(formData, "service_mode");
  const dispatchStatus = getString(formData, "dispatch_status");
  if (!orderId) return { status: "error", message: "Pedido no válido." };
  if (serviceMode && !["local", "pickup", "takeaway", "delivery"].includes(serviceMode)) {
    return { status: "error", message: "La modalidad seleccionada no es válida." };
  }
  if (dispatchStatus && !["pending", "delivered"].includes(dispatchStatus)) {
    return { status: "error", message: "El estado de entrega no es válido." };
  }
  if (!serviceMode && !dispatchStatus) return { status: "error", message: "No hay cambios para guardar." };

  const { error } = await supabase.rpc("update_pos_order_cashier_controls", {
    p_order_id: orderId,
    p_service_mode: serviceMode || null,
    p_dispatch_status: dispatchStatus || null
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/pedidos/nuevo");
  revalidatePath("/panel/pedidos");
  if (serviceMode) revalidatePath("/panel/cocina");
  return { status: "success", message: "Control del pedido actualizado." };
}

export async function updateKitchenOrderItemStatus(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const itemId = getString(formData, "kitchen_order_item_id");
  const status = getString(formData, "status");
  if (!itemId) return { status: "error", message: "Linea de cocina no valida." };
  if (!["in_preparation", "prepared"].includes(status)) return { status: "error", message: "Estado de cocina no valido." };

  const { error } = await supabase.rpc("update_kitchen_order_item_status", {
    p_kitchen_order_item_id: itemId,
    p_status: status
  });

  if (error) return { status: "error", message: error.message };
  revalidatePath("/panel/cocina");
  revalidatePath("/panel/pedidos");
  return { status: "success", message: "Linea actualizada." };
}

function isValidIpv4(value: string) {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function printerSettingsFromRow(row: Record<string, unknown>): ThermalPrinterSettings {
  const preferred = row.preferred_print_method;
  return {
    ip_address: String(row.ip_address ?? "").replace(/\/\d+$/, ""),
    port: Number(row.port ?? 9100),
    model: String(row.model ?? "JP58W"),
    paper_width_mm: Number(row.paper_width_mm ?? 58),
    printable_width_mm: Number(row.printable_width_mm ?? 48),
    preferred_print_method: preferred === "browser" ? preferred : "auto"
  };
}

export async function getThermalPrinterSettings(): Promise<ThermalPrinterSettingsState> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("printer_settings")
    .select("ip_address, port, model, paper_width_mm, printable_width_mm, preferred_print_method")
    .eq("id", true)
    .maybeSingle();

  if (error || !data) return { status: "error", message: error?.message ?? "No se encontró la configuración de impresora." };
  return { status: "success", message: "Configuración de impresora cargada.", settings: printerSettingsFromRow(data as Record<string, unknown>) };
}

export async function saveThermalPrinterSettings(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const user = await requireUserPermission(supabase, "configuracion.edit");
  const ipAddress = getString(formData, "ip_address");
  const port = getInteger(formData, "port", 9100);
  const preferredMethod = getString(formData, "preferred_print_method");

  if (!isValidIpv4(ipAddress)) return { status: "error", message: "Ingresa una dirección IPv4 válida para la impresora." };
  if (port < 1 || port > 65535) return { status: "error", message: "Ingresa un puerto entre 1 y 65535." };
  if (!["auto", "browser"].includes(preferredMethod)) return { status: "error", message: "Selecciona un método de impresión válido." };

  const { error } = await supabase.from("printer_settings").upsert({
    id: true,
    ip_address: ipAddress,
    port,
    model: "JP58W",
    paper_width_mm: 58,
    printable_width_mm: 48,
    preferred_print_method: preferredMethod,
    updated_at: new Date().toISOString(),
    updated_by: user.id
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/configuracion/impresoras");
  return { status: "success", message: "Configuración de impresora guardada." };
}

function printTemplateFromRow(kind: PrintTemplateKind, row: Record<string, unknown> | null | undefined) {
  return normalizePrintTemplate(kind, {
    elements: Array.isArray(row?.elements) ? row.elements : undefined,
    margin_mm: Number(row?.margin_mm ?? 0),
    line_spacing: Number(row?.line_spacing ?? 1),
    leading_blank_lines: Number(row?.leading_blank_lines ?? 0),
    trailing_blank_lines: Number(row?.trailing_blank_lines ?? 3)
  });
}

export async function getPrintTemplates(): Promise<PrintTemplatesState> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("print_templates")
    .select("kind, elements, margin_mm, line_spacing, leading_blank_lines, trailing_blank_lines")
    .in("kind", ["kitchen", "receipt"]);
  if (error) return { status: "error", message: error.message };
  const rows = new Map((data ?? []).map((row) => [String(row.kind), row as Record<string, unknown>]));
  return {
    status: "success",
    message: "Plantillas cargadas.",
    templates: {
      kitchen: printTemplateFromRow("kitchen", rows.get("kitchen")),
      receipt: printTemplateFromRow("receipt", rows.get("receipt"))
    }
  };
}

export async function savePrintTemplate(template: PrintTemplate): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const user = await requireUserPermission(supabase, "configuracion.edit");
  if (template.kind !== "kitchen" && template.kind !== "receipt") return { status: "error", message: "La plantilla no es válida." };
  const safeTemplate = normalizePrintTemplate(template.kind, template);
  const { error } = await supabase.from("print_templates").upsert({
    kind: safeTemplate.kind,
    elements: safeTemplate.elements,
    margin_mm: safeTemplate.margin_mm,
    line_spacing: safeTemplate.line_spacing,
    leading_blank_lines: safeTemplate.leading_blank_lines,
    trailing_blank_lines: safeTemplate.trailing_blank_lines,
    updated_at: new Date().toISOString(),
    updated_by: user.id
  });
  if (error) return { status: "error", message: error.message };
  revalidatePath("/panel/configuracion/plantillas-impresion");
  return { status: "success", message: "Plantilla guardada." };
}

export async function restoreDefaultPrintTemplate(kind: PrintTemplateKind): Promise<PrintTemplatesState> {
  if (kind !== "kitchen" && kind !== "receipt") return { status: "error", message: "La plantilla no es válida." };
  const result = await savePrintTemplate(defaultPrintTemplate(kind));
  if (result.status === "error") return { status: "error", message: result.message };
  const templatesResult = await getPrintTemplates();
  return templatesResult.status === "success"
    ? { ...templatesResult, message: "Se restauró la plantilla predeterminada." }
    : templatesResult;
}

export async function saveKitchenSettings(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const ovenCount = getInteger(formData, "oven_count", 1);
  const ovenWidthCm = getDecimal(formData, "oven_width_cm", 130);
  const ovenDepthCm = getDecimal(formData, "oven_depth_cm", 50);
  const warningThreshold = getInteger(formData, "warning_threshold_minutes", 12);
  const delayThreshold = getInteger(formData, "delay_threshold_minutes", 20);

  if (ovenCount <= 0) return { status: "error", message: "Ingresa al menos un horno." };
  if (ovenWidthCm <= 0 || ovenDepthCm <= 0) return { status: "error", message: "Ingresa medidas utiles del horno mayores a cero." };
  if (delayThreshold < warningThreshold) return { status: "error", message: "El umbral de retraso debe ser mayor o igual al de advertencia." };

  const userResult = await supabase.auth.getUser();
  const userId = userResult.data.user?.id ?? null;

  const { error: settingsError } = await supabase.from("kitchen_settings").upsert({
    id: true,
    oven_count: ovenCount,
    oven_width_cm: ovenWidthCm,
    oven_depth_cm: ovenDepthCm,
    sound_enabled_default: getBoolean(formData, "sound_enabled_default"),
    warning_threshold_minutes: warningThreshold,
    delay_threshold_minutes: delayThreshold,
    updated_at: new Date().toISOString(),
    updated_by: userId
  });

  if (settingsError) return { status: "error", message: settingsError.message };

  const sizeRows = getIndexedStrings(formData, "sizes").map((index) => ({
    pizza_size_id: getString(formData, `sizes[${index}][pizza_size_id]`),
    simultaneous_capacity: getInteger(formData, `sizes[${index}][simultaneous_capacity]`, 1),
    assembly_minutes: getInteger(formData, `sizes[${index}][assembly_minutes]`, 2),
    baking_minutes: getInteger(formData, `sizes[${index}][baking_minutes]`, 8),
    finishing_minutes: getInteger(formData, `sizes[${index}][finishing_minutes]`, 1),
    updated_at: new Date().toISOString(),
    updated_by: userId
  }));

  if (sizeRows.some((row) => !row.pizza_size_id)) return { status: "error", message: "Tamano de pizza no valido." };
  if (sizeRows.some((row) => row.simultaneous_capacity <= 0 || row.baking_minutes <= 0)) {
    return { status: "error", message: "Cada tamano necesita capacidad y horneado mayores a cero." };
  }

  if (sizeRows.length > 0) {
    const { error: sizesError } = await supabase.from("kitchen_size_settings").upsert(sizeRows, { onConflict: "pizza_size_id" });
    if (sizesError) return { status: "error", message: sizesError.message };
  }

  revalidatePath("/panel/configuracion");
  revalidatePath("/panel/configuracion/cocina");
  revalidatePath("/panel/cocina");
  return { status: "success", message: "Configuracion de cocina guardada correctamente." };
}

export async function savePublicBusinessSettings(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const businessName = getString(formData, "business_name");
  const whatsappNumber = getString(formData, "whatsapp_number").replace(/\D/g, "");
  let openingHours: Array<{ day: string; is_open: boolean; opens_at: string; closes_at: string }>;
  try {
    openingHours = JSON.parse(getString(formData, "opening_hours"));
  } catch {
    return { status: "error", message: "Los horarios no son validos." };
  }
  if (!businessName) return { status: "error", message: "Ingresa el nombre comercial." };
  if (!whatsappNumber || whatsappNumber.length < 10) return { status: "error", message: "Ingresa un WhatsApp valido con indicativo de pais." };
  if (!Array.isArray(openingHours) || openingHours.length !== 7 || openingHours.some((item) => !item || typeof item.day !== "string" || typeof item.is_open !== "boolean" || (item.is_open && (!/^\d{2}:\d{2}$/.test(item.opens_at) || !/^\d{2}:\d{2}$/.test(item.closes_at))))) {
    return { status: "error", message: "Revisa los horarios configurados." };
  }

  const basePayload = {
    business_name: businessName,
    whatsapp_number: whatsappNumber,
    public_phone: getOptionalString(formData, "public_phone"),
    public_address: getOptionalString(formData, "public_address"),
    public_neighborhood: getOptionalString(formData, "public_neighborhood"),
    public_city: getOptionalString(formData, "public_city"),
    public_weekday_hours: getOptionalString(formData, "public_weekday_hours"),
    public_weekend_hours: getOptionalString(formData, "public_weekend_hours"),
    public_maps_url: getOptionalString(formData, "public_maps_url"),
    public_info_text: getOptionalString(formData, "public_info_text"),
    public_instagram_url: getOptionalString(formData, "public_instagram_url"),
    public_facebook_url: getOptionalString(formData, "public_facebook_url"),
    public_opening_hours: openingHours
  };
  const legalPayload = {
    ...basePayload,
    public_email: getOptionalString(formData, "public_email"),
    legal_contact_email: getOptionalString(formData, "legal_contact_email"),
    public_direct_ordering_enabled: formData.get("public_direct_ordering_enabled") === "on"
  };

  const { error } = await supabase.from("site_settings").update(legalPayload).eq("id", true);
  if (error && /public_email|legal_contact_email|public_direct_ordering_enabled|schema cache/i.test(error.message)) {
    const { error: retryError } = await supabase.from("site_settings").update(basePayload).eq("id", true);
    if (retryError) return { status: "error", message: retryError.message };
  } else if (error) {
    return { status: "error", message: error.message };
  }

  revalidatePath("/");
  revalidatePath("/panel/configuracion/negocio");
  return { status: "success", message: "Informacion publica actualizada." };
}

async function requireUserPermission(supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>, permissionCode: string) {
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Debes iniciar sesion.");

  const { data, error } = await supabase.rpc("current_user_has_permission", { p_permission_code: permissionCode });
  if (error) throw new Error(error.message);
  if (!data) throw new Error("No tienes permisos para realizar esta accion.");
  return user;
}

function getRoleInputs(formData: FormData, fallbackRole?: string) {
  const roles = getJsonStringArray(formData, "roles").filter((role) => validRoles.has(role));
  if (roles.length > 0) return roles;
  const role = fallbackRole ?? getString(formData, "role");
  return validRoles.has(role) ? [role] : [];
}

export async function registerSystemUser(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const email = getString(formData, "email").toLowerCase();
  const fullName = upperText(getString(formData, "full_name"));
  const phone = getOptionalString(formData, "phone");
  const password = getString(formData, "password");
  const passwordConfirmation = getString(formData, "password_confirmation");
  const roles = getRoleInputs(formData);
  const isActive = getBoolean(formData, "is_active");
  const profileImage = getFormFile(formData, "profile_image");

  if (!email || !email.includes("@")) return { status: "error", message: "Ingresa un correo valido." };
  if (!fullName) return { status: "error", message: "Ingresa el nombre del usuario." };
  if (roles.length !== 1) return { status: "error", message: "Selecciona un rol principal." };
  if (password.length < 8) return { status: "error", message: "La contrasena debe tener al menos 8 caracteres." };
  if (password !== passwordConfirmation) return { status: "error", message: "Las contrasenas no coinciden." };

  const admin = createSupabaseAdminClient();
  if (!admin) {
    return {
      status: "error",
      message: "El registro de usuarios no esta disponible temporalmente. Contacta al administrador tecnico."
    };
  }

  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName, phone }
  });
  if (error || !data.user) return { status: "error", message: error?.message ?? "No se pudo registrar el usuario." };

  const removeCreatedAuthUser = async () => {
    await admin.from("profiles").delete().eq("id", data.user!.id);
    await admin.auth.admin.deleteUser(data.user!.id);
  };

  const { error: profileError } = await admin.from("profiles").upsert({
    id: data.user.id,
    email,
    full_name: fullName,
    phone,
    is_active: isActive,
    account_type: "staff",
    updated_at: new Date().toISOString()
  });
  if (profileError) {
    await removeCreatedAuthUser();
    return { status: "error", message: profileError.message };
  }

  let uploadedProfileImage: string | null = null;
  if (profileImage) {
    try {
      uploadedProfileImage = await uploadProfileImage(supabase, profileImage, data.user.id);
      const { error: avatarError } = await admin.from("profiles").update({ avatar_url: uploadedProfileImage, updated_at: new Date().toISOString() }).eq("id", data.user.id);
      if (avatarError) throw new Error(avatarError.message);
    } catch (error) {
      await removeProfileImage(supabase, uploadedProfileImage);
      await removeCreatedAuthUser();
      return { status: "error", message: error instanceof Error ? error.message : "No se pudo guardar la foto de perfil." };
    }
  }

  const { error: roleError } = await supabase.rpc("admin_set_user_roles", {
    p_user_id: data.user.id,
    p_roles: roles
  });
  if (roleError) {
    await removeProfileImage(supabase, uploadedProfileImage);
    await removeCreatedAuthUser();
    return { status: "error", message: roleError.message };
  }

  const { error: moduleAccessError } = await supabase.rpc("admin_set_user_module_access", {
    p_user_id: data.user.id,
    p_module_keys: getJsonStringArray(formData, "module_access")
  });
  if (moduleAccessError) {
    await removeProfileImage(supabase, uploadedProfileImage);
    await removeCreatedAuthUser();
    return { status: "error", message: moduleAccessError.message };
  }

  revalidatePath("/panel");
  revalidatePath("/panel/configuracion");
  return { status: "success", message: "Usuario registrado correctamente." };
}

export async function updateSystemUser(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const userId = getString(formData, "user_id");
  const accountType = getString(formData, "account_type") === "client" ? "client" : "staff";
  const roles = getRoleInputs(formData);
  const password = getString(formData, "password");
  const passwordConfirmation = getString(formData, "password_confirmation");
  const profileImage = getFormFile(formData, "profile_image");
  const shouldRemoveProfileImage = getString(formData, "remove_profile_image") === "1";
  if (!userId) return { status: "error", message: "Usuario no valido." };
  if (accountType === "staff" && roles.length !== 1) return { status: "error", message: "Selecciona un rol principal." };
  if (password || passwordConfirmation) {
    if (password.length < 8) return { status: "error", message: "La contrasena debe tener al menos 8 caracteres." };
    if (password !== passwordConfirmation) return { status: "error", message: "Las contrasenas no coinciden." };
  }

  const { data: currentProfile, error: currentProfileError } = await supabase.from("profiles").select("avatar_url").eq("id", userId).single();
  if (currentProfileError) return { status: "error", message: currentProfileError.message };
  const previousAvatarUrl = currentProfile.avatar_url;
  let nextAvatarUrl = shouldRemoveProfileImage ? null : previousAvatarUrl;
  let uploadedProfileImage: string | null = null;
  if (profileImage) {
    try {
      uploadedProfileImage = await uploadProfileImage(supabase, profileImage, userId);
      nextAvatarUrl = uploadedProfileImage;
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : "No se pudo subir la foto de perfil." };
    }
  }

  const { error: profileError } = await supabase.rpc("admin_update_user_profile", {
    p_user_id: userId,
    p_full_name: upperText(getString(formData, "full_name")),
    p_phone: getOptionalString(formData, "phone"),
    p_is_active: getBoolean(formData, "is_active"),
    p_account_type: accountType
  });
  if (profileError) {
    await removeProfileImage(supabase, uploadedProfileImage);
    return { status: "error", message: profileError.message };
  }

  if (accountType === "staff") {
    const { error: roleError } = await supabase.rpc("admin_set_user_roles", {
      p_user_id: userId,
      p_roles: roles
    });
    if (roleError) {
      await removeProfileImage(supabase, uploadedProfileImage);
      return { status: "error", message: roleError.message };
    }

    const { error: moduleAccessError } = await supabase.rpc("admin_set_user_module_access", {
      p_user_id: userId,
      p_module_keys: getJsonStringArray(formData, "module_access")
    });
    if (moduleAccessError) {
      await removeProfileImage(supabase, uploadedProfileImage);
      return { status: "error", message: moduleAccessError.message };
    }
  }

  if (password) {
    const admin = createSupabaseAdminClient();
    if (!admin) {
      await removeProfileImage(supabase, uploadedProfileImage);
      return { status: "error", message: "El cambio de contrasena no esta disponible temporalmente. Contacta al administrador tecnico." };
    }
    const { error: passwordError } = await admin.auth.admin.updateUserById(userId, { password });
    if (passwordError) {
      await removeProfileImage(supabase, uploadedProfileImage);
      return { status: "error", message: passwordError.message };
    }
  }

  if (nextAvatarUrl !== previousAvatarUrl) {
    const { error: avatarError } = await supabase.from("profiles").update({ avatar_url: nextAvatarUrl, updated_at: new Date().toISOString() }).eq("id", userId);
    if (avatarError) {
      await removeProfileImage(supabase, uploadedProfileImage);
      return { status: "error", message: avatarError.message };
    }
  }

  if (previousAvatarUrl && previousAvatarUrl !== nextAvatarUrl) await removeProfileImage(supabase, previousAvatarUrl);

  revalidatePath("/panel");
  revalidatePath("/panel/configuracion");
  return { status: "success", message: "Usuario actualizado correctamente." };
}

export async function saveSystemRole(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const role = getString(formData, "role");
  if (!validRoles.has(role)) return { status: "error", message: "Rol no valido." };

  const permissions = getJsonStringArray(formData, "permissions");
  const isSystemAdmin = role === "admin_sistema";
  const { error: roleError } = await supabase
    .from("app_roles")
    .update({
      name: upperText(getString(formData, "name")),
      description: getOptionalString(formData, "description"),
      is_active: isSystemAdmin ? true : getBoolean(formData, "is_active"),
      updated_at: new Date().toISOString()
    })
    .eq("role", role);
  if (roleError) return { status: "error", message: roleError.message };

  const { error } = await supabase.rpc("admin_save_role_permissions", {
    p_role: role,
    p_permission_codes: permissions
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel");
  revalidatePath("/panel/configuracion");
  return { status: "success", message: "Rol y permisos actualizados correctamente." };
}

export async function saveUserPermissionOverrides(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const userId = getString(formData, "user_id");
  if (!userId) return { status: "error", message: "Usuario no valido." };

  const { error } = await supabase.rpc("admin_save_user_permission_overrides", {
    p_user_id: userId,
    p_allow: getJsonStringArray(formData, "allow"),
    p_deny: getJsonStringArray(formData, "deny")
  });
  if (error) return { status: "error", message: error.message };

  revalidatePath("/panel/configuracion");
  return { status: "success", message: "Permisos del usuario actualizados correctamente." };
}

export async function sendPasswordRecovery(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const email = getString(formData, "email").toLowerCase();
  if (!email || !email.includes("@")) return { status: "error", message: "El usuario no tiene un correo valido." };
  const { error } = await supabase.auth.resetPasswordForEmail(email);
  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Recuperacion enviada correctamente." };
}

function revalidateCashAndExpenses() {
  revalidatePath("/panel/gastos");
  revalidatePath("/panel/gastos/categorias");
  revalidatePath("/panel/caja");
  revalidatePath("/panel/caja/movimientos");
  revalidatePath("/panel/caja/cierre");
  revalidatePath("/panel/caja/liquidaciones");
  revalidatePath("/panel/pedidos");
  revalidatePath("/panel/pedidos/nuevo");
}

export async function savePlatformPaymentSettings(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const platform = getString(formData, "platform");
  const commissionPercent = getDecimal(formData, "commission_percent", 0);
  const commissionTaxPercent = getDecimal(formData, "commission_tax_percent", 0);
  const fixedFeeCop = getDecimal(formData, "fixed_fee_cop", 0);
  const dueDays = Math.round(getDecimal(formData, "settlement_due_days", 7));
  const didiTuNegocioCommissionPercent = getDecimal(formData, "didi_tu_negocio_commission_percent", 9.5);
  const didiTuNegocioCommissionTaxPercent = getDecimal(formData, "didi_tu_negocio_commission_tax_percent", 0);
  const didiTuNegocioFixedFeeCop = getDecimal(formData, "didi_tu_negocio_fixed_fee_cop", 0);
  const didiTuNegocioDueDays = Math.round(getDecimal(formData, "didi_tu_negocio_settlement_due_days", 7));
  if (!["rappi", "didi"].includes(platform) || commissionPercent < 0 || commissionPercent > 100 || commissionTaxPercent < 0 || commissionTaxPercent > 100 || fixedFeeCop < 0 || dueDays < 0 || dueDays > 60) return { status: "error", message: "La configuración de plataforma no es válida." };
  if (platform === "didi" && (didiTuNegocioCommissionPercent < 0 || didiTuNegocioCommissionPercent > 100 || didiTuNegocioCommissionTaxPercent < 0 || didiTuNegocioCommissionTaxPercent > 100 || didiTuNegocioFixedFeeCop < 0 || didiTuNegocioDueDays < 0 || didiTuNegocioDueDays > 60)) return { status: "error", message: "La configuración de DiDi Tu Negocio no es válida." };
  const settingsUpdate = {
    commission_percent: commissionPercent,
    commission_tax_percent: commissionTaxPercent,
    fixed_fee_cop: fixedFeeCop,
    settlement_due_days: dueDays,
    ...(platform === "didi" ? {
      didi_tu_negocio_commission_percent: didiTuNegocioCommissionPercent,
      didi_tu_negocio_commission_tax_percent: didiTuNegocioCommissionTaxPercent,
      didi_tu_negocio_fixed_fee_cop: didiTuNegocioFixedFeeCop,
      didi_tu_negocio_settlement_due_days: didiTuNegocioDueDays
    } : {}),
    updated_at: new Date().toISOString()
  };
  let { error } = await supabase.from("platform_payment_settings").update(settingsUpdate).eq("platform", platform);
  if (error?.code === "PGRST204") {
    ({ error } = await supabase.from("platform_payment_settings").update({ commission_percent: commissionPercent, fixed_fee_cop: fixedFeeCop, settlement_due_days: dueDays, updated_at: new Date().toISOString() }).eq("platform", platform));
  }
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Configuración de plataforma guardada." };
}

export async function registerPlatformSettlementAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const platform = getString(formData, "platform");
  const receivedCop = getDecimal(formData, "received_cop", 0);
  const destination = getString(formData, "destination_account");
  const notes = getString(formData, "notes");
  let allocations: unknown;
  try { allocations = JSON.parse(getString(formData, "allocations")); } catch { return { status: "error", message: "La distribución de la liquidación no es válida." }; }
  const { error } = await supabase.rpc("register_platform_settlement", { p_platform: platform, p_received_at: new Date().toISOString(), p_received_cop: receivedCop, p_destination_account: destination, p_notes: notes, p_allocations: allocations });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Liquidación registrada sin afectar el efectivo del turno." };
}

export async function reconcilePlatformReceivableAction(receivableId: string): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("reconcile_platform_receivable", { p_receivable_id: receivableId });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Liquidación conciliada." };
}

export async function saveExpenseCategory(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "gastos.categories");

  const id = getOptionalString(formData, "id");
  const name = upperText(getOptionalString(formData, "name")) ?? "";
  const description = upperText(getOptionalString(formData, "description"));
  const isActive = getBoolean(formData, "is_active");

  if (!name) return { status: "error", message: "Ingresa el nombre de la categoria." };

  const { data: existing, error: existingError } = await supabase.from("expense_categories").select("id, name");
  if (existingError) return { status: "error", message: existingError.message };
  const normalizedName = normalizeMasterText(name);
  const duplicate = (existing ?? []).find((item) => item.id !== id && normalizeMasterText(item.name ?? "") === normalizedName);
  if (duplicate) return { status: "error", message: "Esta categoria ya esta registrada." };

  if (id) {
    const { error } = await supabase
      .from("expense_categories")
      .update({ name, description, is_active: isActive, updated_at: new Date().toISOString() })
      .eq("id", id);
    if (error) return { status: "error", message: error.message };
  } else {
    const { data: maxOrder } = await supabase.from("expense_categories").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
    const { error } = await supabase.from("expense_categories").insert({
      name,
      description,
      is_active: isActive,
      sort_order: Number(maxOrder?.sort_order ?? 0) + 1
    });
    if (error) return { status: "error", message: error.message };
  }

  revalidateCashAndExpenses();
  return { status: "success", message: id ? "Categoria actualizada correctamente." : "Categoria creada correctamente." };
}

export async function moveExpenseCategory(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const id = getString(formData, "id");
  const direction = getString(formData, "direction");
  if (!id || !["up", "down"].includes(direction)) return { status: "error", message: "Movimiento no valido." };
  const { error } = await supabase.rpc("move_expense_category", { p_category_id: id, p_direction: direction });
  if (error) return { status: "error", message: error.message };
  revalidatePath("/panel/gastos/categorias");
  return { status: "success", message: "Orden actualizado." };
}

export async function deleteExpenseCategory(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const id = getString(formData, "id");
  if (!id) return { status: "error", message: "Categoria no valida." };
  const { error } = await supabase.rpc("delete_expense_category", { p_category_id: id });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Categoria eliminada correctamente." };
}

export async function registerExpenseAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const categoryId = getString(formData, "category_id");
  const description = upperText(getString(formData, "description")) ?? "";
  const amountCop = getDecimal(formData, "amount_cop", 0);
  const paymentSource = getString(formData, "payment_source");
  const spentAt = getString(formData, "spent_at");

  if (!categoryId) return { status: "error", message: "Selecciona una categoria." };
  if (!description) return { status: "error", message: "Ingresa el concepto del gasto." };
  if (amountCop <= 0) return { status: "error", message: "Ingresa un valor mayor que cero." };
  if (!["cash_session", "bank_transfer", "custody_fund", "other"].includes(paymentSource)) {
    return { status: "error", message: "Selecciona el origen del pago." };
  }

  const { error } = await supabase.rpc("register_expense", {
    p_category_id: categoryId,
    p_description: description,
    p_amount_cop: amountCop,
    p_spent_at: spentAt ? new Date(spentAt).toISOString() : new Date().toISOString(),
    p_payment_source: paymentSource,
    p_supplier_id: getOptionalString(formData, "supplier_id"),
    p_beneficiary_name: upperText(getOptionalString(formData, "beneficiary_name")),
    p_document_number: upperText(getOptionalString(formData, "document_number")),
    p_notes: upperText(getOptionalString(formData, "notes")),
    p_receipt_url: getOptionalString(formData, "receipt_url"),
    p_custody_fund_id: getOptionalString(formData, "custody_fund_id")
  });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Gasto registrado correctamente." };
}

export async function voidExpenseAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const id = getString(formData, "id");
  const reason = upperText(getOptionalString(formData, "reason")) ?? "ANULACION";
  if (!id) return { status: "error", message: "Gasto no valido." };
  const { error } = await supabase.rpc("void_expense", { p_expense_id: id, p_reason: reason });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Gasto anulado correctamente." };
}

export async function openCashSessionAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const openingCashCop = getDecimal(formData, "opening_cash_cop", 0);
  if (openingCashCop < 0) return { status: "error", message: "La base inicial no puede ser negativa." };
  const { error } = await supabase.rpc("open_cash_session", {
    p_opening_cash_cop: openingCashCop,
    p_cash_register_id: getOptionalString(formData, "cash_register_id")
  });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Caja abierta correctamente." };
}

export async function registerCashMovementAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const sessionId = getString(formData, "cash_session_id");
  const movementKind = getString(formData, "movement_kind");
  const amountCop = getDecimal(formData, "amount_cop", 0);
  if (!sessionId) return { status: "error", message: "No hay una caja abierta seleccionada." };
  if (!["manual_income", "manual_out", "withdrawal"].includes(movementKind)) return { status: "error", message: "Tipo de movimiento no valido." };
  if (amountCop <= 0) return { status: "error", message: "Ingresa un valor mayor que cero." };
  const { error } = await supabase.rpc("register_cash_movement", {
    p_cash_session_id: sessionId,
    p_movement_kind: movementKind,
    p_amount_cop: amountCop,
    p_destination: getString(formData, "destination"),
    p_reason: upperText(getString(formData, "reason"))
  });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Movimiento registrado correctamente." };
}

export async function recordCashCountAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const sessionId = getString(formData, "cash_session_id");
  const countedCashCop = getDecimal(formData, "counted_cash_cop", 0);
  if (!sessionId) return { status: "error", message: "No hay una caja abierta seleccionada." };
  const { error } = await supabase.rpc("record_cash_count", {
    p_cash_session_id: sessionId,
    p_counted_cash_cop: countedCashCop,
    p_notes: upperText(getOptionalString(formData, "notes"))
  });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Arqueo registrado correctamente." };
}

export async function closeCashSessionAction(_previousState: FormActionState, formData: FormData): Promise<FormActionState> {
  const supabase = await createServerSupabaseClient();
  const sessionId = getString(formData, "cash_session_id");
  const countedCashCop = getDecimal(formData, "counted_cash_cop", 0);
  if (!sessionId) return { status: "error", message: "No hay una caja abierta seleccionada." };
  const { error } = await supabase.rpc("close_cash_session", {
    p_cash_session_id: sessionId,
    p_counted_cash_cop: countedCashCop,
    p_notes: upperText(getOptionalString(formData, "notes"))
  });
  if (error) return { status: "error", message: error.message };
  revalidateCashAndExpenses();
  return { status: "success", message: "Caja cerrada correctamente." };
}

export async function assignUserRole(formData: FormData) {
  const userId = getString(formData, "user_id");
  const role = getString(formData, "role");
  const supabase = await createServerSupabaseClient();
  if (!validRoles.has(role)) throw new Error("Rol no valido.");
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const { data: currentRoles, error: rolesError } = await supabase.from("user_roles").select("role").eq("user_id", userId);
  if (rolesError) throw new Error(rolesError.message);
  const roles = [...new Set([...(currentRoles?.map((item) => item.role) ?? []), role])];
  const { error } = await supabase.rpc("admin_set_user_roles", { p_user_id: userId, p_roles: roles });
  if (error) throw new Error(error.message);
  revalidatePath("/panel");
}

export async function removeUserRole(formData: FormData) {
  const userId = getString(formData, "user_id");
  const role = getString(formData, "role");
  const supabase = await createServerSupabaseClient();
  await requireUserPermission(supabase, "usuarios_permisos.manage");

  const { data: currentRoles, error: rolesError } = await supabase.from("user_roles").select("role").eq("user_id", userId);
  if (rolesError) throw new Error(rolesError.message);
  const roles = (currentRoles?.map((item) => item.role) ?? []).filter((item) => item !== role);
  const { error } = await supabase.rpc("admin_set_user_roles", { p_user_id: userId, p_roles: roles });
  if (error) throw new Error(error.message);
  revalidatePath("/panel");
}
