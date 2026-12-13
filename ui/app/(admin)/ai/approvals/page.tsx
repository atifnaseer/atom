import type { Metadata } from "next";
import { ApprovalsView } from "@/components/ejad/ai/assistant/approvals-view";
import { getI18n } from "@/lib/ejad/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getI18n();
  return { title: t("page.aiApprovals.title") };
}
export const dynamic = "force-dynamic";

export default function AiApprovalsPage() {
  return <ApprovalsView />;
}
