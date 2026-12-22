export type OperationsActionExecute = { "approvalId": string; "requestKey": string; };
export type OperationsEmptyCommand = {  };
export type OperationsPlanDiscovery = { "planId"?: string; "investigationId"?: string; "state"?: "draft" | "pending_approval" | "approved" | "rejected" | "expired" | "superseded"; "limit"?: number; "cursor"?: string; };
export type OperationsTrustedDraft = { "investigationId": string; "resultVersion": number; "targetId": number; "impact": string; };
export type OperationsManualCaseBinding = { "investigationId": string; "resultVersion": number; "expectedVersion": number; "version": number; "contentHash": string; "applicabilityConfirmed": true; };
export type OperationsCaseCandidate = { "investigationId": string; "resultVersion": number; "content": { "title": string; "symptoms": string; "faultType": string; "confirmedCause": string; "actions": string; "actualEffect": string; "counterexamples": string; }; "applicability": { "conditions": string; "productVersion": string; "resourceVersion": string; }; "validUntil": string; "humanConfirmed": true; };
export type OperationsCaseRevision = { "expectedRevision": number; "candidate": { "investigationId": string; "resultVersion": number; "content": { "title": string; "symptoms": string; "faultType": string; "confirmedCause": string; "actions": string; "actualEffect": string; "counterexamples": string; }; "applicability": { "conditions": string; "productVersion": string; "resourceVersion": string; }; "validUntil": string; "humanConfirmed": true; }; };
export type OperationsCaseReview = { "expectedRevision": number; "version": number; "contentHash": string; "decision": "approved" | "rejected"; "note": string; };
export type OperationsCaseTransition = { "expectedRevision": number; };
export type OperationsCaseWithdrawal = { "expectedRevision": number; "reason": string; };
export type OperationsCaseSearch = { "state"?: "draft" | "pending_review" | "published" | "expired" | "withdrawn"; "query"?: string; "faultType"?: string; "resourceType"?: "instance" | "server" | "network_device"; "productVersion"?: string; "resourceVersion"?: string; "limit"?: number; "cursor"?: string; };
export type OperationsBaselineInput = { "resource": { "type": "instance" | "server" | "network_device"; "id": number; }; "metric": string; "dimensions": Record<string, string>; "mode": "daily" | "weekly"; "staticThreshold"?: { "operator": ">" | "<"; "value": number; }; };
export type OperationsResourceRef = { "type": "instance" | "server" | "network_device"; "id": number; };
export type OperationsRelationInput = { "source": { "type": "instance" | "server" | "network_device"; "id": number; }; "target": { "type": "instance" | "server" | "network_device"; "id": number; }; "relationType": "runs_on" | "replicates_to" | "depends_on" | "connected_to" | "serves"; "evidence": Array<{ "id": string; "version": number; "hash": string; "validUntil": string; }>; "observedAt": string; "validFrom": string; "validUntil": (string | null); "origin": "manual" | "collector" | "model"; };
export type OperationsRelationRevision = { "evidence": Array<{ "id": string; "version": number; "hash": string; "validUntil": string; }>; "observedAt": string; "validFrom": string; "validUntil": (string | null); "origin": "manual" | "collector" | "model"; "expectedVersion": number; };
export type OperationsRelationTransition = { "expectedVersion": number; "action": "confirm" | "withdraw"; "reason"?: string; };
export type OperationsPlanContent = { "schemaVersion": 1; "investigationId": string; "resultVersion": number; "target": { "type": "server"; "id": number; }; "tool": { "name": "restart_demo_service"; "version": string; "hash": string; }; "parameters": { "unit": "slide-action-demo.service"; }; "evidence": Array<{ "id": string; "version": number; "hash": string; "validUntil": string; }>; "relations": Array<{ "id": string; "version": number; "hash": string; "validUntil": string; }>; "baselines": Array<{ "id": string; "version": number; "hash": string; "validUntil": string; }>; "preconditions": Array<{ "kind": string; "expected": string; }>; "risk": "low" | "medium" | "high" | "critical"; "impact": string; "policyVersion": string; "validFrom": string; "validUntil": string; "verifier": { "id": string; "version": string; "definitionHash": string; "beforeSeconds": 120; "readinessSeconds": 60; "observationSeconds": 300; "intervalSeconds": 10; "maxExtraRestarts": 0; "requireAllHealthy": true; }; "rollback": { "capability": "none"; "description": string; }; "author": { "kind": "user" | "service"; "id": number; }; "requester": { "kind": "user" | "service"; "id": number; }; };
export type OperationsPlanProposal = { "content": Record<string, unknown>; "lifetimeMs"?: number; };
export type OperationsPlanRevision = { "content": Record<string, unknown>; "lifetimeMs"?: number; "expectedVersion": number; };
export type OperationsPlanVersion = { "expectedVersion": number; };
export type OperationsPlanReview = { "expectedVersion": number; "approvalId": string; "action": "approve" | "reject"; "note"?: string; };
export type OperationsAttentionInput = { "observedAt": string; "resources": Array<{ "type": "instance" | "server" | "network_device"; "id": number; }>; };
export type OperationsAttentionOverride = { "expectedVersion": number; "reason": string; "partitions": Array<Array<string>>; };
export type HertzBeatCapabilities = { "configured"?: boolean; "managedInventory"?: boolean; "uiOrigin"?: string; };
export type HertzBeatMetricProfile = { "source": "hertzbeat"; "profileVersion": 1; "viewerOrigin"?: string; "metrics": Array<{ "id": string; "label": string; "unit": (string | null); "valueType": ("number" | "state"); "dimension": ({ "id": string; "label": string; } | null); "history": boolean; }>; "groups"?: Array<{ "id": string; "label": string; "columns": Array<{ "id": string; "label": string; "unit": (string | null); "type": ("number" | "text"); "historyMetricId"?: string; }>; }>; "catalogRevision"?: string; "monitor"?: { "id": number; "name": (string | null); "intervalSeconds": (number | null); "cronExpression"?: (string | null); "status": ("up" | "down" | "paused" | "unknown"); "instance"?: (string | null); "labels"?: Array<{ "name": string; "value": string; }>; "annotations"?: Array<{ "name": string; "value": string; }>; "description"?: (string | null); "createdAt"?: (string | null); "updatedAt"?: (string | null); }; };
export type HertzBeatMetricQuery = ({ "operation": "latest"; "metricId": string; } | { "operation": "latest-group"; "metricId": string; "catalogRevision"?: string; } | { "operation": "history"; "metricId": string; "range": ("30m" | "1h" | "6h" | "1d" | "1w" | "4w" | "12w"); "catalogRevision"?: string; });
export type HertzBeatMetricResult = { "code": 0; "data": ({ "operation": "latest"; "status": ("available" | "empty" | "stale" | "unknown"); "metricId": string; "time": (number | null); "staleAfterMs": (number | null); "rows": Array<{ "dimension": (string | null); "value": (number | string | null); }>; } | { "operation": "latest-group"; "status": ("available" | "empty" | "stale" | "unknown"); "metricId": string; "time": (number | null); "staleAfterMs": (number | null); "rows": Array<{ "dimension": (string | null); "values": Array<(number | string | null)>; }>; "truncated"?: boolean; } | { "operation": "history"; "status": ("available" | "empty"); "metricId": string; "series": Array<{ "dimension": (string | null); "points": Array<{ "time": number; "value": (number | null); "min"?: number; "max"?: number; }>; }>; }); };
export type HertzBeatMonitoringSummary = { "items": Array<({ "source": "none"; "id": number; } | { "source": "hertzbeat"; "id": number; "task": ("up" | "down" | "paused" | "unknown"); "sample": ("fresh" | "stale" | "empty" | "unknown"); "sampleAt": (number | null); "alert": ("firing" | "clear" | "unknown"); })>; };
export type HertzBeatMonitoringSummaryQuery = { "ids": Array<number>; };
export type HertzBeatResourceSummary = { "monitorId": (number | null); "app": (string | null); "syncStatus": ("none" | "creating" | "synced" | "remote_missing" | "sync_failed"); "ownership": ("managed" | "adopted" | "none"); "collectionInterval": number; "monitorHost": (string | null); "monitorPort": (number | null); "lastError": (string | null); };
export type HertzBeatTier2MonitorItem = { "id": number; "name": string; "app": string; "category": string; "instance": (string | null); "status": ("up" | "down" | "paused" | "unknown"); "intervals": (number | null); "labels": Array<{ "key": string; "value": string; }>; "updatedAt": (string | null); };
export type HertzBeatTier2Summary = { "configured": boolean; "total": number; "available": number; "unavailable": number; "paused": number; "categories": Array<{ "category": string; "total": number; "available": number; "unavailable": number; "paused": number; }>; "apps": Array<{ "app": string; "category": string; "total": number; "available": number; "unavailable": number; "paused": number; }>; };
export type HertzBeatTier2MonitorList = { "configured": boolean; "items": Array<{ "id": number; "name": string; "app": string; "category": string; "instance": (string | null); "status": ("up" | "down" | "paused" | "unknown"); "intervals": (number | null); "labels": Array<{ "key": string; "value": string; }>; "updatedAt": (string | null); }>; "total": number; "page": number; "pageSize": number; "truncated": boolean; };
export type HertzBeatTier2MonitorMetrics = { "source": "hertzbeat"; "profileVersion": 1; "monitor": { "id": number; "name": string; "app": string; "category": string; "instance": (string | null); "status": ("up" | "down" | "paused" | "unknown"); "intervals": (number | null); "labels": Array<{ "key": string; "value": string; }>; "updatedAt": (string | null); }; "groups": Array<{ "id": string; "label": string; "columns": Array<{ "id": string; "label": string; "unit": (string | null); "type": ("number" | "text"); "historyMetricId"?: string; }>; }>; "catalogRevision": string; };
export type HertzBeatTier2MetricQuery = { "operation": "latest-group"; "metricId": string; "catalogRevision"?: string; };
export type HertzBeatTier2MetricResult = { "code": 0; "data": { "operation": "latest-group"; "status": ("available" | "empty" | "stale" | "unknown"); "metricId": string; "time": (number | null); "staleAfterMs": (number | null); "rows": Array<{ "dimension": (string | null); "values": Array<(number | string | null)>; }>; "truncated"?: boolean; }; };
export type DatabaseLogAvailability = { "hasHistory": boolean; "source": ("mysql_error" | "pg_log" | null); "sourceStatus": ("available" | "not-configured" | "connection-unavailable" | "source-forbidden" | "source-unavailable" | "unknown"); };
export type HertzBeatEventListQuery = { "kind"?: ("alert" | "group" | "unmapped"); "status"?: ("open" | "resolved"); "groupStatus"?: ("open" | "resolved"); "resource"?: string; "from"?: string; "to"?: string; "offset"?: number; "limit"?: number; };
export type HertzBeatEventList = { "enabled": boolean; "sourceId": (string | null); "upstreamStatus": ("fresh" | "stale" | "unavailable" | "disabled"); "lastSuccessAt": (number | null); "lastCompleteAt"?: (number | null); "scanStatus"?: ("complete" | "incomplete" | "unavailable"); "items": Array<{ "id": number; "title": string; "status": ("firing" | "resolved" | "unknown" | "pending"); "sourceStatus": ("firing" | "resolved" | "unknown"); "startedAt": number; "activeAt": (number | null); "endedAt": (number | null); "lastSeenAt": number; "sourceHref"?: string; "resource": (({ "type": ("instance" | "server" | "network_device" | "platform"); "id": number; } | { "type": "tier2_monitor"; "id": number; "app"?: string; }) | null); "severity": ("emergency" | "critical" | "warning" | "info" | null); "kind": ("alert" | "group"); "memberCount"?: number; "members"?: Array<{ "id": number; "title": string; "status": ("firing" | "resolved" | "unknown" | "pending"); "sourceStatus": ("firing" | "resolved" | "unknown"); "startedAt": number; "activeAt": (number | null); "endedAt": (number | null); "lastSeenAt": number; "sourceHref"?: string; "resource": (({ "type": ("instance" | "server" | "network_device" | "platform"); "id": number; } | { "type": "tier2_monitor"; "id": number; "app"?: string; }) | null); "severity": ("emergency" | "critical" | "warning" | "info" | null); "investigationId"?: string; "investigationStatus"?: string; "kind": "alert"; }>; "upstreamId"?: number; "ruleId"?: (number | null); "mappingIssue"?: ("monitor_unverified" | "binding_changed" | "rule_unmapped"); "investigationBlock"?: ("resource_limit" | "snapshot_limit" | "platform" | "tier2"); "investigationId"?: string; "investigationStatus"?: string; }>; "nextOffset": (number | null); "total"?: number; };
export type HertzBeatEventItem = { "id": number; "title": string; "status": ("firing" | "resolved" | "unknown" | "pending"); "sourceStatus": ("firing" | "resolved" | "unknown"); "startedAt": number; "activeAt": (number | null); "endedAt": (number | null); "lastSeenAt": number; "sourceHref"?: string; "resource": (({ "type": ("instance" | "server" | "network_device" | "platform"); "id": number; } | { "type": "tier2_monitor"; "id": number; "app"?: string; }) | null); "severity": ("emergency" | "critical" | "warning" | "info" | null); "kind": ("alert" | "group"); "memberCount"?: number; "members"?: Array<{ "id": number; "title": string; "status": ("firing" | "resolved" | "unknown" | "pending"); "sourceStatus": ("firing" | "resolved" | "unknown"); "startedAt": number; "activeAt": (number | null); "endedAt": (number | null); "lastSeenAt": number; "sourceHref"?: string; "resource": (({ "type": ("instance" | "server" | "network_device" | "platform"); "id": number; } | { "type": "tier2_monitor"; "id": number; "app"?: string; }) | null); "severity": ("emergency" | "critical" | "warning" | "info" | null); "investigationId"?: string; "investigationStatus"?: string; "kind": "alert"; }>; "upstreamId"?: number; "ruleId"?: (number | null); "mappingIssue"?: ("monitor_unverified" | "binding_changed" | "rule_unmapped"); "investigationBlock"?: ("resource_limit" | "snapshot_limit" | "platform" | "tier2"); "investigationId"?: string; "investigationStatus"?: string; };
export type HertzBeatInvestigationLaunch = { "id": string; "investigationId": string; "requestId": string; "status": string; };
export type HertzBeatIntegrationIncidentItem = { "id": number; "sourceId": string; "incidentKind": ("upstream_unavailable" | "auth_failed" | "sync_stale" | "sync_incomplete" | "warehouse_unavailable"); "status": ("active" | "resolved"); "severity": ("critical" | "warning"); "reasonCode": string; "summary": string; "firstSeenAt": number; "lastSeenAt": number; "resolvedAt": (number | null); "resolutionCode": ("RECOVERED" | "INTEGRATION_DISABLED" | "SOURCE_CHANGED" | null); "occurrenceCount": number; "consecutiveFailures": number; };
export type HertzBeatIntegrationIncidentListQuery = { "status"?: ("active" | "resolved" | "all"); "limit"?: number; "offset"?: number; };
export type HertzBeatIntegrationIncidentList = { "enabled": boolean; "sourceId": (string | null); "activeCount": number; "resolvedCount": number; "total": number; "items": Array<{ "id": number; "sourceId": string; "incidentKind": ("upstream_unavailable" | "auth_failed" | "sync_stale" | "sync_incomplete" | "warehouse_unavailable"); "status": ("active" | "resolved"); "severity": ("critical" | "warning"); "reasonCode": string; "summary": string; "firstSeenAt": number; "lastSeenAt": number; "resolvedAt": (number | null); "resolutionCode": ("RECOVERED" | "INTEGRATION_DISABLED" | "SOURCE_CHANGED" | null); "occurrenceCount": number; "consecutiveFailures": number; }>; "nextOffset": (number | null); };
export type PlatformStatus = { "liveness": { "state": ("up" | "down" | "paused" | "stale" | "unknown" | "unconfigured"); "checkedAt": (number | null); "lastSuccessAt": (number | null); }; "readiness": { "state": ("up" | "down" | "paused" | "stale" | "unknown" | "unconfigured"); "checkedAt": (number | null); "lastSuccessAt": (number | null); }; "agent": { "state": ("running" | "standby" | "unknown"); "checkedAt": (number | null); }; "websocket": { "state": ("listening" | "not_listening" | "unknown"); "checkedAt": (number | null); }; "queue": { "state": ("idle" | "waiting" | "attention" | "unknown"); "checkedAt": (number | null); "ready": (number | null); "deadLetter": (number | null); "expiredLeases": (number | null); "oldestReadyWaitMs": (number | null); }; "sync": { "state": ("fresh" | "stale" | "unavailable" | "unknown" | "unconfigured"); "checkedAt": (number | null); "lastSuccessAt": (number | null); "lagMs": (number | null); }; };
export type PlatformSelfCheck = { "checkedAt": string; "checks": Array<{ "id": string; "label": string; "category": string; "status": ("pass" | "warn" | "fail" | "deferred"); "severity": ("info" | "minor" | "major" | "critical"); "summary": string; "recommendation"?: string; }>; };
export type EventInvestigationResponse = { "investigation": (null | { "id": string; "title": string; "state": ("not_started" | "running" | "completed" | "insufficient" | "failed"); "conclusion": (string | null); "recommendation": (string | null); "updatedAt": string; "version": (number | null); }); };
export type EventInvestigationsResponse = { "items": Array<{ "eventId": number; "investigation": (null | { "id": string; "title": string; "state": ("not_started" | "running" | "completed" | "insufficient" | "failed"); "conclusion": (string | null); "recommendation": (string | null); "updatedAt": string; "version": (number | null); }); }>; };
// Generated investigation contract baseline; routes are not implemented by these types.
import type { ProjectionFrame } from '../../../../packages/agent-core/src/message-projection.ts';

