/**
 * 测试数据库连接工具
 *
 * 数据库直连仅在 AI 调查中按需提供；日常连接验证通过监控试采完成。
 */

import type { AnyAgentTool } from '../../types.js';
import { toolCatalog } from '../../catalog.js';

export const testConnectionTool: AnyAgentTool = {
  name: 'slide_test_connection',
  description: '测试数据库连接（已退役：请在数据库管理中使用监控试采）',
  parameters: {
    type: 'object',
    properties: {
      instance_id: {
        type: 'number',
        description: '已纳管的数据库实例 ID',
      },
      instance_name: {
        type: 'string',
        description: '已纳管的数据库实例名称',
      },
      db_type: {
        type: 'string',
        enum: ['mysql', 'postgresql', 'mongodb', 'redis', 'elasticsearch', 'dameng', 'oracle'],
        description: '数据库类型（用于直接连接测试）',
      },
      host: {
        type: 'string',
        description: '数据库主机地址（用于直接连接测试）',
      },
      port: {
        type: 'number',
        description: '数据库端口（用于直接连接测试）',
      },
      username: {
        type: 'string',
        description: '数据库用户名（用于直接连接测试）',
      },
      credential_ref: {
        type: 'string',
        description: '直接连接测试使用的短期单次凭据引用',
      },
      database: {
        type: 'string',
        description: '数据库名称（用于直接连接测试）',
      },
    },
  },
  group: 'db_ops',
  handler: async (args) => {
    if (Object.prototype.hasOwnProperty.call(args, 'password')) {
      return { success: false, status: 'error', error: '禁止向 Agent Tool 传递明文凭据', errorCode: 'PLAINTEXT_CREDENTIAL_DENIED', next_actions: ['使用服务端签发的 credential_ref 重试'] };
    }
    return { success: false, status: 'error', error: '请在数据库管理中使用监控试采。', errorCode: 'DATABASE_INVESTIGATION_ONLY' };
  },
};

toolCatalog.register(testConnectionTool);
