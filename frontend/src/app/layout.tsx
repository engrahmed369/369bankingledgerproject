import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "369 Banking Ledger",
  description: "Double-Entry Banking Ledger System",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="bg-slate-950 text-slate-100 antialiased min-h-screen">
        {children}
      </body>
    </html>
  );
}