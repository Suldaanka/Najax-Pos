// Single image-resolution helper. Replaces three different fallback chains
// (web dashboard `image || imageUrl`, web products list `image || imageUrl || images[0].url`,
// web POS `image || imageUrl || images[0].url`, mobile ProductCard `image || imageUrl`).

import type { Product } from './types';

/**
 * Resolve the canonical image URL for a product. Returns null when nothing is available.
 * - iPhone / image / imageUrl (legacy aliases)
 * - images[0].url (modern multi-image table)
 */
export function normalizeProductImage(
  product:
    | Pick<Product, 'image' | 'imageUrl' | 'images'>
    | { image?: string | null; imageUrl?: string | null; images?: Array<{ url?: string | null }> }
    | null
    | undefined,
): string | null {
  if (!product) return null;
  const legacy =
    (product as any).image ?? (product as any).imageUrl ?? null;
  if (legacy && typeof legacy === 'string' && legacy.length > 0) return legacy;
  const first =
    Array.isArray((product as any).images) && (product as any).images.length > 0
      ? (product as any).images[0]?.url
      : null;
  if (first && typeof first === 'string' && first.length > 0) return first;
  return null;
}

// 1x1 transparent SVG used as the <img onError> target fallback.
export const placeholderImage =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" width="80" height="80">
      <rect width="80" height="80" rx="10" fill="#f3f4f6"/>
      <path d="M24 26 L24 54 L36 54 L36 44 L44 44 L44 54 L56 54 L56 26 Z M40 32 a4 4 0 1 1 0 8 a4 4 0 0 1 0 -8" fill="#9ca3af"/>
    </svg>`,
  );

// Convenience handler factory for <img onError={...}>
export function handleImageError(e: { currentTarget: { src: string; style?: { display?: string } } }): void {
  if (e.currentTarget.src !== placeholderImage) {
    e.currentTarget.src = placeholderImage;
  }
  if (e.currentTarget.style) e.currentTarget.style.display = 'block';
}