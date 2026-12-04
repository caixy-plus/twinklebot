import { cropImageFileToDataUrl, extractThemeColorFromImageDataUrl } from "../avatars.js";
import { apiJson } from "./api-client.js";

const AVATAR_SIZE = 128;

type AvatarImagePatch = {
  imageDataUrl: string;
  customColor?: string;
};

async function prepareAvatarImage(imageDataUrl: string): Promise<AvatarImagePatch> {
  const customColor = await extractThemeColorFromImageDataUrl(imageDataUrl);
  return customColor ? { imageDataUrl, customColor } : { imageDataUrl };
}

export async function prepareAvatarUpload(file: File, locale: "zh-CN" | "en") {
  const dataUrl = await cropImageFileToDataUrl(file, AVATAR_SIZE, locale);
  return prepareAvatarImage(String(dataUrl));
}

export async function generateBotAvatar({
  prompt, title, sessionId,
}: {
  prompt: string;
  title: string;
  sessionId: string | null;
}) {
  const data = await apiJson("/api/images/generate", {
    method: "POST",
    noLanTimeout: true,
    body: JSON.stringify({
      prompt: `Cute minimalist flat vector avatar icon, centered mascot character, clean solid pastel background, no text: ${prompt}`,
      title,
      aspectRatio: "1:1",
      quality: "standard",
      sessionId: sessionId || undefined,
    }),
  });
  if (!data?.dataUrl) throw new Error(data?.error || "generate failed");
  const dataUrl = String(data.dataUrl);
  const isSvg = data.mimeType === "image/svg+xml" || dataUrl.startsWith("data:image/svg+xml");
  const imageDataUrl = isSvg ? dataUrl : await new Promise<string>((resolve) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = AVATAR_SIZE;
      canvas.height = AVATAR_SIZE;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
      resolve(canvas.toDataURL("image/png"));
    };
    image.onerror = () => resolve(dataUrl);
    image.src = dataUrl;
  });

  return {
    avatarPatch: await prepareAvatarImage(imageDataUrl),
    degraded: Boolean(data.degraded),
    degradedReason: data.degradedReason,
  };
}
