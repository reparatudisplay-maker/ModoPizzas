"use client";

import Image from "next/image";
import { useActionState, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useFormStatus } from "react-dom";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Camera, ChevronDown, Plus, Search, Trash2, Upload, X, ZoomIn } from "lucide-react";
import { createInventoryItemWithCommercialCode, lookupPurchaseCommercialCode, registerPurchase, saveCommercialCodeAssociation, type CommercialInventoryReference, type FormActionState } from "@/app/admin/actions";
import { isAmbiguousColombianThousandsInput, normalizeColombianDecimalInput, parseColombianDecimal } from "@/lib/number-format";
import { PurchaseCommercialCodeScanner } from "@/components/purchase-commercial-code-scanner";

type StockUnit = "g" | "kg" | "ml" | "l" | "unit";
type PurchaseKind = "ingredient" | "sale_product" | "supply";
type PurchaseMode = "total_weight" | "packages";
type InventoryItem = { id: string; name: string; sku?: string | null; unit: StockUnit; item_kind?: PurchaseKind | null; purchase_mode?: PurchaseMode | null; brand_id?: string | null; presentation_quantity: number | null; presentation_unit: StockUnit | null; is_active: boolean };
type LookupOption = { id: string; name: string; is_active: boolean };
type EditablePurchaseLine = { inventory_item_id: string; brand_id: string | null; purchased_quantity: number; quantity: number; unit: StockUnit; presentation_quantity: number | null; presentation_unit: StockUnit | null; merchandise_total_cop: number; expiration_date: string | null };
export type EditablePurchase = { id: string; supplier_id: string | null; notes: string | null; purchase_date: string; transport_cost_cop: number; invoice_photo_url: string | null; lines: EditablePurchaseLine[] };
type DraftLine = { key: string; inventory_item_id: string; brand_id: string; purchase_kind: PurchaseKind | ""; purchase_mode: PurchaseMode; quantity: string; confirm_ambiguous_quantity: boolean; package_content_quantity: string; presentation_unit: StockUnit; presentation_quantity: string; merchandise_total_cop: string; expiration_date: string; reference_sku: string };

const initialFormActionState: FormActionState = { status: "idle", message: "" };
const purchaseInvoicePhotoMaxSize = 4 * 1024 * 1024;
const purchaseInvoicePhotoTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const newKey = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const moneyFormatter = new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 2 });
const formatInteger = (value: string | number) => String(value).replace(/\D/g, "").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const formatDecimal = (value: string | number) => normalizeColombianDecimalInput(String(value), 3);
const parseMoney = (value: string) => parseColombianDecimal(value) ?? 0;
const formatMoneyDecimal = (value: string | number) => new Intl.NumberFormat("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(parseMoney(String(value)));
const moneyInputCharacters = (value: string) => value.replace(/[^\d.,]/g, "");
const parseDecimal = (value: string) => Number(value.replace(/\./g, "").replace(",", ".")) || 0;
const unitLabel = (unit: StockUnit) => unit === "unit" ? "UND" : unit.toUpperCase();
const normalSearch = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

function todayDateValue() { const date = new Date(); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
function emptyLine(): DraftLine { return { key: newKey(), inventory_item_id: "", brand_id: "", purchase_kind: "", purchase_mode: "total_weight", quantity: "", confirm_ambiguous_quantity: false, package_content_quantity: "", presentation_unit: "unit", presentation_quantity: "", merchandise_total_cop: "", expiration_date: "", reference_sku: "" }; }
function unitsFor(unit: StockUnit) { if (unit === "g" || unit === "kg") return [{ value: "g", label: "Gramos" }, { value: "kg", label: "Kilogramos" }] as const; if (unit === "ml" || unit === "l") return [{ value: "ml", label: "Mililitros" }, { value: "l", label: "Litros" }] as const; return [{ value: "unit", label: "Unidades" }] as const; }
const saleProductPresentationUnits = [{ value: "ml", label: "Mililitros" }, { value: "l", label: "Litros" }, { value: "g", label: "Gramos" }, { value: "kg", label: "Kilogramos" }, { value: "unit", label: "Unidades" }] as const;
function kindLabel(kind: PurchaseKind) { return kind === "ingredient" ? "Ingrediente" : kind === "sale_product" ? "Producto para venta" : "Insumo"; }
function packageContentLabel(unit: StockUnit) { return unit === "g" || unit === "kg" ? "Peso por paquete" : unit === "ml" || unit === "l" ? "Volumen por paquete" : unit === "unit" ? "Unidades por paquete" : "Cantidad por paquete"; }
function selectedMaster(items: InventoryItem[], id: string) { return items.find((item) => item.id === id); }

function lineFromEditable(line: EditablePurchaseLine, items: InventoryItem[]): DraftLine {
  const item = selectedMaster(items, line.inventory_item_id);
  const isSaleProduct = item?.item_kind === "sale_product";
  const isPackage = isSaleProduct
    ? Boolean(line.presentation_quantity && line.presentation_unit)
    : Boolean(line.presentation_quantity && line.presentation_unit && Number(line.presentation_quantity) !== Number(line.purchased_quantity));
  const unitsPerPackage = isPackage && isSaleProduct && Number(line.purchased_quantity) > 0
    ? Number(line.quantity) / Number(line.purchased_quantity)
    : line.presentation_quantity ?? "";
  return {
    key: newKey(),
    inventory_item_id: line.inventory_item_id,
    brand_id: line.brand_id ?? item?.brand_id ?? "",
    purchase_kind: item?.item_kind ?? "",
    purchase_mode: isPackage ? "packages" : "total_weight",
    quantity: formatDecimal(line.purchased_quantity),
    confirm_ambiguous_quantity: false,
    package_content_quantity: isPackage ? formatDecimal(unitsPerPackage) : "",
    presentation_unit: line.presentation_unit ?? item?.unit ?? "unit",
    presentation_quantity: isSaleProduct && isPackage
      ? formatDecimal(line.presentation_quantity ?? "")
      : !isPackage && line.presentation_quantity ? formatDecimal(line.presentation_quantity) : "",
    merchandise_total_cop: formatMoneyDecimal(line.merchandise_total_cop),
    expiration_date: line.expiration_date ?? "",
    reference_sku: ""
  };
}

function LookupSelect({ label, name, options, value, emptyLabel, onChange }: { label: string; name: string; options: LookupOption[]; value: string; emptyLabel: string; onChange: (value: string) => void }) {
  return <div className="field"><label>{label}</label><select name={name} onChange={(event) => onChange(event.target.value)} value={value}><option value="">{emptyLabel}</option>{options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}</select></div>;
}

function AutocompleteResultsPortal({ anchorRef, open, onClose, children }: { anchorRef: RefObject<HTMLDivElement | null>; open: boolean; onClose: () => void; children: ReactNode }) {
  const [position, setPosition] = useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const edge = 8;
      const anchorTop = Math.max(edge, Math.min(rect.top, window.innerHeight - edge));
      const anchorBottom = Math.max(edge, Math.min(rect.bottom, window.innerHeight - edge));
      const below = Math.max(0, window.innerHeight - anchorBottom - edge);
      const above = Math.max(0, anchorTop - edge);
      const openBelow = below > 0 && (below >= 180 || below >= above);
      const available = openBelow ? below : above;
      const width = Math.min(rect.width, window.innerWidth - edge * 2);
      setPosition({
        left: Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge)),
        ...(openBelow ? { top: anchorBottom - 2 } : { bottom: window.innerHeight - anchorTop - 2 }),
        width,
        maxHeight: Math.max(48, Math.min(260, available))
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const closeFromOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && (anchorRef.current?.contains(target) || resultsRef.current?.contains(target))) return;
      onClose();
    };
    document.addEventListener("pointerdown", closeFromOutside);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      document.removeEventListener("pointerdown", closeFromOutside);
    };
  }, [anchorRef, onClose, open]);

  if (!open || !position || typeof document === "undefined") return null;
  return createPortal(<div className="autocomplete-results autocomplete-results-portal" ref={resultsRef} style={position} role="listbox">{children}</div>, document.body);
}

