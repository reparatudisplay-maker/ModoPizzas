"use client";

import type { KeyboardEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronLeft, ChevronRight, Clock3, Edit3, Facebook, Flame, Gift, Instagram, Leaf, LogOut, MapPin, MessageCircle, Minus, Phone, Plus, Search, ShoppingBag, Sparkles, Star, Trash2, TreePine, UserRound, X } from "lucide-react";
import { formatCop } from "@/lib/format";
import { formatPresentationQuantity, formatStockQuantity, type StockUnit } from "@/lib/units";
import type { PosComboOption } from "@/components/pos-order-workspace";
import { PublicAuthModal } from "@/components/public-auth-modal";
import { usePublicWebAnalytics, type PublicAnalyticsEvent } from "@/components/public-web-analytics";
import { createClient } from "@/lib/supabase-browser";
import { submitPublicWhatsappRequest } from "@/app/admin/actions";

type Ingredient = { source_kind: "inventory_item" | "preparation"; source_id: string; name: string };
export type PublicPizzaPrice = { id: string; flavor_id: string; flavor_name: string; commercial_description: string | null; image_url: string | null; allows_half_and_half: boolean; category_id: string | null; category_name: string; size_id: string; size_name: string; diameter_cm: number | null; slices_count: number | null; sort_order: number; sale_price_cop: number; available: boolean; ingredients: Ingredient[] };
export type PublicProduct = { id: string; name: string; image_url: string | null; presentation_quantity: number | null; presentation_unit: StockUnit | null; sale_price_cop: number; available: boolean };
export type PublicMenuDish = { code: string; name: string; description: string | null; image_url: string; sale_price_cop: number };
export type PublicWingCombo = PublicMenuDish & { beverage_presentation: string; allows_fries_substitution: boolean };
type Addition = { id: string; name: string; image_url: string | null; size_id: string; price_cop: number; max_allowed: number; flavor_ids: string[]; category_ids: string[] };
type OpeningHour = { day: string; is_open: boolean; opens_at: string; closes_at: string };
export type PublicBusinessInfo = { business_name: string; phone: string; whatsapp_number: string; address: string | null; neighborhood: string | null; city: string | null; weekday_hours: string | null; weekend_hours: string | null; opening_hours: OpeningHour[]; maps_url: string | null; info_text: string | null; instagram_url: string | null; facebook_url: string | null; email?: string | null; legal_contact_email?: string | null };
export type PublicCatalog = { pizzas: PublicPizzaPrice[]; products: PublicProduct[]; additions: Addition[]; combos: PosComboOption[]; lasagnas?: PublicMenuDish[]; wings?: PublicWingCombo[]; business: PublicBusinessInfo };
export type PublicCustomer = { id: string; full_name: string; phone: string; email: string };
type CartAddition = Addition & { quantity: number; scope: "whole" | "left" | "right"; scope_label: string | null };
type CartLine = { key: string; kind: "pizza" | "sale_product" | "temporary_menu"; id: string; secondary_id?: string | null; name: string; secondary_name?: string | null; size_name?: string | null; image_url: string | null; quantity: number; unit_price_cop: number; additions: CartAddition[]; removed_components: Ingredient[]; presentation?: string | null; temporary_menu?: { selection_mode: "drink" | "fries"; beverage_inventory_item_id: string | null }; combo_instance_id?: string | null; combo_config_id?: string | null; combo_choices?: Array<{ variant_id: string; group_id: string; option_id: string; kind: "pizza" | "sale_product"; id: string; line_key: string; pizza_slot_order?: number }>; combo_name?: string | null; combo_variant_name?: string | null; combo_unit_price_cop?: number; combo_normal_price_cop?: number; combo_savings_cop?: number; combo_is_primary?: boolean };
type PizzaGroup = { id: string; price: PublicPizzaPrice; prices: PublicPizzaPrice[] };
type PizzaDraft = { line: CartLine; initial: PublicPizzaPrice };

function presentation(product: PublicProduct) { return product.presentation_quantity && product.presentation_unit ? formatPresentationQuantity(product.presentation_quantity, product.presentation_unit) : ""; }
function additionsValue(line: CartLine) { return line.additions.reduce((sum, addition) => sum + addition.price_cop * addition.quantity, 0); }
function lineTotal(line: CartLine) { return (line.unit_price_cop + additionsValue(line)) * line.quantity; }
function cartKey(prefix: string) { return `${prefix}:${crypto.randomUUID()}`; }
function isRemovable(ingredient: Ingredient) { const name = ingredient.name.trim().toLocaleUpperCase("es-CO"); return !name.includes("MASA") && !name.startsWith("SALSA"); }
function groupPizzas(pizzas: PublicPizzaPrice[]) { const groups = new Map<string, PublicPizzaPrice[]>(); pizzas.forEach((price) => groups.set(price.flavor_id, [...(groups.get(price.flavor_id) ?? []), price])); return [...groups.entries()].map(([id, prices]) => ({ id, price: prices[0], prices: [...prices].sort((a, b) => a.sort_order - b.sort_order) })).sort((a, b) => a.price.flavor_name.localeCompare(b.price.flavor_name, "es-CO")); }
function formatTime(value: string) { const [hour, minute] = value.split(":").map(Number); const suffix = hour >= 12 ? "p. m." : "a. m."; const displayHour = hour % 12 || 12; return `${displayHour}:${String(minute).padStart(2, "0")} ${suffix}`; }
function businessAddress(business: PublicBusinessInfo) { return [business.address, business.neighborhood, business.city].filter(Boolean).join(", "); }
function publicBusinessName(value: string | null | undefined) { return value?.trim().replace(/\bModoPizzas\b/gi, "Modo Pizzas") || "Modo Pizzas"; }

