"use client";

const CSS_PIXELS_PER_MILLIMETER = 96 / 25.4;

export function formatThermalTicketDate(value: string) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return "Sin fecha";
  const day = new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota", day: "2-digit", month: "2-digit", year: "2-digit"
  }).format(date);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Bogota", hour: "numeric", minute: "2-digit", hour12: true
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => time.find((entry) => entry.type === type)?.value ?? "";
  return `${day} - ${part("hour")}:${part("minute")} ${part("dayPeriod")}`;
}

export function canUseBrowserPrint() {
  return typeof window !== "undefined" && typeof window.print === "function";
}

const thermalDocumentStyles = `
  @page { margin: 0; }
  * { box-sizing: border-box; }
  html, body { width: 58mm; min-height: 0; margin: 0; padding: 0; background: #fff; color: #000; font-family: Arial, Helvetica, sans-serif; }
  #thermal-print-root { width: 48mm; margin: 0; padding: 0; color: #000; background: #fff; font-size: 10px; line-height: 1.18; }
  .thermal-print-document { break-inside: avoid; }
  .thermal-print-document + .thermal-print-document { margin: 0; padding: 0; border-top: 2px dashed #111; }
  .kitchen-ticket, .customer-receipt { width: 100%; margin: 0; padding: 0; color: #000; background: #fff; font: inherit; }
  .print-template-element { display: block; }
  .print-template-element[data-print-font-size="small"] { font-size: .82em; }
  .print-template-element[data-print-font-size="large"] { font-size: 1.16em; }
  .print-template-element .kitchen-ticket-header, .print-template-element .customer-receipt-header, .print-template-element .customer-receipt-order { text-align: inherit; }
  .print-template-element[data-print-bold="true"] { font-weight: 700; }
  .print-template-element[data-print-bold="false"] { font-weight: 400; }
  .print-template-part[data-print-align="left"] { text-align: left; }
  .print-template-part[data-print-align="center"] { text-align: center; }
  .print-template-part[data-print-align="right"] { text-align: right; }
  .print-template-part[data-print-bold="true"] { font-weight: 700; }
  .print-template-part[data-print-bold="false"] { font-weight: 400; }
  .print-template-part[data-print-font-size="small"] { font-size: .82em; }
  .print-template-part[data-print-font-size="large"] { font-size: 1.16em; }
  .print-template-separator { border-top: 1px dashed #111; height: 0; width: 100%; }
  .print-template-blank-lines { display: block; width: 100%; }
  .kitchen-ticket-header, .customer-receipt-header { display: grid; gap: 1px; padding-bottom: 5px; border-bottom: 2px solid #111; text-align: left; }
  .kitchen-ticket-header strong, .customer-receipt-header strong { font-size: .95rem; letter-spacing: .035em; }
  .kitchen-ticket-header b { font-size: 1.2rem; }
  .customer-receipt-header b { font-size: .92rem; }
  .kitchen-ticket-header span, .customer-receipt-header span, .customer-receipt-order { font-size: .72rem; }
  .customer-receipt-order { text-align: center; }
  .kitchen-ticket-pizza, .kitchen-ticket-delivery, .kitchen-ticket-order-notes, .kitchen-ticket-summary { display: grid; gap: 4px; padding: 6px 0; border-bottom: 1px dashed #555; break-inside: avoid; }
  .kitchen-ticket-pizza > header { display: grid; gap: 1px; }
  .kitchen-ticket-pizza > header span, .kitchen-ticket-group > b, .kitchen-ticket-delivery > b, .kitchen-ticket-order-notes > b, .kitchen-ticket-summary > b, .kitchen-ticket-summary > small { font-size: .67rem; font-weight: 800; letter-spacing: .035em; }
  .kitchen-ticket-pizza > header strong { font-size: .96rem; }
  .kitchen-ticket-pizza > header small, .kitchen-ticket-group > small { color: #222; font-size: .76rem; }
  .kitchen-ticket-group { display: grid; gap: 2px; }
  .kitchen-ticket-group p, .kitchen-ticket-summary p, .customer-receipt-totals p, .customer-receipt-payment p { display: flex; justify-content: space-between; gap: 6px; margin: 0; }
  .kitchen-ticket-quantity-list, .kitchen-ticket-delivery ul, .customer-receipt-items { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
  .kitchen-ticket-quantity-list li { display: flex; justify-content: space-between; gap: 6px; }
  .kitchen-ticket-quantity-list li > span, .kitchen-ticket-group p > span, .kitchen-ticket-summary p > span, .customer-receipt-items li > div > strong { min-width: 0; overflow-wrap: anywhere; }
  .kitchen-ticket-quantity-list li > strong, .kitchen-ticket-group p > strong, .kitchen-ticket-summary p > strong { flex: 0 0 auto; white-space: nowrap; text-align: right; }
  .kitchen-ticket-additions, .kitchen-ticket-order-notes { display: grid; gap: 2px; padding: 4px; background: transparent; }
  .kitchen-ticket-order-meta { align-items: center; display: grid; gap: 0; padding: 4px 0; background: #f1f1f1; }
  .kitchen-ticket-order-meta .print-template-part { border: 0; font-size: .68rem; padding: 0; white-space: nowrap; }
  .kitchen-ticket-group > b, .kitchen-ticket-delivery > b { display: block; padding: 2px 4px; color: #fff; background: #111; }
  .kitchen-ticket-base > b { padding: 0; color: #111; background: transparent; }
  .kitchen-ticket-base p { font-size: .82rem; }
  .kitchen-ticket-delivery li { font-size: .92rem; font-weight: 800; overflow-wrap: anywhere; }
  .kitchen-ticket-notes { display: block; padding: 4px; background: transparent; overflow-wrap: anywhere; }
  .kitchen-ticket-notes { border-left: 2px solid #111; font-size: .84rem; font-weight: 700; }
  .kitchen-ticket-notes .print-template-part[data-print-part="title"] { margin-right: .28em; }
  .kitchen-ticket-additions { border-left: 2px solid #111; }
  .kitchen-ticket-summary { border-bottom: 0; }
  .customer-receipt { display: grid; gap: 7px; }
  .customer-receipt-items { gap: 7px; }
  .customer-receipt-items li { display: grid; gap: 2px; padding-bottom: 6px; border-bottom: 1px dashed #555; break-inside: avoid; }
  .customer-receipt-item-row, .customer-receipt-item-subtotal, .customer-receipt-items small { display: flex; justify-content: space-between; gap: 6px; }
  .customer-receipt-item-row { display: grid; grid-template-columns: minmax(0, 1fr) max-content; }
  .customer-receipt-item-row span, .customer-receipt-items small { color: #222; font-size: .72rem; }
  .customer-receipt-item-row > strong, .customer-receipt-item-subtotal > strong { text-align: right; }
  .customer-receipt-item-subtotal { justify-content: flex-end; }
  .customer-receipt-totals, .customer-receipt-payment { display: grid; gap: 4px; }
  .customer-receipt-total { margin-top: 2px !important; padding-top: 6px; border-top: 2px solid #111; font-size: 1rem; }
  .customer-receipt-footer { padding-top: 6px; border-top: 1px dashed #555; font-size: .78rem; text-align: center; }
`;

