import { due } from "@/lib/house/handlers";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => due(request, {});
