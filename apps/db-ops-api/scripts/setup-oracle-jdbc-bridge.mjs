#!/usr/bin/env node
/** Build Slide's internal Oracle JDBC subprocess bridge and optional jlink minimal JRE. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bridgeSrcDir = resolve(apiRoot, 'oracle-jdbc-bridge');
const sourceJava = resolve(bridgeSrcDir, 'OracleJdbcBridge.java');
const outDir = resolve(process.env.SLIDE_ORACLE_BRIDGE_OUT_DIR || resolve(apiRoot, '.runtime/oracle-bridge'));
const classesDir = resolve(outDir, 'classes');
const bridgeJar = resolve(outDir, 'oracle-jdbc-bridge.jar');
const targetOjdbc = resolve(outDir, 'ojdbc8.jar');
const targetOrai18n = resolve(outDir, 'orai18n.jar');
const targetJre = resolve(outDir, 'jre');
const JLINK_MODULES = 'java.base,java.sql,java.naming,java.logging,java.xml,java.management,jdk.crypto.ec';

function findJdkHome() {
  const candidates = [
    process.env.SLIDE_ORACLE_JDBC_JDK_HOME, process.env.JAVA_HOME,
    '/usr/lib/jvm/java-21-openjdk-arm64', '/usr/lib/jvm/java-21-openjdk-amd64',
    '/usr/lib/jvm/temurin-21-jdk-arm64', '/usr/lib/jvm/temurin-21-jdk-amd64',
  ].filter(Boolean);
  return candidates.find((d) => existsSync(resolve(d, 'bin/javac')) && existsSync(resolve(d, 'bin/jar'))) ?? null;
}

function ensureOjdbcJar() {
  if (existsSync(targetOjdbc)) { console.log(`[oracle-bridge] reusing ${targetOjdbc}`); return; }
  const sourceJar = process.env.SLIDE_ORACLE_JDBC_SOURCE_JAR;
  if (sourceJar && existsSync(sourceJar)) {
    copyFileSync(sourceJar, targetOjdbc);
    console.log(`[oracle-bridge] copied ojdbc8 from ${sourceJar}`);
    return;
  }
  try {
    const containers = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' })
      .split('\n').map((s) => s.trim()).filter((s) => s.includes('hertzbeat'));
    for (const name of containers) {
      const found = execFileSync('docker', ['exec', name, 'sh', '-c', 'ls /opt/hertzbeat/ext-lib/ojdbc8*.jar 2>/dev/null | head -n 1'], { encoding: 'utf8' }).trim();
      if (found) {
        execFileSync('docker', ['cp', `${name}:${found}`, targetOjdbc], { stdio: 'inherit' });
        console.log(`[oracle-bridge] copied ${found} from container ${name}`);
        return;
      }
    }
  } catch { /* Docker optional */ }
  throw new Error(`ojdbc8.jar not found at ${targetOjdbc}. Supply SLIDE_ORACLE_JDBC_SOURCE_JAR=/path/to/ojdbc8.jar or place ojdbc8.jar in ${outDir}.`);
}

function ensureOrai18nJar() {
  if (existsSync(targetOrai18n)) { console.log(`[oracle-bridge] reusing ${targetOrai18n}`); return; }
  const explicit = process.env.SLIDE_ORACLE_JDBC_I18N_SOURCE_JAR?.trim();
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`SLIDE_ORACLE_JDBC_I18N_SOURCE_JAR not found: ${explicit}`);
    copyFileSync(explicit, targetOrai18n);
    console.log(`[oracle-bridge] copied orai18n from ${explicit}`);
    return;
  }
  const sourceJar = process.env.SLIDE_ORACLE_JDBC_SOURCE_JAR?.trim();
  if (sourceJar) {
    const siblingDir = dirname(sourceJar);
    if (existsSync(siblingDir)) {
      const sibling = readdirSync(siblingDir).find((f) => /^orai18n.*\.jar$/i.test(f));
      if (sibling) {
        const siblingPath = resolve(siblingDir, sibling);
        copyFileSync(siblingPath, targetOrai18n);
        console.log(`[oracle-bridge] copied orai18n from ${siblingPath}`);
        return;
      }
    }
  }
  try {
    const containers = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' })
      .split('\n').map((s) => s.trim()).filter((s) => s.includes('hertzbeat'));
    for (const name of containers) {
      const found = execFileSync('docker', ['exec', name, 'sh', '-c', 'ls /opt/hertzbeat/ext-lib/orai18n*.jar 2>/dev/null | head -n 1'], { encoding: 'utf8' }).trim();
      if (found) {
        execFileSync('docker', ['cp', `${name}:${found}`, targetOrai18n], { stdio: 'inherit' });
        console.log(`[oracle-bridge] copied ${found} from container ${name}`);
        return;
      }
    }
  } catch { /* Docker optional */ }
  console.warn(`[oracle-bridge] warning: orai18n.jar not found; non-Unicode Oracle character sets such as ZHS16GBK require orai18n.jar (set SLIDE_ORACLE_JDBC_I18N_SOURCE_JAR=/path/to/orai18n.jar).`);
}

