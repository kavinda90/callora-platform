import type { Metadata } from "next";
import "./globals.css";
import { Toaster } from "react-hot-toast";
import { ThemeProvider } from "@/components/theme-provider";
import CookieConsent from "@/components/cookie-consent";

export const metadata: Metadata = {
  title: "Callora — AI sales rep that doesn't sleep",
  description:
    "AI-powered outbound calling, cold email, and CRM. Callora finds your ideal prospects, qualifies them, and books meetings — while you focus on closing.",
  icons: {
    icon: [
      { url: "/favicon.ico" },
      { url: "/callora-icon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/callora-icon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/android-chrome-192x192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  manifest: "/site.webmanifest",
  themeColor: "#E70D41",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem('theme');if(t==='dark'){document.documentElement.classList.add('dark')}else{document.documentElement.classList.remove('dark')}}catch(e){}})()`,
          }}
        />
      </head>
      <body className="antialiased">
        <ThemeProvider>
          <Toaster position="top-right" />
          {children}
          <CookieConsent />
        </ThemeProvider>
      </body>
    </html>
  );
}
