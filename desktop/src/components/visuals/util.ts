import { native } from "@/lib/native";
import { rpcSafe } from "@/lib/store";

/** Open http(s) links in the system browser (never inside the webview); a saved research report opens through core. */
export function openExternal(url: string) {
  if (/^https?:\/\//i.test(url)) void native.openUrl(url);
  else if (url.startsWith("jarvis-report:")) void rpcSafe("research.open", { path: decodeURIComponent(url.slice("jarvis-report:".length)) }, "Couldn't open the report");
}

/** Images: https, or data: images embedded by core. */
export function safeImageSrc(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (/^https:\/\//i.test(url) || /^data:image\/(png|jpeg|webp|gif|avif);base64,/i.test(url)) return url;
  return undefined;
}
