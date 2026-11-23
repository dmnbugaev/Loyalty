/**
 * «Отсканировать карту» (Teyca РМК parity): camera QR scan through the
 * BarcodeDetector API (Chromium/Edge). Returns the decoded text, or null
 * when the browser has no camera support / detector — the caller falls back
 * to typing the phone number.
 */

interface DetectedBarcode {
  rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

export function scanSupported(): boolean {
  return typeof window !== "undefined" && "BarcodeDetector" in window;
}

/** Shows a camera overlay until a QR is read; resolves null on cancel/failure. */
export function scanQr(): Promise<string | null> {
  if (!scanSupported()) return Promise.resolve(null);
  const Detector = (window as unknown as { BarcodeDetector: BarcodeDetectorCtor }).BarcodeDetector;

  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "rmk-scan";
    overlay.innerHTML = `
      <div class="rmk-scan-box">
        <header>Наведите камеру на QR-код карты покупателя</header>
        <video autoplay playsinline muted></video>
        <button type="button" class="ghost">Отмена</button>
      </div>`;
    document.body.appendChild(overlay);

    let stream: MediaStream | null = null;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: string | null): void => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      overlay.remove();
      resolve(value);
    };

    overlay.querySelector("button")?.addEventListener("click", () => finish(null));

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
        });
        const video = overlay.querySelector("video");
        if (!video) return finish(null);
        video.srcObject = stream;
        await video.play();
        const detector = new Detector({ formats: ["qr_code"] });
        const tick = async (): Promise<void> => {
          if (stopped) return;
          try {
            const codes = await detector.detect(video);
            if (codes.length > 0 && codes[0].rawValue) {
              finish(codes[0].rawValue.trim());
              return;
            }
          } catch {
            /* transient decode errors are expected — keep scanning */
          }
          timer = setTimeout(tick, 250);
        };
        void tick();
      } catch {
        finish(null);
      }
    })();
  });
}
