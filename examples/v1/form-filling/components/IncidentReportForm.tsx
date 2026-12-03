"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { CalendarIcon } from "lucide-react";
import { format } from "date-fns";
import { cn } from "@/lib/utils";
import { useAgentContext, useFrontendTool } from "@copilotkit/react-core/v2";
import {
  isIncidentDateAllowed,
  parseIncidentDate,
  serializeIncidentDate,
} from "@/lib/incident-date";
import { incidentReportFormSchema } from "@/lib/incident-report-form";
import type { IncidentReportFormValues } from "@/lib/incident-report-form";
import {
  FORM_FILLED,
  FORM_NOT_FILLED,
  fillIncidentReportFormParameters,
} from "@/lib/incident-report-tool";
import { applyIncidentReportFormValues } from "@/lib/apply-incident-report-form-values";
import { FillFormRow } from "@/components/FillFormRow";

export function IncidentReportForm() {
  const form = useForm<IncidentReportFormValues>({
    resolver: zodResolver(incidentReportFormSchema),
    defaultValues: {
      name: "",
      email: "",
      description: "",
      suggestedActions: "",
      incidentType: "",
      impactLevel: "",
    },
  });
  const formValues = useWatch({ control: form.control });
  const [submitted, setSubmitted] = useState(false);

  function onSubmit(values: IncidentReportFormValues) {
    console.log(values);
    setSubmitted(true);
    form.reset({
      name: "",
      email: "",
      description: "",
      suggestedActions: "",
      incidentType: "",
      impactLevel: "",
      date: undefined,
    });
  }

  useAgentContext({
    description:
      "The security incident report form fields and their current values",
    value: {
      name: formValues.name ?? "",
      email: formValues.email ?? "",
      incidentType: formValues.incidentType ?? "",
      date: formValues.date ? serializeIncidentDate(formValues.date) : "",
      description: formValues.description ?? "",
      impactLevel: formValues.impactLevel ?? "",
      suggestedActions: formValues.suggestedActions ?? "",
    },
  });

  useAgentContext({
    description: "Today's date in the user's local time zone (YYYY-MM-DD)",
    value: serializeIncidentDate(new Date()),
  });

  useFrontendTool({
    name: "fillIncidentReportForm",
    description: "Fill out the incident report form",
    parameters: fillIncidentReportFormParameters,
    render: FillFormRow,
    handler: async (action) => {
      const parsed = fillIncidentReportFormParameters.safeParse(action);
      if (!parsed.success) {
        return `${FORM_NOT_FILLED}${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`;
      }
      const values = parsed.data;
      const incidentDate = parseIncidentDate(values.date);
      if (!incidentDate)
        throw new Error("Validated incident date could not be parsed");

      setSubmitted(false);
      applyIncidentReportFormValues(form.setValue, {
        name: values.fullName,
        email: values.email,
        description: values.incidentDescription,
        date: incidentDate,
        impactLevel: values.incidentLevel,
        incidentType: values.incidentType,
        suggestedActions: values.suggestedActions,
      });
      return FORM_FILLED;
    },
  });

  return (
    <section
      aria-labelledby="incident-report-title"
      className="ck-glass h-fit w-full max-w-2xl p-4 sm:p-6"
    >
      <header className="mb-6">
        <h2
          id="incident-report-title"
          className="text-lg font-semibold text-[var(--ck-text-primary)]"
        >
          Cyber Security Incident Report
        </h2>
        <p className="mt-1 text-sm text-[var(--ck-text-secondary)]">
          Report a security incident to our security operations team. We will
          respond within 24 hours.
        </p>
      </header>
      <Form {...form}>
        <form
          onSubmit={form.handleSubmit(onSubmit)}
          onInput={() => setSubmitted(false)}
          className="space-y-6"
        >
          {/* items-start: a field beside a taller one (a two-line error, say)
              would otherwise stretch, and its own grid would spread the extra
              height between label and input, pushing them out of line. */}
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Full Name</FormLabel>
                  <FormControl>
                    <Input placeholder="John Doe" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Email</FormLabel>
                  <FormControl>
                    <Input placeholder="john.doe@example.com" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <FormField
              control={form.control}
              name="incidentType"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Incident Type</FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Select incident type" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="phishing">Phishing Attack</SelectItem>
                      <SelectItem value="malware">Malware</SelectItem>
                      <SelectItem value="data_breach">Data Breach</SelectItem>
                      <SelectItem value="unauthorized_access">
                        Unauthorized Access
                      </SelectItem>
                      <SelectItem value="ddos">DDoS Attack</SelectItem>
                      <SelectItem value="other">Other</SelectItem>
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="date"
              render={({ field }) => (
                <FormItem className="flex flex-col">
                  <FormLabel>Date of Incident</FormLabel>
                  <Popover>
                    <PopoverTrigger asChild>
                      <FormControl>
                        <Button
                          type="button"
                          variant={"outline"}
                          className={cn(
                            "w-full pl-3 text-left font-normal",
                            !field.value && "text-muted-foreground",
                          )}
                        >
                          {field.value ? (
                            format(field.value, "PPP")
                          ) : (
                            <span>Pick a date</span>
                          )}
                          <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                        </Button>
                      </FormControl>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <Calendar
                        mode="single"
                        selected={field.value}
                        onSelect={field.onChange}
                        disabled={(date) => !isIncidentDateAllowed(date)}
                        initialFocus
                      />
                    </PopoverContent>
                  </Popover>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          <FormField
            control={form.control}
            name="impactLevel"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Impact Level</FormLabel>
                <Select onValueChange={field.onChange} value={field.value}>
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue placeholder="Select impact level" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    <SelectItem value="critical">
                      Critical - Severe business impact
                    </SelectItem>
                    <SelectItem value="high">
                      High - Significant business impact
                    </SelectItem>
                    <SelectItem value="medium">
                      Medium - Limited business impact
                    </SelectItem>
                    <SelectItem value="low">
                      Low - Minimal business impact
                    </SelectItem>
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="description"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Incident Description</FormLabel>
                <FormControl>
                  <Textarea
                    placeholder="Please provide details about the incident, including what happened, how it was discovered, and any other relevant information."
                    className="min-h-32"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="suggestedActions"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Suggested Actions</FormLabel>
                <FormControl>
                  <Textarea
                    placeholder="Please provide suggested actions to take based on the incident description."
                    className="min-h-32"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          {submitted && (
            <p
              role="status"
              className="rounded-[var(--ck-radius-card)] bg-white px-4 py-3 text-sm text-[var(--ck-text-primary)]"
            >
              Report submitted. The security team will follow up within 24
              hours.
            </p>
          )}

          <Button type="submit" className="h-10 w-full">
            Submit Incident Report
          </Button>
        </form>
      </Form>
    </section>
  );
}
