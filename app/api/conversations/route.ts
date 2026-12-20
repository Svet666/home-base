import { createConversation, listConversations } from "@/lib/projects/handlers";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => listConversations(request, {});
export const POST = (request: Request) => createConversation(request, {});
