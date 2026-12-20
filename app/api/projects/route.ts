import { createProject, listProjects } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => listProjects(request, {});
export const POST = (request: Request) => createProject(request, {});
