import { getProjectContext, updateProject } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ slug: string }> };

export const GET = async (request: Request, context: Context) => getProjectContext(request, await context.params);
export const PATCH = async (request: Request, context: Context) => updateProject(request, await context.params);
