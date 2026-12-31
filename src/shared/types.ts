export const POLICY_VERSION = 1 as const;
export const DAEMON_VERSION = "0.1.0";

export interface DaemonSettings {
  host: string;
  port: number;
}

export interface ShellPolicy {
  enabled: boolean;
  allow_shell: boolean;
  allowed_dirs: string[];
  confirm_patterns: string[];
  timeout_seconds: number;
  max_output_bytes: number;
}

export interface FilesPolicy {
  enabled: boolean;
  read_only: boolean;
  allowed_dirs: string[];
  max_file_bytes: number;
  confirm_overwrite?: boolean;
}

export interface ScreenshotPolicy {
  enabled: boolean;
}

export interface NotificationsPolicy {
  enabled: boolean;
}

export interface WindowControlPolicy {
  enabled: boolean;
  allowed_apps: string[];
  confirm_close: boolean;
}

export interface InputControlPolicy {
  enabled: boolean;
  confirm_type: boolean;
  confirm_click: boolean;
  allow_ydotool_fallback: boolean;
}

export interface Policy {
  version: typeof POLICY_VERSION;
  $comment?: string;
  daemon: DaemonSettings;
  shell: ShellPolicy;
  files: FilesPolicy;
  screenshot: ScreenshotPolicy;
  notifications: NotificationsPolicy;
  window_control: WindowControlPolicy;
  input_control: InputControlPolicy;
}

export type ErrorCode =
  | "unauthorized"
  | "method_not_allowed"
  | "invalid_json"
  | "invalid_request"
  | "payload_too_large"
  | "unknown_action"
  | "not_found"
  | "not_a_file"
  | "not_a_directory"
  | "invalid_path"
  | "path_outside_allowed_dirs"
  | "sensitive_path"
  | "policy_denied"
  | "command_denied"
  | "confirmation_denied"
  | "confirmation_unavailable"
  | "file_exists"
  | "file_too_large"
  | "exec_failed"
  | "io_error"
  | "window_not_found"
  | "forbidden_window"
  | "kwin_unavailable"
  | "input_unavailable"
  | "internal_error";

export interface ApiSuccess<T> {
  ok: true;
  result: T;
}

export interface ApiFailure {
  ok: false;
  error: string;
  code: ErrorCode;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export interface Capabilities {
  shell: boolean;
  files: boolean;
  screenshot: boolean;
  notifications: boolean;
  window_control: boolean;
  input_control: boolean;
}

export interface HealthResult {
  version: string;
  uptime_seconds: number;
  capabilities: Capabilities;
}

export interface ShellRunRequest {
  argv?: string[];
  command?: string;
  cwd?: string;
  timeout_seconds?: number;
}

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  output_truncated: boolean;
  duration_ms: number;
}

export interface FilesReadRequest {
  path: string;
}

export interface FilesReadResult {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  binary: boolean;
  bytes: number;
}

export interface FilesWriteRequest {
  path: string;
  content: string;
  overwrite?: boolean;
}

export interface FilesWriteResult {
  path: string;
  bytes_written: number;
  overwritten: boolean;
}

export interface FilesListRequest {
  path: string;
}

export interface FileEntry {
  name: string;
  size: number;
  modified: string;
  is_dir: boolean;
}

export interface FilesListResult {
  path: string;
  entries: FileEntry[];
}

export interface ScreenshotRequest {
  mode: "full" | "window" | "region";
}

export interface ScreenshotResult {
  path: string;
  mode: "full" | "window" | "region";
  mime: "image/png";
  bytes: number;
  thumbnail_base64: string;
}

export interface NotifyRequest {
  title: string;
  body: string;
  urgency?: "low" | "normal" | "critical";
}

export interface NotifyResult {
  delivered: true;
}

export interface WindowInfo {
  id: string;
  title: string;
  app_class: string;
  resource_name: string;
  pid: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  active: boolean;
  on_all_desktops: boolean;
}

export interface WindowsListResult {
  windows: WindowInfo[];
}

export interface WindowsActivateRequest {
  window_id: string;
}

export interface WindowsMoveRequest {
  window_id: string;
  x: number;
  y: number;
}

export interface WindowsResizeRequest {
  window_id: string;
  width: number;
  height: number;
}

export interface WindowsCloseRequest {
  window_id: string;
}

export interface WindowsActionResult {
  window_id: string;
  action: "activated" | "moved" | "resized" | "closed";
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface InputClickRequest {
  x: number;
  y: number;
  button?: "left" | "right" | "middle";
  double?: boolean;
}

export interface InputTypeRequest {
  text: string;
}

export interface InputKeyRequest {
  keys: string[];
}

export interface InputScrollRequest {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

export interface InputResult {
  action: "click" | "type" | "key" | "scroll";
  delivered: true;
  via: "portal" | "ydotool" | "clipboard-paste";
}
