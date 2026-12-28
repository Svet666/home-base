import { finishItem } from "@/lib/today/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const POST = async (request: Request, context: Context) => finishItem(request, await context.params);
