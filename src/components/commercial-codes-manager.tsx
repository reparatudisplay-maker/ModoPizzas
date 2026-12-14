"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Barcode, Plus, Save, Trash2, X } from "lucide-react";
import { deleteCommercialCodeAssociation, saveCommercialCodeAssociation } from "@/app/admin/actions";

export type CommercialReference = {
  id: string;
  name: string;
  sku: string | null;
  unit: string;
  item_kind: string | null;
  presentation_quantity: number | null;
  presentation_unit: string | null;
  is_active: boolean;
};

export type CommercialCode = {
  id: string;
  code: string;
  symbology: string;
  inventory_item_id: string;
  inventory_items: CommercialReference;
};

function presentationLabel(item: CommercialReference) {
  const amount = item.presentation_quantity && item.presentation_unit
    ? `${new Intl.NumberFormat("es-CO", { maximumFractionDigits: 3 }).format(item.presentation_quantity)} ${item.presentation_unit.toUpperCase()}`
    : "Referencia general";
  return `${item.name} · ${amount}${item.sku ? ` · ${item.sku}` : ""}`;
}

export function CommercialCodesManager({ references, initialCodes, migrationReady, canManage }: { references: CommercialReference[]; initialCodes: CommercialCode[]; migrationReady: boolean; canManage: boolean }) {
  const router = useRouter();
  const [codes, setCodes] = useState(initialCodes);
  const [query, setQuery] = useState("");
  const [newCode, setNewCode] = useState("");
  const [newReferenceId, setNewReferenceId] = useState("");
  const [editId, setEditId] = useState<string | null>(null);
  const [editReferenceId, setEditReferenceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const activeReferences = useMemo(() => references.filter((item) => item.is_active), [references]);
  const visibleCodes = codes.filter((entry) => `${entry.code} ${presentationLabel(entry.inventory_items)}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));

  async function addAssociation() {
    if (!newCode.trim() || !newReferenceId || busy) return;
    setBusy(true);
    setMessage("");
    const result = await saveCommercialCodeAssociation({ code: newCode, inventory_item_id: newReferenceId });
    setBusy(false);
    if (result.status === "confirmation_required") {
      setMessage("Ese código ya está asignado a otra referencia. Edita la asociación existente para confirmar el cambio.");
      return;
    }
    if (result.status === "error") { setMessage(result.message); return; }
    setNewCode("");
    setNewReferenceId("");
    setMessage(result.message);
    router.refresh();
  }

  async function saveEdit(entry: CommercialCode) {
    if (!editReferenceId || busy) return;
    setBusy(true);
    setMessage("");
    const result = await saveCommercialCodeAssociation({ code: entry.code, inventory_item_id: editReferenceId });
    if (result.status === "confirmation_required") {
      const nextReference = references.find((item) => item.id === editReferenceId);
      if (!nextReference) { setMessage("Selecciona una referencia activa."); setBusy(false); return; }
      const confirmed = window.confirm(`${result.message}\n\nActual: ${result.current_reference ? presentationLabel(result.current_reference) : "otra referencia"}\nNueva: ${presentationLabel(nextReference)}\n\nLas compras históricas no cambiarán. ¿Confirmas la reasignación?`);
      if (confirmed) {
        const finalResult = await saveCommercialCodeAssociation({ code: entry.code, inventory_item_id: editReferenceId, confirmed_reassignment: true });
        if (finalResult.status === "error") setMessage(finalResult.message);
        else setMessage(finalResult.message);
      }
    } else if (result.status === "error") setMessage(result.message);
    else setMessage(result.message);
    setBusy(false);
    setEditId(null);
    router.refresh();
  }

  async function remove(entry: CommercialCode) {
    if (busy || !window.confirm(`¿Eliminar la asociación de ${entry.code} con ${presentationLabel(entry.inventory_items)}? El registro de auditoría se conservará.`)) return;
    setBusy(true);
    const result = await deleteCommercialCodeAssociation(entry.id);
    setBusy(false);
    setMessage(result.message);
    if (result.status === "success") {
      setCodes((current) => current.filter((item) => item.id !== entry.id));
      router.refresh();
    }
  }

  return <section className="form-panel commercial-codes-panel">
    <div className="section-title-row"><div><h2><Barcode aria-hidden="true" size={19} /> Códigos comerciales</h2><p className="muted">Asocia códigos QR o de barras con referencias y presentaciones existentes.</p></div></div>
    {!migrationReady ? <p className="form-status error">La estructura de códigos todavía no está disponible. Aplica la migración preparada para habilitar esta sección.</p> : <>
      {canManage ? <div className="commercial-code-add-row">
        <label className="field"><span>Código</span><input autoComplete="off" maxLength={500} onChange={(event) => setNewCode(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void addAssociation(); } }} placeholder="Escanea o escribe el código" value={newCode} /></label>
        <label className="field"><span>Referencia / presentación</span><select onChange={(event) => setNewReferenceId(event.target.value)} value={newReferenceId}><option value="">Seleccionar referencia</option>{activeReferences.map((item) => <option key={item.id} value={item.id}>{presentationLabel(item)}</option>)}</select></label>
        <button className="primary-button icon-text-button" disabled={busy || !newCode.trim() || !newReferenceId} onClick={() => void addAssociation()} type="button"><Plus size={16} /> Asociar</button>
      </div> : null}
      <label className="field commercial-code-search"><span>Buscar códigos o productos</span><input onChange={(event) => setQuery(event.target.value)} placeholder="Código, referencia o SKU" value={query} /></label>
      <div className="data-table-wrap"><table className="data-table"><thead><tr><th>Código comercial</th><th>Referencia / presentación</th><th>Formato</th><th>Acciones</th></tr></thead><tbody>
        {visibleCodes.map((entry) => <tr key={entry.id}><td><code>{entry.code}</code></td><td>{editId === entry.id ? <select aria-label="Nueva referencia" onChange={(event) => setEditReferenceId(event.target.value)} value={editReferenceId}>{activeReferences.map((item) => <option key={item.id} value={item.id}>{presentationLabel(item)}</option>)}</select> : presentationLabel(entry.inventory_items)}</td><td>{entry.symbology}</td><td>{canManage ? <span className="row-actions">{editId === entry.id ? <><button aria-label="Guardar reasignación" className="icon-button" disabled={busy} onClick={() => void saveEdit(entry)} title="Guardar" type="button"><Save size={15} /></button><button aria-label="Cancelar edición" className="icon-button" onClick={() => setEditId(null)} title="Cancelar" type="button"><X size={15} /></button></> : <button className="ghost-button" onClick={() => { setEditId(entry.id); setEditReferenceId(entry.inventory_item_id); setMessage(""); }} type="button">Cambiar referencia</button>}<button aria-label="Eliminar asociación" className="icon-button danger-button" disabled={busy} onClick={() => void remove(entry)} title="Eliminar asociación" type="button"><Trash2 size={15} /></button></span> : "—"}</td></tr>)}
      </tbody></table>{visibleCodes.length === 0 ? <p className="muted">No hay códigos que coincidan.</p> : null}</div>
      {message ? <p className="form-status" role="status">{message}</p> : null}
    </>}
  </section>;
}
