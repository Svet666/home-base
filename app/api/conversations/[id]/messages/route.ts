import { mapMessages, unmapMessages } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const POST = async (request: Request, context: Context) => mapMessages(request, await context.params);
export const DELETE = async (request: Request, context: Context) => unmapMessages(request, await context.params);
