"use client";

import { useActionState, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, RefreshCw, X } from "lucide-react";
import { acceptPublicOrderRequest, getPublicOrderInbox, rejectPublicOrderRequest, type FormActionState } from "@/app/admin/actions";
import { formatCop } from "@/lib/format";

export type PublicOrderRequestRow = {
  id: string;
  channel: "whatsapp" | "direct";
  status: string;
  kind: "pickup" | "delivery";
  customer_name: string;
  customer_phone: string;
  delivery_address: string | null;
  notes: string | null;
  items: Array<{ quantity?: number; kind?: string }>;
  total_cop: number;
  created_at: string;
};

const initialState: FormActionState = { status: "idle", message: "" };

function RequestActions({ request, onResolved }: { request: { id: string }; onResolved?: () => void }) {
  const [acceptState, acceptAction, accepting] = useActionState(acceptPublicOrderRequest, initialState);
  const [rejectState, rejectAction, rejecting] = useActionState(rejectPublicOrderRequest, initialState);
  useEffect(() => {
    if (acceptState.status === "success" || rejectState.status === "success") onResolved?.();
  }, [acceptState.status, rejectState.status, onResolved]);
  return <div className="public-request-actions"><form action={acceptAction}><input name="request_id" type="hidden" value={request.id}/><button disabled={accepting || rejecting} type="submit"><Check size={15}/>{accepting ? "Aceptando..." : "Aceptar"}</button></form><form action={rejectAction}><input name="request_id" type="hidden" value={request.id}/><button disabled={accepting || rejecting} type="submit"><X size={15}/>{rejecting ? "Rechazando..." : "Rechazar"}</button></form>{acceptState.status !== "idle" ? <small className={acceptState.status}>{acceptState.message}</small> : null}{rejectState.status !== "idle" ? <small className={rejectState.status}>{rejectState.message}</small> : null}</div>;
}

type InboxRequest = Awaited<ReturnType<typeof getPublicOrderInbox>>["requests"][number];

export function PublicOrderInboxModal({ onClose }: { onClose: () => void }) {
  const [requests, setRequests] = useState<InboxRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const router = useRouter();
  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getPublicOrderInbox();
      if (!result.ok) { setError("No fue posible consultar las solicitudes."); return; }
      setRequests(result.requests);
    } catch {
      setError("No fue posible consultar las solicitudes. Intenta nuevamente.");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    const initial = window.setTimeout(() => { void refresh(); }, 0);
    return () => window.clearTimeout(initial);
  }, [refresh]);
  const resolved = useCallback(() => { void refresh(); router.refresh(); }, [refresh, router]);
  return <div className="modal-backdrop" role="presentation">
    <section className="modal-panel pos-web-inbox" role="dialog" aria-modal="true" aria-label="Pedidos web de hoy">
      <header className="modal-header"><div><strong>Pedidos web de hoy</strong><span>Solicitudes pendientes de revisión</span></div>
        <button className="icon-button" disabled={loading} onClick={() => void refresh()} title="Actualizar" aria-label="Actualizar pedidos web" type="button"><RefreshCw size={16}/></button>
        <button className="icon-button" onClick={onClose} title="Cerrar" aria-label="Cerrar pedidos web" type="button"><X size={16}/></button>
      </header>
      <div className="pos-web-inbox-list">
        {loading ? <p role="status">Consultando pedidos...</p> : null}
        {error ? <p className="form-status error" role="alert">{error}</p> : null}
        {!loading && !error && !requests.length ? <p>No hay solicitudes web pendientes de hoy.</p> : null}
        {requests.map((request) => <article key={request.id}>
          <details>
            <summary><b>{request.customer_name}</b> · {request.kind === "delivery" ? "Domicilio" : "Recoger"} · {formatCop(request.total_cop)}</summary>
            <p>{request.customer_phone}{request.delivery_address ? ` · ${request.delivery_address}` : ""}{request.delivery_complement ? ` · ${request.delivery_complement}` : ""}</p>
            <ul>{request.items.map((item, index) => <li key={index}>{item.quantity} × {item.name} · {formatCop(item.unit_price_cop)}</li>)}</ul>
            {request.notes ? <p>Notas: {request.notes}</p> : null}
          </details>
          <RequestActions request={request} onResolved={resolved}/>
        </article>)}
      </div>
    </section>
  </div>;
}

export function PublicOrderRequests({ requests }: { requests: PublicOrderRequestRow[] }) {
  if (!requests.length) return null;
  return <section className="panel-card public-request-queue"><div><p className="eyebrow">Pedidos públicos</p><h2>Solicitudes por revisar</h2></div><div>{requests.map((request) => <article key={request.id}><div><strong>{request.customer_name}</strong><span>{request.customer_phone} · {request.kind === "delivery" ? request.delivery_address || "Domicilio" : "Recoger"}</span><small>{request.channel === "direct" ? "Pedido directo" : "WhatsApp abierto"} · {new Intl.DateTimeFormat("es-CO", { dateStyle: "short", timeStyle: "short" }).format(new Date(request.created_at))}</small></div><p>{request.items.reduce((sum, item) => sum + Number(item.quantity ?? 0), 0)} productos · {formatCop(request.total_cop)}{request.notes ? ` · ${request.notes}` : ""}</p><RequestActions request={request}/></article>)}</div></section>;
}
