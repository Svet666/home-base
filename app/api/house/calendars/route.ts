import { calendars } from "@/lib/house/handlers";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => calendars(request, {});