export function PublicStorefront({ catalog, catalogUnavailable = false, customer, directOrderingEnabled = false }: { catalog: PublicCatalog; catalogUnavailable?: boolean; customer?: PublicCustomer | null; directOrderingEnabled?: boolean }) {
  const [cart, setCart] = useState<CartLine[]>([]);
  const [selectedPizza, setSelectedPizza] = useState<PublicPizzaPrice | null>(null);
  const [editing, setEditing] = useState<PizzaDraft | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("PIZZAS");
  const [heroIndex, setHeroIndex] = useState(0);
  const [selectedCombo, setSelectedCombo] = useState<PosComboOption | null>(null);
  const [selectedWing, setSelectedWing] = useState<PublicWingCombo | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const trackAnalytics = usePublicWebAnalytics();
  const pizzaGroups = useMemo(() => groupPizzas(catalog.pizzas), [catalog.pizzas]);
  const heroGroups = useMemo(() => pizzaGroups.filter((group) => group.price.image_url).slice(0, 6), [pizzaGroups]);
  useEffect(() => { if (heroGroups.length < 2) return; const timer = window.setInterval(() => setHeroIndex((current) => (current + 1) % heroGroups.length), 5000); return () => window.clearInterval(timer); }, [heroGroups.length]);
  const activeHeroIndex = heroGroups.length ? heroIndex % heroGroups.length : 0;
  const hero = heroGroups[activeHeroIndex]?.price ?? pizzaGroups[0]?.price ?? null;
  const categories = ["PIZZAS", ...((catalog.wings?.length ?? 0) > 0 ? ["ALITAS"] : []), ...((catalog.lasagnas?.length ?? 0) > 0 ? ["LASAÑAS"] : []), "BEBIDAS"];
  const search = query.trim().toLocaleLowerCase("es-CO");
  const matches = (value: string) => !search || value.toLocaleLowerCase("es-CO").includes(search);
  const visiblePizzas = pizzaGroups.filter((group) => category === "PIZZAS" && matches(`${group.price.flavor_name} ${group.price.category_name} ${group.price.commercial_description ?? ""}`));
  const visibleProducts = catalog.products.filter((product) => product.available && category === "BEBIDAS" && matches(`${product.name} ${presentation(product)}`));
  const visibleLasagnas = (catalog.lasagnas ?? []).filter((dish) => category === "LASAÑAS" && matches(`${dish.name} ${dish.description ?? ""}`));
  const visibleWings = (catalog.wings ?? []).filter((dish) => category === "ALITAS" && matches(`${dish.name} ${dish.description ?? ""}`));
  const visibleCombos = catalog.combos.filter((combo) => matches(`${combo.name} ${combo.description ?? ""}`));
  const total = cart.reduce((sum, line) => sum + lineTotal(line), 0);
  const itemCount = cart.reduce((sum, line) => sum + line.quantity, 0);
  const whatsapp = catalog.business.whatsapp_number.replace(/\D/g, "");

  function addLine(line: CartLine, drinks: Array<{ product: PublicProduct; quantity: number }> = []) {
    setCart((current) => {
      const next = editing ? current.map((item) => item.key === editing.line.key ? { ...line, key: editing.line.key } : item) : [...current, line];
      return drinks.reduce<CartLine[]>((items, { product, quantity }) => {
        if (!quantity) return items;
        const existing = items.find((item) => item.kind === "sale_product" && item.id === product.id);
        if (existing) return items.map((item) => item.key === existing.key ? { ...item, quantity: item.quantity + quantity } : item);
        return [...items, { key: cartKey(`product:${product.id}`), kind: "sale_product", id: product.id, name: product.name, image_url: product.image_url, quantity, unit_price_cop: product.sale_price_cop, additions: [], removed_components: [], presentation: presentation(product) }];
      }, next);
    });
    setEditing(null); setSelectedPizza(null); setCartOpen(true);
  }
  function addProduct(product: PublicProduct) {
    if (!product.available) return;
    setCart((current) => {
      const existing = current.find((line) => line.kind === "sale_product" && line.id === product.id);
      if (existing) return current.map((line) => line.key === existing.key ? { ...line, quantity: line.quantity + 1 } : line);
      return [...current, { key: cartKey(`product:${product.id}`), kind: "sale_product", id: product.id, name: product.name, image_url: product.image_url, quantity: 1, unit_price_cop: product.sale_price_cop, additions: [], removed_components: [], presentation: presentation(product) }];
    });
    setCartOpen(true);
  }
  function addLasagna(dish: PublicMenuDish) {
    setCart((current) => {
      const existing = current.find((line) => line.kind === "temporary_menu" && line.id === dish.code);
      return existing ? current.map((line) => line.key === existing.key ? { ...line, quantity: line.quantity + 1 } : line)
        : [...current, { key: cartKey(dish.code), kind: "temporary_menu", id: dish.code, name: dish.name, image_url: dish.image_url, quantity: 1, unit_price_cop: dish.sale_price_cop, additions: [], removed_components: [] }];
    });
    setCartOpen(true);
  }
  function addWing(dish: PublicWingCombo, mode: "drink" | "fries", drinkId: string | null, label: string) {
    const selection = { selection_mode: mode, beverage_inventory_item_id: drinkId };
    setCart((current) => {
      const existing = current.find((line) => line.kind === "temporary_menu" && line.id === dish.code && line.temporary_menu?.selection_mode === mode && line.temporary_menu?.beverage_inventory_item_id === drinkId);
      return existing ? current.map((line) => line.key === existing.key ? { ...line, quantity: line.quantity + 1 } : line)
        : [...current, { key: cartKey(dish.code), kind: "temporary_menu", id: dish.code, name: dish.name, image_url: dish.image_url, quantity: 1, unit_price_cop: dish.sale_price_cop, additions: [], removed_components: [], temporary_menu: selection, size_name: label }];
    });
    setSelectedWing(null);
    setCartOpen(true);
  }
  function setLineQuantity(key: string, quantity: number) { setCart((current) => current.flatMap((line) => line.key === key ? quantity > 0 ? [{ ...line, quantity }] : [] : [line])); }
  function editPizza(line: CartLine) {
    const initial = catalog.pizzas.find((price) => price.id === line.id);
    if (!initial) return;
    setEditing({ line, initial }); setSelectedPizza(initial); setCartOpen(false);
  }

  function addCombo(lines: CartLine[]) {
    setCart((current) => [...current, ...lines]);
    setSelectedCombo(null);
    setCartOpen(true);
  }

  async function signOut() {
    await createClient().auth.signOut();
    window.location.assign("/");
  }

  useEffect(() => {
    const raw = localStorage.getItem("modopizzas-public-reorder");
    if (!raw) return;
    localStorage.removeItem("modopizzas-public-reorder");
    try {
      const items = JSON.parse(raw) as Array<{ kind?: string; id?: string; secondary_id?: string | null; quantity?: number; additions?: Array<{ id?: string; quantity?: number; scope?: "whole" | "left" | "right"; scope_label?: string | null }>; removed_components?: Ingredient[] }>;
      const restored = items.flatMap<CartLine>((item) => {
        const quantity = Math.max(1, Number(item.quantity ?? 1));
        if (item.kind === "pizza") {
          const pizza = catalog.pizzas.find((candidate) => candidate.id === item.id && candidate.available);
          if (!pizza) return [];
          const secondary = item.secondary_id ? catalog.pizzas.find((candidate) => candidate.id === item.secondary_id && candidate.available) : null;
          const additions = (item.additions ?? []).flatMap<CartAddition>((choice) => {
            const addition = catalog.additions.find((candidate) => candidate.id === choice.id && candidate.size_id === pizza.size_id);
            return addition ? [{ ...addition, quantity: Math.max(1, Number(choice.quantity ?? 1)), scope: choice.scope ?? "whole", scope_label: choice.scope_label ?? null }] : [];
          });
          return [{ key: cartKey("reorder:pizza"), kind: "pizza", id: pizza.id, secondary_id: secondary?.id ?? null, name: pizza.flavor_name, secondary_name: secondary?.flavor_name ?? null, size_name: pizza.size_name, image_url: pizza.image_url, quantity, unit_price_cop: secondary ? Math.max(pizza.sale_price_cop, secondary.sale_price_cop) : pizza.sale_price_cop, additions, removed_components: item.removed_components ?? [] }];
        }
        if (item.kind === "sale_product") {
          const product = catalog.products.find((candidate) => candidate.id === item.id && candidate.available);
          return product ? [{ key: cartKey("reorder:product"), kind: "sale_product", id: product.id, name: product.name, image_url: product.image_url, quantity, unit_price_cop: product.sale_price_cop, additions: [], removed_components: [], presentation: presentation(product) }] : [];
        }
        return [];
      });
      if (restored.length) {
        window.setTimeout(() => {
          setCart(restored);
          setCartOpen(true);
        }, 0);
      }
    } catch {
      // An invalid local draft cannot affect the active cart.
    }
  }, [catalog.additions, catalog.pizzas, catalog.products]);

  return <main className="public-site public-site--holiday">
    <header className="public-header"><a className="public-logo" href="#inicio" onClick={() => setCategory("PIZZAS")}><img alt="Modo Pizzas" height="214" src="/brand/modo-pizzas-header-black.png" width="640"/></a><nav aria-label="Navegacion principal"><a href="#inicio">Inicio</a><a href="#menu" onClick={() => setCategory("PIZZAS")}>Menú</a><a href="#combos">Combos</a><a href="#informacion">Información</a></nav><div className="public-account-actions">{customer ? <><Link className="public-login" href="/mi-cuenta"><UserRound size={16}/>Mi cuenta</Link><button aria-label="Cerrar sesión" className="public-account-signout" onClick={signOut} type="button"><LogOut size={16}/></button></> : <button className="public-login" onClick={() => setAuthOpen(true)} type="button">Ingresar</button>}<button aria-label="Abrir carrito" className="public-cart-button" onClick={() => setCartOpen(true)} type="button"><ShoppingBag size={20}/>{itemCount ? <b>{itemCount}</b> : null}</button></div></header>
    <section className="public-hero" id="inicio">
      <div className="public-hero-copy">
        <span className="public-eyebrow"><Sparkles size={14}/> PROMOCIÓN ESPECIAL DE DICIEMBRE</span>
        <h1><span>Navidad llegó a</span><em>Modo Pizzas</em></h1>
        <p>Comparte el sabor que une esta temporada: pizzas recién horneadas, promociones únicas y combos para disfrutar en familia.</p>
        <div className="public-hero-actions"><a className="public-primary" href="#menu" onClick={() => trackAnalytics({ type: "cta_click", action: "order_now" })}>Pedir ahora <ChevronRight size={18}/></a><a className="public-secondary" href="#menu" onClick={() => { setCategory("PIZZAS"); trackAnalytics({ type: "cta_click", action: "menu" }); }}>Ver menú</a></div>
        <div className="public-hero-benefits"><span><Flame size={23}/><b>HORNEADA<br/>AL MOMENTO</b></span><span><Leaf size={23}/><b>INGREDIENTES<br/>DE CALIDAD</b></span><span><Star size={23}/><b>SABORES QUE<br/>TE CONQUISTAN</b></span></div>
      </div>
      <div className="public-hero-photo" aria-live="polite">
        <div aria-hidden="true" className="public-holiday-hero-decoration public-holiday-hero-decoration--tree"><TreePine size={36}/></div><div aria-hidden="true" className="public-holiday-hero-decoration public-holiday-hero-decoration--gift"><Gift size={32}/></div>
        <div aria-hidden="true" className="public-hero-heat"/>
        {hero?.image_url ? <img alt={hero.flavor_name} className="public-hero-slide" key={hero.id} src={hero.image_url}/> : <div className="public-pizza-art"/>}
        {hero ? <div className="public-hero-caption"><strong>{hero.flavor_name}</strong><span>Desde {formatCop(Math.min(...(pizzaGroups.find((group) => group.id === hero.flavor_id)?.prices.map((price) => price.sale_price_cop) ?? [hero.sale_price_cop])))}</span></div> : null}
        {heroGroups.length > 1 ? <div className="public-hero-controls"><button aria-label="Sabor anterior" onClick={() => setHeroIndex((current) => (current - 1 + heroGroups.length) % heroGroups.length)} type="button"><ChevronLeft size={18}/></button><span>{heroGroups.map((group, index) => <i className={index === activeHeroIndex ? "active" : ""} key={group.id}/>)}</span><button aria-label="Siguiente sabor" onClick={() => setHeroIndex((current) => (current + 1) % heroGroups.length)} type="button"><ChevronRight size={18}/></button></div> : null}
      </div>
    </section>
    <section className="public-holiday-banner" aria-labelledby="holiday-title">
      <div className="public-holiday-banner-symbols" aria-hidden="true"><Gift size={24}/><TreePine size={26}/><Sparkles size={22}/></div>
      <div>
        <span>COMBOS NAVIDEÑOS</span>
        <h2 id="holiday-title">Ahorra y comparte esta temporada</h2>
        <p>Promociones especiales de diciembre para celebrar con el mejor sabor.</p>
      </div>
      <a className="public-holiday-cta" href="#combos">Descubre los combos <ChevronRight size={17}/></a>
    </section>
    <section className="public-menu" id="menu">
      <div className="public-section-heading"><span>NUESTRO MENÚ</span><h2>ELIGE TU FAVORITA</h2></div>
      {catalogUnavailable ? <p className="public-catalog-notice">Estamos preparando el menu en linea. Vuelve en unos minutos.</p> : <>
        <div className="public-menu-tools">
          <div className="public-category-strip">{categories.map((item) => <button className={category === item ? "active" : ""} key={item} onClick={() => setCategory(item)} type="button">{item}</button>)}</div>
          <label className="public-search"><Search size={18}/><input onChange={(event) => setQuery(event.target.value)} placeholder="Buscar en el menú" value={query}/></label>
        </div>
        {visiblePizzas.length > 0 ? <div className="public-card-grid">{visiblePizzas.map((group) => <PizzaCard group={group} key={group.id} onOrder={() => { trackAnalytics({ type: "product_view", action: "view", entityKind: "pizza_price", entityId: group.prices[0].id }); setSelectedPizza(group.prices[0]); }}/>)}</div> : null}
        {visibleLasagnas.length > 0 ? <div className="public-card-grid">{visibleLasagnas.map((dish) => <article className="public-pizza-card" key={dish.code}>
          <div className="public-card-image"><img alt={dish.name} src={dish.image_url}/></div>
          <div className="public-card-content"><small>Lasañas</small><h3>{dish.name}</h3><p>{dish.description}</p><div><strong>{formatCop(dish.sale_price_cop)}</strong><button onClick={() => addLasagna(dish)} type="button">Pedir <ChevronRight size={16}/></button></div></div>
        </article>)}</div> : null}
        {visibleWings.length > 0 ? <div className="public-card-grid">{visibleWings.map((dish) => <article className="public-pizza-card" key={dish.code}>
          <div className="public-card-image"><img alt={dish.name} src={dish.image_url}/></div>
          <div className="public-card-content"><small>Alitas</small><h3>{dish.name}</h3><p>{dish.description}</p><div><strong>{formatCop(dish.sale_price_cop)}</strong><button onClick={() => setSelectedWing(dish)} type="button">Pedir <ChevronRight size={16}/></button></div></div>
        </article>)}</div> : null}
        {visibleCombos.length > 0 && category === "PIZZAS" ? <section className="public-holiday-combos" id="combos"><div className="public-holiday-combos-heading"><div><span>PARA COMPARTIR</span><h2>Combos navideños</h2></div><a href="#menu">Ver todo el menú <ChevronRight size={16}/></a></div><div className="public-combo-grid">{visibleCombos.map((combo) => <PublicPromotionalComboCard combo={combo} key={combo.id} onChoose={() => { trackAnalytics({ type: "combo_select", action: "select", entityKind: "combo", entityId: combo.id }); setSelectedCombo(combo); }}/>)}</div></section> : null}
        {visibleProducts.length > 0 ? <><div className="public-subheading"><span/><h3>Bebidas y productos</h3><span/></div><div className="public-product-grid">{visibleProducts.map((product) => <ProductCard key={product.id} product={product} onAdd={() => { trackAnalytics({ type: "product_view", action: "view", entityKind: "sale_product", entityId: product.id }); addProduct(product); }}/>)}</div></> : null}
        {!visiblePizzas.length && !(visibleCombos.length && category === "PIZZAS") && !visibleProducts.length && !visibleLasagnas.length && !visibleWings.length ? <p className="public-empty">No encontramos opciones con esa busqueda.</p> : null}
      </>}
    </section>
    <BusinessSection business={catalog.business} />
    <PublicFooter business={catalog.business} />
    {whatsapp ? <a aria-label="Escribir por WhatsApp" className="public-whatsapp-float" href={`https://wa.me/${whatsapp}`} onClick={() => trackAnalytics({ type: "cta_click", action: "whatsapp" })} rel="noreferrer" target="_blank"><MessageCircle size={24}/><span>WhatsApp</span></a> : null}
    {cart.length ? <button className="public-mobile-cart" onClick={() => setCartOpen(true)} type="button"><span>{itemCount} {itemCount === 1 ? "producto" : "productos"} · {formatCop(total)}</span><strong>Ver pedido</strong></button> : null}
    {selectedPizza ? <PizzaConfigurator catalog={catalog} existing={editing?.line ?? null} initial={selectedPizza} onAdd={addLine} onClose={() => { setSelectedPizza(null); setEditing(null); }} /> : null}
    {selectedCombo ? <PublicFlavorComboWizard catalog={catalog} combo={selectedCombo} onAdd={addCombo} onClose={() => setSelectedCombo(null)} /> : null}
    {selectedWing ? <PublicWingChooser dish={selectedWing} products={catalog.products} onClose={() => setSelectedWing(null)} onAdd={addWing} /> : null}
    {cartOpen ? <CartDrawer business={catalog.business} cart={cart} customer={customer ?? null} directOrderingEnabled={directOrderingEnabled} onAddProduct={addProduct} onAnalytics={trackAnalytics} onClose={() => setCartOpen(false)} onEditPizza={editPizza} onQuantity={setLineQuantity} onSubmitted={() => { setCart([]); setCartOpen(false); }} products={catalog.products.filter((product) => product.available)} total={total} /> : null}
    {authOpen ? <PublicAuthModal onClose={() => setAuthOpen(false)} /> : null}
  </main>;
}

