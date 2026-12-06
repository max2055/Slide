import { record } from './t12-startup.mjs';

export function startApiSetup(run, output) {
  async function start(stage, command, args, timeoutMs) {
    const started = performance.now();
    const result = { code: 0 };
    try {
      await run(command, args, undefined, { timeoutMs });
    } catch (error) {
      result.code = 1;
      result.commandError = error;
    }
    try {
      record(output, { event: 'stage', stage, code: result.code, elapsedSeconds: Math.round((performance.now() - started) / 1000) });
    } catch (error) {
      result.observationError = new Error(`Could not record API setup stage ${stage} (${error.code ?? 'UNKNOWN'})`, { cause: error });
    }
    return result;
  }

  // Workers share an image pull while each starts its own isolated MySQL server.
  const mysql = start('pull-mysql-8.4', 'docker', ['pull', 'mysql:8.4'], 120_000);
  const install = start('install-dependencies', 'pnpm', ['install', '--frozen-lockfile'], 180_000);

  return {
    async dependencies() {
      const result = await install;
      if (result.code !== 0) throw result.commandError;
    },
    async mysqlImage() {
      const result = await mysql;
      if (result.code !== 0) throw result.commandError;
    },
    async complete() {
      // Consumers report command failures. Collect every observation failure
      // separately so it cannot replace the result of the command.
      const results = await Promise.all([mysql, install]);
      return results.flatMap(result => result.observationError ? [result.observationError] : []);
    },
  };
}
