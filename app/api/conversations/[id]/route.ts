import { readConversation, updateConversation } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, context: Context) => readConversation(request, await context.params);
export const PATCH = async (request: Request, context: Context) => updateConversation(request, await context.params);
