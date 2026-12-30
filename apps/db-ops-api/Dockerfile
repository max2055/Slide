FROM node@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS dependencies

RUN corepack enable
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/db-ops-api/package.json apps/db-ops-api/package.json
COPY packages/agent-core/package.json packages/agent-core/package.json
RUN pnpm install --frozen-lockfile --prod --filter slide-api...

FROM node@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS oracle-jdbc-bridge

ARG OJDBC8_VERSION=19.25.0.0
ARG OJDBC8_URL=https://repo1.maven.org/maven2/com/oracle/database/jdbc/ojdbc8/${OJDBC8_VERSION}/ojdbc8-${OJDBC8_VERSION}.jar
ARG OJDBC8_SHA256=
ARG ORAI18N_URL=https://repo1.maven.org/maven2/com/oracle/database/nls/orai18n/${OJDBC8_VERSION}/orai18n-${OJDBC8_VERSION}.jar
ARG ORAI18N_SHA256=

RUN apt-get update \
  && apt-get install -y --no-install-recommends openjdk-17-jdk-headless curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /opt/oracle-bridge /tmp/oracle-bridge-classes
COPY apps/db-ops-api/oracle-jdbc-bridge/OracleJdbcBridge.java /tmp/OracleJdbcBridge.java
RUN javac --release 17 -encoding UTF-8 -d /tmp/oracle-bridge-classes /tmp/OracleJdbcBridge.java \
  && jar cfe /opt/oracle-bridge/oracle-jdbc-bridge.jar OracleJdbcBridge -C /tmp/oracle-bridge-classes . \
  && curl -fsSL "${OJDBC8_URL}" -o /opt/oracle-bridge/ojdbc8.jar \
  && if [ -n "${OJDBC8_SHA256}" ]; then echo "${OJDBC8_SHA256}  /opt/oracle-bridge/ojdbc8.jar" | sha256sum -c -; fi \
  && curl -fsSL "${ORAI18N_URL}" -o /opt/oracle-bridge/orai18n.jar \
  && if [ -n "${ORAI18N_SHA256}" ]; then echo "${ORAI18N_SHA256}  /opt/oracle-bridge/orai18n.jar" | sha256sum -c -; fi \
  && jlink \
    --add-modules java.base,java.sql,java.naming,java.logging,java.xml,java.management,jdk.crypto.ec \
    --strip-debug \
    --no-man-pages \
    --no-header-files \
    --compress=2 \
    --output /opt/oracle-bridge/jre \
  && rm -rf /tmp/OracleJdbcBridge.java /tmp/oracle-bridge-classes

FROM node@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS production

RUN apt-get update \
  && apt-get install -y --no-install-recommends tini git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && addgroup --system --gid 10001 slide \
  && adduser --system --disabled-login --no-create-home --uid 10001 --ingroup slide slide \
  && mkdir -p /var/lib/slide-agent \
  && chown 10001:10001 /var/lib/slide-agent
COPY --from=oracle-jdbc-bridge /opt/oracle-bridge /opt/oracle-bridge
WORKDIR /workspace
COPY --from=dependencies /workspace/node_modules ./node_modules
COPY --from=dependencies /workspace/apps/db-ops-api/node_modules ./apps/db-ops-api/node_modules
COPY --from=dependencies /workspace/packages/agent-core/node_modules ./packages/agent-core/node_modules
COPY package.json pnpm-workspace.yaml ./
COPY apps/db-ops-api ./apps/db-ops-api
COPY packages/agent-core ./packages/agent-core

ENV NODE_ENV=production
ENV SLIDE_ORACLE_JDBC_JAVA_BIN=/opt/oracle-bridge/jre/bin/java
ENV SLIDE_ORACLE_JDBC_JAR=/opt/oracle-bridge/ojdbc8.jar
ENV SLIDE_ORACLE_JDBC_I18N_JAR=/opt/oracle-bridge/orai18n.jar
ENV SLIDE_ORACLE_JDBC_BRIDGE_JAR=/opt/oracle-bridge/oracle-jdbc-bridge.jar
WORKDIR /workspace/apps/db-ops-api
USER 10001:10001
EXPOSE 3000 28888
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["./node_modules/.bin/tsx", "server.ts"]
