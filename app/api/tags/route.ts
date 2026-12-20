import { tagMessage, untagMessage } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";

export const POST = (request: Request) => tagMessage(request, {});
export const DELETE = (request: Request) => untagMessage(request, {});