function ProductAutocomplete({ items, selected, onSelect, onScan }: { items: InventoryItem[]; selected?: InventoryItem; onSelect: (item: InventoryItem | null) => void; onScan: () => void }) {
  const [query, setQuery] = useState(selected?.name ?? "");
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const anchorRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => { const queryValue = normalSearch(query); return items.filter((item) => !queryValue || normalSearch(`${item.name} ${item.sku ?? ""}`).includes(queryValue)).slice(0, 12); }, [items, query]);
  const choose = (item: InventoryItem) => { onSelect(item); setQuery(item.name); setIsOpen(false); };
  return <div className="field full product-autocomplete"><label>Producto</label><div className="autocomplete-control" ref={anchorRef}><Search aria-hidden="true" size={17} /><input autoComplete="off" disabled={Boolean(selected)} onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); setIsOpen(true); }} onFocus={() => !selected && setIsOpen(true)} onKeyDown={(event) => { if (selected) return; if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex((current) => Math.min(current + 1, Math.max(matches.length - 1, 0))); } if (event.key === "ArrowUp") { event.preventDefault(); setActiveIndex((current) => Math.max(current - 1, 0)); } if (event.key === "Enter" && matches[activeIndex]) { event.preventDefault(); choose(matches[activeIndex]); } if (event.key === "Escape") setIsOpen(false); }} placeholder="Buscar por nombre o SKU" type="text" value={query} />{selected ? <button aria-label="Limpiar producto" className="icon-button" onClick={() => { onSelect(null); setQuery(""); setIsOpen(true); }} title="Cambiar producto" type="button"><X size={16} /></button> : <ChevronDown aria-hidden="true" size={17} />}<button aria-label="Escanear código de barras o QR" className="icon-button purchase-scan-trigger" onClick={onScan} title="Escanear código de barras o QR" type="button"><Camera size={16} /></button></div><AutocompleteResultsPortal anchorRef={anchorRef} onClose={() => setIsOpen(false)} open={isOpen && !selected}>{matches.length ? matches.map((item, index) => <button aria-selected={index === activeIndex} className={index === activeIndex ? "active" : ""} key={item.id} onPointerDown={(event) => { event.preventDefault(); choose(item); }} role="option" type="button"><span><strong>{item.name}</strong>{item.sku ? <small>{item.sku}</small> : null}</span><small>{item.item_kind ? kindLabel(item.item_kind) : "Producto"}</small></button>) : <p className="muted">No hay productos que coincidan.</p>}</AutocompleteResultsPortal></div>;
}

function commercialReferenceLabel(item: InventoryItem) {
  const presentation = item.presentation_quantity && item.presentation_unit
    ? formatReferenceQuantity(item.presentation_quantity, item.presentation_unit)
    : "Referencia general";
  return `${item.name} · ${presentation}`;
}