export type InvestigationSubject = ({ "kind": "resource"; "resource": { "type": ("instance" | "server" | "network_device"); "id": number; }; } | { "kind": "platform"; "component": string; "releaseId"?: string; });
export type InvestigationRun = ({ "state": ("running" | "completed" | "failed" | "cancelled" | "timed_out"); "resolution"?: "known"; } | { "state": "partial"; "resolution"?: ("known" | "outcome_unknown"); });
export type InvestigationLifecycle = ("open" | "waiting" | "closed" | "archived");
export type InvestigationProblemStatus = ("unconfirmed" | "in_progress" | "resolved" | "not_applicable");
export type InvestigationExecutionState = ("running" | "completed" | "failed" | "cancelled" | "timed_out" | "partial" | "queued" | "unknown");
export type InvestigationStates = { "execution": ("running" | "completed" | "failed" | "cancelled" | "timed_out" | "partial" | "queued" | "unknown"); "lifecycle": ("open" | "waiting" | "closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); };
export type InvestigationErrorCode = ("INVESTIGATION_INPUT_INVALID" | "INVESTIGATION_OPERATION_FORBIDDEN" | "INVESTIGATION_NOT_FOUND" | "INVESTIGATION_ACTIVE_REQUEST" | "INVESTIGATION_SESSION_ALREADY_LINKED" | "INVESTIGATION_PROVIDER_UNKNOWN" | "VERSION_CONFLICT" | "IDEMPOTENCY_PAYLOAD_MISMATCH" | "PROFILE_SUBJECT_UNSUPPORTED" | "INVESTIGATION_BUDGET_EXHAUSTED" | "INVESTIGATION_RATE_LIMITED" | "INVESTIGATION_QUEUE_UNAVAILABLE" | "EVIDENCE_EXPIRED");
export type InvestigationRecoveryReason = ("MODEL_OUTCOME_UNKNOWN" | "LEASE_LOST" | "AUTHORITY_REVOKED" | "SOURCE_COMMIT_MISMATCH" | "EVIDENCE_MISSING");
export type InvestigationRecoveryVerification = { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; };
export type InvestigationClosure = { "lifecycle": ("closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "verification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }; };
export type InvestigationRootCauseVerification = ({ "status": "unverified"; } | { "status": "supported"; "evidenceIds": Array<string>; } | { "status": "human_confirmed"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; } | { "status": "experimentally_verified"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; });
export type InvestigationResult = { "schemaVersion": 2; "subject": ({ "kind": "resource"; "resource": { "type": ("instance" | "server" | "network_device"); "id": number; }; } | { "kind": "platform"; "component": string; "releaseId"?: string; }); "summary": string; "facts": Array<{ "statement": string; "evidenceIds": Array<string>; }>; "hypotheses": Array<{ "statement": string; "status": ("supported" | "refuted" | "unknown"); "supportingEvidenceIds": Array<string>; "contradictingEvidenceIds": Array<string>; }>; "claims": Array<{ "statement": string; "kind": ("fact" | "inference"); "supportingEvidenceIds": Array<string>; "contradictingEvidenceIds": Array<string>; }>; "rootCauseVerification": ({ "status": "unverified"; } | { "status": "supported"; "evidenceIds": Array<string>; } | { "status": "human_confirmed"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; } | { "status": "experimentally_verified"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }); "unresolvedQuestions": Array<string>; "recommendations": Array<{ "action": string; "priority": ("low" | "medium" | "high" | "critical"); }>; "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "recoveryVerification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }; "execution"?: { "state": string; "stopReason": string; "reasonCode": string; "source": ("runtime" | "tool_receipt" | "checkpoint" | "legacy"); "dispatchStatus"?: ("not_sent" | "dispatched" | "unknown"); }; "provenance": { "modelVersion": string; "promptVersion": string; "toolVersions": Record<string, string>; "providerId"?: number; "routeVersion"?: string; "inputHash"?: string; "runtimeRunId"?: string; "usageStatus": ("available" | "unavailable" | "partial"); }; "createdAt": string; };
export type OperationalEvent = { "schemaVersion": 1; "id": string; "source": string; "sourceEventId": string; "kind": string; "subject": ({ "kind": "resource"; "resource": { "type": ("instance" | "server" | "network_device"); "id": number; }; } | { "kind": "platform"; "component": string; "releaseId"?: string; }); "occurredAt": string; "receivedAt": string; "severity": ("info" | "warning" | "error" | "critical"); "summary": string; "correlationId"?: string; "releaseId"?: string; "commitSha"?: string; "origin": ("user_operation" | "collector" | "workflow" | "investigation_engine"); "rawRef"?: string; };
export type InvestigationStreamEvent = ({ "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "requestId": string; "type": "request.accepted"; "payload": { "jobId": string; "version": number; }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "run.started"; "payload": {  }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "parts.operation"; "payload": ProjectionFrame; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "evidence.added"; "payload": { "evidenceId": string; }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "result.persisted"; "payload": { "resultId": string; "resultVersion": number; "schemaVersion": 2; }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "run.terminal"; "payload": ({ "state": ("completed" | "failed" | "cancelled" | "timed_out"); "resolution"?: "known"; } | { "state": "partial"; "resolution"?: ("known" | "outcome_unknown"); }); } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "requestId"?: string; "runId"?: string; "type": "investigation.changed"; "payload": { "version": number; "lifecycle": ("open" | "waiting" | "closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); }; });
export type InvestigationProfile = ({ "id": "system"; "supportedSubjectKinds": Array<"platform">; "version": number; "responsibility": string; "modelScene": ("chat" | "sql_analysis" | "fault_diagnosis" | "health_check"); "prompt": { "version": string; "hash": string; }; "skills": Array<{ "id": string; "version": string; "hash": string; }>; "toolAllowlist": Array<string>; "outputSchemaVersion": 2; "resourceBoundary": "all_required_scopes"; "readonly": true; "budget": { "deadlineMs": number; "maxToolCalls": number; "maxProviderAttempts": number; "maxTokens": number; "maxRows": number; "maxBytes": number; "maxWindowMs": number; }; "outputLanguage": string; } | { "id": "ops"; "supportedSubjectKinds": Array<"resource">; "version": number; "responsibility": string; "modelScene": ("chat" | "sql_analysis" | "fault_diagnosis" | "health_check"); "prompt": { "version": string; "hash": string; }; "skills": Array<{ "id": string; "version": string; "hash": string; }>; "toolAllowlist": Array<string>; "outputSchemaVersion": 2; "resourceBoundary": "all_required_scopes"; "readonly": true; "budget": { "deadlineMs": number; "maxToolCalls": number; "maxProviderAttempts": number; "maxTokens": number; "maxRows": number; "maxBytes": number; "maxWindowMs": number; }; "outputLanguage": string; });
export type InvestigationEntryContext = { "schemaVersion": 1; "resourceRefs": Array<{ "type": ("instance" | "server" | "network_device"); "id": number; "role": ("primary" | "related"); }>; "from": string; "to": string; "metric"?: { "id": string; "semantic_version": string; }; "dimensions"?: Record<string, string>; "sourceEventIds": Array<number>; "returnTo": string; };
export type InvestigationDraftResponse = { "id": string; "context": { "schemaVersion": 1; "resourceRefs": Array<{ "type": ("instance" | "server" | "network_device"); "id": number; "role": ("primary" | "related"); }>; "from": string; "to": string; "metric"?: { "id": string; "semantic_version": string; }; "dimensions"?: Record<string, string>; "sourceEventIds": Array<number>; "returnTo": string; }; "modelInvoked": false; };
export type InvestigationEntryFacts = { "context": { "schemaVersion": 1; "resourceRefs": Array<{ "type": ("instance" | "server" | "network_device"); "id": number; "role": ("primary" | "related"); }>; "from": string; "to": string; "metric"?: { "id": string; "semantic_version": string; }; "dimensions"?: Record<string, string>; "sourceEventIds": Array<number>; "returnTo": string; }; "facts": Array<unknown>; "modelInvoked": false; };
export type InvestigationCreateRequest = { "title": string; "goal": string; "profileId": ("ops" | "system"); "subject": ({ "kind": "resource"; "resource": { "type": ("instance" | "server" | "network_device"); "id": number; }; } | { "kind": "platform"; "component": string; "releaseId"?: string; }); "profileVersion"?: number; "resourceRefs": Array<{ "type": ("instance" | "server" | "network_device"); "id": number; "role": ("primary" | "related"); }>; "sessionId"?: string; "from"?: string; "to"?: string; };
export type InvestigationRequest = { "message": string; "expectedVersion": number; "supplement"?: { "resultId": string; "resultVersion": number; "observation": string; "answer"?: ({ "gapIndex": number; "kind": "unknown"; } | { "gapIndex": number; "kind": "choice"; "value": ("observed" | "not_observed"); "source": "user_observation"; } | { "gapIndex": number; "kind": "number"; "value": number; "source": ("user_measurement" | "monitoring_display"); }); }; "continuationOf"?: { "requestId": string; "runId": string; "resultVersion": number; "notAfter"?: string; }; };
export type InvestigationPatchRequest = { "expectedVersion": number; "title"?: string; "goal"?: string; "lifecycle"?: ("open" | "waiting" | "closed" | "archived"); };
export type InvestigationAccepted = { "id": string; "investigationId": string; "sessionId": string; "requestId": string; "jobId": string; "version": number; };
export type InvestigationEvidence = { "id": string; "investigationId": string; "requestId": string; "runId": string; "source": string; "summary": string; "toolName"?: string; "resources": Array<{ "type": ("instance" | "server" | "network_device"); "id": number; }>; "observedFrom": (string | null); "observedTo": (string | null); "collectedAt": string; "contentHash": string; "expiresAt": string; "status": ("available" | "expired"); "expiryReason"?: "RETENTION_EXPIRED"; "failureReceipt"?: boolean; "raw"?: unknown; };
export type InvestigationReplay = { "events": Array<({ "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "requestId": string; "type": "request.accepted"; "payload": { "jobId": string; "version": number; }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "run.started"; "payload": {  }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "parts.operation"; "payload": ProjectionFrame; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "evidence.added"; "payload": { "evidenceId": string; }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "result.persisted"; "payload": { "resultId": string; "resultVersion": number; "schemaVersion": 2; }; } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "runId": string; "requestId"?: string; "type": "run.terminal"; "payload": ({ "state": ("completed" | "failed" | "cancelled" | "timed_out"); "resolution"?: "known"; } | { "state": "partial"; "resolution"?: ("known" | "outcome_unknown"); }); } | { "schemaVersion": 1; "sequence": number; "investigationId": string; "occurredAt": string; "requestId"?: string; "runId"?: string; "type": "investigation.changed"; "payload": { "version": number; "lifecycle": ("open" | "waiting" | "closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); }; })>; "nextCursor": number; "hasMore": boolean; "replayRequired": boolean; "watermark": number; "code"?: "replay_required"; };
export type VersionedInvestigationResult = { "id": string; "investigationId": string; "requestId": string; "runId": string; "version": number; "result": { "schemaVersion": 2; "subject": ({ "kind": "resource"; "resource": { "type": ("instance" | "server" | "network_device"); "id": number; }; } | { "kind": "platform"; "component": string; "releaseId"?: string; }); "summary": string; "facts": Array<{ "statement": string; "evidenceIds": Array<string>; }>; "hypotheses": Array<{ "statement": string; "status": ("supported" | "refuted" | "unknown"); "supportingEvidenceIds": Array<string>; "contradictingEvidenceIds": Array<string>; }>; "claims": Array<{ "statement": string; "kind": ("fact" | "inference"); "supportingEvidenceIds": Array<string>; "contradictingEvidenceIds": Array<string>; }>; "rootCauseVerification": ({ "status": "unverified"; } | { "status": "supported"; "evidenceIds": Array<string>; } | { "status": "human_confirmed"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; } | { "status": "experimentally_verified"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }); "unresolvedQuestions": Array<string>; "recommendations": Array<{ "action": string; "priority": ("low" | "medium" | "high" | "critical"); }>; "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "recoveryVerification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }; "execution"?: { "state": string; "stopReason": string; "reasonCode": string; "source": ("runtime" | "tool_receipt" | "checkpoint" | "legacy"); "dispatchStatus"?: ("not_sent" | "dispatched" | "unknown"); }; "provenance": { "modelVersion": string; "promptVersion": string; "toolVersions": Record<string, string>; "providerId"?: number; "routeVersion"?: string; "inputHash"?: string; "runtimeRunId"?: string; "usageStatus": ("available" | "unavailable" | "partial"); }; "createdAt": string; }; };
export type InvestigationResultPage = { "items": Array<{ "id": string; "investigationId": string; "requestId": string; "runId": string; "version": number; "result": { "schemaVersion": 2; "subject": ({ "kind": "resource"; "resource": { "type": ("instance" | "server" | "network_device"); "id": number; }; } | { "kind": "platform"; "component": string; "releaseId"?: string; }); "summary": string; "facts": Array<{ "statement": string; "evidenceIds": Array<string>; }>; "hypotheses": Array<{ "statement": string; "status": ("supported" | "refuted" | "unknown"); "supportingEvidenceIds": Array<string>; "contradictingEvidenceIds": Array<string>; }>; "claims": Array<{ "statement": string; "kind": ("fact" | "inference"); "supportingEvidenceIds": Array<string>; "contradictingEvidenceIds": Array<string>; }>; "rootCauseVerification": ({ "status": "unverified"; } | { "status": "supported"; "evidenceIds": Array<string>; } | { "status": "human_confirmed"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; } | { "status": "experimentally_verified"; "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }); "unresolvedQuestions": Array<string>; "recommendations": Array<{ "action": string; "priority": ("low" | "medium" | "high" | "critical"); }>; "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "recoveryVerification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "verifiedAt": string; "verifiedBy": number; }; "execution"?: { "state": string; "stopReason": string; "reasonCode": string; "source": ("runtime" | "tool_receipt" | "checkpoint" | "legacy"); "dispatchStatus"?: ("not_sent" | "dispatched" | "unknown"); }; "provenance": { "modelVersion": string; "promptVersion": string; "toolVersions": Record<string, string>; "providerId"?: number; "routeVersion"?: string; "inputHash"?: string; "runtimeRunId"?: string; "usageStatus": ("available" | "unavailable" | "partial"); }; "createdAt": string; }; }>; "nextBefore": (number | null); };
export type InvestigationWatch = { "type": "investigation.watch"; "id": string; "afterSequence"?: number; };
export type InvestigationUnwatch = { "type": "investigation.unwatch"; "id"?: string; };
export type InvestigationProfilesResponse = { "schemaVersion": 1; "source": "repository"; "allowlistSemantics": "authority_ceiling"; "items": Array<{ "profile": ({ "id": "system"; "supportedSubjectKinds": Array<"platform">; "version": number; "responsibility": string; "modelScene": ("chat" | "sql_analysis" | "fault_diagnosis" | "health_check"); "prompt": { "version": string; "hash": string; }; "skills": Array<{ "id": string; "version": string; "hash": string; }>; "toolAllowlist": Array<string>; "outputSchemaVersion": 2; "resourceBoundary": "all_required_scopes"; "readonly": true; "budget": { "deadlineMs": number; "maxToolCalls": number; "maxProviderAttempts": number; "maxTokens": number; "maxRows": number; "maxBytes": number; "maxWindowMs": number; }; "outputLanguage": string; } | { "id": "ops"; "supportedSubjectKinds": Array<"resource">; "version": number; "responsibility": string; "modelScene": ("chat" | "sql_analysis" | "fault_diagnosis" | "health_check"); "prompt": { "version": string; "hash": string; }; "skills": Array<{ "id": string; "version": string; "hash": string; }>; "toolAllowlist": Array<string>; "outputSchemaVersion": 2; "resourceBoundary": "all_required_scopes"; "readonly": true; "budget": { "deadlineMs": number; "maxToolCalls": number; "maxProviderAttempts": number; "maxTokens": number; "maxRows": number; "maxBytes": number; "maxWindowMs": number; }; "outputLanguage": string; }); "profileHash": string; "configurationStatus": "preset"; "toolAvailability": "not_evaluated"; "outputSchemaId": "InvestigationResult"; }>; };
export type InvestigationPoliciesResponse = { "schemaVersion": 3; "source": "production_composition"; "originBoundary": "investigation_engine_persist_only"; "policy": { "id": "database-alert-pilot"; "version": 1; "profileId": "ops"; "source": "database-alert-engine"; "readonly": true; }; "configurationStatus": ("not_configured" | "invalid" | "configured"); "masterSwitch": { "source": ("system_config" | "defaults"); "status": ("persisted" | "defaulted" | "invalid"); "enabled": boolean; "severityLevels": Array<("info" | "warning" | "error" | "critical")>; "timeWindowStart": string; "timeWindowEnd": string; "instanceWhitelistCount": number; }; "investigationSwitch": { "enabled": boolean; "manualEnabled": boolean; "legacyEnabled": boolean; "source": "environment"; }; "serviceIdentity": { "status": ("not_configured" | "not_found" | "invalid" | "disabled" | "ready"); "permissionsSufficient": boolean; "missingPermissions": Array<string>; "instanceScopeSufficient": boolean; }; "resourceCoverage": Array<{ "type": ("database" | "server" | "network_device"); "status": ("not_configured" | "covered" | "partial" | "unavailable"); "configuredCount": number; "existingCount": number; "permittedCount": number; "typePermission": boolean; }>; "entry": { "status": ("not_connected" | "unverified" | "connected"); "observedReceiptCount": number; "lastObservedAt": (string | null); "witnessTypes": Array<("database" | "server" | "network_device")>; }; "receipts": { "total": number; "accepted": number; "suppressed": number; "pending": number; "unknown": number; "lastStatus": ("accepted" | "suppressed" | "pending" | "unknown" | null); "lastReason": (string | null); "lastAttemptAt": (string | null); }; "execution": { "observed": number; "accepted": number; "running": number; "completed": number; "failed": number; "partial": number; "timed_out": number; "cancelled": number; "suppressed": number; "unknown": number; "lastStatus": ("accepted" | "running" | "completed" | "failed" | "partial" | "timed_out" | "cancelled" | "suppressed" | "unknown" | null); "lastAt": (string | null); }; "budget": { "status": ("uninitialized" | "matching" | "conflict" | "unavailable"); "quotaReached": boolean; "capacityReached": boolean; "reserveTokens": number; "admissionReasons": Array<("AUTOMATIC_DAILY_TOKENS" | "TOTAL_DAILY_TOKENS" | "AUTOMATIC_FREQUENCY" | "GLOBAL_CONCURRENCY" | "MANUAL_CAPACITY_RESERVED" | "RESOURCE_CONCURRENCY")>; }; "automaticAnalysisStatus": ("available" | "unverified" | "blocked"); "blockers": Array<{ "code": ("MASTER_CONFIG_INVALID" | "MASTER_SWITCH_DISABLED" | "INVESTIGATION_SWITCH_DISABLED" | "SERVICE_IDENTITY_NOT_CONFIGURED" | "SERVICE_IDENTITY_NOT_FOUND" | "SERVICE_IDENTITY_INVALID" | "SERVICE_IDENTITY_DISABLED" | "SERVICE_PERMISSIONS_MISSING" | "RESOURCE_SCOPE_NOT_CONFIGURED" | "RESOURCE_SCOPE_INVALID" | "RESOURCE_UNAVAILABLE" | "RESOURCE_PERMISSION_MISSING" | "RESOURCE_INSTANCE_SCOPE_MISSING" | "BUDGET_UNAVAILABLE" | "BUDGET_UNINITIALIZED" | "BUDGET_CONFLICT" | "BUDGET_QUOTA_REACHED" | "BUDGET_CAPACITY_REACHED" | "ENTRY_NOT_OBSERVED"); "layer": ("configuration" | "switch" | "wiring" | "authorization" | "budget" | "resources"); "remediation": ("analysis_settings" | "budget_settings" | "user_permissions" | "deployment_environment" | "alert_engine" | "none"); }>; };
export type InvestigationBudgetResponse = { "schemaVersion": 1; "source": "investigationBudgetConfiguration"; "policy": { "maxConcurrent": number; "manualReserved": number; "maxPerResourceConcurrent": number; "maxAutomaticRequestsPerHour": number; "maxAutomaticTokensPerDay": number; "maxTotalTokensPerDay": number; }; "persistedPolicy": ({ "maxConcurrent": number; "manualReserved": number; "maxPerResourceConcurrent": number; "maxAutomaticRequestsPerHour": number; "maxAutomaticTokensPerDay": number; "maxTotalTokensPerDay": number; } | null); "admissionStatus": ("uninitialized" | "matching" | "conflict"); "automaticTriggerStatus": ("not_connected" | "connected"); "window": "UTC_admission_day_and_hour"; "profileLimitsSource": "/api/investigation-profiles"; "domain": string; "admissionRevision": number; "policySource": ("settings" | "configuration"); };
export type InvestigationUsageResponse = { "schemaVersion": 1; "accessScope": "global_config_management"; "window": "all_history"; "tokenSemantics": "input_includes_cached_input"; "total": number; "counts": { "reserved": number; "sent": number; "settled": number; "unknown": number; "cancelled": number; }; "knownUsageCount": number; "unknownUsageCount": number; "pendingUsageCount": number; "reservedTokens": number; "outstandingTokens": number; "settledTokens": number; "groupCount": number; "items": Array<{ "state": ("reserved" | "sent" | "settled" | "unknown" | "cancelled"); "mode": ("automatic" | "manual"); "count": number; "knownUsageCount": number; "unknownUsageCount": number; "pendingUsageCount": number; "knownInputTokens": number; "knownCachedInputTokens": number; "knownOutputTokens": number; "reservedTokens": number; "outstandingTokens": number; "settledTokens": number; }>; "nextOffset": (number | null); "reconciliation"?: ({ "requestId": string; "operationId": string; "state": ("reserved" | "sent" | "settled" | "unknown" | "cancelled"); "mode": ("automatic" | "manual"); "reservedTokens": number; "chargedTokens": number; "usageStatus": ("available" | "partial" | "unavailable"); "knownUsage": ({ "inputTokens": number; "cachedInputTokens": number; "outputTokens": number; } | null); "providerPending": boolean; "pendingOperationId": (string | null); "settledAt": (string | null); "createdAt": string; } | null); };
export type InvestigationEffectiveBudgetView = { "schemaVersion": 1; "source": ("settings" | "defaults"); "effective": { "schemaVersion": 1; "version": number; "runtime": { "contextWindowTokens": number; "outputTokens": number; "summaryOutputTokens": number; "maxExecutionTokens": number; }; "profileLimits": { "deadlineMs": number; "maxToolCalls": number; "maxProviderAttempts": number; "maxRows": number; "maxBytes": number; "maxWindowMs": number; }; "admission"?: { "revision": number; "policy": { "maxConcurrent": number; "manualReserved": number; "maxPerResourceConcurrent": number; "maxAutomaticRequestsPerHour": number; "maxAutomaticTokensPerDay": number; "maxTotalTokensPerDay": number; }; }; "updatedAt": string; "updatedBy"?: number; }; "defaults": { "schemaVersion": 1; "version": number; "runtime": { "contextWindowTokens": number; "outputTokens": number; "summaryOutputTokens": number; "maxExecutionTokens": number; }; "profileLimits": { "deadlineMs": number; "maxToolCalls": number; "maxProviderAttempts": number; "maxRows": number; "maxBytes": number; "maxWindowMs": number; }; "admission"?: { "revision": number; "policy": { "maxConcurrent": number; "manualReserved": number; "maxPerResourceConcurrent": number; "maxAutomaticRequestsPerHour": number; "maxAutomaticTokensPerDay": number; "maxTotalTokensPerDay": number; }; }; "updatedAt": string; "updatedBy"?: number; }; "provider": ({ "model": string; "contextWindowTokens": number; "maxOutputTokens"?: number; "preferredOutputTokens"?: number; "source": ("configuration" | "catalog" | "conservative-fallback"); } | null); "capabilityVerified": boolean; "admission": { "domain": string; "revision": number; "source": ("settings" | "defaults"); }; };
export type LegacyAnalysisLink = { "id": string; "investigationId": string; "analysisId": number; "legacy": true; "readOnly": true; };
export type AlertInvestigationResponse = { "success": boolean; "id"?: (string | number); "investigationId"?: string; "requestId"?: string; "analysisId"?: number; "sessionKey"?: string; "session_key"?: string; "status"?: string; "disposition"?: string; "error"?: string; };
export type InvestigationFeedbackRequest = ({ "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "rating"; "rating": ("helpful" | "unhelpful" | "incorrect"); } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "handling"; "performedAt": string; "evidenceIds": Array<string>; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "root_cause"; "verification": { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "recovery"; "verification": { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "close"; "lifecycle": ("closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "verification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; });
export type InvestigationFeedbackRecord = { "id": string; "investigationId": string; "actorId": number; "createdAt": string; "version": number; "command": ({ "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "rating"; "rating": ("helpful" | "unhelpful" | "incorrect"); } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "handling"; "performedAt": string; "evidenceIds": Array<string>; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "root_cause"; "verification": { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "recovery"; "verification": { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "close"; "lifecycle": ("closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "verification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; }); "staleResult": boolean; "staleVerification"?: boolean; "references": Array<{ "id": string; "status": ("available" | "expired"); "contentHash": string; }>; "verification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; "verifiedBy": number; "verifiedAt": string; "status": "human_confirmed"; }; };
export type InvestigationFeedbackPage = { "items": Array<{ "id": string; "investigationId": string; "actorId": number; "createdAt": string; "version": number; "command": ({ "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "rating"; "rating": ("helpful" | "unhelpful" | "incorrect"); } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "handling"; "performedAt": string; "evidenceIds": Array<string>; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "root_cause"; "verification": { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "recovery"; "verification": { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; } | { "resultId": string; "resultVersion": number; "expectedVersion": number; "note": string; "kind": "close"; "lifecycle": ("closed" | "archived"); "problemStatus": ("unconfirmed" | "in_progress" | "resolved" | "not_applicable"); "verification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; }; }); "staleResult": boolean; "staleVerification"?: boolean; "references": Array<{ "id": string; "status": ("available" | "expired"); "contentHash": string; }>; "verification"?: { "method": string; "from": string; "to": string; "evidenceIds": Array<string>; "actionReport"?: { "id": string; "version": number; "hash": string; }; "faultVerifications"?: Array<{ "faultEvidenceIds": Array<string>; "proofEvidenceIds"?: Array<string>; "basis"?: string; }>; "verifiedBy": number; "verifiedAt": string; "status": "human_confirmed"; }; }>; "nextBefore": (number | null); };
export type InvestigationScopeCommand = { "expectedVersion": number; "confirmed": true; "add": Array<{ "relationId": string; "version": number; "hash": string; }>; "remove": Array<{ "type": ("instance" | "server" | "network_device"); "id": number; }>; };
export type InvestigationRetestCommand = { "expectedVersion": number; "eventId": number; "from": string; "to": string; "confirmed": true; "disposalOperationId"?: string; "recoveryCriterion"?: { "operator": ("lt" | "lte" | "gt" | "gte"); "threshold": number; }; };
export type SystemDraft = { "id": string; "eventId": string; "modelInvoked": false; };
export type SystemVerificationRequest = { "investigationId": string; "expectedVersion": number; };
export type SystemVerification = { "id": string; "eventId": string; "investigationId": string; "actorId": number; "version": number; "originalHash": string; "releaseId": (string | null); "commitSha": (string | null); "from": string; "to": string; "verifiedAt": string; "conclusion": ("recovered" | "not_improved" | "insufficient_evidence"); "gaps": Array<string>; "observation": unknown; "persistence": "process-local"; "modelInvoked": false; };
export type SystemInvestigationFacts = { "events": Array<{ "eventId": string; "fact": unknown; "returnTo": string; "verifications": Array<{ "id": string; "eventId": string; "investigationId": string; "actorId": number; "version": number; "originalHash": string; "releaseId": (string | null); "commitSha": (string | null); "from": string; "to": string; "verifiedAt": string; "conclusion": ("recovered" | "not_improved" | "insufficient_evidence"); "gaps": Array<string>; "observation": unknown; "persistence": "process-local"; "modelInvoked": false; }>; }>; "truncated": boolean; "modelInvoked": false; };
export type SystemEventSummary = { "eventId": string; "component": string; "occurredAt": string; "summary": string; "stableErrorCode": string; "disposition": ("accepted" | "linked" | "suppressed"); "suppressionReason": (string | null); "investigationId": (string | null); };
export type SystemEventDetail = { "eventId": string; "component": string; "occurredAt": string; "summary": string; "stableErrorCode": string; "disposition": ("accepted" | "linked" | "suppressed"); "suppressionReason": (string | null); "investigationId": (string | null); "fact": unknown; };
export type SystemEventsPage = { "items": Array<{ "eventId": string; "component": string; "occurredAt": string; "summary": string; "stableErrorCode": string; "disposition": ("accepted" | "linked" | "suppressed"); "suppressionReason": (string | null); "investigationId": (string | null); }>; "truncated": boolean; };

// Generated by pnpm contracts:generate. Do not edit.

export type DatabaseType = 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';
export type CapabilityState = 'declared' | 'configured' | 'verified' | 'degraded' | 'unsupported';
export type AdapterCapabilityName = 'connect' | 'query' | 'explain' | 'metrics' | 'health' | 'alerts' | 'reports' | 'writeApproval';
export type InstanceHostRole = 'standalone' | 'primary' | 'replica' | 'shard' | 'arbiter' | 'unknown';
export type EvidenceQuality = 'good' | 'partial' | 'unknown' | 'unsupported';
export type HostEvidenceSection = 'metrics' | 'filesystems' | 'systemLogs' | 'physicalFiles';
export type DiagnosticGapScope = 'instance' | 'host' | 'storage';
export type DiagnosticGapSection = 'instance' | 'realtime' | 'history' | 'alerts' | 'logs' | 'slowQueries' | 'storage' | 'relations' | 'hostEvidence' | 'evidencePack';

export interface QueueTypeObservation {
  jobType: string; queued: number; retry: number; scheduled: number; ready: number;
  running: number; deadLetter: number; expiredLeases: number; oldestReadyWaitMs: number | null;
}
export interface QueueObservation {
  schemaVersion: 1; generatedAt: string; persistence: 'mysql';
  quality: 'good' | 'degraded' | 'unknown'; types: QueueTypeObservation[]; gaps: string[];
}
export interface PlatformObservations {
  schemaVersion: 1; generatedAt: string; releaseId: string | null; commitSha: string | null;
  uptimeSeconds: number; components: unknown[]; logs: unknown; queue: QueueObservation; system?: unknown;
}

export interface EventResolveRequest { resolution_notes: string; }
export interface EventRecoveryConfirmationRequest { reason: string; }
export interface EventTransitionResult { success: boolean; error?: string; }

export type NetworkDeviceStatus = 'unknown' | 'online' | 'offline' | 'error' | 'unreachable';
export type NetworkDeviceVendor = 'huawei' | 'cisco';
export interface NetworkDevice { id: number; name: string; label: string | null; host: string; site: string | null; vendor: NetworkDeviceVendor; model: string | null; os_version: string | null; serial_number: string | null; snmp_port: number; ssh_port: number; status: NetworkDeviceStatus; last_check_at: string | null; collection_enabled: boolean; created_at: string; updated_at: string; snmpVersion?: 2 | 3 | null; hasSnmpCredential: boolean; hasSshCredential: boolean; sshCredentialType?: string | null; sshTrustMode?: string | null; hostKeyFingerprint?: string | null; hertzbeat?: HertzBeatResourceSummary; }
export interface NetworkDeviceHertzBeatMutation { monitorId?: number | null; app?: string | null; syncStatus: HertzBeatResourceSummary['syncStatus']; ownership?: HertzBeatResourceSummary['ownership']; collectionInterval?: number; monitorHost?: string | null; monitorPort?: number | null; lastError?: string | null; synced?: boolean; warning?: string; bindingKeyRotated?: boolean; }
export interface NetworkDeviceMutationResponse extends Omit<NetworkDevice, 'hertzbeat'> { hertzbeat?: NetworkDeviceHertzBeatMutation; }
export type NetworkDevicesResponse = NetworkDevice[];
export type NetworkDeviceSnmpSecurityLevel = 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
export interface NetworkDeviceSnmpCredential { username: string; securityLevel: NetworkDeviceSnmpSecurityLevel; authProtocol?: 'MD5' | 'SHA'; authSecret?: string; privacyProtocol?: 'DES' | 'AES'; privacySecret?: string; }
export interface NetworkDeviceSnmpV2Credential { version?: 2; community: string; }
export interface NetworkDeviceSshCredential { credentialType: 'password' | 'key'; username: string; credentialValue: string; sshTrustMode?: 'pinned' | 'insecure' | 'pending'; hostKeyFingerprint?: string; }
export interface NetworkDeviceTestConnectionRequest { host: string; mode?: 'snmp' | 'ssh'; version?: 2 | 3; snmpPort?: number; snmp_port?: number; sshPort?: number; ssh_port?: number; snmpv3?: NetworkDeviceSnmpCredential; snmpv2c?: NetworkDeviceSnmpV2Credential; snmpv2?: NetworkDeviceSnmpV2Credential; snmp?: NetworkDeviceSnmpCredential | NetworkDeviceSnmpV2Credential; ssh?: NetworkDeviceSshCredential; vendor?: NetworkDeviceVendor; }
export interface NetworkDeviceProbeResult { reachable: boolean; quality: string; reason?: string | null; observedAt: string; sysName?: string | null; uptimeSeconds?: number; }
export interface NetworkDeviceTestConnectionResponse { success: boolean; probe?: NetworkDeviceProbeResult; ssh?: { verified: boolean }; error?: string; }
export interface NetworkDeviceProbeResponse { success: boolean; observations?: number; interfaces?: number; error?: string; }
export interface NetworkDeviceMetric { metricId: string; value: number | null; observedAt: string | null; quality: string; source: string; dimensions?: Record<string, string> | null; }
export interface NetworkDeviceMetricsResponse { deviceId: number; metrics: NetworkDeviceMetric[]; }
export interface NetworkDeviceInterface { id: number; deviceId: number; ifIndex: number; ifName: string; ifAlias: string | null; speedBps: number | null; adminStatus: string; operStatus: string; lastSeenAt: string | null; }
export interface NetworkDeviceInterfacesResponse { interfaces: NetworkDeviceInterface[]; }
export interface NetworkDeviceCapability { key: string; state: CapabilityState; evidence: Record<string, unknown> | null; reason: string | null; checkedAt: string | null; validUntil: string | null; }
export interface NetworkDeviceCapabilitiesResponse { deviceId: number; capabilities: NetworkDeviceCapability[]; }
export interface ConfigBackupSummary { id: number; deviceId: number; versionNo: number; contentSha256: string; sourceProtocol: 'ssh'; collectedAt: string; sizeBytes: number; redactionStatus: 'redacted' | 'unredacted' | 'failed'; }
export interface ConfigBackupScheduleInput { enabled: boolean; dailyTime: string; }
export interface ConfigBackupSchedule extends ConfigBackupScheduleInput { timeZone: 'Asia/Shanghai'; lastRun: { date: string; status: 'running' | 'success' | 'failed'; errorCode: string | null } | null; }
export interface ConfigBackupDetail extends ConfigBackupSummary { preview: string; }
export interface ConfigBackupRaw extends ConfigBackupSummary { content: string; }
export type ConfigBackupResponse = ConfigBackupDetail | ConfigBackupRaw;
export interface ConfigBackupDiffResponse { fromId: number; toId: number; diff: string; }
export interface ConfigBackupSummariesResponse { backups: ConfigBackupSummary[]; }
export type NetworkResourceType = 'instance' | 'server' | 'network_device';
export interface NetworkResourceRef { type: NetworkResourceType; id: number; }
export type NetworkDeviceRelationType = 'runs_on' | 'hosts' | 'replicates_to' | 'depends_on' | 'connected_to' | 'serves';
export interface NetworkDeviceRelation { source: NetworkResourceRef; target: NetworkResourceRef; relationType: NetworkDeviceRelationType; provenance: string; metadata: Record<string, unknown> | null; validFrom: string; validUntil: string | null; }
export interface NetworkDeviceRelationInput { target: { type: 'server' | 'network_device'; id: number }; relationType: 'connected_to' | 'serves'; provenance?: string; metadata?: Record<string, unknown> | null; validFrom?: string; validUntil?: string | null; }
export interface NetworkDeviceRelationsRequest { relations: NetworkDeviceRelationInput[]; }
export interface NetworkDeviceRelationsResponse { relations: NetworkDeviceRelation[]; }

export type ResourceType = 'instance' | 'server' | 'network_device';
export interface ResourceRef { type: ResourceType; id: number; }
export interface ResourceListItem { resource: ResourceRef; label: string; status: string; attributes: Record<string, string | number | boolean | null>; }
export interface ResourceListResponse { items: ResourceListItem[]; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty'; }
export interface ResourceMonitoringOverview { task: 'up' | 'down' | 'paused' | 'unbound' | 'unknown'; sample: 'fresh' | 'stale' | 'empty' | 'unknown'; sampleAt: number | null; alertCount: number | null; alertSeverity: 'emergency' | 'critical' | 'warning' | 'info' | null; alertId: number | null; alertsPartial?: true; }
export interface ResourceOverviewItem { resource: ResourceRef; monitoring?: ResourceMonitoringOverview; label: string; status: string; quality: 'good' | 'degraded' | 'invalid' | 'unknown' | 'partial'; freshness: 'fresh' | 'stale' | 'missing'; observedAt: string | null; unresolvedAlerts: number; relationCount: number; impactScope: ResourceRef[]; gaps: string[]; }
export interface ResourceOverviewResponse { schemaVersion: 1; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty'; summary: { total: number; byType: Record<ResourceType, number>; byStatus: Record<string, number>; fresh: number; stale: number; missing: number; unresolvedAlerts: number; impactedResources: number; }; items: ResourceOverviewItem[]; }
export interface ResourceSingleOverviewResponse { schemaVersion: 1; collectedAt: string; item: ResourceOverviewItem; }
export interface ResourceMetricAggregate { value: number | null; resourceCount: number; observedAt: string | null; }
export interface ResourceMetricsSummaryResponse { schemaVersion: 1; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty'; scopes: Record<ResourceType, { metrics: Record<string, ResourceMetricAggregate> }>; }
export interface AnalysisEvidenceSnapshot { schemaVersion: 1; id: string; hash: string; collectedAt: string; subject: { type: 'instance' | 'server' | 'network_device'; id: number }; authorizationVersion: string; data: unknown; gaps: Array<{ code: string; scope?: string }> }
export interface ResourceAgentDiagnosisResponse { success: boolean; analysisId?: number; status?: 'queued' | 'cached' | 'unknown'; error?: string; }

export type CronRunStatus = 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'unknown' | 'cancelled';
export interface CronRunAccepted { runId: string; jobId: number; status: CronRunStatus; message: string; }
export interface CronRun {
  runId: string; jobId: number; triggeredBy: number | null; status: CronRunStatus;
  queuedAt: string; startedAt: string | null; runnerFinishedAt: string | null; completedAt: string | null;
  completion: Record<string, unknown> | null; outputSchema: Record<string, unknown> | null;
  logId: number | null; errorCode: string | null;
}
export interface CronJobIdentity {
  owner_user_id: number | null;
  principal_type: 'user' | 'system-maintenance';
  identity_status: 'bound' | 'owner-required';
  identity_audit: Record<string, unknown> | null;
  target_database?: string;
  resource_scope: { version: 1; targetInstanceId: number | null; instanceIds: number[]; serverIds: number[]; networkDeviceIds: number[] } | null;
  [key: string]: unknown;
}
export interface CronJobUpdateRequest {
  name?: string; owner_user_id?: number; task_description?: string; cron_expr?: string; enabled?: boolean;
  task_type?: 'agent' | 'script'; target_instance_id?: number | null; target_database?: string | null; script_id?: number;
  control_sql_capability?: 'read-only' | 'baseline-cleanup-v1' | 'silence-cleanup-v1';
  timezone?: string; description?: string; timeout_seconds?: number; retry_count?: number;
}

export interface LLMConnectionTestRequest { providerName: string; apiKey?: string; baseURL?: string; model?: string; apiFormat?: string; deploymentType?: string; }
export interface LLMModelDiscoveryRequest extends Omit<LLMConnectionTestRequest, 'model' | 'baseURL'> { baseURL: string; providerType?: 'deepseek' | 'stepfun' | 'mimo'; }

export interface InfrastructureReadiness { ready: boolean; }

export interface HealthResponse {
  status: 'ok';
  timestamp: string;
}

export interface AdapterCapability {
  dbType: DatabaseType;
  driver: string | null;
  state: CapabilityState;
  creatable: boolean;
  capabilities: Partial<Record<AdapterCapabilityName, CapabilityState>>;
  reason?: string;
}

export interface AdapterCapabilitiesResponse {
  adapters: AdapterCapability[];
}

export interface DatabaseInstance {
  id: number;
  name: string;
  db_type: DatabaseType;
  db_version?: string | null;
  data_size_gb?: number | null;
  host: string;
  port: number;
  database_name: string;
  username?: string | null;
  health_status: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error';
  health_score: number;
  status: string;
  created_at: string;
  environment?: string | null;
  description?: string | null;
  hasCredential: boolean;
  credentialUsable?: boolean;
  credentialVersion: number;
  lifecycle_state?: 'available' | 'deleting' | 'deleted';
  removal_requested_at?: string | null;
  removed_at?: string | null;
  removal_reasons?: string[] | null;
  hertzbeat?: HertzBeatResourceSummary;
  [key: string]: unknown;
}

export interface InstanceRemovalResponse {
  message?: string;
  error?: string;
  lifecycle_state: 'available' | 'deleting' | 'deleted';
  reasons?: string[];
}

export type DatabaseInstancesResponse = DatabaseInstance[];

export interface InstanceHostMapping {
  serverId: number;
  role: InstanceHostRole;
  notes?: string | null;
}

export interface InstanceHost extends InstanceHostMapping {
  host: string;
  port: number;
  label: string | null;
  osType: string;
  status: string;
  collectionEnabled: boolean;
  validFrom: string;
}

export interface HostedInstance extends InstanceHostMapping {
  instanceId: number;
  name: string;
  dbType: DatabaseType;
  environment: string;
  status: string;
  healthStatus: string;
  validFrom: string;
}

export interface ReplaceInstanceHostsRequest {
  hosts: InstanceHostMapping[];
}

export interface InstanceHostsResponse {
  hosts: InstanceHost[];
}

export interface ReplaceInstanceHostsResponse extends InstanceHostsResponse {
  ok: true;
}

export interface HostedInstancesResponse {
  instances: HostedInstance[];
}

export type ServerDiagnosticQuality = 'good' | 'partial' | 'unknown' | 'unsupported';
export interface ServerDiagnosticServiceStatus { name: string; loadState: string; activeState: string; subState: string; description: string | null; }
export interface ServerDiagnosticListeningPort { protocol: 'tcp' | 'udp' | 'unknown'; address: string; port: number; process: string | null; }
export interface ServerDiagnosticProcessSample { pid: number; command: string; cpuPercent: number; memoryPercent: number; }
export interface ServerDiagnosticLogEntry { timestamp: string | null; severity: string; unit: string | null; identifier: string | null; message: string; }
export interface ServerInterfaceErrorSummary { interface: string; rxBytes: number; txBytes: number; rxErrors: number; txErrors: number; rxDrops: number; txDrops: number; }
export interface ServerDiagnosticSection<T> { source: string[]; collectedAt: string; expiresAt: string; validForMs: number; quality: ServerDiagnosticQuality; reason?: string; truncated: boolean; items: T[]; }
export interface ServerDiagnostics {
  schemaVersion: 1; serverId: number; osType: string; collectedAt: string; expiresAt: string; validForMs: number;
  quality: ServerDiagnosticQuality; truncated: boolean;
  sections: {
    services: ServerDiagnosticSection<ServerDiagnosticServiceStatus>;
    listeningPorts: ServerDiagnosticSection<ServerDiagnosticListeningPort>;
    topProcesses: ServerDiagnosticSection<ServerDiagnosticProcessSample>;
    systemLogs: ServerDiagnosticSection<ServerDiagnosticLogEntry>;
    interfaceErrors: ServerDiagnosticSection<ServerInterfaceErrorSummary>;
  };
  serviceStatus: ServerDiagnosticSection<ServerDiagnosticServiceStatus>;
  listeningPorts: ServerDiagnosticSection<ServerDiagnosticListeningPort>;
  topProcesses: ServerDiagnosticSection<ServerDiagnosticProcessSample>;
  recentSystemLogs: ServerDiagnosticSection<ServerDiagnosticLogEntry>;
  interfaceErrors: ServerDiagnosticSection<ServerInterfaceErrorSummary>;
  gaps: Array<{ section: string; reason: string }>;
}
export interface CollectServerDiagnosticsResponse { success: true; diagnostics: ServerDiagnostics; }

export interface EvidenceSection {
  source: string[];
  collectedAt: string;
  quality: EvidenceQuality;
  reason?: string;
}

export interface FilesystemEvidence {
  mount: string;
  device: string;
  fsType: string | null;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  usagePercent: number;
  inodeTotal: number | null;
  inodeUsed: number | null;
  inodeAvailable: number | null;
  inodeUsagePercent: number | null;
}

export interface JournalEvidence {
  timestamp: string | null;
  severity: string;
  unit: string | null;
  identifier: string | null;
  pid: string | null;
  message: string;
}

export interface PhysicalFileEvidence {
  path: string;
  quality: EvidenceQuality;
  reason?: string;
  type?: string;
  sizeBytes?: number;
  allocatedBytes?: number;
  modifiedAt?: string;
  mode?: string;
  owner?: string;
  group?: string;
  filesystem?: FilesystemEvidence;
}

export interface HostEvidenceGap {
  section: HostEvidenceSection;
  reason: string;
}

export interface LinuxHostEvidence {
  schemaVersion: 1;
  serverId: number;
  collectedAt: string;
  expiresAt: string;
  quality: EvidenceQuality;
  truncated: boolean;
  metrics: EvidenceSection & { values: Record<string, number | string> };
  filesystems: EvidenceSection & { items: FilesystemEvidence[] };
  systemLogs: EvidenceSection & { entries: JournalEvidence[] };
  physicalFiles: EvidenceSection & { items: PhysicalFileEvidence[] };
  gaps: HostEvidenceGap[];
}

export interface StorageDescriptor {
  path: string;
  kind: string;
  source: string;
  hostInspectable: boolean;
  tablespace?: string;
  objectName?: string;
  logicalBytes?: number;
}

export interface DiagnosticGap {
  scope: DiagnosticGapScope;
  section?: DiagnosticGapSection;
  code: string;
  resource?: { type: 'instance' | 'server' | 'network_device'; id: number };
  source?: string;
}

export interface InstanceHostEvidenceResponse {
  schemaVersion: 1;
  subject: { type: 'instance'; id: number };
  collectedAt: string;
  database: {
    instance: Record<string, unknown> | null;
    realtimeMetrics: Record<string, unknown> | null;
    metricHistory: Array<Record<string, unknown>>;
    alerts: Array<Record<string, unknown>>;
    logs: Array<Record<string, unknown>>;
    slowQueries: Array<Record<string, unknown>>;
  };
  storage: StorageDescriptor[];
  hosts: Array<{ server: InstanceHost; evidence: LinuxHostEvidence | null }>;
  gaps: DiagnosticGap[];
}
