/** Next.js calls this once when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NODE_ENV !== 'production') return;
  const { startOrbitMirror } = await import('./lib/nightpass-orbits');
  // Not awaited: the site must not wait for the orbits.
  void startOrbitMirror();
}
