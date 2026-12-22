// Generated with the page at build time. No account access or runtime database call.
export const dynamic = "force-static";

export function GET() {
  return Response.json(
    { version: process.env.NEXT_PUBLIC_CADENCE_VERSION, build: process.env.NEXT_PUBLIC_CADENCE_BUILD },
    { headers: { "Cache-Control": "no-store, max-age=0, must-revalidate" } },
  );
}
