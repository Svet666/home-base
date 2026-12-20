import { cancelEvent, updateEvent } from "@/lib/house/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const PATCH = async (request: Request, context: Context) => updateEvent(request, await context.params);
export const DELETE = async (request: Request, context: Context) => cancelEvent(request, await context.params);
