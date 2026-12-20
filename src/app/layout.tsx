import type { Metadata, Viewport } from 'next';
import { Schibsted_Grotesk } from 'next/font/google';
import './globals.css';

/**
 * One family, many weights. Apple's utilities don't pair a display face with a
 * body face, and a screen this dense in numbers reads better without the switch.
 * Schibsted Grotesk is a humanist grotesque built for a news brand — large
 * x-height, unfussy figures, and enough character to not read as a system default.
 */
const schibsted = Schibsted_Grotesk({
  variable: '--font-schibsted',
  subsets: ['latin'],
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Arrow',
  description:
    'Find out which shops near you have the thing you need, what it costs, and which aisle it is in.',
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Arrow' },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f8f7f4' },
    { media: '(prefers-color-scheme: dark)', color: '#211f1c' },
  ],
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${schibsted.variable} h-full`}>
      {/* Extensions inject attributes onto <body> before React hydrates; this
          suppresses that one element's diff only. */}
      <body className="min-h-full" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
