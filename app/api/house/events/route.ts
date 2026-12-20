import { createEvent, listEvents } from "@/lib/house/handlers";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => listEvents(request, {});
export const POST = (request: Request) => createEvent(request, {});
