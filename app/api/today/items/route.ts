import { createItem } from "@/lib/today/handlers";

export const dynamic = "force-dynamic";

export const POST = (request: Request) => createItem(request, {});
