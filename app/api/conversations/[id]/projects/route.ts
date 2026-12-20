import { linkConversationProject, unlinkConversationProject } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const POST = async (request: Request, context: Context) => linkConversationProject(request, await context.params);
export const DELETE = async (request: Request, context: Context) => unlinkConversationProject(request, await context.params);
