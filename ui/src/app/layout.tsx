import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
   title: "Collab Editor — CRDT Real-Time",
   description: "Collaborative rich-text editor with custom RGA CRDT",
};

export default function RootLayout({
   children,
}: Readonly<{
   children: React.ReactNode;
}>) {
   return (
      <html lang="en" suppressHydrationWarning>
         <body
            className="bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 antialiased h-screen flex flex-col"
            suppressHydrationWarning
         >
            {children}
         </body>
      </html>
   );
}
