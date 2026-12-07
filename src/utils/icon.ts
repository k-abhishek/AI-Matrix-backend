export const DEFAULT_ICON_SIZE = 32;

export interface OptimizedIcon {
  icon: string;
  iconWidth: number;
  iconHeight: number;
}

/**
 * Optimizes an icon URL (or emoji) for consistent frontend rendering at `size x size`.
 * - Resizes supported CDN URLs (e.g. GitHub avatars, Google s2 favicons) to `size`.
 * - Falls back to a `size x size` domain favicon when `rawIcon` is missing and `fallbackPageUrl` is provided.
 */
export function optimizeIcon(
  rawIcon?: string | null,
  fallbackPageUrl?: string | null,
  size: number = DEFAULT_ICON_SIZE,
): OptimizedIcon | undefined {
  const trimmed = typeof rawIcon === 'string' ? rawIcon.trim() : '';

  if (trimmed) {
    if (!/^https?:\/\//i.test(trimmed)) {
      // Emoji or relative/non-HTTP icon identifier
      return { icon: trimmed, iconWidth: size, iconHeight: size };
    }

    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname === 'avatars.githubusercontent.com') {
        parsed.searchParams.set('s', String(size));
      } else if (parsed.hostname === 'www.google.com' && parsed.pathname === '/s2/favicons') {
        parsed.searchParams.set('sz', String(size));
      }
      return {
        icon: parsed.toString(),
        iconWidth: size,
        iconHeight: size,
      };
    } catch {
      return undefined;
    }
  }

  if (fallbackPageUrl && /^https?:\/\//i.test(fallbackPageUrl)) {
    try {
      const pageHostname = new URL(fallbackPageUrl).hostname;
      if (pageHostname) {
        return {
          icon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(pageHostname)}&sz=${size}`,
          iconWidth: size,
          iconHeight: size,
        };
      }
    } catch {
      return undefined;
    }
  }

  return undefined;
}
