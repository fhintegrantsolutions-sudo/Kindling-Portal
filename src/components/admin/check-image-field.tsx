"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getCheckImage,
  removeCheckImage,
  uploadCheckImage,
  type CheckImageInfo,
  type CheckImageTarget,
} from "@/lib/admin/check-image-actions";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

// A check is ~6" x 2.75" → aspect ratio ~2.18. Captures are cropped to a
// centered frame of this shape so the saved image is just the check.
const CHECK_ASPECT = 2.18;
const FRAME_WIDTH = 0.88; // fraction of the video width the guide spans

// Uploads must stay under Vercel's ~4.5 MB request limit (the server caps at
// 4 MB). Large JPEG/PNG/WebP photos are re-encoded smaller in the browser.
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const SHRINK_ABOVE_BYTES = 3 * 1024 * 1024;
const MAX_EDGE_PX = 2400;

async function shrinkIfLarge(file: File): Promise<File> {
  if (file.size <= SHRINK_ABOVE_BYTES) return file;
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((r) =>
      canvas.toBlob(r, "image/jpeg", 0.85),
    );
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", {
      type: "image/jpeg",
    });
  } catch {
    return file;
  }
}

// Check image for a received paper check: take a live photo (laptop/phone
// camera) with a guided crop, or upload a file. Saves immediately — it doesn't
// depend on the surrounding form's save — and shows what's on file.
export function CheckImageField({
  target,
  recordId,
  disabled,
}: {
  target: CheckImageTarget;
  recordId: string;
  disabled?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [onFile, setOnFile] = useState<CheckImageInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [captured, setCaptured] = useState<{ url: string; file: File } | null>(
    null,
  );

  const refresh = useCallback(async () => {
    const info = await getCheckImage(target, recordId, 600);
    setOnFile(info);
    if (info.error) setError(info.error);
    setLoading(false);
  }, [target, recordId]);

  // Load what's on file. setState happens in the promise callback (not
  // synchronously in the effect), and is skipped if the record changed.
  useEffect(() => {
    let cancelled = false;
    getCheckImage(target, recordId, 600).then((info) => {
      if (cancelled) return;
      setOnFile(info);
      if (info.error) setError(info.error);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [target, recordId]);

  // Run the live camera while it's open and we're not reviewing a shot.
  useEffect(() => {
    if (!cameraOpen || captured) return;
    let cancelled = false;
    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      } catch {
        setCameraError(
          "Could not access the camera. Allow camera permission, or use Upload.",
        );
      }
    })();
    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [cameraOpen, captured]);

  async function save(original: File) {
    setBusy(true);
    setError(null);
    const file = await shrinkIfLarge(original);
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(
        "File is larger than 4 MB. Use Take photo, or upload a smaller image or PDF.",
      );
      setBusy(false);
      return;
    }
    const fd = new FormData();
    fd.append("file", file);
    const res = await uploadCheckImage(target, recordId, fd);
    if (res.error) setError(res.error);
    else await refresh();
    setBusy(false);
  }

  async function remove() {
    if (!window.confirm("Remove the check image on file?")) return;
    setBusy(true);
    setError(null);
    const res = await removeCheckImage(target, recordId);
    if (res.error) setError(res.error);
    else await refresh();
    setBusy(false);
  }

  async function view() {
    // Fresh short-lived link at click time.
    const info = await getCheckImage(target, recordId, 60);
    if (info.url) window.open(info.url, "_blank", "noopener");
    else setError(info.error ?? "No check image on file.");
  }

  function onUploadChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = ""; // allow picking the same file again
    if (f) void save(f);
  }

  // Capture, cropping to the centered check-shaped guide.
  function capture() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    let cropW = vw * FRAME_WIDTH;
    let cropH = cropW / CHECK_ASPECT;
    if (cropH > vh * 0.95) {
      cropH = vh * 0.95;
      cropW = cropH * CHECK_ASPECT;
    }
    const sx = (vw - cropW) / 2;
    const sy = (vh - cropH) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = cropW;
    canvas.height = cropH;
    canvas
      .getContext("2d")
      ?.drawImage(video, sx, sy, cropW, cropH, 0, 0, cropW, cropH);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const file = new File([blob], `check-${Date.now()}.jpg`, {
          type: "image/jpeg",
        });
        setCaptured({ url: URL.createObjectURL(file), file });
      },
      "image/jpeg",
      0.92,
    );
  }

  function retake() {
    if (captured) URL.revokeObjectURL(captured.url);
    setCameraError(null);
    setCaptured(null); // restarts the camera via the effect
  }

  function closeCamera() {
    if (captured) URL.revokeObjectURL(captured.url);
    setCaptured(null);
    setCameraOpen(false);
  }

  function acceptPhoto() {
    if (!captured) return;
    const file = captured.file;
    closeCamera();
    void save(file);
  }

  // Enter captures (or, when reviewing, uses the photo); Escape cancels.
  useEffect(() => {
    if (!cameraOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (captured) acceptPhoto();
        else capture();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCamera();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraOpen, captured]);

  const off = disabled || busy;

  return (
    <div className="flex flex-col gap-2">
      <Label>Check image</Label>
      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf"
        onChange={onUploadChange}
        className="hidden"
        disabled={off}
      />

      {cameraOpen ? (
        <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
          {cameraError ? (
            <p className="text-sm text-destructive">{cameraError}</p>
          ) : captured ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={captured.url}
              alt="Captured check"
              className="w-full rounded border"
            />
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Line the check up inside the frame — it&apos;ll crop to it.
                Press <kbd className="rounded border px-1">Enter</kbd> to
                capture.
              </p>
              <div className="relative overflow-hidden rounded bg-black">
                <video ref={videoRef} playsInline muted className="w-full" />
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <div
                    className="rounded border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]"
                    style={{
                      width: `${FRAME_WIDTH * 100}%`,
                      aspectRatio: CHECK_ASPECT,
                    }}
                  />
                </div>
              </div>
            </>
          )}
          <div className="flex justify-end gap-2">
            {captured ? (
              <>
                <Button type="button" variant="outline" onClick={retake}>
                  Retake
                </Button>
                <Button type="button" onClick={acceptPhoto}>
                  Use photo (Enter)
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={closeCamera}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={capture}
                  disabled={!!cameraError}
                >
                  Capture (Enter)
                </Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={off}
            onClick={() => {
              setCameraError(null);
              setCameraOpen(true);
            }}
          >
            {onFile?.url ? "Retake photo" : "Take photo"}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={off}
            onClick={() => fileRef.current?.click()}
          >
            Upload
          </Button>
          {busy ? (
            <span className="text-xs text-muted-foreground">Saving…</span>
          ) : null}
        </div>
      )}

      {loading ? null : onFile?.url ? (
        <div className="flex flex-col gap-1">
          {onFile.isPdf ? null : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={onFile.url}
              alt="Check on file"
              className="max-h-40 w-fit rounded border object-contain"
            />
          )}
          <span className="text-xs text-muted-foreground">
            {onFile.isPdf ? "A check PDF is on file — " : "On file — "}
            <button
              type="button"
              onClick={view}
              className="text-primary hover:underline"
            >
              View
            </button>
            {" · "}
            <button
              type="button"
              onClick={remove}
              disabled={off}
              className="text-destructive hover:underline disabled:opacity-50"
            >
              Remove
            </button>
          </span>
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">
          No check image on file.
        </span>
      )}

      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
