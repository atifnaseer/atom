"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Tag } from "emblor";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { ASSISTANT_STATUS_KEY } from "@/components/ejad/ai/assistant/assistant-panel";
import { toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { RequiredFormLabel } from "@/components/forms/required-form-label";
import { TagsFormInput } from "@/components/tags-form-input";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { JsonEditor } from "@/components/ui/json-editor";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { assistantEnabled } from "@/lib/ejad/ai/assistant/types";
import {
  parseMetadata,
  UPDATE_WORKSPACE_MUTATION,
  updateWorkspaceInput,
  type Workspace,
  workspaceMetadata,
} from "@/lib/ejad/workspaces";
import { graphqlClient } from "@/lib/graphql/client";

const schema = z.object({
  name: z.string().trim().min(1, "Name is required."),
  tags: z
    .array(z.string().trim().min(1))
    .refine(
      (tags) => new Set(tags).size === tags.length,
      "Tags must be unique.",
    ),
  metadata: z.string().superRefine((text, ctx) => {
    try {
      parseMetadata(text);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  }),
  aiAssistant: z.boolean(),
});

type Values = z.infer<typeof schema>;

export function WorkspaceEditDialog({
  workspace,
  onOpenChange,
  onSaved,
}: {
  /** The workspace being edited; null keeps the dialog closed. */
  workspace: Workspace | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (workspace: Workspace) => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={workspace !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("workspaces.edit")}</DialogTitle>
          <DialogDescription>{t("workspaces.editHint")}</DialogDescription>
        </DialogHeader>
        {workspace ? (
          <EditForm
            key={workspace.id}
            workspace={workspace}
            onCancel={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function EditForm({
  workspace,
  onCancel,
  onSaved,
}: {
  workspace: Workspace;
  onCancel: () => void;
  onSaved: (workspace: Workspace) => void;
}) {
  const { t } = useI18n();
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: workspace.name,
      tags: workspace.tags ?? [],
      metadata: JSON.stringify(workspaceMetadata(workspace), null, 2),
      aiAssistant: assistantEnabled(workspace.attributes),
    },
  });
  const [tagItems, setTagItems] = React.useState<Tag[]>(() =>
    (workspace.tags ?? []).map((tag) => ({ id: tag, text: tag })),
  );

  React.useEffect(() => {
    form.setValue(
      "tags",
      tagItems.map((tag) => tag.text),
      { shouldValidate: form.formState.isSubmitted },
    );
  }, [form, tagItems]);

  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: async (values: Values) => {
      const data = await graphqlClient<{ updateTenant: Workspace }>({
        query: UPDATE_WORKSPACE_MUTATION,
        variables: {
          id: workspace.id,
          input: updateWorkspaceInput(workspace, {
            name: values.name,
            tags: values.tags,
            metadata: parseMetadata(values.metadata),
            aiAssistantEnabled: values.aiAssistant,
          }),
        },
      });
      return data.updateTenant;
    },
    onSuccess: (updated) => {
      toast.success(t("workspaces.updated", { name: updated.name }));
      void queryClient.invalidateQueries({ queryKey: [ASSISTANT_STATUS_KEY] });
      onSaved(updated);
    },
    onError: (error) => toastError(error),
  });

  return (
    <Form {...form}>
      <form
        className="grid min-w-0 gap-4"
        onSubmit={form.handleSubmit((values) => update.mutate(values))}
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <RequiredFormLabel required>{t("common.name")}</RequiredFormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid grid-cols-1 gap-2">
          <Label htmlFor="workspace-route">{t("workspaces.route")}</Label>
          <Input
            id="workspace-route"
            dir="ltr"
            className="font-mono"
            value={workspace.alias ?? ""}
            readOnly
            disabled
          />
          <p className="text-muted-foreground text-sm">
            {t("workspaces.routeLocked")}
          </p>
        </div>
        <FormField
          control={form.control}
          name="tags"
          render={({ field }) => (
            <TagsFormInput
              field={field}
              label={t("workspaces.tags")}
              newTags={tagItems}
              placeholder={t("workspaces.tagsPlaceholder")}
              setTags={setTagItems}
            />
          )}
        />
        <FormField
          control={form.control}
          name="metadata"
          render={({ field }) => (
            <FormItem className="min-w-0">
              <FormLabel>{t("workspaces.metadata")}</FormLabel>
              <FormControl>
                <JsonEditor
                  className="[&_.cm-editor]:min-h-32"
                  onChange={field.onChange}
                  value={field.value}
                />
              </FormControl>
              <FormDescription>{t("workspaces.metadataHint")}</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="aiAssistant"
          render={({ field }) => (
            <FormItem className="flex items-start justify-between gap-4 rounded-lg border p-3">
              <div className="grid gap-1">
                <FormLabel>{t("workspaces.aiAssistant")}</FormLabel>
                <FormDescription>
                  {t("workspaces.aiAssistantHint")}
                </FormDescription>
              </div>
              <FormControl>
                <Switch
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
            </FormItem>
          )}
        />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" disabled={update.isPending}>
            {update.isPending ? t("common.saving") : t("common.saveChanges")}
          </Button>
        </DialogFooter>
      </form>
    </Form>
  );
}
