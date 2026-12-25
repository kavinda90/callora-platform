import { notFound, unstable_rethrow } from "next/navigation";
import { getList, listMembers } from "@/app/actions/email-marketing";
import { ListDetailClient } from "./client";

export const dynamic = "force-dynamic";

export default async function ListDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let list: any = null;
  let members: any[] = [];
  try {
    list = await getList(id);
    const m = await listMembers(id, { limit: 100 });
    members = m.items ?? [];
  } catch (err) {
    unstable_rethrow(err);
    console.error("List detail:", err);
  }
  if (!list) notFound();

  return <ListDetailClient list={list} initialMembers={members} />;
}
