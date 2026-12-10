export type PhotoUploadQuality = "fast" | "full";

const COMPRESSIBLE_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
]);

export function isCompressibleImage(file: File): boolean {
  const mime = (file.type || "").split(";")[0]!.trim().toLowerCase();
  return COMPRESSIBLE_IMAGE_TYPES.has(mime);
}

export function isPreviewableImage(file: File): boolean {
  const mime = (file.type || "").split(";")[0]!.trim().toLowerCase();
  return mime.startsWith("image/");
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Не удалось декодировать изображение"));
    };
    img.src = url;
  });
}

export async function getImageDimensions(
  file: File,
): Promise<{ width: number; height: number } | null> {
  if (!isPreviewableImage(file)) return null;
  try {
    const img = await loadImageElement(file);
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      return { width: img.naturalWidth, height: img.naturalHeight };
    }
    return null;
  } catch {
    return null;
  }
}

function replaceExtensionWithJpg(fileName: string): string {
  const dotIdx = fileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  return `${stem || "photo"}.jpg`;
}

export async function prepareFileForUpload(
  file: File,
  quality: PhotoUploadQuality,
  options?: { maxDimension?: number; jpegQuality?: number },
): Promise<File> {
  if (quality === "full" || !isCompressibleImage(file)) {
    return file;
  }

  const maxDimension = options?.maxDimension ?? 1600;
  const jpegQuality = options?.jpegQuality ?? 0.82;

  try {
    const img = await loadImageElement(file);
    const srcW = img.naturalWidth;
    const srcH = img.naturalHeight;
    if (srcW <= 0 || srcH <= 0) {
      return file;
    }

    const scale = Math.min(1, maxDimension / Math.max(srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return file;
    }

    // White background so transparent PNGs don't turn black when encoded to JPEG
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), "image/jpeg", jpegQuality);
    });

    if (!blob) {
      return file;
    }

    // If image wasn't downscaled and compressed blob isn't smaller, keep original
    const wasDownscaled = targetW < srcW || targetH < srcH;
    if (!wasDownscaled && blob.size >= file.size) {
      return file;
    }

    return new File([blob], replaceExtensionWithJpg(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  } catch {
    return file;
  }
}
