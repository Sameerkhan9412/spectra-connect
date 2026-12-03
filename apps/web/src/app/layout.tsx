import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { serverConfig } from '@/lib/server-config';
import { themeCss, tokens } from '@/theme/tokens';
import './globals.css';

export function generateMetadata(): Metadata {
  const brand = serverConfig().BRAND_NAME;
  return {
    title: { default: brand, template: `%s · ${brand}` },
    description: `${brand}: WhatsApp messaging for businesses`,
  };
}

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: tokens.light.header },
    { media: '(prefers-color-scheme: dark)', color: tokens.dark.header },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-IN">
      <head>
        {/* Theme tokens from src/theme/tokens.ts (single source, contrast-tested). */}
        <style dangerouslySetInnerHTML={{ __html: themeCss() }} />
      </head>
      <body className="min-h-screen antialiased">
        <a href="#main" className="skip-link">
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  );
}
