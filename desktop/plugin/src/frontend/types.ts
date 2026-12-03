import type { PluginHostRecord } from "@termix-ssh/plugin-sdk/frontend";

export type Values = Record<string, unknown>;
export interface AppInfo {
  name: string;
  version: string;
}
export interface Profile {
  id: string;
  label: string;
  port: number;
  auth: string;
  remember: boolean;
  connected: boolean;
  connection_state?: string;
  connection_message?: string;
  termix_host_id?: string | number;
}
export interface FieldSpec {
  name: string;
  label: string;
  type: string;
  required?: boolean;
  default?: unknown;
  secret?: boolean;
  advanced?: boolean;
  options?: Array<string | { value: string; label: string }>;
  hint?: string;
  required_on_install?: boolean;
  min_length?: number;
  max_length?: number;
  minimum?: number;
  maximum?: number;
}
export interface ServiceSpec {
  id: string;
  label: string;
  fields: FieldSpec[];
}
export interface ClientSpec {
  id: string;
  label: string;
}
export interface Job {
  job_id: string;
  profile_id: string;
  operation: string;
  state: "running" | "succeeded" | "failed" | "stopped";
  progress?: {
    message?: string;
    progress?: number;
    task_id?: string;
    state?: string;
    user_code?: string;
    mode?: string;
  };
  result?: unknown;
  error?: { code?: string; message?: string } | string;
}
export interface ConnectionState {
  profiles: Profile[];
  busy: boolean;
  job?: Job | null;
}
export interface Bootstrap {
  version: string;
  profiles: Profile[];
  selected_profile_id: string | null;
  busy: boolean;
  job?: Job | null;
  services: ServiceSpec[];
  clients: ClientSpec[];
  oauth_providers?: ClientSpec[];
  warning?: string;
}
export interface Project extends Values {
  id: string;
  name: string;
  kind: string;
  state?: string;
  service?: string;
  product?: string;
  capabilities?: string[];
  information?: ProjectDetails;
}
export interface ProjectDetails extends Values {
  service?: string;
  data?: Values;
  project?: Project;
  fingerprint?: string;
  rows?: Array<[string, unknown]>;
  credentials?: Values;
}
export interface ProjectCatalog {
  projects: Project[];
  warnings?: string[];
  cached?: boolean;
  saved_at?: string;
  builtin_information?: Record<string, ProjectDetails>;
}
export interface ProjectCatalogState {
  catalog: ProjectCatalog;
  loading: boolean;
  load: () => Promise<void>;
  registerDirectory: (values: Values) => Promise<unknown>;
  forgetDirectory: (projectId: string) => Promise<unknown>;
}
export interface DeploymentPlan extends Values {
  preview_id: string;
  fingerprint: string;
  version: string;
  action: string;
  installed: boolean;
  changes?: Array<{ name: string; before?: unknown; after?: unknown }>;
  message?: string;
  remove_paths?: string[];
  retained_paths?: string[];
}
export type Tool =
  "terminal" | "metrics" | "files" | "services" | "containers" | "processes";
export interface WorkspaceActions {
  run: <T = unknown>(method: string, params?: Values) => Promise<T | undefined>;
  submit: (
    operation: string,
    params: Values,
    description: string,
    options?: { confirmed?: boolean },
  ) => Promise<void>;
  refresh: () => Promise<void>;
  openTool: (tool: Tool) => Promise<void>;
  notice: (message: string) => void;
  confirm: (description: string, title?: string) => Promise<boolean>;
  profile: Profile | null;
  busy: boolean;
  privacy: boolean;
  services: ServiceSpec[];
  clients: ClientSpec[];
  oauthProviders: ClientSpec[];
}
export interface MappedHost {
  profile_id: string;
  host: PluginHostRecord;
}
