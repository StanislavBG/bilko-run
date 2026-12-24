import { productPageSlug, webProductBySlug } from '../../shared/web-products.js';

/** Page where the buyer of a credits menu item signs in and downloads it. Menu item ids are web product slugs. */
export function menuItemPage(itemId: string): string {
  const product = webProductBySlug(itemId);
  return product ? `/projects/${productPageSlug(product)}/thanks/` : '/pricing';
}
