import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";
import "./online.css";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#120b08",
};

export async function generateMetadata(): Promise<Metadata> {
  const requestHeaders = await headers();
  const host =
    requestHeaders.get("x-forwarded-host") ??
    requestHeaders.get("host") ??
    "localhost:3000";
  const protocol =
    requestHeaders.get("x-forwarded-proto") ??
    (host.startsWith("localhost") ? "http" : "https");
  const metadataBase = new URL(`${protocol}://${host}`);

  return {
    metadataBase,
    title: "弈境·黑白｜高级智能黑白棋",
    description:
      "东方雅奢风格的高级智能黑白棋。挑战三档 AI、本地双人，或登录后与好友实时对弈。",
    applicationName: "弈境·黑白",
    icons: {
      icon: "/favicon.png",
      shortcut: "/favicon.png",
    },
    openGraph: {
      type: "website",
      locale: "zh_CN",
      title: "弈境·黑白",
      description: "支持智能 AI、好友约局与排位匹配的高级黑白棋",
      images: [{ url: "/og.png", width: 1536, height: 1024 }],
    },
    twitter: {
      card: "summary_large_image",
      title: "弈境·黑白",
      description: "支持智能 AI、好友约局与排位匹配的高级黑白棋",
      images: ["/og.png"],
    },
  };
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <head>
        {/* Vinext currently omits viewportFit from the generated viewport tag. */}
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
