import { useState } from "react";
import type { Identity } from "../../src/identity-rules";
import { RadioGroup, RadioGroupItem } from "../../components/ui/radio-group";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "../../components/ui/select";
import { Label } from "../../components/ui/label";
export function ScopeField({
  value,
  onChange,
  projects,
  currentProjectId,
}: {
  value: Identity["scope"];
  onChange: (v: Identity["scope"]) => void;
  projects: { id: string; name: string }[];
  currentProjectId?: string;
}) {
  const [choice, setChoice] = useState(
    value.kind === "global"
      ? "global"
      : value.projectId === currentProjectId
        ? "current"
        : "another",
  );
  const current = projects.find((p) => p.id === currentProjectId);
  return (
    <div className="space-y-2">
      <Label>Which bb projects can use it</Label>
      <RadioGroup
        aria-label="Which bb projects can use it"
        value={choice}
        onValueChange={(kind) => {
          setChoice(kind);
          onChange(
            kind === "global"
              ? { kind: "global" }
              : {
                  kind: "project",
                  projectId:
                    kind === "current"
                      ? currentProjectId!
                      : value.kind === "project"
                        ? value.projectId
                        : (projects[0]?.id ?? ""),
                },
          );
        }}
      >
        {currentProjectId && (
          <div className="flex gap-2">
            <RadioGroupItem id="scope-current" value="current" />
            <Label htmlFor="scope-current">
              This project: {current?.name ?? "Current project"}
            </Label>
          </div>
        )}
        <div className="flex gap-2">
          <RadioGroupItem id="scope-project" value="another" />
          <Label htmlFor="scope-project">Another project…</Label>
        </div>
        <div className="flex gap-2">
          <RadioGroupItem id="scope-global" value="global" />
          <Label htmlFor="scope-global">All projects</Label>
        </div>
      </RadioGroup>
      {choice === "another" && (
        <Select
          value={value.kind === "project" ? value.projectId : ""}
          onValueChange={(projectId) =>
            onChange({ kind: "project", projectId })
          }
        >
          <SelectTrigger aria-label="bb project">
            <SelectValue placeholder="Choose project" />
          </SelectTrigger>
          <SelectContent>
            {projects.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}
