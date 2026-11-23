// Keep each encoded image inside the runtime context window's image-part budget.
export const MAX_PROMPT_IMAGE_CHARS = 1_000_000;
export const MAX_PROMPT_IMAGES = 8;
export const PROMPT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export interface DesktopPromptImage {
  mimeType: string;
  data: string;
  filename: string;
}
