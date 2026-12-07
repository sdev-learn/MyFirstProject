"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { Canvas as FabricCanvas, FabricObject } from "fabric";

interface ScrapeOutfitRequest {
  Url: string;
}

interface ScrapeOutfitResponse {
  imageUrl: string;
}

interface ScrapeOutfitErrorResponse {
  detail?: string;
}

interface CanvasLayer {
  id: string;
  name: string;
  source: string;
  object: FabricObject;
  visible: boolean;
}

type FabricLibrary = typeof import("fabric");

function isScrapeOutfitError(
  value: unknown,
): value is ScrapeOutfitErrorResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "detail" in value &&
    (typeof value.detail === "string" || value.detail === undefined)
  );
}

function normalizeScrapeOutfitResponse(value: unknown): ScrapeOutfitResponse {
  if (typeof value !== "string" || !value) {
    throw new Error("The server returned an invalid image URL.");
  }
  return { imageUrl: value };
}

function getImageHost(value: string) {
  try {
    return new URL(value).hostname;
  } catch {
    return value;
  }
}

function isMobileBrowser() {
  return (
    window.matchMedia("(max-width: 767px)").matches ||
    window.matchMedia("(pointer: coarse)").matches
  );
}

function pngDataUrlToBlob(dataUrl: string): Blob {
  const base64 = dataUrl.split(",")[1];
  if (!base64) throw new Error("The generated PNG data is invalid.");

  const binary = window.atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([buffer], { type: "image/png" });
}

function fitCanvasToObjects(canvas: FabricCanvas): number {
  const width = canvas.getWidth();
  const height = canvas.getHeight();
  const objects = canvas.getObjects();

  if (objects.length === 0) {
    canvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
    return 1;
  }

  const bounds = objects.reduce(
    (area, object) => {
      const rect = object.getBoundingRect();
      return {
        left: Math.min(area.left, rect.left),
        top: Math.min(area.top, rect.top),
        right: Math.max(area.right, rect.left + rect.width),
        bottom: Math.max(area.bottom, rect.top + rect.height),
      };
    },
    {
      left: Number.POSITIVE_INFINITY,
      top: Number.POSITIVE_INFINITY,
      right: Number.NEGATIVE_INFINITY,
      bottom: Number.NEGATIVE_INFINITY,
    },
  );
  const boundsWidth = Math.max(bounds.right - bounds.left, 1);
  const boundsHeight = Math.max(bounds.bottom - bounds.top, 1);
  const padding = Math.min(48, width * 0.12, height * 0.12);
  const scale = Math.min(
    (width - padding * 2) / boundsWidth,
    (height - padding * 2) / boundsHeight,
    1.5,
  );
  const centerX = bounds.left + boundsWidth / 2;
  const centerY = bounds.top + boundsHeight / 2;

  canvas.setViewportTransform([
    scale,
    0,
    0,
    scale,
    width / 2 - centerX * scale,
    height / 2 - centerY * scale,
  ]);
  canvas.requestRenderAll();
  return scale;
}