function CommercialReferenceAutocomplete({ items, selected, onSelect }: { items: InventoryItem[]; selected: InventoryItem | null; onSelect: (item: InventoryItem | null) => void }) {
  const [query, setQuery] = useState(selected ? commercialReferenceLabel(selected) : "");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const anchorRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => {
    const normalized = normalSearch(query);
    return items.filter((item) => !normalized || normalSearch(`${commercialReferenceLabel(item)} ${item.sku ?? ""} ${item.item_kind ?? ""}`).includes(normalized)).slice(0, 12);
  }, [items, query]);
  const choose = (item: InventoryItem) => { onSelect(item); setQuery(commercialReferenceLabel(item)); setOpen(false); };
  return <div className="field full product-autocomplete purchase-commercial-reference-select"><label>Producto o presentación</label><div className="autocomplete-control" ref={anchorRef}><Search aria-hidden="true" size={16} /><input autoComplete="off" disabled={Boolean(selected)} onChange={(event) => { setQuery(event.target.value); setOpen(true); setActiveIndex(0); }} onFocus={() => !selected && setOpen(true)} onKeyDown={(event) => { if (selected) return; if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex((current) => Math.min(current + 1, Math.max(matches.length - 1, 0))); } if (event.key === "ArrowUp") { event.preventDefault(); setActiveIndex((current) => Math.max(0, current - 1)); } if (event.key === "Enter" && matches[activeIndex]) { event.preventDefault(); choose(matches[activeIndex]); } if (event.key === "Escape") setOpen(false); }} placeholder="Buscar referencia o presentación" value={query} />{selected ? <button aria-label="Cambiar referencia" className="icon-button" onClick={() => { onSelect(null); setQuery(""); setOpen(true); }} title="Cambiar referencia" type="button"><X size={15} /></button> : <ChevronDown aria-hidden="true" size={16} />}</div><AutocompleteResultsPortal anchorRef={anchorRef} onClose={() => setOpen(false)} open={open && !selected}>{matches.length ? matches.map((item, index) => <button aria-selected={index === activeIndex} className={index === activeIndex ? "active" : ""} key={item.id} onPointerDown={(event) => { event.preventDefault(); choose(item); }} role="option" type="button"><span><strong>{item.name}</strong><small>{commercialReferenceLabel(item).split(" · ")[1]}</small></span><small>{item.item_kind ? kindLabel(item.item_kind) : "Producto"}{item.sku ? ` · ${item.sku}` : ""}</small></button>) : <p className="muted">No hay referencias que coincidan.</p>}</AutocompleteResultsPortal></div>;
}

function totalQuantity(line: DraftLine) {
  const quantity = parseDecimal(line.quantity);
  if (line.purchase_mode !== "packages") return quantity ? `${formatDecimal(quantity)} ${unitLabel(line.presentation_unit)}` : null;
  const content = parseDecimal(line.package_content_quantity);
  return quantity && content ? `${formatDecimal(quantity * content)} ${unitLabel(line.presentation_unit)}` : null;
}
function formatReferenceQuantity(quantity: number, unit: StockUnit) {
  if (unit === "ml") return quantity >= 1000 ? `${formatDecimal(quantity / 1000)} L` : `${formatDecimal(quantity)} ML`;
  if (unit === "l") return quantity < 1 ? `${formatDecimal(quantity * 1000)} ML` : `${formatDecimal(quantity)} L`;
  if (unit === "g") return quantity >= 1000 ? `${formatDecimal(quantity / 1000)} KG` : `${formatDecimal(quantity)} G`;
  if (unit === "kg") return quantity < 1 ? `${formatDecimal(quantity * 1000)} G` : `${formatDecimal(quantity)} KG`;
  return `${formatDecimal(quantity)} UND`;
}
function formatUnitCost(value: number, unit: StockUnit) { return `${moneyFormatter.format(value)} / ${unitLabel(unit)}`; }

function PurchaseCostSummary({ baseQuantity, effectiveCost, merchandiseTotal, packageCount, packageMode, transportAllocation, unit }: { baseQuantity: number; effectiveCost: number; merchandiseTotal: number; packageCount: number; packageMode: boolean; transportAllocation: number; unit: StockUnit }) {
  if (merchandiseTotal <= 0 || baseQuantity <= 0) return null;

  return <div className="purchase-cost-reference"><div className="purchase-cost-grid"><span><small>Costo unitario sin domicilio</small><b>{formatUnitCost(merchandiseTotal / baseQuantity, unit)}</b></span><span><small>Domicilio proporcional asignado</small><b>{moneyFormatter.format(transportAllocation)}</b></span><span className="purchase-final-unit-cost"><small>Costo unitario final con domicilio</small><b>{formatUnitCost(effectiveCost / baseQuantity, unit)}</b></span>{packageMode && packageCount > 0 ? <span><small>Costo final por paquete</small><b>{moneyFormatter.format(effectiveCost / packageCount)}</b></span> : null}</div></div>;
}

