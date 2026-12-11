import { Status } from "./app/settings/Status";
import "./app.css";
import {
  definePluginApp,
  type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import {
  IdentityForm,
  type FormPayload,
} from "./app/identity-form/IdentityForm";
import { RemoveConfirm } from "./app/identity-form/RemoveConfirm";
import { Settings } from "./app/settings/Settings";
export default definePluginApp((app) => {
  app.slots.pendingInteraction({
    id: "identity",
    component: (props: PluginPendingInteractionProps) =>
      (props.interaction.payload as unknown as FormPayload).action ===
      "remove" ? (
        <RemoveConfirm {...props} />
      ) : (
        <IdentityForm key={props.interaction.id} {...props} />
      ),
  });
  app.slots.settingsSection({ id: "status", component: Status });
  app.slots.settingsSection({
    id: "identities",
    title: "Identities",
    component: Settings,
  });
  app.slots.experimental_timelineRenderer({
    kind: "infisical/identity",
    component: ({ payload, Original }) => {
      const p = payload as { detail?: string };
      return p?.detail ? (
        <p className="text-xs text-muted-foreground">{p.detail}</p>
      ) : (
        <Original />
      );
    },
  });
});
