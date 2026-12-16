import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "369 Banking — Business Checking",
  description: "Modern US business checking and transfers",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-white text-[#0a2540] antialiased">{children}</body>
    </html>
  );
}
