import { getArtifact } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, context: Context) => getArtifact(request, await context.params);
