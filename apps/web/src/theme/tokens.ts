/**
 * Platform theme tokens (DESIGN_SYSTEM §1.1, CR-006). Messaging-app inspired: deep teal
 * header, green primary actions, warm chat canvas and soft green outgoing bubbles.
 * This is our own palette — it deliberately does not reuse WhatsApp's brand colours,
 * logo or trade dress (no impersonation). Contrast is verified by tokens.test.ts.
 * Brand values may later be overridden by platform branding (PLAT-001) after validation.
 */

export type ThemeMode = 'light' | 'dark';

export const tokens = {
  light: {
    background: '#F4F2EE',
    surface: '#FFFFFF',
    'surface-muted': '#F7F8F8',
    foreground: '#111B21',
    'muted-foreground': '#53636D',
    border: '#DDE3E6',
    brand: '#0E6B55',
    'brand-hover': '#0A5745',
    'brand-foreground': '#FFFFFF',
    'brand-soft': '#E3F4EC',
    'brand-soft-foreground': '#0A4F3F',
    header: '#0C4A40',
    'header-foreground': '#FFFFFF',
    'header-muted': '#B8D8CF',
    accent: '#1DAA61',
    'chat-canvas': '#EDE7DF',
    'bubble-out': '#D8F7CF',
    'bubble-out-foreground': '#111B21',
    'bubble-in': '#FFFFFF',
    'bubble-in-foreground': '#111B21',
    'bubble-meta': '#5B6B73',
    note: '#FFF3C4',
    'note-foreground': '#4A3B00',
    success: '#1B7A47',
    'success-soft': '#E4F5EA',
    info: '#1C68A8',
    'info-soft': '#E5F0FA',
    warning: '#9A5200',
    'warning-soft': '#FDF0DC',
    danger: '#B42318',
    'danger-soft': '#FDE8E6',
    focus: '#0E6B55',
  },
  dark: {
    background: '#0B141A',
    surface: '#111B21',
    'surface-muted': '#1A252C',
    foreground: '#E9EDEF',
    'muted-foreground': '#9AA8B0',
    border: '#26343C',
    brand: '#25C68A',
    'brand-hover': '#3BD69B',
    'brand-foreground': '#052019',
    'brand-soft': '#103A2F',
    'brand-soft-foreground': '#9FEACB',
    header: '#1A252C',
    'header-foreground': '#E9EDEF',
    'header-muted': '#9AA8B0',
    accent: '#25C68A',
    'chat-canvas': '#0E1A20',
    'bubble-out': '#0A4A3D',
    'bubble-out-foreground': '#E9EDEF',
    'bubble-in': '#1F2C33',
    'bubble-in-foreground': '#E9EDEF',
    'bubble-meta': '#A6B4BC',
    note: '#3D3410',
    'note-foreground': '#F5E7A8',
    success: '#4ADE80',
    'success-soft': '#12301F',
    info: '#7CB8F0',
    'info-soft': '#132A3D',
    warning: '#F5B544',
    'warning-soft': '#35260B',
    danger: '#F8877C',
    'danger-soft': '#3A1614',
    focus: '#25C68A',
  },
} as const satisfies Record<ThemeMode, Record<string, `#${string}`>>;

export type TokenName = keyof (typeof tokens)['light'];

/** Text/background pairs that must meet WCAG AA (4.5:1 normal text, 3:1 UI). */
export const CONTRAST_PAIRS: readonly { fg: TokenName; bg: TokenName; min: number }[] = [
  { fg: 'foreground', bg: 'background', min: 4.5 },
  { fg: 'foreground', bg: 'surface', min: 4.5 },
  { fg: 'muted-foreground', bg: 'surface', min: 4.5 },
  { fg: 'muted-foreground', bg: 'background', min: 4.5 },
  { fg: 'brand-foreground', bg: 'brand', min: 4.5 },
  { fg: 'brand-foreground', bg: 'brand-hover', min: 4.5 },
  { fg: 'brand', bg: 'surface', min: 4.5 },
  { fg: 'brand-soft-foreground', bg: 'brand-soft', min: 4.5 },
  { fg: 'header-foreground', bg: 'header', min: 4.5 },
  { fg: 'header-muted', bg: 'header', min: 4.5 },
  { fg: 'bubble-out-foreground', bg: 'bubble-out', min: 4.5 },
  { fg: 'bubble-in-foreground', bg: 'bubble-in', min: 4.5 },
  { fg: 'bubble-meta', bg: 'bubble-out', min: 4.5 },
  { fg: 'bubble-meta', bg: 'bubble-in', min: 4.5 },
  { fg: 'foreground', bg: 'chat-canvas', min: 4.5 },
  { fg: 'note-foreground', bg: 'note', min: 4.5 },
  { fg: 'success', bg: 'success-soft', min: 4.5 },
  { fg: 'info', bg: 'info-soft', min: 4.5 },
  { fg: 'warning', bg: 'warning-soft', min: 4.5 },
  { fg: 'danger', bg: 'danger-soft', min: 4.5 },
  { fg: 'success', bg: 'surface', min: 4.5 },
  { fg: 'danger', bg: 'surface', min: 4.5 },
  { fg: 'focus', bg: 'surface', min: 3 },
  { fg: 'focus', bg: 'background', min: 3 },
  { fg: 'border', bg: 'surface', min: 1 },
];

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance contrast ratio. */
export function contrastRatio(a: string, b: string): number {
  const lum = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return (
      0.2126 * channel((n >> 16) & 255) +
      0.7152 * channel((n >> 8) & 255) +
      0.0722 * channel(n & 255)
    );
  };
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (l1 + 0.05) / (l2 + 0.05);
}

/** CSS custom properties for both modes; the user's OS preference selects dark mode. */
export function themeCss(): string {
  const vars = (mode: ThemeMode) =>
    Object.entries(tokens[mode])
      .map(([k, v]) => `--${k}:${v};`)
      .join('');
  return `:root{color-scheme:light;${vars('light')}}@media (prefers-color-scheme: dark){:root{color-scheme:dark;${vars('dark')}}}`;
}