type PublicComboVariant = PosComboOption["variants"][number];
type PublicComboGroup = PublicComboVariant["groups"][number];
type PublicComboChoice = PublicComboGroup["options"][number];

function publicComboImage(combo: PosComboOption) {
  const images: Record<string, string> = {
    CMBGRAN: "/promos/combo-grande.png",
    CMBFAM: "/promos/combo-familiar.png",
    CMB2MED: "/promos/combo-dos-medianas.png"
  };
  return images[combo.sku] ?? combo.image_src;
}

function PublicWingChooser({ dish, products, onClose, onAdd }: {
  dish: PublicWingCombo; products: PublicProduct[]; onClose: () => void;
  onAdd: (dish: PublicWingCombo, mode: "drink" | "fries", drinkId: string | null, label: string) => void;
}) {
  const drinks = products.filter((product) => product.available && presentation(product).toLocaleUpperCase("es-CO") === dish.beverage_presentation.toLocaleUpperCase("es-CO"));
  const [mode, setMode] = useState<"drink" | "fries">("drink");
  const [drinkId, setDrinkId] = useState("");
  const selected = drinks.find((drink) => drink.id === drinkId);
  return <div className="public-overlay"><section aria-label={`Configura ${dish.name}`} aria-modal="true" className="public-configurator" role="dialog">
    <header><div><span>Combo de alitas</span><h2>{dish.name}</h2></div><button aria-label="Cerrar" onClick={onClose} type="button"><X/></button></header>
    <div className="public-config-body"><div className="public-section-title"><h3>Elige tu acompañamiento</h3><p>{dish.description}</p></div>
      <div className="public-choice-grid"><button className={mode === "drink" ? "selected" : ""} onClick={() => setMode("drink")} type="button">Gaseosa {dish.beverage_presentation}</button>
        {dish.allows_fries_substitution ? <button className={mode === "fries" ? "selected" : ""} onClick={() => setMode("fries")} type="button">Papas adicionales</button> : null}</div>
      {mode === "drink" ? <div className="public-drink-grid">{drinks.length ? drinks.map((drink) => <button className={drinkId === drink.id ? "selected" : ""} key={drink.id} onClick={() => setDrinkId(drink.id)} type="button">
        {drink.image_url ? <img alt="" src={drink.image_url}/> : null}<strong>{drink.name}</strong><small>{presentation(drink)}</small>
      </button>) : <p className="public-empty">No hay gaseosas disponibles para esta presentación.</p>}</div> : null}
    </div>
    <footer><button className="public-secondary" onClick={onClose} type="button">Cancelar</button>
      <button className="public-primary" disabled={mode === "drink" && !selected} onClick={() => onAdd(dish, mode, mode === "drink" ? selected!.id : null, mode === "drink" ? `${selected!.name} · ${presentation(selected!)}` : "Papas adicionales")} type="button">Agregar · {formatCop(dish.sale_price_cop)}</button></footer>
  </section></div>;
}

function PublicPromotionalComboCard({ combo, onChoose }: { combo: PosComboOption; onChoose: () => void }) {
  const prices = combo.variants.map((variant) => variant.sale_price_cop).filter((price) => price > 0);
  const from = prices.length ? Math.min(...prices) : combo.sale_price_cop;
  const imageSrc = publicComboImage(combo);
  return <article className="public-combo-card public-promotional-combo-card"><div className="public-combo-card-image"><div className="public-combo-badge"><Star size={14} /> PROMO ACTIVA</div>{imageSrc ? <img alt={combo.name} src={imageSrc} /> : <div className="public-pizza-art" />}</div><div className="public-combo-card-content"><span>PARA COMPARTIR</span><h3>{combo.name}</h3><p>{combo.description || "Pizza y bebida para disfrutar juntos."}</p><div><strong>Desde {formatCop(from)}</strong></div><button className="public-primary" onClick={onChoose} type="button">Elegir combo <ChevronRight size={17} /></button></div></article>;
}

