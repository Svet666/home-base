import { getMessage } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, context: Context) => getMessage(request, await context.params);
