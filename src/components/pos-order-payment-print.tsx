"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { getKitchenTicket, getPosOrderReceipt, getPrintTemplates, type PosOrderReceipt } from "@/app/admin/actions";
import { KitchenTicketDocument } from "@/components/kitchen-ticket-print";
import { PrintTemplateBlankLines, PrintTemplateCustomElement, PrintTemplateElementFrame, PrintTemplatePart } from "@/components/print-template-elements";
import { formatCop } from "@/lib/format";
import { defaultPrintTemplate, type PrintTemplate, type PrintTemplateElement } from "@/lib/print-templates";
import { Download, Eye, LoaderCircle, Printer, X } from "lucide-react";
import { downloadThermalPdf, shareOrOpenThermalPdf } from "@/lib/thermal-pdf";
import { canUseBrowserPrint, formatThermalTicketDate, printThermalDocuments } from "@/lib/thermal-print";
import { getBleErrorMessage, printBleThermalDocuments, shouldUseBlePrinter } from "@/lib/ble-thermal-printer";

export type PaymentPrintSelection = {
  kitchen: boolean;
  receipt: boolean;
};

export type PaymentPrintJob = PaymentPrintSelection & {
  id: string;
  orderId: string;
  preview?: boolean;
};

function receiptOrderLabel(order: PosOrderReceipt["order"]) {
  const table = order.kind === "local" ? order.table_name?.trim() : null;
  const number = table?.match(/^(?:mesa\s*|m\s*)?(\d+)$/i)?.[1];
  const tableLabel = number ? `M${number}` : table;
  return `${formatThermalTicketDate(order.ordered_at)} - ${order.code}${tableLabel ? ` ${tableLabel}` : ""}`;
}

function paymentLabel(method: string) {
  const labels: Record<string, string> = { cash: "Efectivo", card: "Tarjeta", transfer: "Transferencia", mixed: "Mixto", pending: "Pendiente", rappi: "Rappi", didi: "DiDi" };
  return labels[method] ?? method;
}

function receiptItemLabel(item: PosOrderReceipt["items"][number]) {
  if (item.kind === "pizza") return `Pizza: ${item.name}`;
  return item.presentation ? `${item.name} · ${item.presentation}` : item.name;
}