function PublicFlavorComboWizard({ combo, catalog, onAdd, onClose }: { combo: PosComboOption; catalog: PublicCatalog; onAdd: (lines: CartLine[]) => void; onClose: () => void }) {
  const activeVariants = combo.variants.filter((variant) => variant.groups.length > 0);
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const allGroups = activeVariants.flatMap((variant) => variant.groups.map((group) => ({ variant, group })));
  const templateVariant = activeVariants[0];
  const pizzaSlots = (templateVariant?.groups ?? []).filter((group) => group.group_kind === "pizza" && group.is_required).sort((left, right) => left.sort_order - right.sort_order).map((slot) => {
    const choices = allGroups.filter(({ group }) => group.group_kind === "pizza" && group.sort_order === slot.sort_order).flatMap(({ variant, group }) => group.options.map((option) => ({ variant, group, option })));
    const seen = new Set<string>();
    return { ...slot, choices: choices.filter((choice) => {
      const key = choice.option.pizza_flavor_id ?? choice.option.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }) };
  });
  const selectedPizzaChoices = pizzaSlots.flatMap((slot) => {
    const choice = slot.choices.find(({ group, option }) => (selections[group.id] ?? []).includes(option.id));
    return choice ? [{ slot, ...choice }] : [];
  });
  const appliedVariant = activeVariants.filter((variant) => selectedPizzaChoices.some((choice) => choice.variant.id === variant.id)).sort((left, right) => right.sale_price_cop - left.sale_price_cop)[0] ?? null;
  const includedProductGroups = (appliedVariant?.groups ?? []).filter((group) => group.group_kind === "sale_product" && group.is_required);
  const selectedBeverages = includedProductGroups.flatMap((group) => (selections[group.id] ?? []).flatMap((optionId) => {
    const option = group.options.find((candidate) => candidate.id === optionId);
    return option ? [{ group, option }] : [];
  }));
  const pendingSlot = pizzaSlots.find((slot) => !selectedPizzaChoices.some((choice) => choice.slot.sort_order === slot.sort_order)) ?? null;
  const currentStep = pendingSlot ? selectedPizzaChoices.length + 1 : pizzaSlots.length + 1;
  const totalSteps = pizzaSlots.length + 1;
  const minimumPrice = activeVariants.length ? Math.min(...activeVariants.map((variant) => variant.sale_price_cop)) : combo.sale_price_cop;
  const price = appliedVariant?.sale_price_cop ?? minimumPrice;
  const normalPrice = [...selectedPizzaChoices.map((choice) => choice.option), ...selectedBeverages.map((choice) => choice.option)].reduce((sum, option) => sum + option.unit_price_cop, 0);
  const savings = Math.max(0, normalPrice - price);
  const complete = selectedPizzaChoices.length === pizzaSlots.length && includedProductGroups.every((group) => (selections[group.id] ?? []).length === group.quantity_to_choose);

  function slotTitle(slot: PublicComboGroup, index: number) {
    const sizeName = catalog.pizzas.find((pizza) => pizza.size_id === slot.pizza_size_id)?.size_name?.replace(/-\d+CM/i, "") ?? "";
    const order = pizzaSlots.length === 1 ? "" : index === 0 ? "PRIMERA " : index === 1 ? "SEGUNDA " : `${index + 1}. `;
    return `ELIGE EL SABOR DE TU ${order}PIZZA${sizeName ? ` ${sizeName}` : ""}`;
  }

  function selectPizza(slotOrder: number, nextVariant: PublicComboVariant, group: PublicComboGroup, option: PublicComboChoice) {
    setSelections((current) => {
      const next = { ...current };
      for (const candidate of allGroups) if (candidate.group.group_kind === "pizza" && candidate.group.sort_order === slotOrder) delete next[candidate.group.id];
      next[group.id] = [option.id];
      const nextVariants = activeVariants.filter((variant) => Object.entries(next).some(([groupId, optionIds]) => optionIds.length > 0 && variant.groups.some((candidate) => candidate.id === groupId && candidate.group_kind === "pizza"))).sort((left, right) => right.sale_price_cop - left.sale_price_cop);
      const nextAppliedVariant = nextVariants[0] ?? nextVariant;
      for (const candidate of allGroups) if (candidate.group.group_kind === "sale_product") delete next[candidate.group.id];
      for (const includedGroup of nextAppliedVariant.groups.filter((candidate) => candidate.group_kind === "sale_product" && candidate.is_required)) {
        if (includedGroup.options.length === includedGroup.quantity_to_choose) next[includedGroup.id] = includedGroup.options.map((candidate) => candidate.id);
      }
      return next;
    });
  }

  function clearPizza(slotOrder: number) {
    setSelections((current) => {
      const next = { ...current };
      for (const candidate of allGroups) if (candidate.group.group_kind === "pizza" && candidate.group.sort_order === slotOrder) delete next[candidate.group.id];
      for (const candidate of allGroups) if (candidate.group.group_kind === "sale_product") delete next[candidate.group.id];
      const remainingVariant = activeVariants.filter((variant) => Object.entries(next).some(([groupId, optionIds]) => optionIds.length > 0 && variant.groups.some((candidate) => candidate.id === groupId && candidate.group_kind === "pizza"))).sort((left, right) => right.sale_price_cop - left.sale_price_cop)[0];
      for (const includedGroup of remainingVariant?.groups.filter((candidate) => candidate.group_kind === "sale_product" && candidate.is_required) ?? []) {
        if (includedGroup.options.length === includedGroup.quantity_to_choose) next[includedGroup.id] = includedGroup.options.map((candidate) => candidate.id);
      }
      return next;
    });
  }

  function finish() {
    if (!appliedVariant || !complete) return;
    const choices = [...selectedPizzaChoices.map((choice) => ({ group: choice.group, option: choice.option })), ...selectedBeverages];
    const comboInstanceId = cartKey(`combo:${combo.id}`);
    let allocated = 0;
    const lines = choices.map(({ group, option }, index): CartLine | null => {
      const pizza = option.pizza_flavor_id && group.pizza_size_id ? catalog.pizzas.find((candidate) => candidate.flavor_id === option.pizza_flavor_id && candidate.size_id === group.pizza_size_id && candidate.available) : null;
      const product = option.inventory_item_id ? catalog.products.find((candidate) => candidate.id === option.inventory_item_id && candidate.available) : null;
      const source = group.group_kind === "pizza" ? pizza : product;
      if (!source) return null;
      const isLast = index === choices.length - 1;
      const unitPrice = isLast ? Math.max(0, price - allocated) : Math.round(price * option.unit_price_cop / Math.max(1, normalPrice));
      allocated += unitPrice;
      const label = group.group_kind === "pizza" ? `${(source as PublicPizzaPrice).flavor_name} ${(source as PublicPizzaPrice).size_name}` : (source as PublicProduct).name;
      return { key: cartKey("combo-component"), kind: group.group_kind, id: source.id, name: index === 0 ? `${combo.name} · ${label}` : label, size_name: group.group_kind === "pizza" ? (source as PublicPizzaPrice).size_name : undefined, image_url: source.image_url, presentation: group.group_kind === "sale_product" ? presentation(source as PublicProduct) : undefined, quantity: 1, unit_price_cop: unitPrice, additions: [], removed_components: [], combo_instance_id: comboInstanceId, combo_name: combo.name, combo_variant_name: appliedVariant.name, combo_unit_price_cop: price, combo_normal_price_cop: normalPrice, combo_savings_cop: savings, combo_is_primary: index === 0 } satisfies CartLine;
    }).filter((line): line is CartLine => Boolean(line));
    if (lines.length === choices.length) {
      const comboChoices = choices.map(({ group, option }, index) => ({
        variant_id: allGroups.find((entry) => entry.group.id === group.id)?.variant.id ?? appliedVariant.id,
        group_id: group.id, option_id: option.id, kind: lines[index].kind as "pizza" | "sale_product",
        id: lines[index].id, line_key: lines[index].key,
        pizza_slot_order: group.group_kind === "pizza" ? group.sort_order : undefined
      }));
      onAdd(lines.map((line, index) => ({ ...line, combo_config_id: combo.id, combo_choices: index === 0 ? comboChoices : undefined })));
    }
  }

  const currentSlotIndex = pendingSlot ? pizzaSlots.findIndex((slot) => slot.sort_order === pendingSlot.sort_order) : -1;
  const stepHeading = pendingSlot ? slotTitle(pendingSlot, currentSlotIndex) : "REVISA TU COMBO";
  return <div className="public-overlay">
    <section aria-label={`Configura ${combo.name}`} aria-modal="true" className="public-configurator public-combo-wizard public-flavor-combo-wizard" role="dialog">
      <header className="public-combo-modal-header">
        <div className="public-combo-modal-title"><span>Paso {currentStep} de {totalSteps}</span><h2>{combo.name}</h2><small>{combo.description || "Elige tus sabores y arma tu combo."}</small></div>
        <aside className="public-combo-step-card"><span>{pendingSlot ? "PROMOCION PARA COMPARTIR" : "TODO LISTO"}</span><strong>{stepHeading}</strong><p>{pendingSlot ? "El precio se actualiza automáticamente según los sabores elegidos." : "Confirma tus elecciones antes de agregarlo al pedido."}</p></aside>
        <button aria-label="Cerrar" onClick={onClose} type="button"><X /></button>
      </header>
      <div className="public-step-progress">{Array.from({ length: totalSteps }, (_, index) => <i className={index < currentStep ? "active" : ""} key={index} />)}</div>
      <div className="public-config-body">{pendingSlot ? <div className="public-combo-flavor-grid">{pendingSlot.choices.map(({ variant, group, option }) => {
        const pizza = option.pizza_flavor_id && group.pizza_size_id ? catalog.pizzas.find((candidate) => candidate.flavor_id === option.pizza_flavor_id && candidate.size_id === group.pizza_size_id) : null;
        const ingredients = pizza?.ingredients.slice(0, 3).map((ingredient) => ingredient.name).join(" · ");
        const projectedPrice = Math.max(variant.sale_price_cop, ...selectedPizzaChoices.filter((choice) => choice.slot.sort_order !== pendingSlot.sort_order).map((choice) => choice.variant.sale_price_cop));
        return <button className="public-combo-flavor-card" key={`${group.id}-${option.id}`} onClick={() => selectPizza(pendingSlot.sort_order, variant, group, option)} type="button">{option.image_src ? <img alt={option.name} src={option.image_src} /> : <span className="public-combo-choice-fallback">+</span>}<span>{option.name}</span><small>{ingredients || "Pizza horneada al momento"}</small><strong>Combo {formatCop(projectedPrice)}</strong></button>;
      })}</div> : <div className="public-combo-review"><div className="public-combo-review-list">{selectedPizzaChoices.map((choice, index) => <article className="public-combo-review-row" key={`${choice.group.id}-${choice.option.id}`}><div><span>Pizza {index + 1}</span><strong>{choice.option.name}{choice.option.presentation ? ` · ${choice.option.presentation}` : ""}</strong></div><button className="public-combo-change" onClick={() => clearPizza(choice.slot.sort_order)} type="button">Cambiar</button></article>)}{selectedBeverages.map(({ option }) => <article className="public-combo-review-row" key={option.id}><div><span>Bebida incluida</span><strong>1x {option.name}{option.presentation ? ` · ${option.presentation}` : ""}</strong></div><span aria-hidden="true" /></article>)}</div></div>}</div>
      <footer className={pendingSlot ? undefined : "public-combo-review-footer"}><button className="public-secondary public-back" onClick={onClose} type="button">Cancelar</button>{pendingSlot ? selectedPizzaChoices.length ? <button className="public-secondary public-back" onClick={() => clearPizza(selectedPizzaChoices[selectedPizzaChoices.length - 1].slot.sort_order)} type="button">Atrás</button> : <span /> : <button className="public-primary public-combo-add" disabled={!complete} onClick={finish} type="button"><span>Agregar combo</span><strong>· {formatCop(price)}</strong></button>}</footer>
    </section>
  </div>;
}

