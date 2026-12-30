export const noStore = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
};
export const permissions = 'autoplay=(), camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), hid=(), serial=()';

export const unavailable = () => new Response(null, { status: 404, headers: noStore });
export const overloaded = () => new Response(null, { status: 503, headers: { ...noStore, 'Retry-After': '1' } });

export function publicHtmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function disguiseHtmlResponse(body, csp, permissionsPolicy, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-cache',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-DNS-Prefetch-Control': 'off',
      'Content-Security-Policy': csp,
      'Permissions-Policy': permissionsPolicy,
    },
  });
}

export function htmlResponse(body, csp, permissionsPolicy, { status = 200, form = false, noIndex = form } = {}) {
  return new Response(body, { status, headers: {
    ...noStore,
    // Navigation form POSTs can send Origin: null under no-referrer.
    'Referrer-Policy': form ? 'same-origin' : noStore['Referrer-Policy'],
    ...(noIndex && { 'X-Robots-Tag': 'noindex, nofollow' }),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Permissions-Policy': permissionsPolicy,
  } });
}
