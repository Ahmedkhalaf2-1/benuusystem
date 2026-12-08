import type { Metadata, Viewport } from "next";
import { brandingAssetUrl, getBranding } from "@/server/services/branding-service";
import { IBM_Plex_Sans_Arabic, Readex_Pro } from "next/font/google";
import "./globals.css";
import { themeInitScript } from "@/lib/theme";

/** Headlines and every quantity: Readex Pro (OFL, Arabic + Latin, variable). */
const displayFont = Readex_Pro({
  variable: "--font-display",
  subsets: ["arabic", "latin"],
  weight: "variable",
  display: "swap",
});

/** UI and body text: IBM Plex Sans Arabic (OFL). */
const arabicFont = IBM_Plex_Sans_Arabic({
  variable: "--font-arabic",
  subsets: ["arabic", "latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
});

/** Browser title, app name and favicon follow the owner's saved branding (no rebuild needed). */
export async function generateMetadata(): Promise<Metadata> {
  const b = await getBranding();
  const favicon = brandingAssetUrl(b, "favicon");
  const icon = brandingAssetUrl(b, "icon");
  return {
    ...metadata,
    title: { default: b.companyName, template: `%s | ${b.companyName}` },
    description: `نظام إدارة ${b.companyName}`,
    applicationName: b.systemName,
    appleWebApp: { capable: true, title: b.companyName, statusBarStyle: "default" },
    ...(favicon || icon ? { icons: { icon: favicon ?? icon!, apple: icon ?? favicon! } } : {}),
  };
}

const metadata: Metadata = {
  title: {
    default: "Benuuprint",
    template: "%s | Benuuprint",
  },
  description: "نظام إدارة Benuuprint للطباعة وتصنيع الملابس",
  applicationName: "Benuuprint ERP",
  appleWebApp: {
    capable: true,
    title: "Benuuprint",
    statusBarStyle: "default",
  },
  formatDetection: { telephone: false },
  // Internal tool: keep it out of search engines.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  colorScheme: "light dark",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ar" dir="rtl" className={`${arabicFont.variable} ${displayFont.variable} h-full`} suppressHydrationWarning>
      <head>
        {/* Applies the saved light/dark theme before first paint — no flash of the wrong theme. */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-full">{children}</body>
    </html>
  );
}
