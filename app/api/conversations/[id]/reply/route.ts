import { reply } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const POST = async (request: Request, context: Context) => reply(request, await context.params);