function PizzaCard({ group, onOrder }: { group: PizzaGroup; onOrder: () => void }) { const from = Math.min(...group.prices.map((item) => item.sale_price_cop)); return <article className="public-pizza-card"><div className="public-card-image">{group.price.image_url ? <img alt={group.price.flavor_name} src={group.price.image_url}/> : <div className="public-pizza-art"/>}</div><div className="public-card-content"><small>{group.price.category_name}</small><h3>{group.price.flavor_name}</h3><p>{group.price.commercial_description || "Una combinacion irresistible, horneada al momento."}</p><div><strong>Desde {formatCop(from)}</strong><button onClick={onOrder} type="button">Pedir <ChevronRight size={16}/></button></div></div></article>; }
function ProductCard({ product, onAdd }: { product: PublicProduct; onAdd: () => void }) {
  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (product.available) onAdd();
  }

  return (
    <article
      aria-disabled={!product.available}
      className={`public-product-card${product.available ? " clickable" : " sold-out"}`}
      onClick={() => { if (product.available) onAdd(); }}
      onKeyDown={handleKeyDown}
      role="button"
      tabIndex={product.available ? 0 : -1}
    >
      <div>{product.image_url ? <img alt={product.name} src={product.image_url}/> : <span>{product.name.slice(0, 2)}</span>}</div>
      <h3>{product.name}</h3>
      <p>{presentation(product)}</p>
      <strong>{formatCop(product.sale_price_cop)}</strong>
      <button disabled={!product.available} onClick={(event) => { event.stopPropagation(); onAdd(); }} type="button">Agregar <Plus size={15}/></button>
    </article>
  );
}

