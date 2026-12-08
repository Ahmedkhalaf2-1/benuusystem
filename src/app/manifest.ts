import type { MetadataRoute } from "next";
import { brandingAssetUrl, getBranding } from "@/server/services/branding-service";

/**
 * Installable PWA manifest. The app is online-only: there is deliberately no
 * service worker, no offline cache and no background sync.
 */
export const dynamic = "force-dynamic";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const b = await getBranding();
  const icon = brandingAssetUrl(b, "icon");
  return {
    id: "/",
    name: b.systemName,
    short_name: b.companyName,
    description: `نظام إدارة ${b.companyName}`,
    lang: "ar",
    dir: "rtl",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#f6f8fb",
    theme_color: "#171a20",
    // A custom icon (owner branding) is versioned in its URL; installed PWAs pick it up when the OS refreshes the manifest.
    icons: icon ? [{ src: icon, sizes: "512x512", type: "image/png", purpose: "any" }, { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }] : [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
