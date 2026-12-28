import { reopenItem } from "@/lib/today/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const POST = async (request: Request, context: Context) => reopenItem(request, await context.params);