function PizzaConfigurator({ catalog, existing, initial, onAdd, onClose }: { catalog: PublicCatalog; existing: CartLine | null; initial: PublicPizzaPrice; onAdd: (line: CartLine, drinks?: Array<{ product: PublicProduct; quantity: number }>) => void; onClose: () => void }) {
  const [selected, setSelected] = useState(initial);
  const [mode, setMode] = useState<"whole" | "half">(existing?.secondary_id ? "half" : "whole");
  const [second, setSecond] = useState<PublicPizzaPrice | null>(() => existing?.secondary_id ? catalog.pizzas.find((price) => price.id === existing.secondary_id) ?? null : null);
  const [removed, setRemoved] = useState<Ingredient[]>(existing?.removed_components ?? []);
  const [additions, setAdditions] = useState<CartAddition[]>(existing?.additions ?? []);
  const [scopes, setScopes] = useState<Record<string, "whole" | "left" | "right">>({});
  const [personalizationView, setPersonalizationView] = useState<"remove" | "extras">("extras");
  const [includeBeverageStep, setIncludeBeverageStep] = useState(false);
  const [drinkQuantities, setDrinkQuantities] = useState<Record<string, number>>({});
  const [quantity, setQuantity] = useState(existing?.quantity ?? 1);
  const [step, setStep] = useState(1);
  const allSizes = catalog.pizzas.filter((price) => price.flavor_id === initial.flavor_id).sort((a, b) => a.sort_order - b.sort_order);
  const halfOptions = catalog.pizzas.filter((price) => price.size_id === selected.size_id && price.flavor_id !== selected.flavor_id && price.allows_half_and_half);
  const compatibleAdditions = catalog.additions.filter((addition) => {
    const flavors = !addition.flavor_ids.length || addition.flavor_ids.includes(selected.flavor_id) || Boolean(second && addition.flavor_ids.includes(second.flavor_id));
    const categories = !addition.category_ids.length || Boolean(selected.category_id && addition.category_ids.includes(selected.category_id)) || Boolean(second?.category_id && addition.category_ids.includes(second.category_id));
    return addition.size_id === selected.size_id && flavors && categories;
  });
  const removable = [...selected.ingredients, ...(mode === "half" && second ? second.ingredients : [])].filter(isRemovable).filter((item, index, values) => values.findIndex((value) => value.source_id === item.source_id && value.source_kind === item.source_kind) === index);
  const personalizationStep = mode === "half" ? 4 : 3;
  const baseReviewStep = mode === "half" ? 5 : 4;
  const beverageStep = includeBeverageStep ? baseReviewStep : null;
  const reviewStep = baseReviewStep + (includeBeverageStep ? 1 : 0);
  const totalSteps = reviewStep;
  const availableDrinks = catalog.products.filter((product) => product.available);
  const selectedDrinks = availableDrinks.flatMap((product) => {
    const quantity = drinkQuantities[product.id] ?? 0;
    return quantity ? [{ product, quantity }] : [];
  });
  const drinksTotal = selectedDrinks.reduce((sum, { product, quantity }) => sum + product.sale_price_cop * quantity, 0);
  const unitPrice = Math.max(selected.sale_price_cop, second?.sale_price_cop ?? 0) + additions.reduce((sum, item) => sum + item.price_cop * item.quantity, 0);
  const totalToCart = unitPrice * quantity + drinksTotal;
  const isPersonalizationStep = step === personalizationStep;
  const isBeverageStep = beverageStep === step;
  const isReview = step === reviewStep;
  const title = step === 1 ? "Tamano" : step === 2 ? "Tipo" : mode === "half" && step === 3 ? "Segundo sabor" : isPersonalizationStep ? "Personaliza" : isBeverageStep ? "Bebidas" : "Resumen";
  const nextStep = () => { if (step === 1) return setStep(2); if (step === 2 && mode !== "half") return setStep(3); if (step === 2) return setStep(3); if (step === 3 && mode === "half" && !second) return; setStep((value) => value + 1); };
  const previousStep = () => setStep((value) => Math.max(1, value - 1));
  function setSize(size: PublicPizzaPrice) { setSelected(size); setSecond(null); setAdditions([]); }
  function toggleRemoved(ingredient: Ingredient) { setRemoved((current) => current.some((item) => item.source_id === ingredient.source_id && item.source_kind === ingredient.source_kind) ? current.filter((item) => item.source_id !== ingredient.source_id || item.source_kind !== ingredient.source_kind) : [...current, ingredient]); }
  function additionLabel(additionScope: "whole" | "left" | "right") { return additionScope === "whole" ? null : additionScope === "left" ? `mitad ${selected.flavor_name}` : `mitad ${second?.flavor_name ?? "derecha"}`; }
  function changeAddition(addition: Addition, additionScope: "whole" | "left" | "right", delta: number) { setAdditions((current) => { const match = current.find((item) => item.id === addition.id && item.scope === additionScope); const amount = Math.max(0, Math.min(addition.max_allowed, (match?.quantity ?? 0) + delta)); if (!amount) { setScopes((values) => values[addition.id] === additionScope ? Object.fromEntries(Object.entries(values).filter(([id]) => id !== addition.id)) : values); return current.filter((item) => item !== match); } if (match) return current.map((item) => item === match ? { ...item, quantity: amount } : item); return [...current, { ...addition, quantity: amount, scope: additionScope, scope_label: additionLabel(additionScope) }]; }); }
  function selectAdditionScope(addition: Addition, nextScope: "whole" | "left" | "right") { setScopes((current) => ({ ...current, [addition.id]: nextScope })); setAdditions((current) => current.some((item) => item.id === addition.id && item.scope === nextScope) ? current : [...current, { ...addition, quantity: 1, scope: nextScope, scope_label: additionLabel(nextScope) }]); }
  function changeDrink(product: PublicProduct, delta: number) { setDrinkQuantities((current) => ({ ...current, [product.id]: Math.max(0, (current[product.id] ?? 0) + delta) })); }
  function finishPizza() { onAdd({ key: cartKey(`pizza:${selected.id}`), kind: "pizza", id: selected.id, secondary_id: second?.id, name: selected.flavor_name, secondary_name: second?.flavor_name, size_name: selected.size_name, image_url: selected.image_url, quantity, unit_price_cop: Math.max(selected.sale_price_cop, second?.sale_price_cop ?? 0), additions, removed_components: removed }, selectedDrinks); }
  function openBeverageStep() { setIncludeBeverageStep(true); setStep(baseReviewStep); }
  function renderStep() {
    if (step === 1) return <div className="public-size-grid">{allSizes.map((size) => <button className={selected.id === size.id ? "selected" : ""} key={size.id} onClick={() => setSize(size)} type="button"><i style={{ width: `${Math.max(42, Math.min(86, Number(size.diameter_cm ?? 25) * 2))}px`, height: `${Math.max(42, Math.min(86, Number(size.diameter_cm ?? 25) * 2))}px` }}/><strong>{size.size_name}</strong><span>{size.diameter_cm ?? "-"} CM · {size.slices_count ?? "-"} porciones</span><b>{formatCop(size.sale_price_cop)}</b></button>)}</div>;
    if (step === 2) return <div className="public-choice-grid"><button className={mode === "whole" ? "selected" : ""} onClick={() => { setMode("whole"); setSecond(null); }} type="button"><i className="whole-pizza"/><strong>Pizza entera</strong><span>Un solo sabor</span></button>{selected.allows_half_and_half ? <button className={mode === "half" ? "selected" : ""} onClick={() => setMode("half")} type="button"><i className="half-pizza"/><strong>Mitad y mitad</strong><span>Combina dos sabores</span></button> : null}</div>;
    if (step === 3 && mode === "half") return <div className="public-second-flavors">{halfOptions.map((option) => <button className={second?.id === option.id ? "selected" : ""} key={option.id} onClick={() => { setSecond(option); setAdditions([]); }} type="button">{option.image_url ? <img alt="" src={option.image_url}/> : <i className="public-pizza-art"/>}<span>{option.flavor_name}</span><b>{formatCop(option.sale_price_cop)}</b></button>)}</div>;
    if (isPersonalizationStep) return <div className="public-personalization"><div className="public-personalization-tabs" role="tablist"><button aria-selected={personalizationView === "extras"} className={personalizationView === "extras" ? "selected" : ""} onClick={() => setPersonalizationView("extras")} role="tab" type="button">Agregar extras</button><button aria-selected={personalizationView === "remove"} className={personalizationView === "remove" ? "selected" : ""} onClick={() => setPersonalizationView("remove")} role="tab" type="button">Quitar ingredientes</button></div>{personalizationView === "extras" ? compatibleAdditions.length ? <section className="public-personalization-section public-personalization-panel public-extras-section"><div className="public-section-title"><span>Personaliza a tu gusto</span><h3>Agregar ingredientes extras</h3></div><div className="public-additions">{compatibleAdditions.map((addition) => { const selectedScope = mode === "half" ? scopes[addition.id] ?? "whole" : "whole"; const current = additions.find((item) => item.id === addition.id && item.scope === selectedScope)?.quantity ?? 0; return <div key={addition.id}>{addition.image_url ? <img alt="" src={addition.image_url}/> : <span className="public-addition-fallback">+</span>}<span>{addition.name}<small>+{formatCop(addition.price_cop)}</small></span>{mode === "half" ? <div className="public-scope-choice"><button className={selectedScope === "whole" ? "selected" : ""} onClick={() => selectAdditionScope(addition, "whole")} type="button">Toda</button><button className={selectedScope === "left" ? "selected" : ""} onClick={() => selectAdditionScope(addition, "left")} type="button">Primera</button><button className={selectedScope === "right" ? "selected" : ""} onClick={() => selectAdditionScope(addition, "right")} type="button">Segunda</button></div> : null}<div className="public-addition-counter"><button aria-label={`Quitar ${addition.name}`} onClick={() => changeAddition(addition, selectedScope, -1)} type="button"><Minus size={15}/></button><b>{current}</b><button aria-label={`Agregar ${addition.name}`} onClick={() => changeAddition(addition, selectedScope, 1)} type="button"><Plus size={15}/></button></div></div>; })}</div></section> : <p className="public-empty">Sin extras compatibles para esta pizza.</p> : <section className="public-personalization-section public-personalization-panel">{removable.length ? <><div className="public-section-title"><span>Personaliza a tu gusto</span><h3>Quitar ingredientes</h3></div><div className="public-ingredient-list">{removable.map((ingredient) => <button className={removed.some((item) => item.source_id === ingredient.source_id && item.source_kind === ingredient.source_kind) ? "removed" : ""} key={`${ingredient.source_kind}-${ingredient.source_id}`} onClick={() => toggleRemoved(ingredient)} type="button"><Check size={15}/><span>{ingredient.name}</span></button>)}</div></> : <p className="public-empty">Esta pizza no tiene ingredientes removibles.</p>}</section>}</div>;
    if (isBeverageStep) return <section className="public-drink-step"><div className="public-section-title"><span>Completa tu pedido</span><h3>Elige bebidas o productos</h3><p>Es completamente opcional. Puedes continuar sin agregar nada.</p></div>{availableDrinks.length ? <div className="public-drink-grid">{availableDrinks.map((product) => { const current = drinkQuantities[product.id] ?? 0; return <article key={product.id}>{product.image_url ? <img alt="" src={product.image_url}/> : <span>{product.name.slice(0, 2)}</span>}<div><strong>{product.name}</strong><small>{presentation(product)} · {formatCop(product.sale_price_cop)}</small></div><div className="public-addition-counter"><button aria-label={`Quitar ${product.name}`} onClick={() => changeDrink(product, -1)} type="button"><Minus size={15}/></button><b>{current}</b><button aria-label={`Agregar ${product.name}`} onClick={() => changeDrink(product, 1)} type="button"><Plus size={15}/></button></div></article>; })}</div> : <p className="public-empty">No hay bebidas disponibles en este momento.</p>}</section>;
    return <div className="public-pizza-review"><div>{selected.image_url ? <img alt={selected.flavor_name} src={selected.image_url}/> : <div className="public-pizza-art"/>}{second?.image_url ? <img alt={second.flavor_name} src={second.image_url}/> : null}</div><section><span>{mode === "half" ? "Mitad y mitad" : "Pizza entera"}</span><h3>{selected.flavor_name}{second ? ` / ${second.flavor_name}` : ""}</h3><p>{selected.size_name}</p>{removed.length ? <p>Sin: {removed.map((item) => item.name).join(", ")}</p> : <p>Sin cambios en ingredientes</p>}{additions.length ? additions.map((addition) => <small key={`${addition.id}:${addition.scope}`}>+ {addition.name} x{addition.quantity}{addition.scope_label ? ` (${addition.scope_label})` : ""}</small>) : null}{selectedDrinks.length ? <p className="public-review-drinks">Bebidas: {selectedDrinks.map(({ product, quantity }) => `${product.name} x${quantity}`).join(", ")}</p> : null}<div className="public-review-quantity"><button onClick={() => setQuantity((value) => Math.max(1, value - 1))} type="button"><Minus/></button><b>{quantity}</b><button onClick={() => setQuantity((value) => value + 1)} type="button"><Plus/></button><strong>{formatCop(totalToCart)}</strong></div><button className="public-add-drink" onClick={openBeverageStep} type="button"><span aria-hidden="true">🥤</span><span><b>COMPLETA TU PEDIDO</b>{selectedDrinks.length ? "Cambiar bebidas" : "Agregar bebida"} <ChevronRight size={16}/></span></button></section></div>;
  }
  const summary = <section aria-label="Resumen de tu pizza" className="public-config-summary"><strong>Tu seleccion</strong><div><span><b>Sabor:</b> {selected.flavor_name}</span><span><b>Tamano:</b> {selected.size_name}</span><span><b>Tipo:</b> {mode === "half" ? "Mitad y mitad" : "Pizza entera"}</span>{second ? <span><b>Segundo sabor:</b> {second.flavor_name}</span> : null}{removed.length ? <span><b>Sin:</b> {removed.map((item) => item.name).join(", ")}</span> : null}{additions.length ? <span><b>Extras:</b> {additions.map((item) => `${item.name} x${item.quantity}${item.scope_label ? ` en ${item.scope_label}` : ""}`).join(", ")}</span> : null}</div></section>;
  return <div className="public-overlay"><section aria-label="Configura tu pizza" aria-modal="true" className="public-configurator" role="dialog"><header><div><span>Paso {step} de {totalSteps}</span><h2>{title}</h2></div><button aria-label="Cerrar" onClick={onClose} type="button"><X/></button></header><div className="public-step-progress">{Array.from({ length: totalSteps }, (_, index) => <i className={index < step ? "active" : ""} key={index}/>)}</div>{summary}<div className="public-config-body">{renderStep()}</div><footer>{step > 1 ? <button className="public-secondary public-back" onClick={previousStep} type="button">Atras</button> : <span/>}{isReview ? <button className="public-primary" onClick={finishPizza} type="button">Agregar al carrito · {formatCop(totalToCart)}</button> : <button className="public-primary" disabled={mode === "half" && step === 3 && !second} onClick={nextStep} type="button">Continuar <ChevronRight size={18}/></button>}</footer></section></div>;
}

