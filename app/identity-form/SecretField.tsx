import { useState } from "react";
import { Input } from "../../components/ui/input";
import { Button } from "../../components/ui/button";
import { Field } from "./Field";
export function SecretField({
  value,
  onChange,
  editing,
  error,
  reopened,
}: {
  value: string;
  onChange: (v: string) => void;
  editing: boolean;
  error?: string;
  reopened: boolean;
}) {
  const [reveal, setReveal] = useState(false);
  return (
    <Field
      id="clientSecret"
      label="Client Secret"
      error={error}
      hint={
        reopened
          ? "Paste the Client Secret again; it isn't kept after a failed save."
          : editing
            ? "A secret is stored. Leave this empty to keep it, or paste a new one to replace it."
            : "At least 16 characters. Paste it from Infisical. It must not appear in any other field."
      }
    >
      <div className="flex gap-2">
        <Input
          id="clientSecret"
          name="clientSecret"
          type={reveal ? "text" : "password"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={editing ? "Stored. Leave empty to keep" : ""}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={!!error}
          aria-describedby={`clientSecret-hint${error ? " clientSecret-error" : ""}`}
        />
        <Button
          type="button"
          variant="outline"
          aria-label={reveal ? "Hide Client Secret" : "Show Client Secret"}
          aria-pressed={reveal}
          onClick={() => setReveal(!reveal)}
        >
          {reveal ? "Hide" : "Show"}
        </Button>
      </div>
    </Field>
  );
}
