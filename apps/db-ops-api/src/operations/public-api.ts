/** Public HTTP contracts for retained operations knowledge base routes. */
import { tb } from '../validation/typebox-schema.js';
import { candidateSchema, revisionSchema, reviewSchema, transitionSchema, withdrawalSchema } from './knowledge/service.js';
import { searchInputSchema } from './knowledge/search.js';
import { manualCaseBindingSchema } from './knowledge/routes.js';
import { resourceRefSchema } from './contracts.js';

const schemas = {
  OperationsManualCaseBinding: manualCaseBindingSchema,
  OperationsCaseCandidate: candidateSchema,
  OperationsCaseRevision: revisionSchema,
  OperationsCaseReview: reviewSchema,
  OperationsCaseTransition: transitionSchema,
  OperationsCaseWithdrawal: withdrawalSchema,
  OperationsCaseSearch: searchInputSchema,
  OperationsResourceRef: resourceRefSchema,
};

export const operationsJsonSchemas = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => {
  const { $schema: _dialect, ...json } = tb.toJSONSchema(schema);
  return [name, json];
}));

const route = (method: string, operationId: string, input?: keyof typeof schemas) => ({ [method]: {
  operationId, security: [{ bearerAuth: [] }],
  description: 'Live JWT/session, original delegation ceiling and complete resource/source ACL. Private/no-store. New writes require live feature flag; historical reads remain protected.',
  ...(input ? { requestBody: { required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${input}` } } } } } : {}),
  responses: { '200': { description: 'Authorized domain result, preserving immutable version/hash' },
    '201': { description: 'Created immutable candidate/version' }, '401': { description: 'Missing or revoked JWT' },
    '403': { description: 'Mutation denied or self review' }, '404': { description: 'Content/source not visible' },
    '409': { description: 'Version/cursor conflict' }, '422': { description: 'Input, feature or source precondition failed' },
    '503': { description: 'Dependency unavailable; no inferred success or replay' } },
} });

export const operationsPublicPaths = {
  '/api/operations/knowledge': { ...route('get', 'searchOperationsCases'), ...route('post', 'createOperationsCase', 'OperationsCaseCandidate') },
  '/api/operations/knowledge/prepare': { get: { ...route('get', 'prepareRedactedCaseFromRecords').get, parameters: [{ name: 'investigationId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } }, { name: 'resultVersion', in: 'query', required: true, schema: { type: 'integer', minimum: 1 } }] } },
  '/api/operations/knowledge/{id}': { ...route('get', 'readOperationsCase'), ...route('put', 'reviseOperationsCase', 'OperationsCaseRevision') },
  '/api/operations/knowledge/{id}/submit': route('post', 'submitOperationsCase', 'OperationsCaseTransition'),
  '/api/operations/knowledge/{id}/review': route('post', 'reviewOperationsCase', 'OperationsCaseReview'),
  '/api/operations/knowledge/{id}/withdraw': route('post', 'withdrawOperationsCase', 'OperationsCaseWithdrawal'),
  '/api/operations/knowledge/{id}/watch': route('get', 'watchOperationsCase'),
  '/api/operations/knowledge/{id}/bind': route('post', 'bindOperationsCase', 'OperationsManualCaseBinding'),
};

// Every templated path parameter is explicitly required by OpenAPI.
for (const [path, methods] of Object.entries(operationsPublicPaths)) for (const operation of Object.values(methods)) {
  Object.assign(operation, { parameters: [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } })) });
}
