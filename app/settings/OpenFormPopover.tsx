import { useState, type ReactNode } from "react";
import {
  experimental_useSidebarThreads,
  useBbNavigate,
  useRpc,
  experimental_copyToClipboard,
} from "@get-bb/plugin-sdk/app";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  PopoverAnchor,
} from "../../components/ui/popover";
import { Button } from "../../components/ui/button";
import { contract } from "../../src/contracts";
export function OpenFormPopover({
  action,
  name,
  label,
  controlledOpen,
  onOpenChange,
  anchor,
}: {
  action: "add" | "update" | "remove";
  name?: string;
  label: string;
  controlledOpen?: boolean;
  onOpenChange?: (v: boolean) => void;
  anchor?: ReactNode;
}) {
  const threads = experimental_useSidebarThreads(),
    navigate = useBbNavigate(),
    rpc = useRpc<typeof contract>();
  const [localOpen, setLocalOpen] = useState(false),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (v: boolean) => {
    setLocalOpen(v);
    onOpenChange?.(v);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {anchor ? (
        <PopoverAnchor asChild>{anchor}</PopoverAnchor>
      ) : (
        <PopoverTrigger asChild>
          <Button variant={action === "remove" ? "ghost" : "outline"} size="sm">
            {label}
          </Button>
        </PopoverTrigger>
      )}
      <PopoverContent className="w-80">
        <p className="mb-2 text-sm font-medium">Open form in a thread</p>
        <div className="max-h-64 space-y-1 overflow-auto">
          {threads.status === "loading" && (
            <p role="status">Loading threads…</p>
          )}
          {threads.status === "error" && (
            <p role="alert">Could not load threads. Copy the command below.</p>
          )}
          {[...threads.threads]
            .filter((t) => !t.isArchived && !t.isHidden)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 15)
            .map((t) => (
              <Button
                key={t.id}
                type="button"
                variant="ghost"
                className="w-full justify-start truncate"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await rpc.call("identity.openForm", {
                      action,
                      ...(name ? { name } : {}),
                      threadId: t.id,
                    });
                    if (r.busy) {
                      setMessage("Finish or cancel the open form first");
                      return;
                    }
                    setOpen(false);
                    navigate.toThread(r.threadId);
                  } catch {
                    setMessage(
                      "Could not open the form. Copy the command below.",
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t.displayTitle}
              </Button>
            ))}
        </div>
        <Button
          type="button"
          className="mt-2"
          variant="outline"
          onClick={async () => {
            try {
              const copied = await experimental_copyToClipboard({
                text: `bb infisical identity ${action}${name ? " " + name : ""}`,
              });
              setMessage(
                copied
                  ? "Command copied"
                  : `bb infisical identity ${action}${name ? " " + name : ""}`,
              );
            } catch {
              setMessage(
                `bb infisical identity ${action}${name ? " " + name : ""}`,
              );
            }
          }}
        >
          Copy command
        </Button>
        <p role="status" className="mt-2 text-xs">
          {message}
        </p>
      </PopoverContent>
    </Popover>
  );
}
