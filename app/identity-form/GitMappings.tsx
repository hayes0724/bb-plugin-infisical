import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "../../components/ui/select";
import { keyLabel } from "../../src/identity-rules";
import { Input } from "../../components/ui/input";
import { Button } from "../../components/ui/button";
import type { Identity } from "../../src/identity-rules";
export function GitMappings({
  value,
  onChange,
  names,
}: {
  value: Identity["gitMappings"];
  onChange: (v: Identity["gitMappings"]) => void;
  names: string[];
}) {
  return (
    <details id="gitMappings" tabIndex={-1}>
      <summary>Git credentials ({value.length})</summary>
      <p className="my-2 text-xs text-muted-foreground">
        When git asks for a password for a matching host/owner, use this key.
        Run bb infisical doctor --install-git-helper once per machine.
      </p>
      {value.map((m, n) => (
        <div key={n} className="my-2 grid gap-2 sm:grid-cols-3">
          {(["match", "key", "username"] as const).map((k) => (
            <label key={k} className="text-xs">
              {k === "match"
                ? "Host / owner"
                : k === "key"
                  ? "Key"
                  : "Username"}
              {k === "key" && names.length > 0 ? (
                <Select
                  value={m.key}
                  onValueChange={(key) =>
                    onChange(value.map((r, i) => (i === n ? { ...r, key } : r)))
                  }
                >
                  <SelectTrigger aria-label={`key ${n + 1}`}>
                    <SelectValue placeholder="Choose key" />
                  </SelectTrigger>
                  <SelectContent>
                    {[...new Set([...names, ...(m.key ? [m.key] : [])])].map(
                      (name) => (
                        <SelectItem key={name} value={name}>
                          {keyLabel(name)}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label={`${k} ${n + 1}`}
                  value={m[k]}
                  list={k === "key" ? "discovered-keys" : undefined}
                  placeholder={
                    k === "match"
                      ? "github.com/owner"
                      : k === "username"
                        ? "x-access-token"
                        : ""
                  }
                  onChange={(e) =>
                    onChange(
                      value.map((r, i) =>
                        i === n ? { ...r, [k]: e.target.value } : r,
                      ),
                    )
                  }
                />
              )}
            </label>
          ))}
          <Button
            type="button"
            variant="ghost"
            onClick={() => onChange(value.filter((_, i) => i !== n))}
          >
            Remove mapping
          </Button>
        </div>
      ))}
      <datalist id="discovered-keys">
        {names.map((n) => (
          <option key={n} value={n}>
            {keyLabel(n)}
          </option>
        ))}
      </datalist>
      <Button
        type="button"
        variant="outline"
        onClick={() =>
          onChange([
            ...value,
            { match: "", key: "", username: "x-access-token" },
          ])
        }
      >
        + Add mapping
      </Button>
    </details>
  );
}
