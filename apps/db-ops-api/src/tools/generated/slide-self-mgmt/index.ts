/**
 * Slide 自管理工具集 - 入口文件
 *
 * 导出所有 Slide 自管理相关工具
 */

export { checkStatusTool } from './check_status.js';
export { addDatabaseTool, batchAddDatabasesTool, deleteDatabaseTool, probeDatabaseTool, databaseCrudTools } from './database_crud_tools.js';
export { addNetworkDeviceTool } from './add_network_device.js';
export { updateNetworkDeviceTool, deleteNetworkDeviceTool, networkDeviceCrudTools } from './network_device_crud_tools.js';
export { addServerTool, updateServerTool, deleteServerTool, bootstrapServerReadonlyUserTool, batchBootstrapServersReadonlyUserTool, serverCrudTools } from './server_crud_tools.js';
export {
  listUnclaimedMonitorsTool,
  adoptMonitorTool,
  deleteUnclaimedMonitorTool,
  syncMonitorTool,
  rebuildMonitorTool,
  getHertzBeatConfigTool,
  checkHertzBeatHealthTool,
  reconcileHertzBeatInventoryTool,
  getAlertRuleBindingsTool,
  updateAlertRuleBindingsTool,
  hertzbeatTools,
} from './hertzbeat_tools.js';
export {
  getHertzBeatTemplateTool,
  previewHertzBeatTemplateChangeTool,
  applyHertzBeatTemplateTool,
  rollbackHertzBeatTemplateTool,
  hertzbeatTemplateTools,
} from './hertzbeat_template_tools.js';
export { updateDbConfigTool } from './update_db_config.js';
export { listDatabaseInstancesTool } from './list_database_instances.js';
export { getInstanceConnectionTool } from './get_instance_connection.js';
export { recordFeedbackTool } from './record_feedback.js';
export { oracleAshReportTool } from './oracle_ash_report.js';
export { oracleAwrReportTool } from './oracle_awr_report.js';
export { oracleTablespaceDetailTool } from './oracle_tablespace_detail.js';
export { listServerInstancesTool } from './server_tools.js';
export { getServerMetricsTool } from './server_tools.js';
export { getServerAlertsTool } from './server_tools.js';
export { analyzeServerHealthTool } from './server_tools.js';
export { getServerDiagnosticsTool } from './server_tools.js';
export { collectServerDiagnosticsTool, executeSshReadonlyTool, discoverHostDatabasesTool, sshReadonlyTools } from './ssh_readonly_tools.js';
export { listResourcesTool, getResourceObservationsTool, getResourceRelationsTool, diagnoseResourceTool } from './resource_tools.js';

// 导出工具数组，方便批量注册
import { checkStatusTool } from './check_status.js';
import { databaseCrudTools } from './database_crud_tools.js';
import { addNetworkDeviceTool } from './add_network_device.js';
import { networkDeviceCrudTools } from './network_device_crud_tools.js';
import { serverCrudTools } from './server_crud_tools.js';
import { hertzbeatTools } from './hertzbeat_tools.js';
import { hertzbeatTemplateTools } from './hertzbeat_template_tools.js';
import { updateDbConfigTool } from './update_db_config.js';
import { listDatabaseInstancesTool } from './list_database_instances.js';
import { getInstanceConnectionTool } from './get_instance_connection.js';
import { recordFeedbackTool } from './record_feedback.js';
import { oracleAshReportTool } from './oracle_ash_report.js';
import { oracleAwrReportTool } from './oracle_awr_report.js';
import { oracleTablespaceDetailTool } from './oracle_tablespace_detail.js';
import { listServerInstancesTool } from './server_tools.js';
import { getServerMetricsTool } from './server_tools.js';
import { getServerAlertsTool } from './server_tools.js';
import { analyzeServerHealthTool } from './server_tools.js';
import { getServerDiagnosticsTool } from './server_tools.js';
import { sshReadonlyTools } from './ssh_readonly_tools.js';
import { resourceTools } from './resource_tools.js';
import { platformTools } from './platform_tools.js';

export const slideSelfMgmtTools = [
  checkStatusTool,
  ...databaseCrudTools,
  addNetworkDeviceTool,
  ...networkDeviceCrudTools,
  ...serverCrudTools,
  ...hertzbeatTools,
  ...hertzbeatTemplateTools,
  updateDbConfigTool,
  listDatabaseInstancesTool,
  getInstanceConnectionTool,
  recordFeedbackTool,
  oracleAshReportTool,
  oracleAwrReportTool,
  oracleTablespaceDetailTool,
  listServerInstancesTool,
  getServerMetricsTool,
  getServerAlertsTool,
  analyzeServerHealthTool,
  getServerDiagnosticsTool,
  ...sshReadonlyTools,
  ...resourceTools,
  ...platformTools,
];
