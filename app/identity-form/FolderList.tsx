import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "../../components/ui/select";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Button } from "../../components/ui/button";
import { Label } from "../../components/ui/label";
import { normalizeFolder } from "../../src/identity-rules";
import type { Check } from "../../src/contracts";
export function FolderList({
  value,
  onChange,
  check,
  error,
  choices = [],
}: {
  value: string[];
  onChange: (v: string[]) => void;
  check?: Check;
  error?: string;
  choices?: string[];
}) {
  const change = (n: number, path: string) =>
    onChange(value.map((p, i) => (i === n ? path : p)));
  return (
    <fieldset id="secretPaths" tabIndex={-1} aria-describedby="folder-hint">
      <legend className="text-sm font-medium">Folders</legend>
      <p id="folder-hint" className="text-xs text-muted-foreground">
        Agents get the keys in these folders. / is the root folder only. Turn on
        “and subfolders” to include everything below a folder.
      </p>
      {value.map((p, n) => (
        <div key={n} className="my-2 flex flex-wrap items-center gap-2">
          <Input
            aria-label={`Folder ${n + 1}`}
            value={p.replace(/\/\*\*$/, "") || "/"}
            onChange={(e) =>
              change(n, e.target.value + (p.endsWith("/**") ? "/**" : ""))
            }
            className="min-w-24 flex-1 font-mono"
          />
          {choices.length > 0 && (
            <Select
              value={normalizeFolder(p)}
              onValueChange={(path) =>
                change(
                  n,
                  path +
                    (p.endsWith("/**") ? (path === "/" ? "**" : "/**") : ""),
                )
              }
            >
              <SelectTrigger
                aria-label={`Choose folder ${n + 1}`}
                className="w-auto"
              >
                <SelectValue placeholder="Choose folder" />
              </SelectTrigger>
              <SelectContent>
                {[...new Set([...choices, normalizeFolder(p)])].map(
                  (folder) => (
                    <SelectItem key={folder} value={folder}>
                      {folder}
                    </SelectItem>
                  ),
                )}
              </SelectContent>
            </Select>
          )}
          <Switch
            id={`recursive-${n}`}
            checked={p.endsWith("/**")}
            onCheckedChange={(v) =>
              change(
                n,
                normalizeFolder(p) +
                  (v ? (normalizeFolder(p) === "/" ? "**" : "/**") : ""),
              )
            }
          />
          <Label htmlFor={`recursive-${n}`}>and subfolders</Label>
          <Button
            type="button"
            variant="ghost"
            aria-label={`Remove folder ${n + 1}`}
            onClick={() => onChange(value.filter((_, i) => i !== n))}
          >
            Remove
          </Button>
          {check?.folders.find((f) => f.path === p) && (
            <span className="text-xs">
              {check.folders.find((f) => f.path === p)!.keyCount} keys
            </span>
          )}
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        onClick={() => onChange([...value, "/"])}
      >
        + Add folder
      </Button>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </fieldset>
  );
}
