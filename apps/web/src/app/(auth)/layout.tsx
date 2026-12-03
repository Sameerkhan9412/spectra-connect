import Link from 'next/link';
import type { ReactNode } from 'react';
import { BrandMark } from '@/components/icons';
import { serverConfig } from '@/lib/server-config';

export const dynamic = 'force-dynamic';

export default function AuthLayout({ children }: { children: ReactNode }) {
  const brand = serverConfig().BRAND_NAME;
  return (
    <div className="flex min-h-screen flex-col">
      <header className="bg-header text-header-foreground">
        <div className="mx-auto flex max-w-6xl items-center gap-2 px-4 py-3 font-semibold">
          <Link href="/" className="flex items-center gap-2">
            <span className="grid size-8 place-items-center rounded-lg bg-brand text-brand-foreground">
              <BrandMark />
            </span>
            {brand}
          </Link>
        </div>
      </header>
      <main
        id="main"
        className="chat-canvas flex flex-1 items-start justify-center px-4 py-10 md:items-center"
      >
        <div className="w-full max-w-md">{children}</div>
      </main>
    </div>
  );
}
