import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.Reader;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.Date;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lightweight internal NDJSON bridge process for Slide's Oracle JDBC fallback.
 *
 * Protocol:
 * - Reads one JSON object per line from stdin.
 * - Writes one JSON object per line to stdout (all diagnostics strictly go to stderr).
 * - Credentials arrive only over stdin JSON and are never logged or written to disk.
 */
public final class OracleJdbcBridge {
    private static final Pattern VERSION_PATTERN = Pattern.compile("(\\d+(?:\\.\\d+){2,4})");
    private static final AtomicInteger NEXT_CONN_ID = new AtomicInteger(1);
    private static final ConcurrentHashMap<Integer, SessionHolder> SESSIONS = new ConcurrentHashMap<>();
    private static final Object STDOUT_LOCK = new Object();
    private static final AtomicBoolean SHUTTING_DOWN = new AtomicBoolean(false);
    private static final ExecutorService WORKER_POOL = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "oracle-jdbc-bridge-worker");
        t.setDaemon(true);
        return t;
    });

    private static PrintStream protocolOut;

    private static final class SessionHolder {
        final Connection connection;
        final Object execLock = new Object();
        volatile Statement activeStatement;

        SessionHolder(Connection connection) {
            this.connection = connection;
        }
    }

    public static void main(String[] args) throws Exception {
        // Reserve real stdout exclusively for NDJSON responses; redirect any stray driver output to stderr.
        protocolOut = new PrintStream(System.out, true, StandardCharsets.UTF_8);
        System.setOut(System.err);

        try {
            Class.forName("oracle.jdbc.OracleDriver");
        } catch (ClassNotFoundException e) {
            System.err.println("[OracleJdbcBridge] oracle.jdbc.OracleDriver not found on classpath: " + e.getMessage());
            System.exit(2);
        }

        Runtime.getRuntime().addShutdownHook(new Thread(OracleJdbcBridge::closeAllSessions, "oracle-jdbc-bridge-shutdown"));

        try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while (!SHUTTING_DOWN.get() && (line = reader.readLine()) != null) {
                final String trimmed = line.trim();
                if (trimmed.isEmpty()) {
                    continue;
                }
                if (trimmed.contains("\"op\"") && trimmed.contains("\"shutdown\"")) {
                    // Drain in-flight work before shutting down cleanly.
                    Object parsed = null;
                    try {
                        parsed = JsonCodec.parse(trimmed);
                    } catch (Exception ignored) {
                        // Fall through to worker error path.
                    }
                    if (parsed instanceof Map && "shutdown".equals(asString(((Map<?, ?>) parsed).get("op")))) {
                        String shutdownId = asString(((Map<?, ?>) parsed).get("id"));
                        SHUTTING_DOWN.set(true);
                        WORKER_POOL.shutdown();
                        try {
                            WORKER_POOL.awaitTermination(5, TimeUnit.SECONDS);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                        closeAllSessions();
                        sendOk(shutdownId, Collections.singletonMap("shutdown", Boolean.TRUE));
                        return;
                    }
                }
                WORKER_POOL.submit(() -> handleLine(trimmed));
            }
        } finally {
            SHUTTING_DOWN.set(true);
            WORKER_POOL.shutdown();
            try {
                WORKER_POOL.awaitTermination(5, TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            closeAllSessions();
            WORKER_POOL.shutdownNow();
        }
    }

    private static void handleLine(String line) {
        String id = "";
        try {
            Object parsed = JsonCodec.parse(line);
            if (!(parsed instanceof Map)) {
                sendError(id, "Bridge request must be a JSON object", 0, "BRIDGE_INVALID_REQUEST", null);
                return;
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> req = (Map<String, Object>) parsed;
            id = asString(req.get("id"));
            String op = asString(req.get("op"));

            switch (op) {
                case "ping": {
                    Map<String, Object> data = new LinkedHashMap<>();
                    data.put("pid", ProcessHandle.current().pid());
                    data.put("openConnections", SESSIONS.size());
                    sendOk(id, data);
                    return;
                }
                case "open": {
                    handleOpen(id, req);
                    return;
                }
                case "execute": {
                    handleExecute(id, req);
                    return;
                }
                case "commit": {
                    SessionHolder session = requireSession(asInt(req.get("connId"), -1));
                    synchronized (session.execLock) {
                        session.connection.commit();
                    }
                    sendOk(id, Collections.singletonMap("committed", Boolean.TRUE));
                    return;
                }
                case "rollback": {
                    SessionHolder session = requireSession(asInt(req.get("connId"), -1));
                    synchronized (session.execLock) {
                        session.connection.rollback();
                    }
                    sendOk(id, Collections.singletonMap("rolledBack", Boolean.TRUE));
                    return;
                }
                case "break": {
                    int connId = asInt(req.get("connId"), -1);
                    SessionHolder session = SESSIONS.get(connId);
                    boolean cancelled = false;
                    if (session != null) {
                        Statement stmt = session.activeStatement;
                        if (stmt != null) {
                            try {
                                stmt.cancel();
                                cancelled = true;
                            } catch (SQLException ignored) {
                                // Statement may have finished concurrently.
                            }
                        }
                    }
                    sendOk(id, Collections.singletonMap("cancelled", cancelled));
                    return;
                }
                case "close": {
                    int connId = asInt(req.get("connId"), -1);
                    SessionHolder session = SESSIONS.remove(connId);
                    if (session != null) {
                        closeQuietly(session);
                    }
                    sendOk(id, Collections.singletonMap("closed", Boolean.TRUE));
                    return;
                }
                case "shutdown": {
                    SHUTTING_DOWN.set(true);
                    closeAllSessions();
                    sendOk(id, Collections.singletonMap("shutdown", Boolean.TRUE));
                    System.exit(0);
                    return;
                }
                default:
                    sendError(id, "Unsupported bridge op: " + op, 0, "BRIDGE_UNSUPPORTED_OP", null);
            }
        } catch (SQLException ex) {
            int errorNum = ex.getErrorCode();
            String code = errorNum > 0 ? String.format("ORA-%05d", errorNum) : extractOracleCode(ex.getMessage());
            sendError(id, ex.getMessage() != null ? ex.getMessage().trim() : "Oracle JDBC error", errorNum, code, ex.getSQLState());
        } catch (Exception ex) {
            sendError(id, ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName(), 0, "BRIDGE_ERROR", null);
        }
    }

    private static void handleOpen(String id, Map<String, Object> req) throws SQLException {
        String connectString = asString(req.get("connectString"));
        String user = asString(req.get("user"));
        String password = asString(req.get("password"));
        int connectTimeoutMs = asInt(req.get("connectTimeoutMs"), 10_000);
        int readTimeoutMs = asInt(req.get("readTimeoutMs"), 60_000);

        if (connectString.isEmpty()) {
            throw new IllegalArgumentException("connectString is required");
        }

        String jdbcUrl = connectString.startsWith("jdbc:oracle:")
            ? connectString
            : "jdbc:oracle:thin:@" + connectString;

        Properties props = new Properties();
        props.setProperty("user", user);
        props.setProperty("password", password);
        props.setProperty("oracle.net.CONNECT_TIMEOUT", String.valueOf(Math.max(1_000, connectTimeoutMs)));
        props.setProperty("oracle.jdbc.ReadTimeout", String.valueOf(Math.max(5_000, readTimeoutMs)));
        props.setProperty("oracle.jdbc.fanEnabled", "false");

        Connection conn = DriverManager.getConnection(jdbcUrl, props);
        try {
            conn.setAutoCommit(false);
            String productVersion = "";
            try {
                productVersion = conn.getMetaData().getDatabaseProductVersion();
            } catch (SQLException ignored) {
                productVersion = "";
            }
            String serverVersion = parseVersionNumber(productVersion);
            int connId = NEXT_CONN_ID.getAndIncrement();
            SESSIONS.put(connId, new SessionHolder(conn));

            Map<String, Object> data = new LinkedHashMap<>();
            data.put("connId", connId);
            data.put("serverVersion", serverVersion);
            data.put("productVersion", productVersion);
            sendOk(id, data);
        } catch (Exception ex) {
            try {
                conn.close();
            } catch (SQLException ignored) {
                // ignore
            }
            if (ex instanceof SQLException) {
                throw (SQLException) ex;
            }
            throw new SQLException(ex.getMessage(), ex);
        }
    }

    private static void handleExecute(String id, Map<String, Object> req) throws SQLException {
        int connId = asInt(req.get("connId"), -1);
        SessionHolder session = requireSession(connId);
        String rawSql = asString(req.get("sql"));
        Object rawBinds = req.get("binds");
        int maxRows = asInt(req.get("maxRows"), 0);
        boolean autoCommit = asBoolean(req.get("autoCommit"), false);
        String outFormat = asString(req.get("outFormat"));
        boolean objectFormat = "object".equalsIgnoreCase(outFormat);
        int timeoutMs = asInt(req.get("timeoutMs"), 0);

        if (rawSql.isEmpty()) {
            throw new IllegalArgumentException("sql is required");
        }

        BoundSql bound = rewriteBinds(rawSql, rawBinds);

        synchronized (session.execLock) {
            try (PreparedStatement stmt = session.connection.prepareStatement(bound.sql)) {
                session.activeStatement = stmt;
                if (timeoutMs > 0) {
                    int seconds = Math.max(1, (int) Math.ceil(timeoutMs / 1000.0));
                    stmt.setQueryTimeout(seconds);
                }
                if (maxRows > 0) {
                    stmt.setMaxRows(maxRows);
                }
                for (int i = 0; i < bound.values.size(); i++) {
                    Object val = bound.values.get(i);
                    if (val == null) {
                        stmt.setObject(i + 1, null);
                    } else if (val instanceof Number) {
                        stmt.setObject(i + 1, val);
                    } else if (val instanceof Boolean) {
                        stmt.setBoolean(i + 1, (Boolean) val);
                    } else {
                        stmt.setString(i + 1, String.valueOf(val));
                    }
                }

                boolean hasResultSet = stmt.execute();
                Map<String, Object> data = new LinkedHashMap<>();

                if (hasResultSet) {
                    try (ResultSet rs = stmt.getResultSet()) {
                        ResultSetMetaData md = rs.getMetaData();
                        int colCount = md.getColumnCount();
                        List<Map<String, Object>> metaData = new ArrayList<>(colCount);
                        String[] colNames = new String[colCount];
                        for (int c = 1; c <= colCount; c++) {
                            String colName = md.getColumnLabel(c);
                            if (colName == null || colName.isEmpty()) {
                                colName = md.getColumnName(c);
                            }
                            colNames[c - 1] = colName;
                            metaData.add(Collections.singletonMap("name", colName));
                        }
                        List<Object> rows = new ArrayList<>();
                        while (rs.next()) {
                            if (objectFormat) {
                                Map<String, Object> rowObj = new LinkedHashMap<>(colCount);
                                for (int c = 1; c <= colCount; c++) {
                                    rowObj.put(colNames[c - 1], readCellValue(rs, c));
                                }
                                rows.add(rowObj);
                            } else {
                                List<Object> rowArr = new ArrayList<>(colCount);
                                for (int c = 1; c <= colCount; c++) {
                                    rowArr.add(readCellValue(rs, c));
                                }
                                rows.add(rowArr);
                            }
                        }
                        data.put("metaData", metaData);
                        data.put("rows", rows);
                    }
                } else {
                    int affected = stmt.getUpdateCount();
                    data.put("metaData", Collections.emptyList());
                    data.put("rows", Collections.emptyList());
                    if (affected >= 0) {
                        data.put("rowsAffected", affected);
                    }
                }

                if (autoCommit) {
                    session.connection.commit();
                }

                sendOk(id, data);
            } finally {
                session.activeStatement = null;
            }
        }
    }

    private static Object readCellValue(ResultSet rs, int columnIndex) throws SQLException {
        Object val = rs.getObject(columnIndex);
        if (val == null) {
            return null;
        }
        if (val instanceof BigDecimal) {
            BigDecimal bd = (BigDecimal) val;
            if (bd.scale() <= 0) {
                try {
                    long lv = bd.longValueExact();
                    if (Math.abs(lv) <= 9_007_199_254_740_991L) {
                        return lv;
                    }
                } catch (ArithmeticException ignored) {
                    // Fall back to plain string for values outside JS safe integer range.
                }
                return bd.toPlainString();
            }
            if (bd.precision() <= 15) {
                return bd.doubleValue();
            }
            return bd.toPlainString();
        }
        if (val instanceof Number || val instanceof Boolean || val instanceof String) {
            return val;
        }
        if (val instanceof Clob) {
            return readClob((Clob) val);
        }
        if (val instanceof Blob) {
            return readBlob((Blob) val);
        }
        if (val instanceof byte[]) {
            return Base64.getEncoder().encodeToString((byte[]) val);
        }
        if (val instanceof Timestamp) {
            Instant instant = ((Timestamp) val).toInstant();
            return instant.toString();
        }
        if (val instanceof Date) {
            return val.toString();
        }
        // Handle Oracle-specific TIMESTAMP / TIMESTAMPTZ / ROWID cleanly via stringValue or toString.
        try {
            Timestamp ts = rs.getTimestamp(columnIndex);
            if (ts != null) {
                return ts.toInstant().toString();
            }
        } catch (SQLException ignored) {
            // Not a timestamp type; fall back to string.
        }
        return val.toString();
    }

    private static String readClob(Clob clob) throws SQLException {
        try (Reader reader = clob.getCharacterStream()) {
            if (reader == null) {
                return "";
            }
            StringBuilder sb = new StringBuilder();
            char[] buf = new char[4096];
            int n;
            int maxChars = 1024 * 1024; // 1MB guard per CLOB cell
            while ((n = reader.read(buf)) != -1) {
                int take = Math.min(n, maxChars - sb.length());
                if (take > 0) {
                    sb.append(buf, 0, take);
                }
                if (sb.length() >= maxChars) {
                    break;
                }
            }
            return sb.toString();
        } catch (IOException e) {
            throw new SQLException("Failed to read CLOB: " + e.getMessage(), e);
        } finally {
            try {
                clob.free();
            } catch (SQLException | AbstractMethodError ignored) {
                // ignore
            }
        }
    }

    private static String readBlob(Blob blob) throws SQLException {
        try (InputStream in = blob.getBinaryStream()) {
            if (in == null) {
                return "";
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            int maxBytes = 1024 * 1024;
            while ((n = in.read(buf)) != -1) {
                int take = Math.min(n, maxBytes - out.size());
                if (take > 0) {
                    out.write(buf, 0, take);
                }
                if (out.size() >= maxBytes) {
                    break;
                }
            }
            return Base64.getEncoder().encodeToString(out.toByteArray());
        } catch (IOException e) {
            throw new SQLException("Failed to read BLOB: " + e.getMessage(), e);
        } finally {
            try {
                blob.free();
            } catch (SQLException | AbstractMethodError ignored) {
                // ignore
            }
        }
    }

    private static final class BoundSql {
        final String sql;
        final List<Object> values;

        BoundSql(String sql, List<Object> values) {
            this.sql = sql;
            this.values = values;
        }
    }

    /**
     * Converts node-oracledb bind placeholders (:name or :1) into JDBC '?' while
     * skipping string literals, double-quoted identifiers, and SQL comments.
     */
    @SuppressWarnings("unchecked")
    private static BoundSql rewriteBinds(String sql, Object rawBinds) {
        if (rawBinds == null) {
            return new BoundSql(sql, Collections.emptyList());
        }
        List<Object> positionalBinds = null;
        Map<String, Object> namedBinds = null;
        if (rawBinds instanceof List) {
            positionalBinds = (List<Object>) rawBinds;
            if (positionalBinds.isEmpty()) {
                return new BoundSql(sql, Collections.emptyList());
            }
        } else if (rawBinds instanceof Map) {
            namedBinds = (Map<String, Object>) rawBinds;
            if (namedBinds.isEmpty()) {
                return new BoundSql(sql, Collections.emptyList());
            }
        } else {
            return new BoundSql(sql, Collections.emptyList());
        }

        StringBuilder out = new StringBuilder(sql.length());
        List<Object> ordered = new ArrayList<>();
        int posIdx = 0;
        int len = sql.length();

        for (int i = 0; i < len; ) {
            char ch = sql.charAt(i);
            // Single-quoted literal
            if (ch == '\'') {
                out.append(ch);
                i++;
                while (i < len) {
                    char c = sql.charAt(i);
                    out.append(c);
                    i++;
                    if (c == '\'') {
                        if (i < len && sql.charAt(i) == '\'') {
                            out.append('\'');
                            i++;
                        } else {
                            break;
                        }
                    }
                }
                continue;
            }
            // Double-quoted identifier
            if (ch == '"') {
                out.append(ch);
                i++;
                while (i < len) {
                    char c = sql.charAt(i);
                    out.append(c);
                    i++;
                    if (c == '"') {
                        if (i < len && sql.charAt(i) == '"') {
                            out.append('"');
                            i++;
                        } else {
                            break;
                        }
                    }
                }
                continue;
            }
            // Line comment --
            if (ch == '-' && i + 1 < len && sql.charAt(i + 1) == '-') {
                while (i < len && sql.charAt(i) != '\n') {
                    out.append(sql.charAt(i++));
                }
                continue;
            }
            // Block comment /* ... */
            if (ch == '/' && i + 1 < len && sql.charAt(i + 1) == '*') {
                out.append("/*");
                i += 2;
                while (i < len) {
                    if (sql.charAt(i) == '*' && i + 1 < len && sql.charAt(i + 1) == '/') {
                        out.append("*/");
                        i += 2;
                        break;
                    }
                    out.append(sql.charAt(i++));
                }
                continue;
            }
            // Bind placeholder :name (not := assignment)
            if (ch == ':' && i + 1 < len && sql.charAt(i + 1) != '=' && isBindStart(sql.charAt(i + 1))) {
                int start = i + 1;
                int end = start + 1;
                while (end < len && isBindPart(sql.charAt(end))) {
                    end++;
                }
                String name = sql.substring(start, end);
                out.append('?');
                if (namedBinds != null) {
                    Object v = namedBinds.containsKey(name) ? namedBinds.get(name) : findCaseInsensitive(namedBinds, name);
                    ordered.add(v);
                } else {
                    ordered.add(posIdx < positionalBinds.size() ? positionalBinds.get(posIdx++) : null);
                }
                i = end;
                continue;
            }
            // Existing '?' placeholder with positional binds
            if (ch == '?' && positionalBinds != null) {
                out.append('?');
                ordered.add(posIdx < positionalBinds.size() ? positionalBinds.get(posIdx++) : null);
                i++;
                continue;
            }
            out.append(ch);
            i++;
        }
        return new BoundSql(out.toString(), ordered);
    }

    private static boolean isBindStart(char c) {
        return Character.isLetterOrDigit(c) || c == '_';
    }

    private static boolean isBindPart(char c) {
        return Character.isLetterOrDigit(c) || c == '_' || c == '$' || c == '#';
    }

    private static Object findCaseInsensitive(Map<String, Object> map, String key) {
        for (Map.Entry<String, Object> entry : map.entrySet()) {
            if (entry.getKey().equalsIgnoreCase(key)) {
                return entry.getValue();
            }
        }
        return null;
    }

    private static SessionHolder requireSession(int connId) throws SQLException {
        SessionHolder session = SESSIONS.get(connId);
        if (session == null) {
            throw new SQLException("NJS-003: invalid connection", "08003", 0);
        }
        return session;
    }

    private static void closeAllSessions() {
        for (Integer key : new ArrayList<>(SESSIONS.keySet())) {
            SessionHolder holder = SESSIONS.remove(key);
            if (holder != null) {
                closeQuietly(holder);
            }
        }
    }

    private static void closeQuietly(SessionHolder holder) {
        Statement stmt = holder.activeStatement;
        if (stmt != null) {
            try {
                stmt.cancel();
            } catch (SQLException ignored) {
                // ignore
            }
        }
        try {
            holder.connection.close();
        } catch (SQLException ignored) {
            // ignore
        }
    }

    private static String parseVersionNumber(String productVersion) {
        if (productVersion == null) {
            return "";
        }
        Matcher m = VERSION_PATTERN.matcher(productVersion);
        return m.find() ? m.group(1) : "";
    }

    private static String extractOracleCode(String message) {
        if (message == null) {
            return "BRIDGE_SQL_ERROR";
        }
        Matcher m = Pattern.compile("\\b(ORA-\\d{5})\\b").matcher(message);
        return m.find() ? m.group(1) : "BRIDGE_SQL_ERROR";
    }

    private static void sendOk(String id, Object data) {
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("id", id);
        resp.put("ok", Boolean.TRUE);
        resp.put("data", data);
        writeResponse(resp);
    }

    private static void sendError(String id, String message, int errorNum, String code, String sqlState) {
        Map<String, Object> err = new LinkedHashMap<>();
        err.put("message", message);
        if (errorNum > 0) {
            err.put("errorNum", errorNum);
        }
        if (code != null && !code.isEmpty()) {
            err.put("code", code);
        }
        if (sqlState != null && !sqlState.isEmpty()) {
            err.put("sqlState", sqlState);
        }
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("id", id);
        resp.put("ok", Boolean.FALSE);
        resp.put("error", err);
        writeResponse(resp);
    }

    private static void writeResponse(Map<String, Object> resp) {
        String json = JsonCodec.stringify(resp);
        synchronized (STDOUT_LOCK) {
            protocolOut.println(json);
            protocolOut.flush();
        }
    }

    private static String asString(Object v) {
        return v == null ? "" : String.valueOf(v);
    }

    private static int asInt(Object v, int fallback) {
        if (v instanceof Number) {
            return ((Number) v).intValue();
        }
        if (v instanceof String) {
            try {
                return Integer.parseInt(((String) v).trim());
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return fallback;
    }

    private static boolean asBoolean(Object v, boolean fallback) {
        if (v instanceof Boolean) {
            return (Boolean) v;
        }
        return fallback;
    }

    /** Minimal, zero-dependency RFC 8259 JSON parser and serializer. */
    private static final class JsonCodec {
        private final String src;
        private int pos;

        private JsonCodec(String src) {
            this.src = src;
        }

        static Object parse(String text) {
            JsonCodec p = new JsonCodec(text);
            Object val = p.parseValue();
            p.skipWs();
            if (p.pos != p.src.length()) {
                throw new IllegalArgumentException("Trailing JSON content at position " + p.pos);
            }
            return val;
        }

        static String stringify(Object value) {
            StringBuilder sb = new StringBuilder();
            writeJson(sb, value);
            return sb.toString();
        }

        private static void writeJson(StringBuilder sb, Object value) {
            if (value == null) {
                sb.append("null");
            } else if (value instanceof String) {
                writeString(sb, (String) value);
            } else if (value instanceof Boolean) {
                sb.append((Boolean) value ? "true" : "false");
            } else if (value instanceof Number) {
                if (value instanceof Double) {
                    double d = (Double) value;
                    if (!Double.isFinite(d)) {
                        sb.append("null");
                        return;
                    }
                } else if (value instanceof Float) {
                    float f = (Float) value;
                    if (!Float.isFinite(f)) {
                        sb.append("null");
                        return;
                    }
                }
                sb.append(value.toString());
            } else if (value instanceof Map) {
                sb.append('{');
                boolean first = true;
                for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                    if (!first) sb.append(',');
                    first = false;
                    writeString(sb, String.valueOf(entry.getKey()));
                    sb.append(':');
                    writeJson(sb, entry.getValue());
                }
                sb.append('}');
            } else if (value instanceof List) {
                sb.append('[');
                List<?> list = (List<?>) value;
                for (int i = 0; i < list.size(); i++) {
                    if (i > 0) sb.append(',');
                    writeJson(sb, list.get(i));
                }
                sb.append(']');
            } else {
                writeString(sb, String.valueOf(value));
            }
        }

        private static void writeString(StringBuilder sb, String s) {
            sb.append('"');
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.append(String.format("\\u%04x", (int) c));
                        } else {
                            sb.append(c);
                        }
                }
            }
            sb.append('"');
        }

        private Object parseValue() {
            skipWs();
            if (pos >= src.length()) {
                throw new IllegalArgumentException("Unexpected end of JSON");
            }
            char c = src.charAt(pos);
            switch (c) {
                case '{': return parseObject();
                case '[': return parseArray();
                case '"': return parseString();
                case 't': expect("true"); return Boolean.TRUE;
                case 'f': expect("false"); return Boolean.FALSE;
                case 'n': expect("null"); return null;
                default:
                    if (c == '-' || (c >= '0' && c <= '9')) {
                        return parseNumber();
                    }
                    throw new IllegalArgumentException("Unexpected JSON char '" + c + "' at " + pos);
            }
        }

        private Map<String, Object> parseObject() {
            pos++; // '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (pos < src.length() && src.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWs();
                if (pos >= src.length() || src.charAt(pos) != '"') {
                    throw new IllegalArgumentException("Expected JSON object key at " + pos);
                }
                String key = parseString();
                skipWs();
                if (pos >= src.length() || src.charAt(pos) != ':') {
                    throw new IllegalArgumentException("Expected ':' at " + pos);
                }
                pos++;
                Object val = parseValue();
                map.put(key, val);
                skipWs();
                if (pos >= src.length()) {
                    throw new IllegalArgumentException("Unterminated JSON object");
                }
                char next = src.charAt(pos++);
                if (next == '}') return map;
                if (next != ',') {
                    throw new IllegalArgumentException("Expected ',' or '}' at " + (pos - 1));
                }
            }
        }

        private List<Object> parseArray() {
            pos++; // '['
            List<Object> list = new ArrayList<>();
            skipWs();
            if (pos < src.length() && src.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (true) {
                list.add(parseValue());
                skipWs();
                if (pos >= src.length()) {
                    throw new IllegalArgumentException("Unterminated JSON array");
                }
                char next = src.charAt(pos++);
                if (next == ']') return list;
                if (next != ',') {
                    throw new IllegalArgumentException("Expected ',' or ']' at " + (pos - 1));
                }
            }
        }

        private String parseString() {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < src.length()) {
                char c = src.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (pos >= src.length()) {
                        throw new IllegalArgumentException("Unterminated escape in JSON string");
                    }
                    char e = src.charAt(pos++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > src.length()) {
                                throw new IllegalArgumentException("Invalid unicode escape");
                            }
                            sb.append((char) Integer.parseInt(src.substring(pos, pos + 4), 16));
                            pos += 4;
                            break;
                        default:
                            throw new IllegalArgumentException("Invalid escape '\\" + e + "'");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated JSON string");
        }

        private Number parseNumber() {
            int start = pos;
            if (src.charAt(pos) == '-') pos++;
            while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
            boolean isFloat = false;
            if (pos < src.length() && src.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
            }
            if (pos < src.length() && (src.charAt(pos) == 'e' || src.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < src.length() && (src.charAt(pos) == '+' || src.charAt(pos) == '-')) pos++;
                while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
            }
            String token = src.substring(start, pos);
            if (!isFloat) {
                try {
                    return Long.parseLong(token);
                } catch (NumberFormatException ignored) {
                    return new BigDecimal(token);
                }
            }
            return Double.parseDouble(token);
        }

        private void expect(String literal) {
            if (!src.startsWith(literal, pos)) {
                throw new IllegalArgumentException("Expected '" + literal + "' at " + pos);
            }
            pos += literal.length();
        }

        private void skipWs() {
            while (pos < src.length()) {
                char c = src.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }
    }
}
