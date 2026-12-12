import type { Metadata } from "next";
import { AgentRequestView } from "@/components/ejad/ai/agent-request-view";
import { getI18n } from "@/lib/ejad/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getI18n();
  return { title: t("page.aiRequest.title") };
}
export const dynamic = "force-dynamic";

export default async function AiRequestPage({
  params,
}: PageProps<"/ai/requests/[id]">) {
  const { id } = await params;
  return <AgentRequestView id={id} />;
}