export default function Home() {
  const canvasElementRef = useRef<HTMLCanvasElement | null>(null);
  const canvasStageRef = useRef<HTMLDivElement | null>(null);
  const exportDialogRef = useRef<HTMLDialogElement | null>(null);
  const canvasRef = useRef<FabricCanvas | null>(null);
  const fabricRef = useRef<FabricLibrary | null>(null);
  const layersRef = useRef<CanvasLayer[]>([]);
  const requestControllerRef = useRef<AbortController | null>(null);
  const layerCountRef = useRef(0);
  const mountedRef = useRef(false);

  const [url, setUrl] = useState("");
  const [layers, setLayers] = useState<CanvasLayer[]>([]);
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [canvasReady, setCanvasReady] = useState(false);
  const [canvasError, setCanvasError] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [mobileExportDataUrl, setMobileExportDataUrl] = useState<string | null>(
    null,
  );

  const publishLayers = useCallback((nextLayers: CanvasLayer[]) => {
    layersRef.current = nextLayers;
    setLayers(nextLayers);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const element = canvasElementRef.current;
    const stage = canvasStageRef.current;
    let disposed = false;
    let canvas: FabricCanvas | null = null;
    let observer: ResizeObserver | null = null;

    if (!element || !stage) {
      return () => {
        mountedRef.current = false;
      };
    }

    const updateSelection = () => {
      if (!canvas) return;
      const activeObject = canvas.getActiveObject();
      const selectedLayer = layersRef.current.find(
        (layer) => layer.object === activeObject,
      );
      setSelectedLayerId(selectedLayer?.id ?? null);
    };

    void import("fabric")
      .then((fabric) => {
        if (disposed) return;
        fabricRef.current = fabric;

        const bounds = stage.getBoundingClientRect();
        canvas = new fabric.Canvas(element, {
          width: Math.max(bounds.width, 1),
          height: Math.max(bounds.height, 1),
          backgroundColor: "#f1f1ea",
          preserveObjectStacking: true,
          selection: true,
        });
        canvasRef.current = canvas;
        canvas.on("selection:created", updateSelection);
        canvas.on("selection:updated", updateSelection);
        canvas.on("selection:cleared", updateSelection);

        let pinchStartDistance = 0;
        let pinchStartZoom = 1;
        const distanceBetweenTouches = (touches: TouchList) => {
          const first = touches.item(0);
          const second = touches.item(1);
          if (!first || !second) return 0;
          return Math.hypot(
            second.clientX - first.clientX,
            second.clientY - first.clientY,
          );
        };
        const handleTouchStart = (event: TouchEvent) => {
          if (event.touches.length !== 2 || !canvas) return;
          event.preventDefault();
          pinchStartDistance = distanceBetweenTouches(event.touches);
          pinchStartZoom = canvas.getZoom();
        };
        const handleTouchMove = (event: TouchEvent) => {
          if (event.touches.length !== 2 || !canvas || pinchStartDistance <= 0) {
            return;
          }
          event.preventDefault();
          const stageBounds = stage.getBoundingClientRect();
          const first = event.touches.item(0);
          const second = event.touches.item(1);
          if (!first || !second) return;

          const center = new fabric.Point(
            (first.clientX + second.clientX) / 2 - stageBounds.left,
            (first.clientY + second.clientY) / 2 - stageBounds.top,
          );
          const nextZoom = Math.min(
            3,
            Math.max(
              0.25,
              pinchStartZoom *
                (distanceBetweenTouches(event.touches) / pinchStartDistance),
            ),
          );
          canvas.zoomToPoint(center, nextZoom);
          setZoom(nextZoom);
        };
        const handleTouchEnd = (event: TouchEvent) => {
          if (event.touches.length < 2) pinchStartDistance = 0;
        };
        const touchOptions: AddEventListenerOptions = {
          capture: true,
          passive: false,
        };
        stage.addEventListener("touchstart", handleTouchStart, touchOptions);
        stage.addEventListener("touchmove", handleTouchMove, touchOptions);
        stage.addEventListener("touchend", handleTouchEnd, true);
        stage.addEventListener("touchcancel", handleTouchEnd, true);

        observer = new ResizeObserver(() => {
          if (!canvas || disposed) return;
          const nextBounds = stage.getBoundingClientRect();
          if (nextBounds.width <= 0 || nextBounds.height <= 0) return;
          canvas.setDimensions({
            width: nextBounds.width,
            height: nextBounds.height,
          });
          canvas.calcOffset();
          setZoom(fitCanvasToObjects(canvas));
        });
        observer.observe(stage);
        setCanvasReady(true);

        const disposeTouchListeners = () => {
          stage.removeEventListener("touchstart", handleTouchStart, true);
          stage.removeEventListener("touchmove", handleTouchMove, true);
          stage.removeEventListener("touchend", handleTouchEnd, true);
          stage.removeEventListener("touchcancel", handleTouchEnd, true);
        };
        cleanupTouchListeners = disposeTouchListeners;
      })
      .catch(() => {
        if (!disposed) {
          setCanvasError("The canvas could not be initialized. Refresh to try again.");
        }
      });

    let cleanupTouchListeners = () => {};
    return () => {
      disposed = true;
      mountedRef.current = false;
      requestControllerRef.current?.abort();
      requestControllerRef.current = null;
      observer?.disconnect();
      cleanupTouchListeners();
      if (canvas) {
        canvas.off("selection:created", updateSelection);
        canvas.off("selection:updated", updateSelection);
        canvas.off("selection:cleared", updateSelection);
        void canvas.dispose();
      }
      if (canvasRef.current === canvas) canvasRef.current = null;
      fabricRef.current = null;
    };
  }, []);

  useEffect(() => {
    const dialog = exportDialogRef.current;
    if (mobileExportDataUrl && dialog && !dialog.open) {
      dialog.showModal();
    }
  }, [mobileExportDataUrl]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setLoading(true);

    const controller = new AbortController();
    requestControllerRef.current = controller;

    try {
      const apiBaseUrl = process.env.NEXT_PUBLIC_API_URL;
      if (!apiBaseUrl) {
        throw new Error("NEXT_PUBLIC_API_URL is not configured.");
      }

      const request: ScrapeOutfitRequest = { Url: url.trim() };
      const response = await fetch(
        `${apiBaseUrl.replace(/\/$/, "")}/api/scrape-outfit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const responseBody: unknown = await response.json();
        const message = isScrapeOutfitError(responseBody)
          ? responseBody.detail
          : undefined;
        throw new Error(
          message || `The page could not be processed (${response.status}).`,
        );
      }

      const result = normalizeScrapeOutfitResponse(await response.json());
      const canvas = canvasRef.current;
      const fabric = fabricRef.current;
      if (!canvas || !fabric) {
        throw new Error("The canvas is still initializing. Please try again.");
      }

      const image = await fabric.FabricImage.fromURL(result.imageUrl, {
        crossOrigin: "anonymous",
        signal: controller.signal,
      });
      if (controller.signal.aborted || !mountedRef.current) return;

      const availableWidth = canvas.getWidth() * 0.72;
      const availableHeight = canvas.getHeight() * 0.72;
      const imageScale = Math.min(
        availableWidth / Math.max(image.width, 1),
        availableHeight / Math.max(image.height, 1),
        1,
      );
      image.set({
        left: canvas.getWidth() / 2,
        top: canvas.getHeight() / 2,
        originX: "center",
        originY: "center",
        scaleX: imageScale,
        scaleY: imageScale,
        globalCompositeOperation: "multiply",
        lockUniScaling: true,
        cornerColor: "#946d1b",
        cornerStrokeColor: "#0b382d",
        borderColor: "#155744",
        transparentCorners: false,
        cornerStyle: "circle",
      });

      const nextLayerNumber = ++layerCountRef.current;
      const layer: CanvasLayer = {
        id: `outfit-layer-${nextLayerNumber}`,
        name: `Product image ${nextLayerNumber}`,
        source: getImageHost(result.imageUrl),
        object: image,
        visible: true,
      };
      canvas.add(image);
      canvas.setActiveObject(image);
      canvas.requestRenderAll();
      publishLayers([...layersRef.current, layer]);
      setSelectedLayerId(layer.id);
      setError("");
    } catch (reason) {
      if (reason instanceof Error && reason.name === "AbortError") return;
      setError(
        reason instanceof Error
          ? reason.message
          : "Something went wrong. Please try again.",
      );
    } finally {
      if (requestControllerRef.current === controller) {
        requestControllerRef.current = null;
      }
      if (mountedRef.current) setLoading(false);
    }
  }

  function selectLayer(layer: CanvasLayer) {
    const canvas = canvasRef.current;
    if (!canvas || !layer.visible) return;
    canvas.setActiveObject(layer.object);
    canvas.requestRenderAll();
    setSelectedLayerId(layer.id);
  }

  function toggleLayerVisibility(layer: CanvasLayer) {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const visible = !layer.visible;
    layer.object.set({ visible });
    if (!visible && selectedLayerId === layer.id) {
      canvas.discardActiveObject();
      setSelectedLayerId(null);
    }
    canvas.requestRenderAll();
    publishLayers(
      layersRef.current.map((item) =>
        item.id === layer.id ? { ...item, visible } : item,
      ),
    );
  }

  function moveLayer(layer: CanvasLayer, direction: "forward" | "backward") {
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (direction === "forward") {
      canvas.bringObjectForward(layer.object);
    } else {
      canvas.sendObjectBackwards(layer.object);
    }
    const orderedObjects = canvas.getObjects();
    const layerByObject = new Map(
      layersRef.current.map((item) => [item.object, item]),
    );
    publishLayers(
      orderedObjects
        .map((object) => layerByObject.get(object))
        .filter((item): item is CanvasLayer => item !== undefined),
    );
    canvas.requestRenderAll();
  }

  function removeLayer(layer: CanvasLayer) {
    const canvas = canvasRef.current;
    if (!canvas) return;

    canvas.remove(layer.object);
    if (selectedLayerId === layer.id) {
      canvas.discardActiveObject();
      setSelectedLayerId(null);
    }
    canvas.requestRenderAll();
    publishLayers(layersRef.current.filter((item) => item.id !== layer.id));
    setZoom(fitCanvasToObjects(canvas));
  }

  function clearLayers() {
    const canvas = canvasRef.current;
    if (!canvas) return;

    canvas.getObjects().forEach((object) => canvas.remove(object));
    canvas.discardActiveObject();
    canvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
    canvas.requestRenderAll();
    publishLayers([]);
    setSelectedLayerId(null);
    setZoom(1);
  }

  function changeZoom(direction: -1 | 1) {
    const canvas = canvasRef.current;
    const fabric = fabricRef.current;
    if (!canvas || !fabric) return;

    const nextZoom = Math.min(3, Math.max(0.25, canvas.getZoom() * (direction > 0 ? 1.2 : 1 / 1.2)));
    canvas.zoomToPoint(
      new fabric.Point(canvas.getWidth() / 2, canvas.getHeight() / 2),
      nextZoom,
    );
    setZoom(nextZoom);
  }

  function fitToCanvas() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setZoom(fitCanvasToObjects(canvas));
  }

  function saveToDevice() {
    const canvas = canvasRef.current;
    if (!canvas || !layers.some((layer) => layer.visible)) return;

    setError("");
    try {
      const width = canvas.getWidth();
      const height = canvas.getHeight();
      const maximumPixels = 64_000_000;
      // Keep exports crisp while limiting memory use on high-resolution displays.
      const multiplier = Math.min(
        3,
        8192 / Math.max(width, height),
        Math.sqrt(maximumPixels / (width * height)),
      );
      // Fabric exports the canvas artwork, not selection controls or surrounding UI.
      const pngDataUrl = canvas.toDataURL({
        format: "png",
        quality: 1,
        multiplier,
      });

      if (isMobileBrowser()) {
        setMobileExportDataUrl(pngDataUrl);
        return;
      }

      const objectUrl = URL.createObjectURL(pngDataUrlToBlob(pngDataUrl));
      const downloadLink = document.createElement("a");
      downloadLink.href = objectUrl;
      downloadLink.download = "my-outfit.png";
      downloadLink.style.display = "none";
      document.body.appendChild(downloadLink);
      downloadLink.click();
      downloadLink.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } catch {
      setError(
        "Could not create the PNG. Make sure product images allow cross-origin access, then try again.",
      );
    }
  }

  function closeExportDialog() {
    const dialog = exportDialogRef.current;
    if (dialog?.open) dialog.close();
    setMobileExportDataUrl(null);
  }

  const selectedLayer = layers.find((layer) => layer.id === selectedLayerId);
  const reversedLayers = [...layers].reverse();

  return (
    <main className="editor-shell">
      <section aria-label="Interactive outfit canvas" className="canvas-panel">
        <div className="canvas-stage" ref={canvasStageRef}>
          <canvas
            aria-label="Interactive canvas. Drag, scale, and rotate product images."
            ref={canvasElementRef}
          />
          {layers.length === 0 && (
            <div aria-live="polite" className="canvas-empty-state">
              <span className="brand-mark canvas-empty-mark">F</span>
              <p className="mt-4 text-base font-semibold text-emerald-950">
                {loading ? "Finding your image" : "Your canvas is ready"}
              </p>
              <p className="mt-1 max-w-xs text-sm leading-6 text-stone-600">
                {loading
                  ? "We’re looking for a product image to bring into your workspace."
                  : "Add a product page link to place its image here."}
              </p>
            </div>
          )}
        </div>

        <div className="canvas-topbar">
          <a
            aria-label="Forme Image Studio"
            className="flex items-center gap-3"
            href="#workspace"
          >
            <span className="brand-mark flex h-10 w-10 items-center justify-center rounded-xl text-lg text-white">
              F
            </span>
            <span className="flex flex-col">
              <span className="text-sm font-bold tracking-[0.12em] text-emerald-950">
                FORME
              </span>
              <span className="mt-0.5 text-[13px] font-medium tracking-wide text-stone-600">
                IMAGE STUDIO
              </span>
            </span>
          </a>
          <span
            className={`canvas-status ${canvasReady ? "is-ready" : ""}`}
            role="status"
          >
            <span aria-hidden="true" className="canvas-status-dot" />
            {canvasReady ? "Canvas ready" : "Setting up canvas"}
          </span>
        </div>

        <div aria-hidden="true" className="canvas-gesture-hint">
          Drag to move · use corners to scale or rotate · pinch to zoom
        </div>
        {canvasError && (
          <p className="canvas-error" role="alert">
            {canvasError}
          </p>
        )}
      </section>

      <aside aria-label="Outfit canvas controls" className="editor-controls" id="workspace">
        <div className="control-heading">
          <p className="text-sm font-bold tracking-[0.12em] text-emerald-800">
            IMAGE DISCOVERY
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-emerald-950">
            Every look has a starting point.
          </h1>
          <p className="mt-1 text-sm leading-6 text-stone-600">
            Find a product image, then arrange your look.
          </p>
        </div>

        <form
          aria-busy={loading}
          className="control-form"
          onSubmit={handleSubmit}
        >
          <label
            className="block text-sm font-semibold text-stone-800"
            htmlFor="outfit-url"
          >
            Product page URL
          </label>
          <input
            autoComplete="url"
            className="url-input min-h-12 w-full rounded-xl border border-stone-300 bg-[#fdfdfb] px-3 py-2.5 text-sm text-stone-900 outline-none transition placeholder:text-stone-500"
            id="outfit-url"
            onChange={(event) => {
              setUrl(event.target.value);
              setError("");
            }}
            placeholder="https://example.com/outfit"
            required
            type="url"
            value={url}
          />
          <button
            className="search-button inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold text-white transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-900 disabled:cursor-not-allowed disabled:opacity-65"
            disabled={loading || !canvasReady}
            type="submit"
          >
            {loading && (
              <span
                aria-hidden="true"
                className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white motion-reduce:animate-none"
              />
            )}
            {loading ? "Finding image…" : "Add image to canvas"}
          </button>
        </form>

        {(error || canvasError) && (
          <div
            aria-live="polite"
            className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-sm leading-5 text-red-900"
            role="alert"
          >
            {error || canvasError}
          </div>
        )}

        <div className="export-action">
          <button
            aria-describedby="save-help"
            className="save-device-button"
            disabled={!canvasReady || !layers.some((layer) => layer.visible)}
            onClick={saveToDevice}
            type="button"
          >
            <svg
              aria-hidden="true"
              fill="none"
              height="19"
              viewBox="0 0 24 24"
              width="19"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M12 3v11m0 0 4-4m-4 4-4-4M5 16v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.8"
              />
            </svg>
            Save to Device
          </button>
          <p className="export-help" id="save-help">
            Export your visible canvas as a high-quality PNG.
          </p>
        </div>

        <section aria-labelledby="layers-title" className="zoom-section">
          <div className="section-title-row">
            <h2
              className="text-sm font-semibold text-emerald-950"
              id="layers-title"
            >
              Canvas view
            </h2>
            <span className="zoom-value">{Math.round(zoom * 100)}%</span>
          </div>
          <div className="zoom-controls">
            <button
              aria-label="Zoom out"
              className="editor-icon-button"
              disabled={!canvasReady || zoom <= 0.25}
              onClick={() => changeZoom(-1)}
              type="button"
            >
              −
            </button>
            <button
              className="fit-button"
              disabled={!canvasReady}
              onClick={fitToCanvas}
              type="button"
            >
              Fit
            </button>
            <button
              aria-label="Zoom in"
              className="editor-icon-button"
              disabled={!canvasReady || zoom >= 3}
              onClick={() => changeZoom(1)}
              type="button"
            >
              +
            </button>
          </div>
        </section>

        <section aria-labelledby="layer-list-title" className="layers-section">
          <div className="section-title-row">
            <h2
              className="text-sm font-semibold text-emerald-950"
              id="layer-list-title"
            >
              Layers
            </h2>
            <span className="layer-count">{layers.length}</span>
          </div>

          {layers.length === 0 ? (
            <p className="empty-layers">
              Your product images will appear here.
            </p>
          ) : (
            <>
              <ul className="layer-list">
                {reversedLayers.map((layer) => (
                  <li
                    className={`layer-row ${selectedLayerId === layer.id ? "is-selected" : ""}`}
                    key={layer.id}
                  >
                    <button
                      aria-pressed={selectedLayerId === layer.id}
                      className="layer-select"
                      onClick={() => selectLayer(layer)}
                      type="button"
                    >
                      <span aria-hidden="true" className="layer-thumbnail">
                        ◈
                      </span>
                      <span className="layer-copy">
                        <span className="layer-name">{layer.name}</span>
                        <span className="layer-source">{layer.source}</span>
                      </span>
                    </button>
                    <button
                      aria-label={`${layer.visible ? "Hide" : "Show"} ${layer.name}`}
                      className="layer-visibility"
                      onClick={() => toggleLayerVisibility(layer)}
                      type="button"
                    >
                      {layer.visible ? "Hide" : "Show"}
                    </button>
                  </li>
                ))}
              </ul>

              {selectedLayer && (
                <div className="layer-actions" aria-label="Selected layer actions">
                  <button
                    className="layer-action-button"
                    disabled={
                      layers.findIndex((layer) => layer.id === selectedLayer.id) ===
                      layers.length - 1
                    }
                    onClick={() => moveLayer(selectedLayer, "forward")}
                    type="button"
                  >
                    Bring forward
                  </button>
                  <button
                    className="layer-action-button"
                    disabled={
                      layers.findIndex((layer) => layer.id === selectedLayer.id) ===
                      0
                    }
                    onClick={() => moveLayer(selectedLayer, "backward")}
                    type="button"
                  >
                    Send back
                  </button>
                  <button
                    className="layer-action-button layer-remove-button"
                    onClick={() => removeLayer(selectedLayer)}
                    type="button"
                  >
                    Remove
                  </button>
                </div>
              )}
              <button
                className="clear-layers-button"
                onClick={clearLayers}
                type="button"
              >
                Clear all layers
              </button>
            </>
          )}
        </section>

        <p className="sidebar-note">
          Drag to reposition. Use a corner handle to scale or rotate. Pinch to
          zoom on touch screens.
        </p>
      </aside>

      <dialog
        aria-labelledby="export-dialog-title"
        aria-describedby="export-dialog-instructions"
        className="export-dialog"
        onClick={(event) => {
          if (event.target === event.currentTarget) closeExportDialog();
        }}
        onClose={() => setMobileExportDataUrl(null)}
        ref={exportDialogRef}
      >
        {mobileExportDataUrl && (
          <div className="export-dialog-content">
            <div className="export-dialog-heading">
              <div>
                <p className="text-sm font-bold tracking-[0.12em] text-emerald-800">
                  YOUR OUTFIT
                </p>
                <h2
                  className="mt-1 text-xl font-semibold text-emerald-950"
                  id="export-dialog-title"
                >
                  Your image is ready
                </h2>
              </div>
              <button
                aria-label="Close image preview"
                className="export-dialog-close"
                onClick={closeExportDialog}
                type="button"
              >
                ×
              </button>
            </div>
            <div className="export-image-frame">
              <img
                alt="Saved outfit image. Long-press to save it to your Photos."
                className="export-image"
                src={mobileExportDataUrl}
              />
            </div>
            <p className="export-instructions" id="export-dialog-instructions">
              Long-press the image to save it directly to your Photos!
            </p>
            <button
              className="export-done-button"
              onClick={closeExportDialog}
              type="button"
            >
              Done
            </button>
          </div>
        )}
      </dialog>
    </main>
  );
}
