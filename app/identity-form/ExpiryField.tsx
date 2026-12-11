import {
  calendarDateKey,
  parseExpiryDate,
  formatExpiryDate,
  daysUntilExpiry,
  expiryAfterDays,
} from "../../src/expiry";
import { useState } from "react";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "../../components/ui/popover";
import { Calendar } from "../../components/ui/calendar";
import { Button } from "../../components/ui/button";
import { Field } from "./Field";
export function ExpiryField({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(value ? "date" : "never");
  return (
    <Field
      id="expiry"
      label="Client Secret expires"
      hint={
        value === null
          ? "Use this only if the Client Secret TTL in Infisical is 0. bb won't send reminders."
          : "Match the Client Secret TTL you set in Infisical. bb reminds you 14 days before and on the day."
      }
    >
      <ToggleGroup
        id="expiry"
        type="single"
        value={choice}
        onValueChange={(v) => {
          if (!v) return;
          setChoice(v);
          if (v === "never") onChange(null);
          else if (v !== "date") onChange(expiryAfterDays(Number(v)));
          else {
            if (!value) onChange(calendarDateKey(new Date()));
            setOpen(true);
          }
        }}
        aria-label="Client Secret expires"
      >
        {[
          ["never", "Never"],
          ["30", "30 days"],
          ["90", "90 days"],
          ["365", "1 year"],
          ["date", "Date…"],
        ].map(([v, label]) => (
          <ToggleGroupItem key={v} value={v}>
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {choice === "date" && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="outline">
              Choose date
            </Button>
          </PopoverTrigger>
          <PopoverContent>
            <Calendar
              mode="single"
              selected={value ? parseExpiryDate(value) : undefined}
              onSelect={(d) => {
                if (d) {
                  onChange(calendarDateKey(d));
                  setOpen(false);
                }
              }}
            />
          </PopoverContent>
        </Popover>
      )}
      {value && <p className="text-xs">{formatExpiryDate(value)}</p>}
      {value && daysUntilExpiry(value)! < 0 && (
        <p role="status" className="text-xs text-warning">
          This date has passed; Infisical has probably revoked the secret.
        </p>
      )}
    </Field>
  );
}
