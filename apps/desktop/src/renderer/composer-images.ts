import { MAX_PROMPT_IMAGE_CHARS, PROMPT_IMAGE_TYPES, type DesktopPromptImage } from "../shared/prompt-images.js";

const maxBytes = MAX_PROMPT_IMAGE_CHARS * 3 / 4;

export function clipboardImages(files: ArrayLike<File>, items: ArrayLike<DataTransferItem>): File[] {
  const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
  if (images.length) return images;
  return Array.from(items)
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

export async function readComposerImage(file: File): Promise<DesktopPromptImage> {
  if (!PROMPT_IMAGE_TYPES.includes(file.type)) throw new Error("请选择 PNG、JPEG、WebP 或 GIF 图片。");
  if (!file.size) throw new Error("图片文件为空。");
  let blob: Blob = file;
  let filename = file.name || "截图";
  if (file.size > maxBytes) {
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      if (!context) throw new Error("无法处理这张图片。");
      let scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
      do {
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
          (image) => image ? resolve(image) : reject(new Error("无法压缩图片。")), "image/webp", 0.9));
        scale *= 0.75;
      } while (blob.size > maxBytes);
      filename = filename.replace(/\.[^.]+$/u, "") + ".webp";
    } finally {
      bitmap.close();
    }
  }
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]!);
    reader.onerror = () => reject(new Error("读取图片失败，请重新选择。"));
    reader.readAsDataURL(blob);
  });
  return { data, mimeType: blob.type, filename };
}
