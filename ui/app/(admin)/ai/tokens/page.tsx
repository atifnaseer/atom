import type { Metadata } from "next";
import { AgentTokensView } from "@/components/ejad/ai/agent-tokens-view";
import { publicAppUrl } from "@/lib/ejad/ai/config";
import { getI18n } from "@/lib/ejad/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getI18n();
  return { title: t("page.aiTokens.title") };
}
export const dynamic = "force-dynamic";

export default function AiTokensPage() {
  return <AgentTokensView mcpUrl={`${publicAppUrl()}/api/mcp`} />;
}