export function printThermalDocuments(documents: HTMLElement[], title: string) {
  if (documents.length === 0) return false;

  const frame = window.document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:48mm;height:100vh;border:0;opacity:0;pointer-events:none;";
  window.document.body.append(frame);

  const documentForPrint = frame.contentDocument;
  const windowForPrint = frame.contentWindow;
  if (!documentForPrint || !windowForPrint) {
    frame.remove();
    return false;
  }

  let scheduled = false;
  let cleanupTimer: number | undefined;
  const cleanup = () => {
    if (cleanupTimer) window.clearTimeout(cleanupTimer);
    frame.remove();
  };
  const printWhenReady = () => {
    if (scheduled) return;
    scheduled = true;
    window.setTimeout(() => {
      const root = documentForPrint.getElementById("thermal-print-root");
      if (!root) {
        cleanup();
        return;
      }
      const heightMm = Math.max(30, Math.ceil(((root.getBoundingClientRect().height / CSS_PIXELS_PER_MILLIMETER) + 1) * 10) / 10);
      const pageStyle = documentForPrint.createElement("style");
      pageStyle.textContent = `@page { size: 58mm ${heightMm}mm; margin: 0; }`;
      documentForPrint.head.append(pageStyle);
      windowForPrint.addEventListener("afterprint", cleanup, { once: true });
      windowForPrint.focus();
      windowForPrint.requestAnimationFrame(() => windowForPrint.requestAnimationFrame(() => windowForPrint.print()));
      cleanupTimer = window.setTimeout(cleanup, 60_000);
    }, 100);
  };

  frame.addEventListener("load", printWhenReady, { once: true });
  documentForPrint.open();
  documentForPrint.write(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${thermalDocumentStyles}</style></head><body><main id="thermal-print-root">${documents.map((document) => `<div class="thermal-print-document">${document.outerHTML}</div>`).join("")}</main></body></html>`);
  documentForPrint.close();
  window.setTimeout(printWhenReady, 300);
  return true;
}