function compileWithDockerImage() {
  const image = process.env.SLIDE_ORACLE_JDBC_DOCKER_IMAGE || 'slide-hertzbeat-p0-runtime:ubuntu24-java25';
  const helperJava = resolve(outDir, '_BuildJar.java');
  writeFileSync(helperJava, `import java.io.*;import java.nio.file.*;import java.util.*;import java.util.jar.*;import javax.tools.*;
public class _BuildJar {
  public static void main(String[] args) throws Exception {
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    if (compiler == null) throw new IllegalStateException("System JavaCompiler unavailable in image");
    Path classes = Path.of("/out/classes"); Files.createDirectories(classes);
    int rc = compiler.run(null, System.out, System.err, "-encoding", "UTF-8", "-d", classes.toString(), "/src/OracleJdbcBridge.java");
    if (rc != 0) System.exit(rc);
    Manifest mf = new Manifest();
    mf.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
    mf.getMainAttributes().put(Attributes.Name.MAIN_CLASS, "OracleJdbcBridge");
    try (JarOutputStream jos = new JarOutputStream(Files.newOutputStream(Path.of("/out/oracle-jdbc-bridge.jar")), mf); var stream = Files.walk(classes)) {
      for (Path p : stream.filter(Files::isRegularFile).sorted().toList()) {
        jos.putNextEntry(new JarEntry(classes.relativize(p).toString().replace('\\\\', '/')));
        Files.copy(p, jos); jos.closeEntry();
      }
    }
  }
}
`, 'utf8');
  try {
    console.log(`[oracle-bridge] no local JDK found; compiling via Docker image ${image}`);
    execFileSync('docker', ['run', '--rm', '-v', `${bridgeSrcDir}:/src:ro`, '-v', `${outDir}:/out`, image, 'java', '/out/_BuildJar.java'], { stdio: 'inherit' });
  } finally {
    rmSync(helperJava, { force: true });
    rmSync(classesDir, { recursive: true, force: true });
  }
}

function main() {
  const skipJlink = process.argv.includes('--skip-jlink');
  mkdirSync(outDir, { recursive: true });
  ensureOjdbcJar();
  ensureOrai18nJar();
  const jdkHome = findJdkHome();
  if (!jdkHome) { compileWithDockerImage(); console.log(`[oracle-bridge] built ${bridgeJar}`); return; }
  const javacBin = resolve(jdkHome, 'bin/javac');
  const jarBin = resolve(jdkHome, 'bin/jar');
  const jlinkBin = resolve(jdkHome, 'bin/jlink');
  rmSync(classesDir, { recursive: true, force: true });
  mkdirSync(classesDir, { recursive: true });
  console.log(`[oracle-bridge] compiling ${sourceJava} with ${javacBin}`);
  execFileSync(javacBin, ['--release', '17', '-encoding', 'UTF-8', '-d', classesDir, sourceJava], { stdio: 'inherit' });
  execFileSync(jarBin, ['cfe', bridgeJar, 'OracleJdbcBridge', '-C', classesDir, '.'], { stdio: 'inherit' });
  rmSync(classesDir, { recursive: true, force: true });
  console.log(`[oracle-bridge] built ${bridgeJar}`);
  if (!skipJlink && existsSync(jlinkBin)) {
    rmSync(targetJre, { recursive: true, force: true });
    console.log(`[oracle-bridge] building minimal jlink JRE (${JLINK_MODULES}) -> ${targetJre}`);
    execFileSync(jlinkBin, ['--add-modules', JLINK_MODULES, '--strip-debug', '--no-man-pages', '--no-header-files', '--compress=zip-6', '--output', targetJre], { stdio: 'inherit' });
    console.log(`[oracle-bridge] minimal JRE ready at ${targetJre}`);
  }
}

main();
