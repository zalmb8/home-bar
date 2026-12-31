import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { GateTransitionProvider } from "@/components/access/GateTransitionProvider";
import { ToastProvider } from "@/components/ui/Toast";
import "./globals.css";

export const metadata: Metadata = {
  title: "Home Bar",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-dvh w-full overflow-x-hidden bg-bg text-ink antialiased">
        <ToastProvider>
          <GateTransitionProvider>{children}</GateTransitionProvider>
        </ToastProvider>
      </body>
    </html>
  );
}
