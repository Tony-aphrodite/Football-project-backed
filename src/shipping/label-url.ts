/**
 * Melhor Envio's print page shows a label without a Melhor Envio login only
 * when the link carries `?public=true` — what its own "Compartilhar" button
 * appends to a public print link. Without it the page asks the seller to sign
 * in to Arena's Melhor Envio account. Applied when a link is made and when an
 * order is shown, so links saved before this fix work too.
 */
export function publicLabelUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('public', 'true');
    return u.toString();
  } catch {
    return url;
  }
}
