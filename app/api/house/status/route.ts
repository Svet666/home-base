import { setStatus } from "@/lib/house/handlers";

export const dynamic = "force-dynamic";

export const PUT = (request: Request) => setStatus(request, {});