export function CustomerReceiptDocument({ receipt, printRef, template = defaultPrintTemplate("receipt") }: { receipt: PosOrderReceipt; printRef?: Ref<HTMLElement>; template?: PrintTemplate }) {
  const cashPayment = receipt.payments.find((payment) => payment.method === "cash");
  const hasBreakdown = receipt.order.combo_price_adjustment_cop !== 0 || receipt.order.discount_cop > 0 || receipt.order.delivery_cop > 0;
  const fields: Record<string, (element: PrintTemplateElement) => ReactNode> = {
    receipt_header: (element) => <header className="customer-receipt-header"><PrintTemplatePart as="strong" element={element} part="title">MODO PIZZAS</PrintTemplatePart><PrintTemplatePart as="b" element={element} part="value">TICKET DE COMPRA</PrintTemplatePart></header>,
    receipt_order: (element) => <div className="customer-receipt-order"><PrintTemplatePart element={element} part="value">{receiptOrderLabel(receipt.order)}</PrintTemplatePart></div>,
    receipt_items: (element) => <ul className="customer-receipt-items">
      {receipt.items.map((item) => (
        <li key={item.id}>
          <div className="customer-receipt-item-row"><PrintTemplatePart element={element} part="label">{item.quantity} x {receiptItemLabel(item)}</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{formatCop(item.unit_price_cop)} c/u</PrintTemplatePart></div>
          <div className="customer-receipt-item-subtotal"><PrintTemplatePart as="strong" element={element} part="value">{formatCop(item.line_subtotal_cop)}</PrintTemplatePart></div>
          {item.additions.map((addition, index) => <PrintTemplatePart as="small" element={element} key={`${addition.name}-${index}`} part="value">+ {addition.quantity} × {addition.name} {formatCop(addition.line_subtotal_cop)}</PrintTemplatePart>)}
        </li>
      ))}
    </ul>,
    receipt_totals: (element) => <section className="customer-receipt-totals">
      {hasBreakdown ? <p><PrintTemplatePart element={element} part="label">Subtotal</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{formatCop(receipt.order.subtotal_cop)}</PrintTemplatePart></p> : null}
      {receipt.order.combo_price_adjustment_cop !== 0 ? <p><PrintTemplatePart element={element} part="label">Ajuste combo</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{receipt.order.combo_price_adjustment_cop > 0 ? "+" : "-"}{formatCop(Math.abs(receipt.order.combo_price_adjustment_cop))}</PrintTemplatePart></p> : null}
      {receipt.order.discount_cop > 0 ? <p><PrintTemplatePart element={element} part="label">Descuento</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">-{formatCop(receipt.order.discount_cop)}</PrintTemplatePart></p> : null}
      {receipt.order.delivery_cop > 0 ? <p><PrintTemplatePart element={element} part="label">Domicilio</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">+{formatCop(receipt.order.delivery_cop)}</PrintTemplatePart></p> : null}
      <p className="customer-receipt-total"><PrintTemplatePart element={element} part="label">TOTAL</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{formatCop(receipt.order.total_cop)}</PrintTemplatePart></p>
    </section>,
    receipt_payment: (element) => <section className="customer-receipt-payment">
      <p><PrintTemplatePart element={element} part="label">PAGO</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{paymentLabel(receipt.order.payment_method)}</PrintTemplatePart></p>
      {receipt.payments.length > 1 ? receipt.payments.map((payment, index) => <p key={`${payment.method}-${index}`}><PrintTemplatePart element={element} part="label">{paymentLabel(payment.method)}</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{formatCop(payment.amount_cop)}</PrintTemplatePart></p>) : null}
      {cashPayment?.cash_received_cop !== null && cashPayment?.cash_received_cop !== undefined ? <p><PrintTemplatePart element={element} part="label">Recibido</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{formatCop(cashPayment.cash_received_cop)}</PrintTemplatePart></p> : null}
      {cashPayment?.cash_change_cop !== null && cashPayment?.cash_change_cop !== undefined ? <p><PrintTemplatePart element={element} part="label">Cambio</PrintTemplatePart><PrintTemplatePart as="strong" element={element} part="value">{formatCop(cashPayment.cash_change_cop)}</PrintTemplatePart></p> : null}
    </section>,
    receipt_footer: (element) => <footer className="customer-receipt-footer"><PrintTemplatePart element={element} part="value">Gracias por tu compra</PrintTemplatePart></footer>
  };

  return (
    <article className="customer-receipt thermal receipt-58" data-thermal-leading-blank-lines={template.leading_blank_lines} data-thermal-line-spacing={template.line_spacing} data-thermal-trailing-blank-lines={template.trailing_blank_lines} ref={printRef} style={{ lineHeight: template.line_spacing, paddingInline: `${template.margin_mm}mm` }}>
      <PrintTemplateBlankLines lines={template.leading_blank_lines} position="start" />
      {template.elements.map((element) => element.type === "field"
        ? <PrintTemplateElementFrame element={element} key={element.id}>{fields[element.field ?? ""]?.(element)}</PrintTemplateElementFrame>
        : <PrintTemplateCustomElement element={element} key={element.id} />)}
      <PrintTemplateBlankLines lines={template.trailing_blank_lines} position="end" />
    </article>
  );
}

function CustomerReceiptPreview({ onClose, receipt, template, previewOnly = false }: { onClose: () => void; receipt: PosOrderReceipt; template: PrintTemplate; previewOnly?: boolean }) {
  const receiptRef = useRef<HTMLElement>(null);
  const [printError, setPrintError] = useState("");
  const [printMessage, setPrintMessage] = useState("");

  const handleDownload = () => {
    setPrintError("");
    setPrintMessage("");
    if (!receiptRef.current || !downloadThermalPdf(receiptRef.current, `ticket-${receipt.order.code}.pdf`)) {
      setPrintError("No se pudo generar el PDF del ticket.");
    }
  };

  const handlePrint = useCallback(async () => {
    setPrintError("");
    setPrintMessage("");
    if (!receiptRef.current) {
      setPrintError("No se pudo preparar el ticket para imprimir.");
      return;
    }
    if (shouldUseBlePrinter()) {
      try {
        setPrintMessage(await printBleThermalDocuments([receiptRef.current], { connectIfNeeded: true, leadingBlankLines: template.leading_blank_lines, trailingBlankLines: template.trailing_blank_lines }));
      } catch (error) {
        setPrintError(getBleErrorMessage(error));
      }
      return;
    }
    if (canUseBrowserPrint()) {
      if (!printThermalDocuments([receiptRef.current], `Ticket ${receipt.order.code}`)) {
        setPrintError("No se pudo abrir el documento térmico para imprimir.");
      }
      return;
    }
    const result = await shareOrOpenThermalPdf(receiptRef.current, `ticket-${receipt.order.code}.pdf`);
    if (result === "shared") setPrintMessage("PDF térmico listo para compartir o imprimir.");
    else if (result === "opened") setPrintMessage("PDF térmico abierto para imprimir desde el visor.");
    else if (result !== "cancelled") setPrintError("No se pudo preparar el PDF térmico.");
  }, [receipt.order.code, template]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="modal-backdrop kitchen-ticket-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section aria-label={`Vista previa de ticket ${receipt.order.code}`} aria-modal="true" className="modal-panel kitchen-ticket-preview-modal" role="dialog" onMouseDown={(event) => event.stopPropagation()}>
        <header className="modal-header kitchen-ticket-preview-header">
          <div><strong>{previewOnly ? "Vista previa de orden" : "Vista previa de ticket"}</strong><span>Formato térmico de 58 mm</span></div>
          <div className="kitchen-ticket-preview-header-actions">
            {!previewOnly ? <button className="ghost-button kitchen-ticket-header-print" onClick={() => void handlePrint()} type="button"><Printer size={17} /> Imprimir</button> : null}
            {!previewOnly ? <button className="icon-button kitchen-ticket-print-action" onClick={handleDownload} title="Descargar PDF de ticket" type="button"><Download size={18} /></button> : null}
            <button className="icon-button kitchen-ticket-print-action" onClick={onClose} title="Cerrar vista previa" type="button"><X size={18} /></button>
          </div>
        </header>
        <div className="kitchen-ticket-print-root kitchen-ticket-print-root-58"><CustomerReceiptDocument printRef={receiptRef} receipt={receipt} template={template} /></div>
        {!previewOnly && printMessage ? <p className="form-status">{printMessage}</p> : null}
        {!previewOnly && printError ? <p className="form-status error">{printError}</p> : null}
        <footer className="modal-footer kitchen-ticket-preview-footer">
          <button className="ghost-button" onClick={onClose} type="button">Cerrar</button>
          {!previewOnly ? <div className="kitchen-ticket-preview-actions"><button className="ghost-button" onClick={handleDownload} type="button"><Download size={16} /> Descargar PDF</button><button className="primary-button" onClick={() => void handlePrint()} type="button"><Printer size={17} /> Imprimir ticket</button></div> : null}
        </footer>
      </section>
    </div>,
    document.body
  );
}

export function CustomerReceiptPrintButton({ orderCode, orderId, label = "Ticket", previewOnly = false }: { orderCode: string; orderId: string; label?: string; previewOnly?: boolean }) {
  const [receipt, setReceipt] = useState<PosOrderReceipt | null>(null);
  const [template, setTemplate] = useState<PrintTemplate | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const openPreview = async () => {
    setError("");
    setLoading(true);
    const [result, templatesResult] = await Promise.all([getPosOrderReceipt(orderId), getPrintTemplates()]);
    setLoading(false);
    if (result.status === "error" || !result.receipt) {
      setError(result.message);
      return;
    }
    setReceipt(result.receipt);
    setTemplate(templatesResult.status === "success" && templatesResult.templates ? templatesResult.templates.receipt : defaultPrintTemplate("receipt"));
  };

  return (
    <>
      <button aria-label={`Ver vista previa de ${previewOnly ? "orden" : "ticket"} de ${orderCode}`} className="ghost-button kitchen-ticket-trigger" disabled={loading} onClick={() => void openPreview()} type="button">
        {loading ? <LoaderCircle className="spin" size={16} /> : previewOnly ? <Eye size={16} /> : <Printer size={16} />}
        {loading ? "Cargando..." : label}
      </button>
      {error ? <span className="row-action-message error">{error}</span> : null}
      {receipt && template ? <CustomerReceiptPreview onClose={() => { setReceipt(null); setTemplate(null); }} previewOnly={previewOnly} receipt={receipt} template={template} /> : null}
    </>
  );
}

export function CustomerReceiptPdfButton(props: { orderCode: string; orderId: string }) {
  return <CustomerReceiptPrintButton {...props} />;
}
export function PostPaymentPrintJob({ job, onClose, onError }: { job: PaymentPrintJob; onClose: () => void; onError: (message: string) => void }) {
  const [documents, setDocuments] = useState<Array<{ kind: "kitchen" | "receipt"; node: ReactNode }>>([]);
  const [loadingDocuments, setLoadingDocuments] = useState(true);
  const printRootRef = useRef<HTMLDivElement>(null);
  const [printError, setPrintError] = useState("");
  const [printMessage, setPrintMessage] = useState("");
  const [printing, setPrinting] = useState(false);
  const directPrintStartedRef = useRef(false);

  useEffect(() => {
    let active = true;
    const loadDocuments = async () => {
      const [ticketResult, receiptResult, templatesResult] = await Promise.all([
        job.kitchen ? getKitchenTicket(job.orderId) : Promise.resolve(null),
        job.receipt ? getPosOrderReceipt(job.orderId) : Promise.resolve(null),
        getPrintTemplates()
      ]);
      if (!active) return;
      setLoadingDocuments(false);

      const nextDocuments: Array<{ kind: "kitchen" | "receipt"; node: ReactNode }> = [];
      const errors: string[] = [];
      const kitchenTemplate = templatesResult.status === "success" && templatesResult.templates ? templatesResult.templates.kitchen : defaultPrintTemplate("kitchen");
      const receiptTemplate = templatesResult.status === "success" && templatesResult.templates ? templatesResult.templates.receipt : defaultPrintTemplate("receipt");
      if (receiptResult) {
        if (receiptResult.status === "success" && receiptResult.receipt) nextDocuments.push({ kind: "receipt", node: <CustomerReceiptDocument receipt={receiptResult.receipt} template={receiptTemplate} /> });
        else errors.push(receiptResult.message);
      }
      if (ticketResult) {
        if (ticketResult.status === "success" && ticketResult.ticket) nextDocuments.push({ kind: "kitchen", node: <KitchenTicketDocument compact template={kitchenTemplate} ticket={ticketResult.ticket} /> });
        else errors.push(ticketResult.message);
      }
      if (nextDocuments.length === 0) {
        const message = errors.join(" ") || "No se pudo preparar la impresión.";
        setPrintError(message);
        onError(message);
        return;
      }

      setDocuments(nextDocuments);
      if (errors.length > 0) onError(errors.join(" "));
    };
    void loadDocuments();
    return () => { active = false; };
  }, [job, onError]);

  const handlePrint = useCallback(async () => {
    if (documents.length === 0 || !printRootRef.current) return false;
    setPrintError("");
    setPrintMessage("");
    setPrinting(true);
    const printables = Array.from(printRootRef.current.querySelectorAll<HTMLElement>(".post-payment-print-document > article"));
    try {
      if (shouldUseBlePrinter()) {
        for (let index = 0; index < printables.length; index += 1) {
          await printBleThermalDocuments([printables[index]], { connectIfNeeded: true });
          if (documents[index]?.kind === "receipt" && documents.some((document) => document.kind === "kitchen")) {
            await new Promise<void>((resolve) => window.setTimeout(resolve, 3000));
          }
        }
        setPrintMessage("Documentos enviados por Bluetooth. Confirma la salida física.");
        return true;
      }
      if (!printThermalDocuments(printables, "Documentos del pedido")) throw new Error("No se pudo abrir el documento térmico para imprimir.");
      setPrintMessage("Se abrió el diálogo de impresión del navegador.");
      return true;
    } catch (error) {
      const message = shouldUseBlePrinter() ? getBleErrorMessage(error) : error instanceof Error ? error.message : "No se pudo preparar la impresión.";
      setPrintError(message);
      onError(message);
      return false;
    } finally {
      setPrinting(false);
    }
  }, [documents, onError]);

  useEffect(() => {
    if (job.preview !== false || documents.length === 0 || directPrintStartedRef.current) return;
    directPrintStartedRef.current = true;
    void handlePrint().then((printed) => { if (printed) onClose(); });
  }, [documents, handlePrint, job.preview, onClose]);

  if (documents.length === 0 && job.preview === false) return null;
  if (job.preview === false) {
    return <div aria-hidden="true" className="post-payment-print-root" ref={printRootRef}>{documents.map((document) => <div className="post-payment-print-document" key={document.kind}>{document.node}</div>)}</div>;
  }
  return (
    <div className="modal-backdrop kitchen-ticket-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section aria-label="Vista previa de impresión" aria-modal="true" className="modal-panel kitchen-ticket-preview-modal" role="dialog">
        <header className="modal-header kitchen-ticket-preview-header">
          <div><strong>Vista previa de impresión</strong><span>Formato térmico de 58 mm</span></div>
          <div className="kitchen-ticket-preview-header-actions"><button className="ghost-button kitchen-ticket-header-print" disabled={printing || documents.length === 0} onClick={() => void handlePrint()} type="button"><Printer size={17} /> {printing ? "Imprimiendo..." : "Imprimir"}</button><button className="icon-button kitchen-ticket-print-action" onClick={onClose} title="Cerrar vista previa" type="button"><X size={18} /></button></div>
        </header>
        {loadingDocuments ? <div aria-live="polite" className="post-payment-print-loading"><LoaderCircle className="spin" size={20} />Preparando el ticket y la comanda…</div> : null}
        <div className="kitchen-ticket-print-root post-payment-preview-root">
          {documents.map((document) => <div className="post-payment-preview-document" key={`preview-${document.kind}`}>{document.node}</div>)}
        </div>
        <div aria-hidden="true" className="post-payment-print-root" ref={printRootRef}>
          {documents.map((document) => <div className="post-payment-print-document" key={document.kind}>{document.node}</div>)}
        </div>
        {printMessage ? <p className="form-status success">{printMessage}</p> : null}
        {printError ? <p className="form-status error">{printError}</p> : null}
        <footer className="modal-footer kitchen-ticket-preview-footer">
          <button className="ghost-button" onClick={onClose} type="button">Cerrar</button>
          <button className="primary-button" disabled={printing || documents.length === 0} onClick={() => void handlePrint()} type="button"><Printer size={17} /> {printing ? "Imprimiendo..." : "Imprimir documentos"}</button>
        </footer>
      </section>
    </div>
  );
}
