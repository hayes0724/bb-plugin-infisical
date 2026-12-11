import { keyLabel, envName } from "../../src/identity-rules";
import { Input } from "../../components/ui/input";
import { Button } from "../../components/ui/button";
import { Label } from "../../components/ui/label";
import { RadioGroup, RadioGroupItem } from "../../components/ui/radio-group";
export function KeysFilter({
  value,
  onChange,
  names,
}: {
  value?: string[];
  onChange: (v: string[] | undefined) => void;
  names: string[];
}) {
  return (
    <details>
      <summary>
        Limit to specific keys (now:{" "}
        {value
          ? `${value.length} keys`
          : "all keys, including ones added later"}
        )
      </summary>
      <RadioGroup
        aria-label="Key filter"
        value={value ? "only" : "all"}
        onValueChange={(v) => onChange(v === "only" ? [] : undefined)}
        className="my-2"
      >
        <div className="flex items-center gap-2">
          <RadioGroupItem id="keys-all" value="all" />
          <Label htmlFor="keys-all">All keys</Label>
        </div>
        <div className="flex items-center gap-2">
          <RadioGroupItem id="keys-only" value="only" />
          <Label htmlFor="keys-only">Only these keys</Label>
        </div>
      </RadioGroup>
      {value && (
        <>
          <div className="flex flex-wrap gap-2">
            {names.map((n) => (
              <label key={n} className="text-xs">
                <input
                  type="checkbox"
                  checked={value.some((k) => envName(k) === envName(n))}
                  onChange={(e) =>
                    onChange(
                      e.target.checked
                        ? [...value, n]
                        : value.filter((k) => envName(k) !== envName(n)),
                    )
                  }
                />
                {keyLabel(n)}
              </label>
            ))}
          </div>
          {value.map((n, i) => (
            <div key={i} className="my-2 flex gap-2">
              <Input
                aria-label={`Key ${i + 1}`}
                value={n}
                onChange={(e) =>
                  onChange(value.map((k, j) => (i === j ? e.target.value : k)))
                }
              />
              <Button
                type="button"
                variant="ghost"
                onClick={() => onChange(value.filter((_, j) => j !== i))}
              >
                Remove key
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            onClick={() => onChange([...value, ""])}
          >
            + Add key
          </Button>
          {names.length > 0 &&
            value.some(
              (k) => !names.some((n) => envName(n) === envName(k)),
            ) && (
              <p className="text-xs text-warning">
                Some selected keys were not found in the checked folders.
              </p>
            )}
        </>
      )}
    </details>
  );
}
