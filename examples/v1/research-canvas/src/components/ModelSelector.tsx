"use client";

import React from "react";
import { Sparkles } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useModelSelectorContext } from "@/lib/model-selector-provider";
import { enabledModels } from "@/lib/model-selector";
import type { SupportedModel } from "@/lib/model-selector";

const MODEL_LABELS: Record<SupportedModel, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google_genai: "Google Gemini",
};

export function ModelSelector() {
  const { model, setModel } = useModelSelectorContext();
  // Offer only the providers this deployment has keys for (see
  // NEXT_PUBLIC_RESEARCH_MODELS in the README). With one, there is no choice
  // to make, so the picker stays out of the header.
  const models = enabledModels();
  if (models.length < 2) {
    return null;
  }

  return (
    <Select value={model} onValueChange={(v) => setModel(v)}>
      <SelectTrigger
        aria-label="Model"
        className="h-8 w-auto shrink-0 gap-2 rounded-[var(--ck-radius-card)] border-0 bg-transparent px-2 text-sm font-medium text-[var(--ck-text-primary)] shadow-none transition-colors hover:bg-[var(--ck-white-70)] sm:px-3 [&>svg:last-child]:hidden sm:[&>svg:last-child]:block"
      >
        <Sparkles aria-hidden="true" className="size-4 shrink-0" />
        <div className="hidden sm:block">
          <SelectValue placeholder="Model" />
        </div>
      </SelectTrigger>
      <SelectContent align="end">
        {models.map((option) => (
          <SelectItem key={option} value={option}>
            {MODEL_LABELS[option]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