function CartDrawer({ business, cart, customer, directOrderingEnabled, products, total, onClose, onQuantity, onAddProduct, onEditPizza, onSubmitted, onAnalytics }: { business: PublicBusinessInfo; cart: CartLine[]; customer: PublicCustomer | null; directOrderingEnabled: boolean; products: PublicProduct[]; total: number; onClose: () => void; onQuantity: (key: string, quantity: number) => void; onAddProduct: (product: PublicProduct) => void; onEditPizza: (line: CartLine) => void; onSubmitted: () => void; onAnalytics: (event: PublicAnalyticsEvent) => void }) {
  const [kind, setKind] = useState<"pickup" | "delivery">("pickup");
  const [customerName, setCustomerName] = useState(customer?.full_name ?? "");
  const [phone, setPhone] = useState(customer?.phone ?? "");
  const [address, setAddress] = useState("");
  const [complement, setComplement] = useState("");
  const [notes, setNotes] = useState("");
  const [submissionError, setSubmissionError] = useState("");
  const [submitting, setSubmitting] = useState<"whatsapp" | "direct" | null>(null);
  const whatsappRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const itemCount = cart.reduce((sum, line) => sum + line.quantity, 0);
  const ready = Boolean(customerName.trim() && phone.trim() && (kind === "pickup" || address.trim()));
  const whatsapp = business.whatsapp_number.replace(/\D/g, "");
  const message = buildWhatsAppMessage({ cart, total, kind, customerName, phone, address, complement, notes });
  const hasPizza = cart.some((line) => line.kind === "pizza");
  const hasDrink = cart.some((line) => line.kind === "sale_product");
  const directSupportsCart = !cart.some((line) => line.combo_instance_id || line.temporary_menu);
  const suggestions = products.filter((product) => !cart.some((line) => line.kind === "sale_product" && line.id === product.id)).slice(0, 5);

  function validateCheckout() {
    if (!customerName.trim()) { setSubmissionError("Escribe tu nombre para continuar."); return false; }
    if (!phone.trim()) { setSubmissionError("Escribe tu teléfono para continuar."); return false; }
    if (kind === "delivery" && !address.trim()) { setSubmissionError("Escribe la dirección para domicilio."); return false; }
    return true;
  }

  async function saveRequest(channel: "whatsapp" | "direct") {
    if (!validateCheckout() || (channel === "direct" && !customer)) return false;
    setSubmitting(channel);
    setSubmissionError("");
    if (channel === "whatsapp") {
      const fingerprint = JSON.stringify({ kind, customerName, phone, address, complement, notes, cart });
      if (whatsappRequest.current?.fingerprint !== fingerprint) whatsappRequest.current = { fingerprint, id: crypto.randomUUID() };
      try {
        const result = await submitPublicWhatsappRequest({
          kind, customerName, phone, address, complement, notes, requestId: whatsappRequest.current.id,
          items: cart.map((line) => ({
            line_key: line.key, kind: line.kind, id: line.id, secondary_id: line.secondary_id ?? null,
            quantity: line.quantity, additions: line.additions.map((addition) => ({ id: addition.id, quantity: addition.quantity, scope: addition.scope, scope_label: addition.scope_label })),
            removed_components: line.removed_components, combo_instance_id: line.combo_instance_id ?? null,
            combo_config_id: line.combo_config_id ?? null, combo_choices: line.combo_choices ?? [], temporary_menu: line.temporary_menu ?? null
          }))
        });
        if (result.status !== "success") { setSubmissionError(result.message); return false; }
        return true;
      } catch {
        setSubmissionError("No se pudo confirmar el registro. Intenta nuevamente.");
        return false;
      } finally {
        setSubmitting(null);
      }
    }
    const hasLasagna = cart.some((line) => line.kind === "temporary_menu");
    const { error } = await createClient().rpc(hasLasagna ? "create_public_order_request_with_lasagna" : "create_public_order_request", {
      p_channel: channel,
      p_kind: kind,
      p_customer_name: customerName,
      p_customer_phone: phone,
      p_delivery_address: kind === "delivery" ? address : null,
      p_delivery_complement: kind === "delivery" ? complement : null,
      p_notes: notes,
      p_items: cart.map((line) => ({
        kind: line.kind,
        id: line.id,
        secondary_id: line.secondary_id ?? null,
        quantity: line.quantity,
        additions: line.additions.map((addition) => ({ id: addition.id, quantity: addition.quantity, scope: addition.scope, scope_label: addition.scope_label })),
        removed_components: line.removed_components,
        combo_instance_id: line.combo_instance_id ?? null,
        combo_config_id: null,
        combo_variant_id: null,
        combo_is_primary: line.combo_is_primary ?? false
      })),
      p_client_request_id: crypto.randomUUID()
    });
    setSubmitting(null);
    if (error) { setSubmissionError(hasLasagna && error.code === "PGRST202" ? "El registro de pedidos de lasaña requiere la actualización pendiente." : error.message); return false; }
    return true;
  }

  async function sendWhatsapp() {
    if (!validateCheckout()) return;
    if (!whatsapp) { setSubmissionError("WhatsApp no está configurado todavía."); return; }
    const popup = window.open("about:blank", "_blank");
    if (!(await saveRequest("whatsapp"))) { popup?.close(); return; }
    onAnalytics({ type: "cta_click", action: "checkout_whatsapp" });
    const url = `https://wa.me/${whatsapp}?text=${encodeURIComponent(message)}`;
    if (popup) { popup.opener = null; popup.location.href = url; }
    else window.location.href = url;
  }

  async function sendDirect() {
    if (!(await saveRequest("direct"))) return;
    onAnalytics({ type: "cta_click", action: "checkout_direct" });
    onSubmitted();
  }

  return <div className="public-overlay public-cart-overlay"><aside aria-label="Tu pedido" className="public-cart-drawer"><header><div><span>Tu pedido</span><h2>{itemCount} {itemCount === 1 ? "producto" : "productos"}</h2></div><button aria-label="Cerrar carrito" onClick={onClose} type="button"><X/></button></header><div className="public-cart-body"><section className="public-cart-order"><div className="public-cart-section-title"><h3>Tu pedido</h3><span>Revisa y ajusta tus productos</span></div><div className="public-cart-lines">{cart.map((line) => <article key={line.key}><div>{line.image_url ? <img alt="" src={line.image_url}/> : <span>MP</span>}</div><section><h3>{line.name}{line.secondary_name ? ` / ${line.secondary_name}` : ""}</h3><p>{line.size_name ?? line.presentation}{line.removed_components.length ? ` · Sin ${line.removed_components.map((item) => item.name).join(", ")}` : ""}</p>{line.additions.map((addition) => <small key={`${addition.id}:${addition.scope}`}>+ {addition.name} x{addition.quantity}{addition.scope_label ? ` (${addition.scope_label})` : ""}</small>)}<div className="public-line-controls"><button aria-label="Restar unidad" onClick={() => onQuantity(line.key, line.quantity - 1)} type="button"><Minus size={15}/></button><b>{line.quantity}</b><button aria-label="Sumar unidad" onClick={() => onQuantity(line.key, line.quantity + 1)} type="button"><Plus size={15}/></button>{line.kind === "pizza" ? <button aria-label="Editar pizza" className="public-edit-line" onClick={() => onEditPizza(line)} type="button"><Edit3 size={14}/></button> : null}<button aria-label={`Eliminar ${line.name}`} className="public-remove-line" onClick={() => onQuantity(line.key, 0)} type="button"><Trash2 size={14}/></button><strong>{formatCop(lineTotal(line))}</strong></div></section></article>)}</div>{hasPizza && !hasDrink && suggestions.length ? <section className="public-cross-sell"><div><span>COMPLETA TU PEDIDO</span><h3>¿Agregar algo más?</h3></div>{suggestions.map((product) => <button key={product.id} onClick={() => onAddProduct(product)} type="button">{product.image_url ? <img alt="" src={product.image_url}/> : <span>+</span>}<span>{product.name}<small>{presentation(product)} · {formatCop(product.sale_price_cop)}</small></span><Plus size={16}/></button>)}</section> : null}<button className="public-continue-shopping" onClick={onClose} type="button"><Plus size={17}/>Seguir comprando</button></section><section className="public-whatsapp-form"><div className="public-cart-section-title"><h3>Entrega</h3><span>Elige como recibes tu pedido</span></div><div className="public-choice-grid"><button className={kind === "pickup" ? "selected" : ""} onClick={() => setKind("pickup")} type="button">Recoger</button><button className={kind === "delivery" ? "selected" : ""} onClick={() => setKind("delivery")} type="button">Domicilio</button></div><div className="public-cart-section-title"><h3>Datos del cliente</h3><span>Los usamos para preparar tu pedido</span></div><label>Nombre<input id="customer-name" onChange={(event) => { setCustomerName(event.target.value); setSubmissionError(""); }} placeholder="Tu nombre" value={customerName}/></label><label>Teléfono<input id="customer-phone" inputMode="tel" onChange={(event) => { setPhone(event.target.value); setSubmissionError(""); }} placeholder="Tu teléfono" value={phone}/></label>{kind === "delivery" ? <><label>Dirección<input id="customer-address" onChange={(event) => { setAddress(event.target.value); setSubmissionError(""); }} placeholder="Dirección completa" value={address}/></label><label>Complemento<input onChange={(event) => setComplement(event.target.value)} placeholder="Apartamento, piso o referencia" value={complement}/></label></> : null}<div className="public-cart-section-title public-notes-title"><h3>Observaciones</h3></div><label>Indicaciones<input onChange={(event) => setNotes(event.target.value)} placeholder="Observaciones para tu pedido" value={notes}/></label>{submissionError ? <p className="public-checkout-error" role="alert">{submissionError}</p> : null}</section></div><footer><span>Total<strong>{formatCop(total)}</strong></span><div className="public-checkout-actions"><button className="public-primary" disabled={!ready || !whatsapp || submitting !== null} onClick={sendWhatsapp} type="button">{submitting === "whatsapp" ? "Guardando..." : "Enviar por WhatsApp"}<ChevronRight size={18}/></button>{customer && directOrderingEnabled && directSupportsCart ? <button className="public-direct-order" disabled={!ready || submitting !== null} onClick={sendDirect} type="button">{submitting === "direct" ? "Enviando..." : "Enviar pedido directo"}</button> : null}{customer && directOrderingEnabled && !directSupportsCart ? <small className="public-direct-order-note">Los combos se envían por WhatsApp por ahora.</small> : null}</div></footer></aside></div>;
}

