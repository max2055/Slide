export type CronJobStatus = 'success' | 'error' | 'running' | 'skipped' | 'timeout' | 'partial' | 'queued' | 'failed' | 'unknown' | 'cancelled';
type TargetDbType = 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';

export interface CronJobConfig {
  id: number; name: string; task_description: string; output_schema: Record<string, unknown> | null;
  cron_expr: string; enabled: boolean; task_type: 'script' | 'agent'; handler_key: string | null;
  owner_user_id?: number | null; principal_type?: 'user' | 'system-maintenance';
  resource_scope?: { version: 1; targetInstanceId: number | null; instanceIds: number[]; serverIds: number[]; networkDeviceIds: number[] } | null;
  identity_status?: 'bound' | 'owner-required'; identity_audit?: Record<string, unknown> | null;
  script_id: number | null; script_binding?: import('./script-policy.js').ScriptBinding | null;
  target_instance_id: number | null; timezone: string; description: string | null;
  last_run_at: string | null; next_run_at: string | null; last_result: string | null;
  timeout_seconds: number; retry_count: number; created_at: string; updated_at: string;
}

export interface CronJobLog {
  id: number; job_id: number; run_id?: string | null; started_at: string; finished_at: string | null;
  status: CronJobStatus; result_summary: string | null; error_message: string | null; result: string | null;
  execution_authority?: Record<string, unknown> | null; structured_result: Record<string, unknown> | null;
  tools_used: string[] | null; tool_events: any[] | null; usage: Record<string, number> | null;
  stop_reason: string | null; duration_ms: number | null; error_trace: string | null; partial_trace: string | null;
}

export interface CronJobParam { id: number; job_id: number; param_key: string; param_value: string | null; }
export interface CronScript { id: number; name: string; description: string | null; script_type: 'sql' | 'shell'; content: string; target_db_type: TargetDbType; created_at: string; updated_at: string; }
export interface CreateScriptInput { name: string; description?: string; content: string; target_db_type: TargetDbType; script_type?: 'sql' | 'shell'; }
export interface UpdateScriptInput { name?: string; description?: string; content?: string; target_db_type?: TargetDbType; script_type?: 'sql' | 'shell'; }