function PurchaseLineEditor({ brands, items, line, index, canRemove, transportAllocation, duplicate, onChange, onRemove, onScan }: { brands: LookupOption[]; items: InventoryItem[]; line: DraftLine; index: number; canRemove: boolean; transportAllocation: number; duplicate: boolean; onChange: (next: DraftLine) => void; onRemove: () => void; onScan: () => void }) {
  const selected = selectedMaster(items, line.inventory_item_id);
  const kind = selected?.item_kind ?? line.purchase_kind;
  const packageMode = line.purchase_mode === "packages";
  const saleProductPackage = packageMode && kind === "sale_product";
  const unitOptions = unitsFor(selected?.unit ?? line.presentation_unit);
  const presentationUnitOptions = kind === "sale_product" ? saleProductPresentationUnits : unitOptions;
  const canPickMode = selected?.unit === "unit" && kind !== "sale_product";
  const merchandiseTotal = parseMoney(line.merchandise_total_cop);
  const packageCount = parseDecimal(line.quantity);
  const hasAmbiguousQuantity = isAmbiguousColombianThousandsInput(line.quantity);
  const effectiveCost = merchandiseTotal + transportAllocation;
  const unitsPerPackage = parseDecimal(line.package_content_quantity);
  const baseQuantity = packageMode ? packageCount * unitsPerPackage : parseDecimal(line.quantity);
  const update = (patch: Partial<DraftLine>) => onChange({ ...line, ...patch });
  const selectProduct = (item: InventoryItem | null) => {
    const presentationUnit = item?.unit === "kg" ? "g" : item?.unit === "l" ? "ml" : item?.unit ?? "unit";
    update({ inventory_item_id: item?.id ?? "", brand_id: item?.brand_id ?? "", purchase_kind: item?.item_kind ?? "", purchase_mode: item?.purchase_mode ?? "total_weight", presentation_unit: presentationUnit, package_content_quantity: "", presentation_quantity: "", reference_sku: "" });
  };
  return <fieldset aria-label={`Línea ${index + 1} de la factura`} className="purchase-line-card">
    <legend className="sr-only">Línea {index + 1}</legend>
    <div className="form-grid purchase-line-grid">
      <span aria-hidden="true" className="purchase-line-index">{index + 1}</span>
      <ProductAutocomplete items={items} onSelect={selectProduct} onScan={onScan} selected={selected} />
      {selected ? <>
        <div className="field"><label>Tipo</label><input disabled value={kindLabel(kind as PurchaseKind)} /></div>
        <div className="field"><label>Forma de compra</label>{canPickMode ? <select onChange={(event) => update({ purchase_mode: event.target.value as PurchaseMode, package_content_quantity: "" })} value={line.purchase_mode}><option value="total_weight">Unidades</option><option value="packages">Paquetes</option></select> : <input disabled value={packageMode ? "Paquetes" : "Peso o volumen"} />}</div>
        <div className="field purchase-line-quantity"><label>{packageMode ? "Cantidad de paquetes" : selected.unit === "unit" ? "Cantidad" : "Peso o volumen"}</label><input inputMode="decimal" onBlur={() => !hasAmbiguousQuantity && update({ quantity: formatDecimal(line.quantity) })} onChange={(event) => update({ quantity: event.target.value.replace(/[^\d.,]/g, ""), confirm_ambiguous_quantity: false })} placeholder="0" type="text" value={line.quantity} />{hasAmbiguousQuantity ? <label className="purchase-quantity-warning"><input checked={line.confirm_ambiguous_quantity} onChange={(event) => update({ confirm_ambiguous_quantity: event.target.checked })} type="checkbox" /> Se registrará como {formatDecimal(packageCount)}. Para miles usa punto: {line.quantity.replace(/,/g, ".")}.</label> : null}</div>
        {packageMode ? saleProductPackage ? <><div className="field"><label>Unidades por paquete</label><input inputMode="decimal" onBlur={() => update({ package_content_quantity: formatDecimal(line.package_content_quantity) })} onChange={(event) => update({ package_content_quantity: event.target.value.replace(/[^\d.,]/g, "") })} placeholder="Ej. 12" type="text" value={line.package_content_quantity} /></div><div className="field"><label>Presentaci&oacute;n por unidad</label><input inputMode="decimal" onBlur={() => update({ presentation_quantity: formatDecimal(line.presentation_quantity) })} onChange={(event) => update({ presentation_quantity: event.target.value.replace(/[^\d.,]/g, "") })} placeholder="Ej. 250" type="text" value={line.presentation_quantity} /></div><div className="field"><label>Unidad presentaci&oacute;n</label><select onChange={(event) => update({ presentation_unit: event.target.value as StockUnit })} value={line.presentation_unit}>{presentationUnitOptions.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}</select></div></> : <><div className="field"><label>{packageContentLabel(line.presentation_unit)}</label><input inputMode="decimal" onBlur={() => update({ package_content_quantity: formatDecimal(line.package_content_quantity) })} onChange={(event) => update({ package_content_quantity: event.target.value.replace(/[^\d.,]/g, "") })} placeholder="Ej. 1,5" type="text" value={line.package_content_quantity} /></div><div className="field"><label>Unidad</label><select onChange={(event) => update({ presentation_unit: event.target.value as StockUnit })} value={line.presentation_unit}>{unitOptions.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}</select></div></> : selected.unit !== "unit" ? <div className="field"><label>Unidad</label><select onChange={(event) => update({ presentation_unit: event.target.value as StockUnit })} value={line.presentation_unit}>{unitOptions.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}</select></div> : null}
        <div className="field purchase-line-value"><label>Valor mercancía COP</label><input inputMode="decimal" onBlur={() => update({ merchandise_total_cop: line.merchandise_total_cop ? formatMoneyDecimal(line.merchandise_total_cop) : "" })} onChange={(event) => update({ merchandise_total_cop: moneyInputCharacters(event.target.value) })} placeholder="$ 0,00" type="text" value={line.merchandise_total_cop} /></div>
        {selected.sku ? <div className="field"><label>SKU</label><input disabled value={selected.sku} /></div> : null}
        <LookupSelect emptyLabel="Sin marca" label="Marca" name={`line-brand-${line.key}`} onChange={(brand_id) => update({ brand_id })} options={brands} value={line.brand_id} />
        <div className="field"><label>Vencimiento</label><input onChange={(event) => update({ expiration_date: event.target.value })} type="date" value={line.expiration_date} /></div>
        {totalQuantity(line) || merchandiseTotal > 0 ? <aside className="purchase-line-calculation">
          {!saleProductPackage && totalQuantity(line) ? <strong>{packageMode ? `${formatDecimal(packageCount)} paquetes × ${formatDecimal(unitsPerPackage)} ${unitLabel(line.presentation_unit)} = ${totalQuantity(line)}` : `Cantidad total: ${totalQuantity(line)}`}</strong> : null}
          <PurchaseCostSummary baseQuantity={baseQuantity} effectiveCost={effectiveCost} merchandiseTotal={merchandiseTotal} packageCount={packageCount} packageMode={packageMode} transportAllocation={transportAllocation} unit={saleProductPackage ? "unit" : line.presentation_unit} />
          {duplicate ? <p className="purchase-duplicate-warning">Este producto ya está en otra línea. Conserva ambas solo si cambian lote, marca, vencimiento o presentación.</p> : null}
        </aside> : null}
      </> : null}
      {canRemove ? <button aria-label={`Eliminar línea ${index + 1}`} className="icon-button danger-button purchase-line-remove" onClick={onRemove} title="Eliminar producto" type="button"><Trash2 size={16} /></button> : null}
    </div>
  </fieldset>;
}