/* Retained source removed: checkout rendering is consolidated in CartDrawer above.
  const [kind, setKind] = useState<"pickup" | "delivery">("pickup"); const [customerName, setCustomerName] = useState(""); const [phone, setPhone] = useState(""); const [address, setAddress] = useState(""); const [complement, setComplement] = useState(""); const [notes, setNotes] = useState("");
  const [submissionError, setSubmissionError] = useState("");
  const hasPizza = cart.some((line) => line.kind === "pizza"); const hasDrink = cart.some((line) => line.kind === "sale_product"); const suggestions = products.filter((product) => !cart.some((line) => line.kind === "sale_product" && line.id === product.id)).slice(0, 5);
  const ready = Boolean(customerName.trim() && phone.trim() && (kind === "pickup" || address.trim())); const whatsapp = business.whatsapp_number.replace(/\D/g, ""); const message = buildWhatsAppMessage({ cart, total, kind, customerName, phone, address, complement, notes }); const itemCount = cart.reduce((sum, line) => sum + line.quantity, 0);
  function validateCheckout() { const missing = !customerName.trim() ? ["nombre", "customer-name", "Escribe tu nombre para continuar."] : !phone.trim() ? ["teléfono", "customer-phone", "Escribe tu teléfono para continuar."] : kind === "delivery" && !address.trim() ? ["dirección", "customer-address", "Escribe la dirección para domicilio."] : null; if (!missing) return true; setSubmissionError(missing[2]); window.setTimeout(() => document.getElementById(missing[1])?.focus(), 0); return false; }
  return <div className="public-overlay public-cart-overlay"><aside aria-label="Tu pedido" className="public-cart-drawer"><header><div><span>Tu pedido</span><h2>{itemCount} {itemCount === 1 ? "producto" : "productos"}</h2></div><button aria-label="Cerrar carrito" onClick={onClose} type="button"><X/></button></header><div className="public-cart-body"><section className="public-cart-order"><div className="public-cart-section-title"><h3>Tu pedido</h3><span>Revisa y ajusta tus productos</span></div><div className="public-cart-lines">{cart.map((line) => <article key={line.key}><div>{line.image_url ? <img alt="" src={line.image_url}/> : <span>MP</span>}</div><section><h3>{line.name}{line.secondary_name ? ` / ${line.secondary_name}` : ""}</h3><p>{line.size_name ?? line.presentation}{line.removed_components.length ? ` · Sin ${line.removed_components.map((item) => item.name).join(", ")}` : ""}</p>{line.additions.map((addition) => <small key={`${addition.id}:${addition.scope}`}>+ {addition.name} x{addition.quantity}{addition.scope_label ? ` (${addition.scope_label})` : ""}</small>)}<div className="public-line-controls"><button aria-label="Restar unidad" onClick={() => onQuantity(line.key, line.quantity - 1)} type="button"><Minus size={15}/></button><b>{line.quantity}</b><button aria-label="Sumar unidad" onClick={() => onQuantity(line.key, line.quantity + 1)} type="button"><Plus size={15}/></button>{line.kind === "pizza" ? <button aria-label="Editar pizza" className="public-edit-line" onClick={() => onEditPizza(line)} type="button"><Edit3 size={14}/></button> : null}<button aria-label={`Eliminar ${line.name}`} className="public-remove-line" onClick={() => onQuantity(line.key, 0)} type="button"><Trash2 size={14}/></button><strong>{formatCop(lineTotal(line))}</strong></div></section></article>)}</div>{hasPizza && !hasDrink && suggestions.length ? <section className="public-cross-sell"><div><span>COMPLETA TU PEDIDO</span><h3>¿Agregar algo más?</h3></div>{suggestions.map((product) => <button key={product.id} onClick={() => onAddProduct(product)} type="button">{product.image_url ? <img alt="" src={product.image_url}/> : <span>+</span>}<span>{product.name}<small>{presentation(product)} · {formatCop(product.sale_price_cop)}</small></span><Plus size={16}/></button>)}</section> : null}<button className="public-continue-shopping" onClick={onClose} type="button"><Plus size={17}/>Seguir comprando</button></section><section className="public-whatsapp-form"><div className="public-cart-section-title"><h3>Entrega</h3><span>Elige como recibes tu pedido</span></div><div className="public-choice-grid"><button className={kind === "pickup" ? "selected" : ""} onClick={() => setKind("pickup")} type="button">Recoger</button><button className={kind === "delivery" ? "selected" : ""} onClick={() => setKind("delivery")} type="button">Domicilio</button></div><div className="public-cart-section-title"><h3>Datos del cliente</h3><span>Los usamos para preparar tu pedido</span></div><label>Nombre<input id="customer-name" onChange={(event) => { setCustomerName(event.target.value); setSubmissionError(""); }} placeholder="Tu nombre" value={customerName}/></label><label>Telefono<input id="customer-phone" inputMode="tel" onChange={(event) => { setPhone(event.target.value); setSubmissionError(""); }} placeholder="Tu telefono" value={phone}/></label>{kind === "delivery" ? <><label>Direccion<input id="customer-address" onChange={(event) => { setAddress(event.target.value); setSubmissionError(""); }} placeholder="Direccion completa" value={address}/></label><label>Complemento<input onChange={(event) => setComplement(event.target.value)} placeholder="Apartamento, piso o referencia" value={complement}/></label></> : null}<div className="public-cart-section-title public-notes-title"><h3>Observaciones</h3></div><label>Indicaciones<input onChange={(event) => setNotes(event.target.value)} placeholder="Observaciones para tu pedido" value={notes}/></label>{submissionError ? <p className="public-checkout-error" role="alert">{submissionError}</p> : null}</section></div><footer><span>Total<strong>{formatCop(total)}</strong></span><a aria-disabled={!ready || !whatsapp} className={["public-primary", ready && whatsapp ? "" : "disabled"].join(" ")} href={ready && whatsapp ? `https://wa.me/${whatsapp}?text=${encodeURIComponent(message)}` : undefined} onClick={(event) => { if (!ready) { event.preventDefault(); validateCheckout(); } }} rel="noreferrer" target="_blank">Enviar pedido por WhatsApp <ChevronRight size={18}/></a></footer></aside></div>;
}

*/
function BusinessSection({ business }: { business: PublicBusinessInfo }) { const hours = business.opening_hours ?? []; return <section className="public-business" id="informacion"><div><span className="public-eyebrow">VISITANOS</span><h2>Una buena pizza merece verse de cerca.</h2><p>{business.info_text || "Encuentra la ruta, horarios y la forma más rápida de escribirnos."}</p><div className="public-map-card"> <MapPin size={28}/><div><strong>{business.address || "Ubicacion por confirmar"}</strong><span>{[business.neighborhood, business.city].filter(Boolean).join(", ")}</span></div>{business.maps_url ? <a href={business.maps_url} rel="noreferrer" target="_blank">Abrir en Google Maps <ChevronRight size={16}/></a> : null}</div></div><dl><div><dt><MessageCircle size={18}/>WhatsApp</dt><dd>{business.phone || business.whatsapp_number || "No configurado"}</dd></div><div><dt><Clock3 size={18}/>Horarios</dt><dd className="public-hours-list">{hours.length ? hours.map((hour) => <span key={hour.day}><b>{hour.day}</b>{hour.is_open ? `${formatTime(hour.opens_at)} - ${formatTime(hour.closes_at)}` : "Cerrado"}</span>) : "Horarios por confirmar."}</dd></div><div><dt><Phone size={18}/>Contacto</dt><dd>{business.phone || business.whatsapp_number || "No configurado"}</dd></div></dl></section>; }

function PublicFooter({ business }: { business: PublicBusinessInfo }) {
  const businessName = publicBusinessName(business.business_name);
  const contactEmail = business.legal_contact_email || business.email || "modopizzasmedellin@gmail.com";
  return (
    <footer className="public-footer">
      <div>
        <strong>{businessName}</strong>
        <a href="#menu">Menú</a>
        <Link href="/legal/informacion">Información</Link>
      </div>
      <div>
        <strong>Ayuda</strong>
        <Link href="/legal/sugerencias-reclamos">Sugerencias y Reclamos</Link>
        <Link href="/legal/alergenos">Información sobre Alérgenos</Link>
      </div>
      <div>
        <strong>Legal</strong>
        <Link href="/legal/tratamiento-datos">Tratamiento de Datos</Link>
        <Link href="/legal/terminos">Términos y Condiciones</Link>
        <Link href="/legal/reversion-pagos">Reversión de Pagos</Link>
        <Link href="/legal/privacidad">Aviso de Privacidad</Link>
      </div>
      <div>
        <strong>Consumidor</strong>
        <Link href="/legal/sic">Superintendencia de Industria y Comercio - SIC</Link>
        <span>{businessAddress(business) || "Dirección por confirmar"}</span>
        <span>WhatsApp: {business.phone || business.whatsapp_number || "No configurado"}</span>
        <span>{contactEmail}</span>
        {business.instagram_url ? <a href={business.instagram_url} rel="noreferrer" target="_blank"><Instagram size={16}/>Instagram</a> : null}
        {business.facebook_url ? <a href={business.facebook_url} rel="noreferrer" target="_blank"><Facebook size={16}/>Facebook</a> : null}
        <span>{new Date().getFullYear()} © {businessName}</span>
      </div>
    </footer>
  );
}

function buildWhatsAppMessage({ cart, total, kind, customerName, phone, address, complement, notes }: { cart: CartLine[]; total: number; kind: "pickup" | "delivery"; customerName: string; phone: string; address: string; complement: string; notes: string }) { const lines = ["Hola, quiero realizar este pedido en Modo Pizzas:", "", "PEDIDO", ""]; cart.forEach((line) => { lines.push(`${line.quantity}x ${line.name}${line.secondary_name ? ` / ${line.secondary_name}` : ""}${line.size_name ? ` ${line.size_name}` : ""}`); if (line.secondary_name) lines.push(`Mitad y mitad: ${line.name} / ${line.secondary_name}`); if (line.removed_components.length) lines.push(`Sin: ${line.removed_components.map((item) => item.name).join(", ")}`); if (line.additions.length) { lines.push("Adiciones:"); line.additions.forEach((addition) => lines.push(`+ ${addition.name} x${addition.quantity}${addition.scope_label ? ` (${addition.scope_label})` : ""}`)); } lines.push(formatCop(lineTotal(line)), ""); }); lines.push(`TOTAL: ${formatCop(total)}`, "", "TIPO:", kind === "pickup" ? "Recoger" : "Domicilio", "", "CLIENTE:", customerName, phone); if (kind === "delivery") { lines.push(`Direccion: ${address}`); if (complement.trim()) lines.push(`Complemento: ${complement.trim()}`); } if (notes.trim()) lines.push("", "OBSERVACIONES:", notes.trim()); return lines.join("\n"); }
