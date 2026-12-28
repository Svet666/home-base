import { board } from "@/lib/today/handlers";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => board(request, {});
