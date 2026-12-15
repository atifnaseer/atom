import { notFound } from "next/navigation";
import { aiGloballyEnabled } from "@/lib/ejad/ai/global-switch";

export const dynamic = "force-dynamic";

/** AI pages (agents, approvals, MCP requests) are gone while AI is off. */
export default function AiLayout({ children }: { children: React.ReactNode }) {
  if (!aiGloballyEnabled()) notFound();
  return children;
}
