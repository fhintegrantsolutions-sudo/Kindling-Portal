"use client";

import { useActionState, useState } from "react";
import { Info } from "lucide-react";
import {
  submitLeadParticipationForm,
  type LeadFormState,
} from "@/lib/lead/actions";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StateSelect } from "@/components/state-select";
import { ZipInput } from "@/components/zip-input";

const ENTITY_TYPES = [
  "Individual",
  "LLC",
  "Trust",
  "Corporation",
  "Partnership",
  "Other",
] as const;

export type LeadDefaults = {
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  min_investment: string | null;
};

export function SetupForm({
  token,
  defaults,
}: {
  token: string;
  defaults: LeadDefaults;
}) {
  const action = submitLeadParticipationForm.bind(null, token);
  const [state, formAction, pending] = useActionState<
    LeadFormState | undefined,
    FormData
  >(action, undefined);
  const fe = state?.fieldErrors ?? {};
  const [entityChoice, setEntityChoice] = useState<string>("");
  const [showAgreementHelp, setShowAgreementHelp] = useState(false);
  const [showEntityHelp, setShowEntityHelp] = useState(false);
  const [differentSender, setDifferentSender] = useState<"" | "yes" | "no">("");
  const [fundingType, setFundingType] = useState<"" | "wire" | "check">("");

  return (
    <form action={formAction} className="flex flex-col gap-6">
      <fieldset className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-5 text-sm">
        <legend className="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          From your initial inquiry
        </legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <Readonly label="Name" value={`${defaults.first_name ?? ""} ${defaults.last_name ?? ""}`.trim()} />
          <Readonly label="Email" value={defaults.email} />
          <Readonly label="Phone" value={defaults.phone} />
        </div>
      </fieldset>

      <h2 className="text-sm font-semibold">Legal information</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <Label htmlFor="entity_type_choice" className="flex items-center gap-1.5">
            Entity type <span className="text-destructive">*</span>
            <button
              type="button"
              onClick={() => setShowEntityHelp((v) => !v)}
              aria-expanded={showEntityHelp}
              aria-label="What is this?"
              className="inline-flex text-muted-foreground hover:text-foreground"
            >
              <Info className="size-3.5" />
            </button>
          </Label>
          {showEntityHelp ? (
            <p className="rounded-md bg-muted p-2 text-xs text-muted-foreground">
              Select &ldquo;Individual&rdquo; if this is a personal
              participation in your own name. Choose LLC, Trust, Corporation,
              or Partnership if you&rsquo;re participating through a business
              or trust.
            </p>
          ) : null}
          <select
            id="entity_type_choice"
            name="entity_type_choice"
            value={entityChoice}
            onChange={(e) => setEntityChoice(e.target.value)}
            className="h-9 rounded-md border bg-background px-3 text-sm"
            aria-invalid={Boolean(fe.entity_type) || undefined}
          >
            <option value="">— select —</option>
            {ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          {fe.entity_type ? (
            <p className="text-xs text-destructive">{fe.entity_type}</p>
          ) : null}
        </div>
        {entityChoice === "Other" ? (
          <Field
            name="entity_type_other"
            label="Specify entity type"
            error={fe.entity_type_other}
          />
        ) : (
          <div /> /* keeps the grid aligned */
        )}
        {entityChoice && entityChoice !== "Individual" ? (
          <Field
            name="business_name"
            label="Business / entity name"
            error={fe.business_name}
            className="sm:col-span-2"
          />
        ) : null}
        <div className="flex flex-col gap-2 sm:col-span-2">
          <Label htmlFor="name_for_agreement" className="flex items-center gap-1.5">
            Exact name for your paperwork{" "}
            <span className="text-destructive">*</span>
            <button
              type="button"
              onClick={() => setShowAgreementHelp((v) => !v)}
              aria-expanded={showAgreementHelp}
              aria-label="What is this?"
              className="inline-flex text-muted-foreground hover:text-foreground"
            >
              <Info className="size-3.5" />
            </button>
          </Label>
          {showAgreementHelp ? (
            <p className="rounded-md bg-muted p-2 text-xs text-muted-foreground">
              This is the formal name used for documentation. Use the exact legal
              name — for example, a person&rsquo;s full name can be first and
              last name, or it can include a middle name or initial, such as
              &ldquo;Jane Quinn Doe,&rdquo; or &ldquo;Jane Q. Doe Revocable
              Trust&rdquo; or &ldquo;Acme Capital LLC.&rdquo;
            </p>
          ) : null}
          <Input
            id="name_for_agreement"
            name="name_for_agreement"
            aria-invalid={Boolean(fe.name_for_agreement) || undefined}
          />
          {fe.name_for_agreement ? (
            <p className="text-xs text-destructive">{fe.name_for_agreement}</p>
          ) : null}
        </div>
      </div>

      <h2 className="text-sm font-semibold">Mailing address</h2>
      <p className="-mt-1 text-xs text-muted-foreground">
        Your 1099 is delivered electronically whenever possible. If it can&apos;t
        be delivered electronically, it will be mailed to the address you provide
        here.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          name="mailing_address"
          label="Street"
          error={fe.mailing_address}
          className="sm:col-span-2"
        />
        <Field name="city" label="City" error={fe.city} />
        <Field name="state" label="State" error={fe.state} stateSelect />
        <Field name="zip_code" label="ZIP" error={fe.zip_code} zip />
      </div>

      <h2 className="text-sm font-semibold">Investment</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          name="investment_amount"
          label={
            defaults.min_investment
              ? `Amount (USD) — min $${Number(defaults.min_investment).toLocaleString()}`
              : "Amount (USD)"
          }
          type="number"
          step="0.01"
          min="0"
          error={fe.investment_amount}
        />
      </div>

      <h2 className="text-sm font-semibold">Funding</h2>
      <p className="-mt-1 text-xs text-muted-foreground">
        This helps us anticipate your incoming funds. You can change your mind
        later — just let us know.
      </p>
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">
            How will you send your funds?{" "}
            <span className="text-destructive">*</span>
          </span>
          <div className="flex gap-6 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="funding_type"
                value="wire"
                checked={fundingType === "wire"}
                onChange={() => setFundingType("wire")}
              />{" "}
              Wire
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="funding_type"
                value="check"
                checked={fundingType === "check"}
                onChange={() => setFundingType("check")}
              />{" "}
              Check
            </label>
          </div>
          {fe.funding_type ? (
            <p className="text-xs text-destructive">{fe.funding_type}</p>
          ) : null}
          {fundingType === "wire" ? (
            <Field
              name="funding_bank"
              label="What bank will the wire come from? *"
              placeholder="e.g. Chase, Wells Fargo"
              error={fe.funding_bank}
            />
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">
            Will the funds be sent under a different name than the one(s) listed
            above? <span className="text-destructive">*</span>
          </span>
          <p className="text-xs text-muted-foreground">
            For example, from your entity&apos;s account rather than your personal
            account, or from another person. If so, tell us the name so we can
            match your incoming funds.
          </p>
          <div className="flex gap-6 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="different_sender"
                value="no"
                checked={differentSender === "no"}
                onChange={() => setDifferentSender("no")}
              />{" "}
              No
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="different_sender"
                value="yes"
                checked={differentSender === "yes"}
                onChange={() => setDifferentSender("yes")}
              />{" "}
              Yes
            </label>
          </div>
          {fe.different_sender ? (
            <p className="text-xs text-destructive">{fe.different_sender}</p>
          ) : null}
          {differentSender === "yes" ? (
            <Field
              name="funding_sender_name"
              label="Name the funds will be sent from"
              error={fe.funding_sender_name}
            />
          ) : null}
        </div>
      </div>

      <h2 className="text-sm font-semibold">Notes</h2>
      <div className="flex flex-col gap-2">
        <Label htmlFor="lead_notes">
          Anything else we should know?{" "}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <textarea
          id="lead_notes"
          name="lead_notes"
          rows={3}
          maxLength={2000}
          className="w-full rounded-md border bg-background p-2 text-sm"
        />
      </div>

      <div className="mt-2 rounded-md border bg-muted/30 p-4 text-sm text-muted-foreground">
        After you submit, we&apos;ll follow up with wire or check
        instructions. We only ask which bank a wire is coming from; never
        enter account or routing numbers in this portal.
      </div>

      <div className="flex flex-col gap-2">
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" name="acknowledge_lender" className="mt-1" />
          <span>
            I acknowledge that the information I&apos;m providing is accurate
            and that submission does not guarantee participation until funds
            clear.
          </span>
        </label>
        {fe.acknowledge_lender ? (
          <p className="text-xs text-destructive">{fe.acknowledge_lender}</p>
        ) : null}
      </div>

      {state?.error ? (
        <Alert variant="destructive">
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      ) : null}

      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Submitting…" : "Submit"}
        </Button>
      </div>
    </form>
  );
}

function Readonly({
  label,
  value,
}: {
  label: string;
  value: string | null;
}) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-sm font-medium">{value || "—"}</p>
    </div>
  );
}

function Field({
  name,
  label,
  placeholder,
  error,
  className,
  type,
  step,
  min,
  stateSelect,
  zip,
}: {
  name: string;
  label: string;
  stateSelect?: boolean;
  zip?: boolean;
  placeholder?: string;
  error?: string;
  className?: string;
  type?: string;
  step?: string;
  min?: string;
}) {
  return (
    <div className={`flex flex-col gap-2 ${className ?? ""}`}>
      <Label htmlFor={name}>
        {label} <span className="text-destructive">*</span>
      </Label>
      {stateSelect ? (
        <StateSelect name={name} required ariaInvalid={Boolean(error)} />
      ) : zip ? (
        <ZipInput name={name} required ariaInvalid={Boolean(error)} />
      ) : (
        <Input
          id={name}
          name={name}
          type={type}
          step={step}
          min={min}
          placeholder={placeholder}
          aria-invalid={Boolean(error) || undefined}
        />
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
