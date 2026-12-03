import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { serverConfig } from '@/lib/server-config';
import './globals.css';

export function generateMetadata(): Metadata {
  const brand = serverConfig().BRAND_NAME;
  return {
    title: { default: brand, template: `%s · ${brand}` },
    description: `${brand}: WhatsApp messaging for businesses`,
  };
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-IN">
      <body>
        <a href="#main" className="skip-link">
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  );
}
