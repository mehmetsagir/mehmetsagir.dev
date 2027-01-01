import { orbitStatus } from '@/lib/nightpass-orbits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** When each orbit file was last fetched, and what went wrong if it was not. */
export function GET() {
  return Response.json(orbitStatus(), {
    headers: { 'Cache-Control': 'no-store' }
  });
}
