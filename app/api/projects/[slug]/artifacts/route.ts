import { listArtifacts, saveArtifact } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ slug: string }> };

export const GET = async (request: Request, context: Context) => listArtifacts(request, await context.params);
export const POST = async (request: Request, context: Context) => saveArtifact(request, await context.params);
