import { updateItem } from "@/lib/today/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const PATCH = async (request: Request, context: Context) => updateItem(request, await context.params);
