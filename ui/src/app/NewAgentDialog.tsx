import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { parse } from "yaml";
import { Banner, Button, Dialog, FormField, Input, Radio, RadioGroup, useToast } from "@atliq/ui";
import { api } from "@/api/endpoints";
import { errorMessage, isApiError } from "@/api/errors";
import { qk, useAgents } from "@/api/queries";
import { AGENT_TEMPLATES, slugify, SLUG_PATTERN, type AgentTemplate } from "@/spec/templates";

export function NewAgentDialog({ open, onClose, initialTemplate = "blank" }: { open: boolean; onClose: () => void; initialTemplate?: AgentTemplate["id"] }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const { toast } = useToast();
  const agents = useAgents();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [template, setTemplate] = useState<AgentTemplate["id"]>(initialTemplate);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (open) {
      setName("");
      setSlug("");
      setSlugTouched(false);
      setDescription("");
      setTemplate(initialTemplate);
      setSubmitted(false);
    }
  }, [open, initialTemplate]);

  const effectiveSlug = slugTouched ? slug : slugify(name);
  const taken = useMemo(() => new Set((agents.data ?? []).map((a) => a.id)), [agents.data]);
  const nameError = submitted && !name.trim() ? "Give the agent a name." : undefined;
  const slugError = !effectiveSlug
    ? submitted
      ? "An id is required."
      : undefined
    : !SLUG_PATTERN.test(effectiveSlug)
      ? "Use 3 to 48 characters: lowercase letters, digits and hyphens."
      : taken.has(effectiveSlug)
        ? `An agent with the id ${effectiveSlug} already exists.`
        : undefined;

  const create = useMutation({
    mutationFn: async () => {
      const tpl = AGENT_TEMPLATES.find((t) => t.id === template) ?? (AGENT_TEMPLATES[0] as AgentTemplate);
      const doc = parse(tpl.render(effectiveSlug, name.trim(), description.trim())) as Record<string, unknown>;
      return api.agents.create(doc);
    },
    onSuccess: (agent) => {
      void client.invalidateQueries({ queryKey: qk.agents });
      toast({ title: "Agent created", message: `${agent.name} is at version 1 and live. Saving a change publishes it immediately.` });
      onClose();
      navigate(`/agents/${encodeURIComponent(agent.id)}/edit`);
    },
  });

  const submit = () => {
    setSubmitted(true);
    if (!name.trim() || slugError) return;
    create.mutate();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      eyebrow="Agents"
      title="New agent"
      description="Pick a starting point. Everything can be changed in the editor."
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} loading={create.isPending}>Create agent</Button>
        </>
      }
    >
      <form
        className="cx-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {create.isError ? (
          <Banner variant="alert" title="The agent was not created">
            {errorMessage(create.error)}
            {isApiError(create.error) && create.error.details.length ? (
              <ul className="cx-banner-list">
                {create.error.details.map((d, i) => (
                  <li key={i}><span className="au-mono">{d.path}</span> {d.message}</li>
                ))}
              </ul>
            ) : null}
          </Banner>
        ) : null}
        <FormField label="Name" required error={nameError}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Order status helper" autoComplete="off" />
        </FormField>
        <FormField label="Id" help="The slug used in the API and in URLs. It cannot be changed later." error={slugError}>
          <Input
            mono
            value={effectiveSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value);
            }}
            placeholder="order-status-helper"
            autoComplete="off"
            spellCheck={false}
          />
        </FormField>
        <FormField label="Description" help="One line that says what the agent does.">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Looks up an order and writes a status update." autoComplete="off" />
        </FormField>
        <RadioGroup legend="Template" value={template} onValueChange={(v) => setTemplate(v as AgentTemplate["id"])} className="cx-templates">
          {AGENT_TEMPLATES.map((t) => (
            <Radio
              key={t.id}
              value={t.id}
              label={
                <span className="cx-template">
                  <span className="cx-template__title">{t.title}</span>
                  <span className="cx-template__desc">{t.description}</span>
                </span>
              }
            />
          ))}
        </RadioGroup>
      </form>
    </Dialog>
  );
}
