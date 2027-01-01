import { gunzipSync } from 'zlib';

import { orbitFile } from '@/lib/nightpass-orbits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `/api/nightpass/gp/stations.json`: orbits for the Nightpass app. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ file: string }> }
) {
  const copy = orbitFile((await params).file.replace(/\.json$/, ''));
  // The app then goes to CelesTrak itself.
  if (!copy)
    return new Response(null, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' }
    });

  const headers = {
    ETag: copy.etag,
    'Last-Modified': new Date(copy.fetchedAt).toUTCString(),
    'Cache-Control': 'public, max-age=600',
    Vary: 'Accept-Encoding'
  };
  // Cloudflare marks tags of packed answers as weak ("W/").
  const known = request.headers.get('if-none-match')?.replace(/^W\//, '');
  if (known === copy.etag) return new Response(null, { status: 304, headers });

  const takesGzip = request.headers.get('accept-encoding')?.includes('gzip');
  const body = takesGzip ? copy.packed : gunzipSync(copy.packed);
  return new Response(new Uint8Array(body), {
    headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      ...(takesGzip ? { 'Content-Encoding': 'gzip' } : {})
    }
  });
}
