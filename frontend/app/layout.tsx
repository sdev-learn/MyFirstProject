import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "FORME | Image Studio",
  description:
    "A focused, accessible tool for finding featured images from outfit pages.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
