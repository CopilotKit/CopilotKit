/**
 * Route guard for the public `/api/copilotkit-voice` runtime of every demo.
 *
 * That route is a catch-all, so besides the voice calls it also answers the
 * runtime's `/threads` endpoints. The demos have no sign-in and no page that
 * shows chat history, so those endpoints stay closed here.
 *
 * `POST /threads/clear` stays open: the harness calls it after each probe to
 * free the in-memory runner (see
 * `showcase/harness/src/probes/helpers/clear-remote-threads.ts`).
 *
 * The parameter type is structural because the demos pin different
 * `@copilotkit/runtime` versions.
 */
export function closeThreadRoutes({
  route,
}: {
  route: { method: string };
}): void {
  if (route.method.startsWith("threads/") && route.method !== "threads/clear") {
    throw Response.json({ error: "Not found." }, { status: 404 });
  }
}
