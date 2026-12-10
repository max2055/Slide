import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
it('wires the execution context and drains the runtime during server shutdown', () => {
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
  expect(server).toContain('workflowRegistry.execute(job, context)');
  expect(server).toContain('await workflowRuntime.shutdown()');
});
it('retains server lifecycle ownership and orders assembly before runtime creation', () => {
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
  const ordered = [
    "fastify.addHook('onClose'",
    'const startWorkers = async (startup: WorkerStartup) => {',
    'await initializeLeaderConnections(startup)',
    'await startup.assertOwned()',
    'await startup.step(() => engine!.start()',
    'new MysqlWorkflowStore(() => dbConnection.getPool() as any)',
    'notificationWorkflowStore = workflowStore',
    'new JobRegistry()',
    'new NotificationDispatchScheduler(',
    'new CapacityConsistencyMonitor(',
    'registerWorkflowHandlers(workflowRegistry, {',
    'new BoundedWorkflowRuntime(',
    'stopWorkflow = async () => await workflowRuntime.shutdown()',
    'await startup.step(() => notificationDispatchReconciler.ensure(startup.signal))',
    'await startup.step(() => enqueueReportSchedule())',
    'await startup.step(() => workflowStore.enqueue(createCapacityConsistencyJob(slot)))',
    'registerCronRunHandler(workflowRegistry',
    'await startup.step(() => cronManager!.start())',
    'workflowTimer = setInterval(',
    'await recovery.start(initializeApi, startWorkers)',
  ];
  let previous = -1;
  for (const marker of ordered) {
    const position = server.indexOf(marker, previous + 1);
    expect(position, marker).toBeGreaterThan(previous);
    previous = position;
  }
  expect(server).not.toContain('workflowRegistry.register(');
  expect(server).not.toContain('monitorCollector.start()');
  expect(server).not.toContain('networkDeviceCollector.start()');
  expect(server).toContain('startup.step(() => notificationDispatchReconciler.ensure(startup.signal))');
  expect(server).toContain('void workflowRuntime.runOnce');
  expect(server).toContain("}, 1_000);");
  expect(server).toContain('recovery.ready && dispatchAvailable');
  expect(server).toContain('dispatchAvailable = false;');
  const close = server.slice(server.indexOf('const stopWorkers ='), server.indexOf('const readiness ='));
  for (const marker of [
    'clearInterval(workflowTimer)', 'waitForDrain(stopWorkflow)',
    'monitorCollector.stop()', 'networkDeviceCollector.stop()', 'configBackupScheduler.stop()',
    'alertEngine.stopEvaluationLoop()', 'alertEscalationService.stop()', 'stopSessionCleanup()',
    'promptManager.stopWatch()', 'cronManager?.stop()', 'disposeAgentEngine()',
    'maintenanceWindowService.stopCacheRefresh()',
  ]) expect(close).toContain(marker);
  expect(close).not.toContain('fastify.close()');
  expect(close).not.toContain('dbConnection.close()');
  const finalClose = server.slice(server.indexOf('const shutdown ='), server.indexOf("process.once('SIGTERM'"));
  expect(finalClose).toContain('await recovery.stop()');
  expect(finalClose).toContain('await fastify.close()');
  expect(finalClose).toContain('await Promise.all([databaseService.closeAllConnections(), dbConnection.close()])');
  expect(server).toContain("process.once('SIGTERM'");
  expect(server).toContain("process.once('SIGINT'");
  expect(server.indexOf('new WorkerLease(')).toBeLessThan(server.indexOf('const initializeApi ='));
  expect(server.indexOf('metricRegistry.initialize()')).toBeLessThan(server.indexOf('const startWorkers ='));
  expect(server).toContain('createOccurrenceStore: () => new MysqlReportOccurrenceStore(() => dbConnection.getPool() as any)');
});
