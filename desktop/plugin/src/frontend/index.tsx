import { Boxes } from "lucide-react";
import {
  useShell,
  type ShellController,
  type TabProps,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import { Workspace } from "./Workspace";
import { DesktopLayout } from "./layout";
import "./styles.css";

function WorkspaceWithRegistry({
  app,
  shell,
  isVisible,
}: {
  app: TermixApp;
  shell: ShellController;
  isVisible: boolean;
}) {
  const tabTypes = shell.registries.useTabTypes();
  return <Workspace app={app} tabTypes={tabTypes} isVisible={isVisible} />;
}

function WorkspaceEntry({
  app,
  isVisible,
}: {
  app: TermixApp;
  isVisible: boolean;
}) {
  const shell = useShell();
  return shell ? (
    <WorkspaceWithRegistry app={app} shell={shell} isVisible={isVisible} />
  ) : null;
}

export function activate(app: TermixApp): void {
  const WorkspaceTab = ({ isVisible }: TabProps) => (
    <WorkspaceEntry app={app} isVisible={isVisible} />
  );
  app.registerTab("dashboard", WorkspaceTab, {
    icon: Boxes,
    titleKey: "workspace.title",
    singleton: true,
    hostless: true,
  });
  app.registerTab("local-linux-manager", WorkspaceTab, {
    icon: Boxes,
    titleKey: "workspace.title",
    singleton: true,
    hostless: true,
  });
  app.registerRailItem({
    id: "local-linux-manager",
    icon: Boxes,
    titleKey: "workspace.title",
    kind: "tab",
    permission: "use",
    hideable: false,
  });
  app.registerLayout({
    id: "linux-manager",
    label: "layout.name",
    component: () => <DesktopLayout app={app} />,
  });
}