function transportAllocations(lines: DraftLine[], transportCost: number) {
  const subtotal = lines.reduce((sum, line) => sum + parseMoney(line.merchandise_total_cop), 0);
  let allocated = 0;
  return lines.map((line, index) => { if (!subtotal || !transportCost) return 0; if (index === lines.length - 1) return transportCost - allocated; const amount = Math.floor(transportCost * (parseMoney(line.merchandise_total_cop) / subtotal)); allocated += amount; return amount; });
}

function InvoicePhotoField({ initialUrl }: { initialUrl: string | null }) {
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const hasInitialPhoto = Boolean(initialUrl);
  const [previewUrl, setPreviewUrl] = useState(initialUrl);
  const [photoAction, setPhotoAction] = useState<"keep" | "replace" | "remove">("keep");
  const [error, setError] = useState("");
  const [isViewerOpen, setIsViewerOpen] = useState(false);

  useEffect(() => () => {
    if (previewUrl?.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  function clearInputs() {
    if (cameraInputRef.current) cameraInputRef.current.value = "";
    if (uploadInputRef.current) uploadInputRef.current.value = "";
  }

  function chooseFile(file: File | null, source: "camera" | "upload") {
    if (!file) return;
    if (!purchaseInvoicePhotoTypes.has(file.type)) {
      setError("La foto debe ser JPG, PNG o WEBP.");
      return;
    }
    if (file.size > purchaseInvoicePhotoMaxSize) {
      setError("La foto no puede superar 4 MB.");
      return;
    }
    if (source === "camera" && uploadInputRef.current) uploadInputRef.current.value = "";
    if (source === "upload" && cameraInputRef.current) cameraInputRef.current.value = "";
    if (previewUrl?.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(URL.createObjectURL(file));
    setPhotoAction("replace");
    setError("");
  }

  function removePhoto() {
    if (previewUrl?.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
    clearInputs();
    setPreviewUrl(null);
    setPhotoAction(hasInitialPhoto ? "remove" : "keep");
    setError("");
  }

  return (
    <div className="field purchase-invoice-photo-field">
      <label>Foto de factura <span>(Opcional)</span></label>
      <input name="invoice_photo_action" type="hidden" value={photoAction} />
      <input accept="image/jpeg,image/png,image/webp" className="purchase-invoice-file-input" name="invoice_photo" onChange={(event) => chooseFile(event.target.files?.[0] ?? null, "camera")} ref={cameraInputRef} type="file" capture="environment" />
      <input accept="image/jpeg,image/png,image/webp" className="purchase-invoice-file-input" name="invoice_photo" onChange={(event) => chooseFile(event.target.files?.[0] ?? null, "upload")} ref={uploadInputRef} type="file" />
      <div className="purchase-invoice-photo-actions">
        <button className="ghost-button icon-text-button" onClick={() => cameraInputRef.current?.click()} type="button"><Camera size={16} /> Tomar foto</button>
        <button className="ghost-button icon-text-button" onClick={() => uploadInputRef.current?.click()} type="button"><Upload size={16} /> Subir imagen</button>
      </div>
      {previewUrl ? (
        <div className="purchase-invoice-photo-preview">
          <button aria-label="Ampliar foto de factura" className="purchase-invoice-photo-thumbnail" onClick={() => setIsViewerOpen(true)} type="button">
            <Image alt="Vista previa de la factura" height={160} src={previewUrl} unoptimized width={220} />
          </button>
          <div>
            <button className="ghost-button icon-text-button" onClick={() => setIsViewerOpen(true)} type="button"><ZoomIn size={16} /> Ampliar</button>
            <button className="ghost-button danger-button icon-text-button" onClick={removePhoto} type="button"><Trash2 size={16} /> Eliminar foto</button>
          </div>
        </div>
      ) : <small className="muted">JPG, PNG o WEBP. Máximo 4 MB.</small>}
      {error ? <small className="field-error">{error}</small> : null}
      {isViewerOpen && previewUrl ? (
        <div className="modal-backdrop nested-modal-backdrop" role="presentation">
          <section aria-label="Foto de factura" aria-modal="true" className="modal-panel purchase-invoice-photo-viewer" role="dialog">
            <header className="modal-header"><div><strong>Foto de factura</strong></div><button className="icon-button" onClick={() => setIsViewerOpen(false)} title="Cerrar" type="button"><X size={18} /></button></header>
            <Image alt="Factura de compra" height={1200} src={previewUrl} unoptimized width={900} />
          </section>
        </div>
      ) : null}
    </div>
  );
}

export function PurchaseForm({ items, suppliers, brands, editPurchase, onSaved, onCancel }: { items: InventoryItem[]; suppliers: LookupOption[]; brands: LookupOption[]; editPurchase?: EditablePurchase | null; onSaved?: () => void; onCancel?: () => void }) {
  const [state, formAction] = useActionState(registerPurchase, initialFormActionState);
  const [availableItems, setAvailableItems] = useState(items);
  const masters = useMemo(() => availableItems.filter((item) => item.is_active && item.presentation_quantity === null), [availableItems]);
  const [lines, setLines] = useState<DraftLine[]>(() => editPurchase?.lines.length ? editPurchase.lines.map((line) => lineFromEditable(line, masters)) : [emptyLine()]);
  const [supplierId, setSupplierId] = useState(editPurchase?.supplier_id ?? "");
  const [notes, setNotes] = useState(editPurchase?.notes ?? "");
  const [transport, setTransport] = useState(editPurchase ? formatInteger(editPurchase.transport_cost_cop) : "");
  const [scannerLineKey, setScannerLineKey] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [associationOpen, setAssociationOpen] = useState(false);
  const [associationCode, setAssociationCode] = useState("");
  const [associationSymbology, setAssociationSymbology] = useState("unknown");
  const [associationReference, setAssociationReference] = useState<InventoryItem | null>(null);
  const [associationCurrentReference, setAssociationCurrentReference] = useState<InventoryItem | null>(null);
  const [associationMessage, setAssociationMessage] = useState("");
  const [associationBusy, setAssociationBusy] = useState(false);
  const [requiresReassignmentConfirmation, setRequiresReassignmentConfirmation] = useState(false);
  const [createReferenceOpen, setCreateReferenceOpen] = useState(false);
  const [newReferenceName, setNewReferenceName] = useState("");
  const [newReferenceKind, setNewReferenceKind] = useState<PurchaseKind | "">("");
  const [newReferenceUnit, setNewReferenceUnit] = useState<StockUnit>("unit");
  const [newReferenceMode, setNewReferenceMode] = useState<PurchaseMode>("packages");
  const [newReferenceBrand, setNewReferenceBrand] = useState("");
  const [codeNotice, setCodeNotice] = useState("");
  const merchandiseSubtotal = lines.reduce((sum, line) => sum + parseMoney(line.merchandise_total_cop), 0);
  const transportCost = parseMoney(transport);
  const allocations = transportAllocations(lines, transportCost);
  const total = merchandiseSubtotal + transportCost;
  const duplicateIds = new Set(lines.filter((line) => line.inventory_item_id).map((line) => line.inventory_item_id).filter((id, _, all) => all.filter((value) => value === id).length > 1));
  const commercialReferences = availableItems.filter((item) => item.is_active);

  const applyReferenceToLine = useCallback((reference: InventoryItem | CommercialInventoryReference, lineKey = scannerLineKey) => {
    const commercialReference = reference as InventoryItem;
    const master = commercialReference.presentation_quantity === null
      ? commercialReference
      : availableItems.find((candidate) => candidate.presentation_quantity === null && candidate.name === commercialReference.name && candidate.item_kind === commercialReference.item_kind);
    if (!master || !lineKey) {
      setAssociationMessage("No se encontró el producto base activo para esa presentación.");
      return false;
    }
    const hasReferencePresentation = Number(commercialReference.presentation_quantity) > 0 && Boolean(commercialReference.presentation_unit);
    const saleProduct = master.item_kind === "sale_product";
    const purchaseMode = saleProduct ? master.purchase_mode ?? "packages" : hasReferencePresentation && master.unit === "unit" ? "packages" : master.purchase_mode ?? "total_weight";
    setLines((current) => current.map((line) => line.key !== lineKey ? line : {
      ...line,
      inventory_item_id: master.id,
      brand_id: commercialReference.brand_id ?? master.brand_id ?? "",
      purchase_kind: master.item_kind ?? "",
      purchase_mode: purchaseMode,
      package_content_quantity: !saleProduct && purchaseMode === "packages" && hasReferencePresentation ? formatDecimal(commercialReference.presentation_quantity ?? "") : "",
      presentation_unit: commercialReference.presentation_unit ?? (master.unit === "kg" ? "g" : master.unit === "l" ? "ml" : master.unit),
      presentation_quantity: saleProduct && hasReferencePresentation ? formatDecimal(commercialReference.presentation_quantity ?? "") : "",
      reference_sku: commercialReference.id !== master.id ? commercialReference.sku ?? "" : ""
    }));
    return true;
  }, [availableItems, scannerLineKey]);

  const handleScannedCode = useCallback(async (code: string, symbology: string) => {
    setScannerOpen(false);
    setCodeNotice("");
    const result = await lookupPurchaseCommercialCode(code);
    if (result.status === "found") {
      const reference = result.reference as InventoryItem;
      setAvailableItems((current) => current.some((item) => item.id === reference.id) ? current : [...current, reference]);
      const line = lines.find((candidate) => candidate.key === scannerLineKey);
      const master = reference.presentation_quantity === null ? reference : availableItems.find((candidate) => candidate.presentation_quantity === null && candidate.name === reference.name && candidate.item_kind === reference.item_kind);
      const assigned = master && applyReferenceToLine(reference);
      setCodeNotice(assigned ? `${result.code} · ${commercialReferenceLabel(reference)} seleccionado.` : result.message);
      setAssociationCode(result.code);
      setAssociationSymbology(result.symbology || symbology);
      setAssociationCurrentReference(reference);
      setAssociationOpen(false);
      setRequiresReassignmentConfirmation(false);
      if (line?.inventory_item_id && master && line.inventory_item_id !== master.id) {
        setCodeNotice(`${result.code} está asociado a ${commercialReferenceLabel(reference)}. Si es incorrecto, puedes corregir la asociación.`);
      }
      return;
    }
    if (result.status === "not_found") {
      setAssociationCode(result.code);
      setAssociationSymbology(symbology);
      setAssociationReference(null);
      setAssociationCurrentReference(null);
      setAssociationMessage("");
      setRequiresReassignmentConfirmation(false);
      setCreateReferenceOpen(false);
      setAssociationOpen(true);
      return;
    }
    setCodeNotice(result.message);
  }, [applyReferenceToLine, availableItems, lines, scannerLineKey]);

  function openAssociationCorrection() {
    setAssociationMessage("");
    setAssociationReference(associationCurrentReference);
    setRequiresReassignmentConfirmation(false);
    setCreateReferenceOpen(false);
    setAssociationOpen(true);
  }

  async function saveCodeAssociation() {
    if (!associationReference || associationBusy) return;
    setAssociationBusy(true);
    const result = await saveCommercialCodeAssociation({ code: associationCode, inventory_item_id: associationReference.id, symbology: associationSymbology, confirmed_reassignment: requiresReassignmentConfirmation });
    setAssociationBusy(false);
    if (result.status === "confirmation_required") {
      setAssociationCurrentReference((result.current_reference as InventoryItem | null) ?? null);
      setRequiresReassignmentConfirmation(true);
      setAssociationMessage(result.message);
      return;
    }
    if (result.status === "error") {
      setAssociationMessage(result.message);
      return;
    }
    if (applyReferenceToLine(associationReference)) {
      setAssociationOpen(false);
      setCodeNotice(`${associationCode} asociado · ${commercialReferenceLabel(associationReference)} seleccionado.`);
    }
  }

  async function createReferenceAndAssociate() {
    if (!newReferenceName.trim() || !newReferenceKind || associationBusy) return;
    setAssociationBusy(true);
    const result = await createInventoryItemWithCommercialCode({ name: newReferenceName, item_kind: newReferenceKind, unit: newReferenceUnit, purchase_mode: newReferenceMode, brand_id: newReferenceBrand || null, code: associationCode, symbology: associationSymbology });
    setAssociationBusy(false);
    if (result.status === "error" || !result.reference) {
      setAssociationMessage(result.message);
      return;
    }
    const created = result.reference as InventoryItem;
    setAvailableItems((current) => [...current, created]);
    if (applyReferenceToLine(created)) {
      setAssociationOpen(false);
      setCodeNotice(`${associationCode} asociado al producto ${created.name}. Ingresa cantidad y costos de la compra.`);
    }
  }

  useEffect(() => { if (state.status !== "success") return; const timeout = window.setTimeout(() => onSaved?.(), 900); return () => window.clearTimeout(timeout); }, [onSaved, state.status]);
  return <>
    <form action={formAction} className="purchase-form-layout" encType="multipart/form-data">
      {editPurchase ? <input name="purchase_id" type="hidden" value={editPurchase.id} /> : null}
      <input name="purchase_lines_json" type="hidden" value={JSON.stringify(lines)} />
      <section className="purchase-invoice-details">
        <div className="form-grid purchase-invoice-grid">
          <div className="field purchase-date-field"><label>Fecha de compra</label><input defaultValue={editPurchase?.purchase_date ?? todayDateValue()} name="purchase_date" required type="date" /></div>
          <div className="purchase-supplier-field"><LookupSelect emptyLabel="Sin proveedor" label="Proveedor" name="supplier_id" onChange={setSupplierId} options={suppliers} value={supplierId} /></div>
          <div className="field purchase-transport-field"><label>Transporte COP</label><input inputMode="numeric" name="transport_cost_cop" onChange={(event) => setTransport(formatInteger(event.target.value))} placeholder="$ 0" type="text" value={transport} /></div>
          <div className="field purchase-notes-field"><label>Notas (opcional)</label><input name="notes" onChange={(event) => setNotes(event.target.value.toUpperCase())} placeholder="Factura, observaciones o referencia" value={notes} /></div>
          <InvoicePhotoField initialUrl={editPurchase?.invoice_photo_url ?? null} />
        </div>
      </section>
      <section className="purchase-lines-section">
        <div className="section-title-row">
          <div><h3>Productos de la factura</h3><p className="muted">Presentación, vencimiento, marca y costo.</p></div>
          <button className="ghost-button icon-text-button" onClick={() => setLines((current) => [...current, emptyLine()])} type="button"><Plus size={18} /> Agregar producto</button>
        </div>
        <div className="purchase-line-table-header" aria-hidden="true"><span>#</span><span>Producto</span><span>Tipo</span><span>Compra y cantidad</span><span>Presentación</span><span>Valor COP</span><span>Marca</span><span>Vence</span><span>Total</span><span /></div>
        {codeNotice ? <div className="purchase-code-notice" role="status"><span>{codeNotice}</span>{associationCurrentReference ? <button className="text-button" onClick={openAssociationCorrection} type="button">Corregir asociación</button> : null}</div> : null}
        <div className="purchase-lines-list">
          {lines.map((line, index) => <PurchaseLineEditor brands={brands} canRemove={lines.length > 1} duplicate={duplicateIds.has(line.inventory_item_id)} index={index} items={masters} key={line.key} line={line} onChange={(next) => setLines((current) => current.map((candidate) => candidate.key === line.key ? next : candidate))} onRemove={() => setLines((current) => current.filter((candidate) => candidate.key !== line.key))} onScan={() => { setScannerLineKey(line.key); setScannerOpen(true); }} transportAllocation={allocations[index]} />)}
        </div>
      </section>
      <footer className="purchase-form-footer">
        <section className="purchase-cost-summary" aria-label="Resumen de costos"><span><small>Productos</small><b>{lines.length}</b></span><span><small>Mercancía</small><b>{moneyFormatter.format(merchandiseSubtotal)}</b></span><span><small>Domicilio</small><b>{moneyFormatter.format(transportCost)}</b></span><strong><small>Total factura</small><b>{moneyFormatter.format(total)}</b></strong></section>
        {state.status !== "idle" ? <p className={`form-status ${state.status}`}>{state.message}</p> : null}
        <div className="form-actions purchase-form-actions">
          {onCancel ? <button className="ghost-button" onClick={onCancel} type="button">Cancelar</button> : null}
          <PurchaseSubmitButton disabled={!masters.length || !lines.length || lines.some((line) => !line.inventory_item_id)} isEditing={Boolean(editPurchase)} />
        </div>
      </footer>
    </form>
    {scannerOpen ? <PurchaseCommercialCodeScanner onClose={() => setScannerOpen(false)} onDetected={handleScannedCode} /> : null}
    {associationOpen ? <div className="modal-backdrop nested-modal-backdrop" role="presentation"><section aria-label="Asociar código comercial" aria-modal="true" className="modal-panel purchase-code-association-modal" role="dialog">
      <header className="modal-header"><div><strong>Código no registrado. ¿Deseas asociarlo?</strong><span>El código se buscará y guardará únicamente en Modo Pizzas.</span></div><button aria-label="Cerrar asociación" className="icon-button" onClick={() => setAssociationOpen(false)} type="button"><X size={17} /></button></header>
      <div className="purchase-code-association-body">
        <div className="purchase-code-value"><span>Código comercial</span><strong>{associationCode}</strong></div>
        {!createReferenceOpen ? <>
          <CommercialReferenceAutocomplete items={commercialReferences} onSelect={setAssociationReference} selected={associationReference} />
          {associationCurrentReference ? <p className="muted">Asociado actualmente a <strong>{commercialReferenceLabel(associationCurrentReference)}</strong>.</p> : null}
          {!associationCurrentReference ? <button className="text-button" onClick={() => setCreateReferenceOpen(true)} type="button">El producto no existe. Crear producto</button> : null}
          {requiresReassignmentConfirmation ? <p className="form-status error" role="alert">Este código pertenece a <strong>{associationCurrentReference ? commercialReferenceLabel(associationCurrentReference) : "otra referencia"}</strong>. Al confirmar, se reasignará el código; las compras históricas no cambiarán.</p> : null}
          {associationMessage ? <p className="form-status error" role="alert">{associationMessage}</p> : null}
          <div className="form-actions"><button className="ghost-button" onClick={() => setAssociationOpen(false)} type="button">Cancelar</button><button className="primary-button" disabled={!associationReference || associationBusy} onClick={() => void saveCodeAssociation()} type="button">{associationBusy ? "Guardando…" : requiresReassignmentConfirmation ? "Confirmar cambio" : "Asociar y seleccionar"}</button></div>
        </> : <>
          <div className="purchase-code-create-grid">
            <label className="field"><span>Nombre del producto *</span><input autoFocus maxLength={120} onChange={(event) => setNewReferenceName(event.target.value)} placeholder="Nombre comercial" value={newReferenceName} /></label>
            <label className="field"><span>Tipo *</span><select onChange={(event) => setNewReferenceKind(event.target.value as PurchaseKind | "")} value={newReferenceKind}><option value="">Seleccionar</option><option value="ingredient">Ingrediente</option><option value="sale_product">Producto para venta</option><option value="supply">Insumo</option></select></label>
            <label className="field"><span>Unidad base *</span><select onChange={(event) => setNewReferenceUnit(event.target.value as StockUnit)} value={newReferenceUnit}><option value="unit">Unidades</option><option value="g">Gramos</option><option value="kg">Kilogramos</option><option value="ml">Mililitros</option><option value="l">Litros</option></select></label>
            <label className="field"><span>Forma de compra</span><select onChange={(event) => setNewReferenceMode(event.target.value as PurchaseMode)} value={newReferenceMode}><option value="total_weight">Peso o volumen total</option><option value="packages">Paquetes</option></select></label>
            <label className="field"><span>Marca (opcional)</span><select onChange={(event) => setNewReferenceBrand(event.target.value)} value={newReferenceBrand}><option value="">Sin marca</option>{brands.filter((brand) => brand.is_active).map((brand) => <option key={brand.id} value={brand.id}>{brand.name}</option>)}</select></label>
          </div>
          <p className="muted">Se creará como referencia activa con stock y costo en cero. Solo se actualizarán al guardar la compra.</p>
          {associationMessage ? <p className="form-status error" role="alert">{associationMessage}</p> : null}
          <div className="form-actions"><button className="ghost-button" onClick={() => setCreateReferenceOpen(false)} type="button">Volver</button><button className="primary-button" disabled={!newReferenceName.trim() || !newReferenceKind || associationBusy} onClick={() => void createReferenceAndAssociate()} type="button">{associationBusy ? "Creando…" : "Crear, asociar y seleccionar"}</button></div>
        </>}
      </div>
    </section></div> : null}
  </>;
}

function PurchaseSubmitButton({ disabled, isEditing }: { disabled: boolean; isEditing: boolean }) { const { pending } = useFormStatus(); return <button className="primary-button" disabled={disabled || pending} type="submit">{pending ? "Guardando..." : isEditing ? "Actualizar compra" : "Guardar compra"}</button>; }

export function PurchaseModal({ items, suppliers, brands, editPurchase }: { items: InventoryItem[]; suppliers: LookupOption[]; brands: LookupOption[]; editPurchase?: EditablePurchase | null }) {
  const [isOpen, setIsOpen] = useState(Boolean(editPurchase)); const [mode, setMode] = useState<"new" | "edit">(editPurchase ? "edit" : "new"); const router = useRouter(); const pathname = usePathname(); const searchParams = useSearchParams(); const activeEditPurchase = mode === "edit" ? editPurchase : null;
  const cleanPurchaseHref = () => { const next = new URLSearchParams(searchParams.toString()); next.delete("edit"); return `${pathname}${next.size ? `?${next}` : ""}`; }; const closeModal = () => { setIsOpen(false); setMode("new"); router.replace(cleanPurchaseHref(), { scroll: false }); }; const handleSaved = () => { closeModal(); router.refresh(); };
  return <><button className="primary-button add-purchase-button" onClick={() => { setMode("new"); setIsOpen(true); }} type="button"><Plus size={18} /> Agregar compra</button>{isOpen ? <div className="modal-backdrop purchase-modal-backdrop" role="presentation"><section aria-label={activeEditPurchase ? "Editar compra" : "Agregar compra"} aria-modal="true" className="modal-panel purchase-modal" role="dialog"><header className="modal-header"><div><strong>{activeEditPurchase ? "Editar factura de compra" : "Agregar factura de compra"}</strong><span>Registra varios productos bajo una sola factura.</span></div><button className="icon-button" onClick={closeModal} title="Cerrar" type="button"><X size={18} /></button></header><PurchaseForm brands={brands} editPurchase={activeEditPurchase} items={items} onCancel={closeModal} onSaved={handleSaved} suppliers={suppliers} /></section></div> : null}</>;
}
