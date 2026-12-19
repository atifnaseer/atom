"use client";

import {
  CircleCheck,
  CircleHelp,
  CircleX,
  ExternalLink,
  Info,
  Stethoscope,
} from "lucide-react";
import Link from "next/link";
import { useI18n } from "@/components/ejad/i18n-provider";
import type { AssistantView } from "@/lib/ejad/ai/assistant/types";
import type { MessageKey } from "@/lib/ejad/i18n/messages";
import { cn } from "@/lib/utils";

type DiagnosisView = Extract<AssistantView, { kind: "diagnosis" }>;
type Check = DiagnosisView["checks"][number];

const ICON = {
  ok: CircleCheck,
  problem: CircleX,
  info: Info,
  unknown: CircleHelp,
} as const;

const COLOR = {
  ok: "text-green-600",
  problem: "text-destructive",
  info: "text-blue-600",
  unknown: "text-muted-foreground",
} as const;

/** Problems first, then notes, then what could not be checked, then the rest. */
const ORDER = { problem: 0, info: 1, unknown: 2, ok: 3 } as const;

function CheckRow({ check, deviceId }: { check: Check; deviceId: string }) {
  const { t, format } = useI18n();
  const Icon = ICON[check.status] ?? CircleHelp;
  const vars: Record<string, string | number> = { ...(check.vars ?? {}) };
  if (typeof vars.time === "string")
    vars.time = format.relative(vars.time as string);
  const text = t(`diagnose.code.${check.code}` as MessageKey, vars);
  return (
    <li className="flex items-start gap-2">
      <Icon
        className={cn("mt-0.5 size-4 shrink-0", COLOR[check.status])}
        aria-label={t(`diagnose.status.${check.status}` as MessageKey)}
      />
      <div className="grid gap-0.5">
        <span className="text-xs font-medium text-muted-foreground">
          {t(`diagnose.check.${check.check}` as MessageKey)}
        </span>
        <span dir="auto" className="text-sm">
          {text}
        </span>
        {check.status === "problem" && check.link ? (
          <Link
            href={`/devices/${deviceId}?tab=${check.link}`}
            className="inline-flex items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"
          >
            {t(
              check.link === "credentials"
                ? "diagnose.openCredentials"
                : "diagnose.openConnections",
            )}
            <ExternalLink className="size-3" />
          </Link>
        ) : null}
      </div>
    </li>
  );
}

/** diagnose_device's checklist under the assistant's answer. */
export function DiagnosisBlock({ view }: { view: DiagnosisView }) {
  const { t, format } = useI18n();
  const checks = [...view.checks].sort(
    (a, b) => (ORDER[a.status] ?? 4) - (ORDER[b.status] ?? 4),
  );
  const problems = checks.filter((c) => c.status === "problem").length;
  return (
    <figure className="grid gap-2 rounded-lg border p-3">
      <figcaption className="flex flex-wrap items-center gap-2 text-sm">
        <Stethoscope className="size-4" />
        <span className="font-medium" dir="auto">
          {t("diagnose.title", { name: view.device.name })}
        </span>
        <span className="text-xs text-muted-foreground">
          {problems > 0
            ? t("diagnose.problems", { count: problems })
            : t("diagnose.allOk")}
          {" · "}
          {format.date(view.checkedAt, "time")}
        </span>
      </figcaption>
      <ul className="grid gap-2">
        {checks.map((check, index) => (
          <CheckRow
            key={`${check.code}:${check.channel?.id ?? ""}:${index}`}
            check={check}
            deviceId={view.device.id}
          />
        ))}
      </ul>
      {problems > 0 && !view.canFix ? (
        <p className="text-xs text-muted-foreground">
          {t("diagnose.cannotFix")}
        </p>
      ) : null}
    </figure>
  );
}
