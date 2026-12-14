"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, CameraOff, X } from "lucide-react";

type ScannerBarcode = { rawValue: string; format: string };
type NativeBarcodeDetector = { detect: (source: HTMLVideoElement) => Promise<ScannerBarcode[]> };
type NativeBarcodeDetectorConstructor = {
  new(options?: { formats?: string[] }): NativeBarcodeDetector;
  getSupportedFormats?: () => Promise<string[]>;
};

const acceptedFormats = ["qr_code", "ean_8", "ean_13", "upc_a", "upc_e", "code_128", "code_39", "itf", "data_matrix", "pdf417"];

function supportedSymbology(format: string) {
  return acceptedFormats.includes(format) ? format : "unknown";
}

export function PurchaseCommercialCodeScanner({ onClose, onDetected }: { onClose: () => void; onDetected: (code: string, symbology: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [cameraState, setCameraState] = useState<"idle" | "starting" | "active" | "error">("idle");
  const [error, setError] = useState("");
  const [manualCode, setManualCode] = useState("");

  useEffect(() => {
    if (cameraState !== "active") return;
    const detectorConstructor = (window as Window & { BarcodeDetector?: NativeBarcodeDetectorConstructor }).BarcodeDetector;
    let stream: MediaStream | null = null;
    let activeVideo: HTMLVideoElement | null = null;
    let timer = 0;
    let cancelled = false;
    let detecting = false;

    async function openCamera() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Este navegador no permite acceder a la cámara.");
        if (!detectorConstructor) throw new Error("El escaneo de códigos no está disponible en este navegador. Puedes ingresar el código manualmente.");
        const formats = detectorConstructor.getSupportedFormats
          ? (await detectorConstructor.getSupportedFormats()).filter((format) => acceptedFormats.includes(format))
          : acceptedFormats;
        if (formats.length === 0) throw new Error("El navegador no reconoce formatos compatibles. Puedes ingresar el código manualmente.");
        const detector = new detectorConstructor({ formats });
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        activeVideo = videoRef.current;
        if (!activeVideo) throw new Error("No se pudo iniciar la vista de cámara.");
        const video = activeVideo;
        video.srcObject = stream;
        await video.play();
        const detect = async () => {
          if (cancelled) return;
          if (!detecting && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            detecting = true;
            try {
              const hits = await detector.detect(video);
              const hit = hits.find((candidate) => candidate.rawValue.trim());
              if (hit && !cancelled) {
                cancelled = true;
                onDetected(hit.rawValue.trim(), supportedSymbology(hit.format));
                return;
              }
            } catch {
              // The next camera frame may still be decodable.
            } finally {
              detecting = false;
            }
          }
          timer = window.setTimeout(detect, 180);
        };
        void detect();
      } catch (cameraError) {
        if (!cancelled) {
          setError(cameraError instanceof Error ? cameraError.message : "No se pudo iniciar la cámara.");
          setCameraState("error");
        }
      }
    }

    void openCamera();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (activeVideo) activeVideo.srcObject = null;
    };
  }, [cameraState, onDetected]);

  function startCamera() {
    setError("");
    setCameraState("starting");
    window.setTimeout(() => setCameraState("active"), 0);
  }

  function submitManualCode() {
    const code = manualCode.trim();
    if (code) onDetected(code, "unknown");
  }

  return <div className="modal-backdrop nested-modal-backdrop" role="presentation">
    <section aria-label="Escanear código comercial" aria-modal="true" className="modal-panel purchase-code-scanner-modal" role="dialog">
      <header className="modal-header"><div><strong>Escanear producto</strong><span>Lee el código del empaque con la cámara.</span></div><button aria-label="Cerrar escáner" className="icon-button" onClick={onClose} type="button"><X size={17} /></button></header>
      <div className="purchase-code-scanner-body">
        <video aria-label="Vista de cámara para escanear" autoPlay muted playsInline ref={videoRef} />
        {cameraState === "idle" || cameraState === "error" ? <button className="ghost-button icon-text-button" onClick={startCamera} type="button"><Camera size={17} /> Activar cámara</button> : null}
        {cameraState === "starting" ? <p role="status">Conectando cámara…</p> : null}
        {error ? <p className="form-status error" role="alert"><CameraOff size={15} /> {error}</p> : null}
        <div className="purchase-code-manual-entry"><label className="field"><span>Ingresar código manualmente</span><input autoComplete="off" maxLength={500} onChange={(event) => setManualCode(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); submitManualCode(); } }} placeholder="Código QR o de barras" value={manualCode} /></label><button className="primary-button" disabled={!manualCode.trim()} onClick={submitManualCode} type="button">Buscar código</button></div>
      </div>
    </section>
  </div>;
}
