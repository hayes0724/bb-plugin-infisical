import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import type { FormPayload } from "./IdentityForm";
import { formFailureMessage } from "../shared/backend";
export function RemoveConfirm({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const p = interaction.payload as unknown as FormPayload,
    d = p.defaults;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <div className="space-y-4 text-sm">
      <p>
        Agents in <strong>{p.scopeLabel}</strong> lose access to{" "}
        {p.lastKeyCount === null || p.lastKeyCount === undefined
          ? "its keys"
          : `${p.lastKeyCount} keys`}{" "}
        in {d.secretPaths.join(", ")}.{" "}
        {d.gitMappings.length > 0
          ? `Git passwords for ${d.gitMappings.map((m) => m.match).join(", ")} stop working.`
          : ""}{" "}
        The stored Client Secret is deleted from this bb server.
      </p>
      <p className="text-muted-foreground">
        The identity still exists in Infisical. Revoke its Client Secret there
        if it may have leaked.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button
          autoFocus
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void cancel()}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await submit({ confirm: true });
            } catch (e) {
              setError(formFailureMessage(e, "Unable to remove. Try again."));
            } finally {
              setBusy(false);
            }
          }}
        >
          Remove {d.name}
        </Button>
      </div>
    </div>
  );
}
