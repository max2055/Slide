import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { customElement, property, state } from "lit/decorators.js";
import "../components/app-dialog.js";
import "../components/app-notice.js";
import { basicSetup } from "codemirror";
import { EditorView } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { sql, MySQL, PostgreSQL, SQLDialect, schemaCompletionSource } from "@codemirror/lang-sql";
import { autocompletion, CompletionContext, type Completion, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { oneDark } from "@codemirror/theme-one-dark";
import { icons } from "../../../icons.js";
import { authFetch } from '../../../api/index.js';
import { hasListPermission } from '../components/resource-list-access.js';
import { currentUserId } from '../controllers/operations-api.js';

// Dameng DM8 SQL dialect for CodeMirror
const DamengDialect = SQLDialect.define({
  keywords: `
    ABORT ABS ABSOLUTE ACCESS ACTION ACTIVE ADD ADMIN AFTER AGGREGATE
    ALL ALLOCATE ALTER ANALYZE AND ANY ARCHIVELOG ARE ARRAY AS ASC
    ASSERTION AT AUTHORIZATION AUTO BACKUP BACKWARD BATCH BEFORE BEGIN
    BETWEEN BIGINT BINARY BIT BLOB BLOCK BODY BOOLEAN BOTH BREADTH
    BREAK BROWSE BULK BY CACHE CALL CALLED CASCADE CASCADED CASE CAST
    CATALOG CHANGE CHAR CHARACTER CHECK CHECKPOINT CLASS CLOB CLOSE
    CLUSTER CLUSTERED COALESCE COLLATE COLUMN COLUMNS COMMENT COMMIT
    COMMITTED COMPUTE CONNECT CONNECTION CONSTRAINT CONSTRAINTS
    CONTAINS CONTAINSTABLE CONTINUE CONVERT CORRESPONDING COUNT CREATE
    CROSS CUBE CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP
    CURRENT_USER CURSOR CYCLE DATA DATABASE DATABASES DATE DAY DBCC
    DEALLOCATE DEC DECIMAL DECLARE DEFAULT DEFERRABLE DEFERRED
    DELETE DENY DEPTH DESC DESCRIBE DESCRIPTOR DETERMINISTIC DIAGNOSTICS
    DIRECTORY DISABLE DISCONNECT DISK DISTINCT DISTRIBUTED DM DOMAIN
    DOUBLE DROP DUMMY DUMP DYNAMIC EACH ELSE ENABLE ENCLOSED END
    ERRLVL ERROR ERRORS ESCAPE ESTIMATE EVENT EXCEPT EXCEPTION EXEC
    EXECUTE EXISTS EXIT EXPLAIN EXTERNAL EXTRACT FALSE FETCH FILE
    FILLFACTOR FIRST FLOAT FLUSH FOLLOWING FOR FOREIGN FORTRAN FOUND
    FREE FREEPAGECLS FREETEXT FREETEXTTABLE FROM FULL FUNCTION
    GENERAL GENERATED GET GLOBAL GO GOTO GRANT GROUP GROUPING HAVING
    HOLD HOUR IDENTITY IF IMMEDIATE IN INDEX INDEXES INDICATOR INFILE
    INHERIT INITIAL INITIALLY INNER INOUT INPUT INSENSITIVE INSERT
    INSTEAD INT INTEGER INTERSECT INTERVAL INTO IS ISOLATION ITERATE
    JOIN KEY KILL LANGUAGE LARGE LAST LATERAL LDR LEAKPROOF LEFT
    LEVEL LIKE LIMIT LINEAR LINENO LOAD LOCAL LOCALTRANS LOCATION
    LOCK LOGFILE LOGIN LOOP LOW_PRIORITY MAIN MANUAL MATCH MAXVALUE
    MESSAGE_BYTE_MULTIPLIER MERGE MINVALUE MINUS MODE MODIFIES
    MODIFY MODULE MONTH MOVE MULTISET NATURAL NCHAR NEW NEXT NO NODE
    NOCHECK NONCLUSTERED NONE NOT NULL NULLIF NUMBER NUMERIC OF OFFLINE
    OFFSET OFFSETROWS OLD ON ONLINE ONLY OPEN OPENDATASOURCE
    OPENQUERY OPENROWSET OPENXML OPERATION OPTION OR ORDER OUTER
    OUTPUT OVER OVERLAPS OVERRIDE OWNER PACKAGE PAGE PAGES PARAMETER
    PARTIAL PARTITION PARTITIONS PASSWORD PATH PERCENT PERCENTILE_CONT
    PERCENTILE_DISC PERM PERMANENT PIVOT PLAN PLSQL PRECISION
    PREDICT PREPARE PRESERVE PRIMARY PRINT PRIOR PRIVILEGES PROC
    PROCEDURE PROCESSAUTHID PUBLIC PURGE QUERY QUOTES RAISERROR RANGE
    READ READS READTEXT REAL REBUILD RECONFIGURE RECOVER RECURSIVE
    REF REFERENCES REFERENCING REGEXP REINDEX REJECT RELATIVE RELEASE
    RELOCATE RENAME REPEATABLE REPLICATION REQUIRE RES RESET RESIGNAL
    RESOURCE RESTART RESTORE RESTRICT RESULT RETURN RETURNS REVERSE
    REVOKE RIGHT ROLE ROLLBACK ROLLUP ROUTINE ROW ROWCOUNT ROWGUIDCOL
    ROWS RULE SAVE SAVEPOINT SCHEMA SCHEMAS SCOPE SCROLL SEARCH
    SECOND SECTION SECURITY SEGMENT SELECT SEQUENCE SESSION SESSION_USER
    SET SETUSER SHOW SHUTDOWN SIBLINGS SIGNAL SIMILAR SIZE SMALLINT
    SNAPSHOT SOME SORT SPACE SPECIFIC SPECIFICTYPE SQL SQLCODE SQLERROR
    SQLEXCEPTION SQLSTATE SQLWARNING STABLE STANDARD START STARTPOINT
    STATEMENT STATIC STATISTICS STATUS STAY STORAGE STRAIGHT_JOIN
    STRING STRUCTURE STYLE SUBCLASS_ORIGIN SUBJECT SUBTYPE SUPERUSER
    SUSPEND SWITCH SYMMETRIC SYNONYM SYSBACKUP SYSDBA SYSDG SYSOPR
    SYSOUT SYSTEM_USER TABLE TABLES TABLESAMPLE TABLESPACE TEMP TEMPLATE
    TEMPORARY TERMINATE TEXT TEXTSIZE THEN TIME TIMESTAMP TIMESTAMPADD
    TIMESTAMPDIFF TINYINT TO TOP TRAILING TRAN TRANSACTION TRANSFORM
    TRIGGER TRIGGERS TRUE TRUNCATE TRY TSEQUAL TYPE UNBOUNDED
    UNCOMMITTED UNDER UNDO UNION UNIQUE UNKNOWN UNLIMITED UNLOCK UNPIVOT
    UNTIL UPDATE UPDATETEXT UPGRADE UPPER USAGE USE USER USING VALUE
    VALUES VARBINARY VARCHAR VARIABLE VARYING VERIFY VERSION VIEW
    VIEWS WAIT WHEN WHENEVER WHERE WHILE WINDOW WITH WITHIN WITHOUT
    WORK WRITE WRITETEXT XACT_ABORT YEAR ZONE
  `,
  builtin: `
    AVG COUNT MAX MIN SUM
    ABS CEIL CEILING COALESCE CONCAT CONVERT COS COSH CURDATE CURTIME
    DATABASE DATADIFF DATENAME DATEPART DAY DB_NAME DEFAULT DELETE
    DIFFERENCE DISTINCT DM_SQL_CREATE_HUGE_TABLE DUAL
    EXISTS EXP FLOOR GETDATE GETUTCDATE GREATEST GROUPING
    HASH_BYTES IDENT_CURRENT IDENT_INCR IDENT_SEED IDENTITY INDEX
    ISDATE ISNULL ISNUMERIC LAG LEAD LEFT LEN LOG LOG10 LOWER LTRIM
    MONTH NCHAR NEWID NEWSEQUENTIALID NVL OPENQUERY OPENROWSET
    PARSE PATINDEX POWER QUOTENAME RAND REPLACE REPLICATE REVERSE
    RIGHT ROUND ROW_NUMBER RTRIM SESSION_USER SIGN SIN SINH SPACE
    SQRT SQUARE STUFF SUBSTRING SUM SUSER_SNAME SYSDATETIME
    SESSIONPREFIX SOUNDEX SPACE SQRT SQUARE STUFF SUBSTRING
    SYSTEM_USER TAN TANH TEXTVALID TO_CHAR TO_DATE TO_NUMBER
    TRANSACTION TRIM TYPE UPDATE UPPER USER USER_NAME VAR VARIANCE
    V$BUFFER_POOL_STATISTICS V$DATAFILE V$DEADLOCK_HISTORY V$INSTANCE
    V$LOCK V$MEMORY_INFO V$PARAMETER V$SESSION V$SESSIONS
    V$SQLAREA V$SQL_HISTORY V$SYSSTAT V$VERSION
    DBA_DATA_FILES DBA_SEGMENTS DBA_TABLES DBA_TABLESPACES
    ALL_TABLES ALL_TAB_COLUMNS USER_TABLES
    DM_INI DBMS_XPLAN PLAN_TABLE
  `,
  types: `
    BIGINT BINARY BIT BLOB BOOLEAN CHAR CLOB DATE DATETIME
    DEC DECIMAL DOUBLE FLOAT IDENTITY INT INTEGER INTERVAL
    MEDIUMINT NATIONAL NCHAR NUMBER NUMERIC NVARCHAR RAW
    REAL ROWID SERIAL SMALLINT TEXT TIME TIMESTAMP TINYINT
    VARCHAR VARCHAR2 VARRAY VARYING XML
  `,
  plsqlQuotingMechanism: true,
  doubleQuotedStrings: false,
  spaceAfterDashes: false,
  identifierQuotes: '"',
  caseInsensitiveIdentifiers: true,
});

/**
 * Oracle PL/SQL dialect for CodeMirror
 */
const OracleDialect = SQLDialect.define({
  keywords: `
    ABORT ABS ACCESS ADD AFTER ALL ALTER ANALYZE AND ANY ARCHIVE ARCHIVELOG AS
    ASC ASSOCIATE AT AUDIT AUTHORIZATION AUTOEXTEND BACKUP BECOME BEFORE BEGIN
    BETWEEN BLOCK BODY BULK BY CACHE CALL CANCEL CASCADE CASE CHANGE CHECK
    CHECKPOINT CLOSE CLUSTER COALESCE COLUMN COLUMNS COMMENT COMMIT COMMITTED
    COMPILE COMPOUND COMPUTE CONNECT CONNECTION CONSTRAINT CONSTRAINTS CONTAINS
    CONTENT CONTINUE CONTROLFILE CONVERT CORRUPTION COST COUNT CREATE CROSS
    CUBE CURRENT CURSOR CYCLE DATA DATABASE DATAFILE DATAFILES DAY DBA DEALLOCATE
    DEBUG DECLARE DEFAULT DEFERRABLE DEFERRED DELETE DENSE_RANK DESC DIRECTORY
    DISABLE DISCONNECT DISK DISMOUNT DISTINCT DISTRIBUTED DROP DUMP EACH ELSE
    ENABLE ENCRYPT END ESCAPE EVENT EXCEPT EXCEPTION EXCEPTIONS EXCLUDE EXECUTE
    EXISTS EXIT EXPLAIN EXTENT EXTERNALLY FAILED FETCH FILE FLASHBACK FOR FORALL
    FORCE FOREIGN FREELIST FREELISTS FREEPOOL FROM FULL FUNCTION GLOBAL GO GOTO
    GRANT GROUP GROUPING HASH HAVING HEAP HOUR IDENTIFIED IDENTITY IF IMMEDIATE
    IN INACTIVE INCLUDING INCREMENT INDEX INDEXES INDICATOR INITIAL INITIALLY
    INITRANS INSERT INSTANCE INSTEAD INT INTERSECT INTO INVALIDATE IS ISOLATION
    JAVA JOIN KEY KILL LANGUAGE LATERAL LEVEL LIBRARY LIKE LIMIT LINK LIST
    LOB LOCAL LOCK LOG LOGFILE LOGGING LOGICAL LOGON LOOP MAIN MANAGE MANAGED
    MASTER MATCHED MATERIALIZED MAXEXTENTS MAXSIZE MAXVALUE MEMBER MERGE MINEXTENTS
    MINIMIZE MINUS MINUTE MINVALUE MLSLABEL MODE MODEL MODIFY MONITOR MONTH
    MOUNT MOVE MOVEMENT MULTISET NATIONAL NATURAL NESTED NEW NEXT NO NOARCHIVELOG
    NOAUDIT NOCACHE NOCOMPRESS NOCYCLE NOFORCE NOLOGGING NOMAXVALUE NOMINVALUE
    NONE NOORDER NORELY NORESETLOGS NORMAL NOSORT NOT NOTFOUND NOWAIT NULL
    NULLS NUMBER NUMERIC OBJECT OF OFFLINE OFFSET OID OLTP ON ONLINE ONLY OPEN
    OPERATOR OPTIMAL OPTION OR ORDER ORACLE ORGANIZATION OTHERS OUT OUTLINE
    OVER OVERFLOW OVERLAPS OWN PACKAGE PARALLEL PARTITION PARTITIONS PASSWIDTH
    PASSWORD PCTFREE PCTINCREASE PCTTHRESHOLD PCTUSED PCTVERSION PERCENT PERCENTILE
    PERMANENT PFILE PIPELINED PIVOT PLAN PLS_INTEGER PRECISION PRESERVE PRIMARY
    PRIVATE PRIVILEGES PROCEDURE PROFILE PUBLIC PURGE QUERY QUOTA RANGE READ
    READS REBUILD RECOVER RECOVERY RECYCLE REDO REDUCED REF REFERENCES REFERENCING
    REGEXP REJECT RELY RENAME REPLACE RESET RESETLOGS RESOURCE RESTRICT RESTRICTED
    RESULT RESUMABLE RETURN RETURNING REUSE REVOKE RIGHT ROLE ROLLBACK ROLLUP
    ROW ROWID ROWNUM ROWS RULE SAMPLE SAVE SAVEPOINT SCAN SCHEMA SCHEMAS SCOPE
    SCN SEARCH SECOND SECTION SECURE SEGMENT SELECT SEQUENCE SEQUENTIAL SERIALIZABLE
    SESSION SET SHARED SHARD SHOW SHUTDOWN SIBLINGS SID SIGNAL SIZE SKIP SMALLFILE
    SNAPSHOT SOME SORT SPECIFICATION SPLIT SQL SQLCODE SQLDATA SQLERROR SQLEXCEPTION
    SQLSTATE SQLWARNING STANDBY START STATEMENT STATIC STATISTICS STORAGE STORE
    SUBTYPE SUCCESSFUL SWITCH SYNONYM SYSDATE SYSTEM TABLE TABLES TABLESPACE
    TABLESPACES TEMPFILE TEMPLATE TEMPORARY TEST THAN THE THEN THROUGH TIES TIME
    TIMESTAMP TO TRACE TRACKING TRANSACTION TRIGGER TRUNCATE TRUST TYPE UB2 UB4
    UGA UID UNARCHIVED UNBOUNDED UNDER UNDO UNION UNIQUE UNLIMITED UNLOCK UNPIVOT
    UNTIL UNUSABLE UPDATE UPPER UPSERT USAGE USE USER USING VALIDATE VALIDATION
    VALUE VALUES VARRAY VARYING VERSION VIEW WAIT WHEN WHENEVER WHERE WHILE WITH
    WITHIN WITHOUT WORK WRITE WRITES XID YEAR ZONE
  `,
  builtin: `
    ABS ADD_MONTHS ASCII ASIN ATAN AVG BFILENAME BIN_TO_NUM BITAND
    CAST CEIL CHARTOROWID CHR COALESCE COMPOSE CONCAT CONVERT CORR
    COSH COUNT COVAR_POP COVAR_SAMP CUME_DIST CURRENT_DATE CURRENT_TIMESTAMP
    CV DATE DAYS_BETWEEN DBTIMEZONE DECODE DECOMPOSE DENSE_RANK
    DEREF DUAL DUMP EMPTY_BLOB EMPTY_CLOB EXISTS EXP EXTRACT
    FIRST FIRST_VALUE FLOOR FOLLOWING GREATER GREATEST GROUPING GROUPING_ID
    HEXTORAW INITCAP INSTR INSTRB LAST LAST_DAY LAST_VALUE LATERAL
    LEAST LENGTH LENGTHB LN LOCALTIMESTAMP LOWER LPAD LTRIM
    MAKE_REF MAX MEDIAN MIN MOD MONTHS_BETWEEN NANVL NEW_TIME NEXT_DAY
    NLS_CHARSET_DECL_LEN NLS_CHARSET_ID NLS_CHARSET_NAME NLS_INITCAP NLS_LOWER
    NLS_SORT NLS_UPPER NLSSORT NULLIF NUMTODSINTERVAL NUMTOYMINTERVAL
    NVL NVL2 ORA_DST_AFFECT ORA_DST_CONVERT ORA_DST_ERROR ORA_HASH
    PATH PERCENT_RANK PERCENTILE_CONT PERCENTILE_DISC POWER PREDICTION
    PREDICTION_BOUNDS PREDICTION_COST PREDICTION_DETAILS PREDICTION_PROBABILITY
    PREDICTION_SET PRESENTNNV PRESENTV PREVIOUS PTF RANK RATIO_TO_REPORT
    RAWTOHEX RAWNUM RAWTOCHAR RAWTONHEX REMAINDER REPLACE
    ROUND ROW_NUMBER RPAD RTRIM SESSIONTIMEZONE SHA1 SHA2 SIGN SIN
    SINH SOUNDEX SQRT STDDEV STDDEV_POP STDDEV_SAMP SUBSTR SUBSTRB
    SUM SYSDATE SYSTIMESTAMP TABLE TAN TANH TIME TIMESTAMP
    TO_BINARY_DOUBLE TO_BINARY_FLOAT TO_CHAR TO_CLOB TO_DATE TO_DSINTERVAL
    TO_LOB TO_MULTI_BYTE TO_NCHAR TO_NCLOB TO_NUMBER TO_RAW TO_SINGLE_BYTE
    TO_TIMESTAMP TO_TIMESTAMP_TZ TO_YMINTERVAL TRANSLATE TRIM TRUNC TZ_OFFSET
    UI UID UNISTR UPDATEXML UPPER USER USERENV UUID VALUE VAR_POP
    VAR_SAMP VARIANCE VARYING VSIZE WIDTH_BUCKET XMLAGG XMLCAST XMLCOLATTVAL
    XMLCOMMENT XMLCONCAT XMLDIFF XMLELEMENT XMLEXISTS XMLFOREST XMLISVALID
    XMLNAMESPACES XMLPARSE XMLPI XMLQUERY XMLROOT XMLSEQUENCE XMLSERIALIZE
    XMLTABLE XMLTRANSFORM XMLWRITE YEAR
    V$ARCHIVE_DEST V$ARCHIVED_LOG V$ASM_DISK V$ASM_DISKGROUP V$BACKUP
    V$DATABASE V$DATAFILE V$DBLINK V$DIAG_INFO V$EVENT_NAME V$INSTANCE
    V$LOCK V$LOG V$LOGFILE V$LOG_HISTORY V$MYSTAT V$NLS_PARAMETERS
    V$PARAMETER V$PGASTAT V$PROCESS V$RECOVERY_FILE_DEST V$RECOVERY_LOG
    V$RESERVED_WORDS V$SESSION V$SESSION_LONGOPS V$SESSION_WAIT
    V$SGA V$SGASTAT V$SEGMENT_STATISTICS V$SQL V$SQL_PLAN V$SQLAREA
    V$SYSSTAT V$SYSTEM_EVENT V$TABLESPACE V$TEMPFILE V$THREAD
    V$TRANSACTION V$UNDOSTAT V$VERSION V$WAITSTAT
    ALL_ALL_TABLES ALL_CONS_COLUMNS ALL_CONSTRAINTS ALL_DB_LINKS ALL_DEF_AUDIT_OPTS
    ALL_INDEXES ALL_IND_COLUMNS ALL_OBJECTS ALL_SEQUENCES ALL_SOURCE ALL_SYNONYMS
    ALL_TAB_COLUMNS ALL_TAB_COMMENTS ALL_TAB_PRIVS ALL_TABLES ALL_TRIGGERS ALL_USERS
    ALL_VIEWS
    DBA_AUDIT_EXISTS DBA_AUDIT_OBJECT DBA_AUDIT_SESSION DBA_AUDIT_STATEMENT
    DBA_AUDIT_TRAIL DBA_DATA_FILES DBA_DDL_LOCKS DBA_DML_LOCKS
    DBA_ERRORS DBA_EXP_FILES DBA_EXP_OBJECTS DBA_EXTENTS DBA_FREE_SPACE
    DBA_HIST_ACTIVE_SESS_HISTORY DBA_HIST_SNAPSHOT DBA_HIST_SQLTEXT
    DBA_INDEXES DBA_IND_COLUMNS DBA_JOBS DBA_OBJECTS DBA_OBJ_AUDIT_OPTS
    DBA_PRIV_AUDIT_OPTS DBA_PROFILES DBA_ROLES DBA_ROLE_PRIVS DBA_SEGMENTS
    DBA_SEQUENCES DBA_SOURCE DBA_SYNONYMS DBA_SYS_AUDIT_OPTS DBA_SYS_PRIVS
    DBA_TAB_COLUMNS DBA_TAB_COMMENTS DBA_TAB_PRIVS DBA_TABLES DBA_TABLESPACES
    DBA_TRIGGERS DBA_TS_QUOTAS DBA_USERS DBA_VIEWS
    USER_ARGUMENTS USER_AUDIT_OBJECT USER_AUDIT_SESSION USER_AUDIT_STATEMENT
    USER_AUDIT_TRAIL USER_CATALOG USER_CLUSTERS USER_COL_COMMENTS USER_COL_PRIVS
    USER_CONSTRAINTS USER_CONS_COLUMNS USER_DB_LINKS USER_DEPENDENCIES
    USER_ERRORS USER_EXTENTS USER_FREE_SPACE USER_INDEXES USER_IND_COLUMNS
    USER_JOBS USER_OBJECTS USER_OBJ_AUDIT_OPTS USER_PASSWORD_LIMITS
    USER_PROCEDURES USER_ROLE_PRIVS USER_SEGMENTS USER_SEQUENCES USER_SNAPSHOTS
    USER_SOURCE USER_SYNONYMS USER_SYS_PRIVS USER_TAB_COLUMNS USER_TAB_COMMENTS
    USER_TAB_PRIVS USER_TABLES USER_TABLESPACES USER_TRIGGERS USER_TS_QUOTAS
    USER_TYPES USER_USERS USER_VIEWS
    DBMS_OUTPUT DBMS_SQL DBMS_XPLAN DBMS_WORKLOAD_REPOSITORY
    UTL_FILE UTL_HTTP UTL_SMTP UTL_TCP
    PLAN_TABLE DUAL
  `,
  types: `
    BFILE BINARY_BIGINT BINARY_DOUBLE BINARY_FLOAT BINARY_INTEGER
    BLOB BOOLEAN CHAR CHARACTER CLOB DATE DEC DECIMAL DOUBLE
    FIXED FLOAT INT INTEGER INTERVAL LARGE LONG MATERIALIZED
    MONTH NCHAR NCLOB NUMBER NUMERIC NVARCHAR2 NVARCHAR
    PLS_INTEGER PRECISION RAW REAL ROWID SECOND SIGNSMALLINT
    SMALLINT STRING TIMESTAMP TIME UROWID VARCHAR VARCHAR2 YEAR
    SYS_REFCURSOR XMLTYPE
  `,
  plsqlQuotingMechanism: true,
  doubleQuotedStrings: false,
  spaceAfterDashes: false,
  identifierQuotes: '"',
  caseInsensitiveIdentifiers: true,
});

interface InstanceOption { id: number; name: string; db_type: string; host: string; port: number; }
interface SchemaObject { schema: string; tables: Array<{ name: string; alias?: string; columns: Array<{ name: string; type: string; nullable: boolean }> }>; }
interface ExecuteResult {
  columns?: string[];
  rows?: any[];
  rowCount?: number;
  truncated?: boolean;
  duration_ms?: number;
  error?: string;
  sourceInstanceId?: number;
  sourceInstanceName?: string;
  sourceDatabase?: string;
}

interface HistoryItem {
  id: string;
  sql: string;
  instanceName: string;
  instanceId: string;
  durationMs: number;
  rowCount: number;
  status: string;
  timestamp: number;
}

interface PlanNode {
  operation: string;
  rows: number;
  cost: number;
  children: PlanNode[];
  details: Record<string, any>;
}

interface UnknownExecutionReceipt {
  operationId: string;
  idempotencyKey?: string;
  approvalRequestId?: number;
  instanceId?: number;
  database?: string;
  sourceLabel: string;
  sqlText: string;
  message: string;
  tabId?: string;
  kind?: 'unknown' | 'completed_during_context_change';
  rowCount?: number;
  auditStatus?: string;
  checkedState?: string;
  checkedDetail?: string;
  checkedAt?: string;
}

interface CallerSessionSnapshot {
  userId: number | null;
  storageKey: string;
  tokenFingerprint: string | null;
  loginSessionId: string | null;
}

interface PersistedPendingWriteState {
  receipts: UnknownExecutionReceipt[];
  bindings: Record<string, string>;
}

interface Tab {
  id: string;
  name: string;
  sql: string;
  sqlVersion?: number;
  idempotencyBinding?: { key: string; fingerprint: string };
  idempotencyBindings?: Record<string, string>;
  editorView: EditorView | null;
  editorMountFailed?: boolean;
  result: ExecuteResult | null;
  error?: string | null;
  approvalResult?: any | null;
  unknownReceipt?: UnknownExecutionReceipt | null;
  unknownReceipts?: UnknownExecutionReceipt[];
}

@customElement("sql-console-page")
export class SqlConsolePage extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, css`
    :host { display: flex; flex-direction: column; height: calc(100vh - 104px); min-height: 520px; gap: var(--space-sm); }
    .resource-page-header { margin-bottom: var(--space-xs); flex-shrink: 0; }
    .resource-page-header h1 { margin: 0; color: var(--text-strong); font-size: var(--text-xl); line-height: 1.3; }

    .console-shell {
      display: flex; flex-direction: column; flex: 1; min-height: 0;
      background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg);
      box-shadow: var(--shadow-sm); overflow: hidden;
    }

    .toolbar {
      display: flex; align-items: center; justify-content: space-between;
      gap: var(--space-md); padding: var(--space-md) var(--space-lg);
      background: var(--card); border-bottom: 1px solid var(--border);
      flex-wrap: wrap; flex-shrink: 0;
    }
    .toolbar-context {
      display: flex; align-items: center; gap: var(--space-sm);
      flex-wrap: wrap; min-width: 0; flex: 1 1 auto;
    }
    .toolbar-actions {
      display: flex; align-items: center; gap: var(--space-sm);
      flex-wrap: wrap; flex-shrink: 0; margin-left: auto;
    }
    .toolbar-divider {
      width: 1px; height: 20px; background: var(--border);
      margin: 0 2px; flex-shrink: 0;
    }
    .toolbar select {
      height: var(--control-height, 40px);
      padding: var(--space-sm) 34px var(--space-sm) var(--space-md);
      border: 1px solid var(--input, var(--border)); border-radius: var(--radius-sm);
      font-size: var(--text-base); background-color: var(--input-bg, var(--card));
      color: var(--text-strong); min-width: 190px; max-width: 280px;
    }
    .toolbar select.database-select {
      min-width: 132px; max-width: 190px;
    }
    .dialect-badge {
      display: inline-flex; align-items: center; height: 24px; padding: 0 var(--space-sm);
      border-radius: var(--radius-sm); border: 1px solid var(--border);
      background: var(--panel-strong); color: var(--muted-strong);
      font-family: var(--mono); font-size: var(--text-xs); font-weight: 600;
      letter-spacing: 0.02em; white-space: nowrap; flex-shrink: 0;
    }

    .tab-bar {
      display: flex; align-items: flex-end; gap: var(--space-xs);
      padding: var(--space-xs) var(--space-md) 0;
      background: var(--panel-strong); border-bottom: 1px solid var(--border);
      overflow-x: auto; flex-shrink: 0; min-height: 38px;
    }
    .tab {
      display: inline-flex; align-items: center; gap: var(--space-xs);
      padding: 6px var(--space-md); border-radius: var(--radius-sm) var(--radius-sm) 0 0;
      cursor: pointer; font-size: var(--text-sm); font-weight: 500;
      color: var(--muted); white-space: nowrap; max-width: 180px;
      background: transparent; border: 1px solid transparent; border-bottom: none;
      margin-bottom: -1px;
    }
    .tab:hover { color: var(--text-strong); background: var(--bg-hover); }
    .tab.active {
      color: var(--text-strong); font-weight: 600;
      background: var(--card); border-color: var(--border);
      border-bottom: 1px solid var(--card);
    }
    .tab-label { overflow: hidden; text-overflow: ellipsis; cursor: text; }
    .tab-close { display: flex; align-items: center; justify-content: center; width: 16px; height: 16px; border: none; background: none; cursor: pointer; color: var(--muted); padding: 0; font-size: var(--text-md); border-radius: var(--radius-sm); }
    .tab-close:hover { background: var(--danger-subtle); color: var(--danger); }
    .tab-add { display: flex; align-items: center; justify-content: center; width: 26px; height: 26px; margin-bottom: 5px; border: none; background: none; cursor: pointer; color: var(--muted); font-size: 16px; font-weight: 600; border-radius: var(--radius-sm); flex-shrink: 0; }
    .tab-add:hover { background: var(--accent-subtle); color: var(--accent-text); }
    .tab-rename-input { font-size: var(--text-sm); padding: 0 var(--space-xs); border: 1px solid var(--accent); border-radius: var(--radius-sm); background: var(--card); color: var(--text); outline: none; width: 120px; }
    .tab-warning { font-size: var(--text-xs); color: var(--warn); margin: 0 0 8px var(--space-sm); white-space: nowrap; }

    .workbench-return-banner {
      display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); flex-wrap: wrap;
      padding: var(--space-sm) var(--space-md); border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
      border-radius: var(--radius-md); background: var(--accent-subtle); color: var(--text-strong); flex-shrink: 0;
    }
    .workbench-return-copy { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; font-size: var(--text-sm); }
    .workbench-return-copy span { color: var(--muted-strong, var(--muted)); }
    .active-investigations-bar {
      display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; flex-shrink: 0;
      padding: 6px var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm);
      background: var(--card); font-size: var(--text-xs); color: var(--muted);
    }
    .active-investigations-bar strong { color: var(--text-strong); font-weight: 600; }
    .active-investigation-link {
      display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px;
      border-radius: var(--radius-sm); border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
      background: var(--accent-subtle); color: var(--accent-text); text-decoration: none; font-weight: 500;
    }
    .active-investigation-link:hover { text-decoration: underline; }

    .main-area { display: flex; flex: 1; gap: 0; min-height: 0; background: var(--card); }
    .browser { width: 236px; flex-shrink: 0; border-right: 1px solid var(--border); overflow: auto; background: var(--panel-strong); display: flex; flex-direction: column; }
    .browser-header { padding: var(--space-sm) var(--space-md); font-size: var(--text-xs); font-weight: 600; color: var(--muted); border-bottom: 1px solid var(--border); position: sticky; top: 0; background: var(--panel-strong); z-index: 1; }
    .editor-area { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--card); }
    .cm-wrap { overflow: hidden; flex: 1; min-height: 160px; background: var(--card); }
    .cm-wrap .cm-editor { height: 100%; }
    .cm-wrap .cm-editor .cm-scroller { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: var(--text-base); }

    /* Object tree */
    .tree-node { user-select: none; }
    .schema-name { padding: var(--space-xs) var(--space-md); font-size: var(--text-sm); font-weight: 700; color: var(--text-strong); cursor: pointer; display: flex; align-items: center; gap: var(--space-xs); }
    .schema-name:hover { background: var(--bg-hover); }
    .table-name { padding: var(--space-xs) var(--space-md) var(--space-xs) var(--space-xl); font-size: var(--text-sm); color: var(--text); cursor: pointer; display: flex; align-items: center; gap: var(--space-xs); }
    .table-name:hover { background: var(--bg-hover); }
    .col-name { padding: var(--space-xs) var(--space-md) var(--space-xs) calc(var(--space-xl) + var(--space-md)); font-size: var(--text-xs); color: var(--muted); cursor: pointer; display: flex; justify-content: space-between; }
    .col-name:hover { background: var(--accent-subtle); color: var(--accent-text); }
    .col-type { font-size: 10px; color: var(--muted); }
    .icon { width: 14px; height: 14px; opacity: 1; }

    .results { border-top: 1px solid var(--border); overflow: hidden; max-height: 320px; display: flex; flex-direction: column; background: var(--card); }
    .results-header { padding: var(--space-sm) var(--space-md); font-size: var(--text-sm); background: var(--panel-strong); border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: var(--space-sm); flex-wrap: wrap; flex-shrink: 0; }
    .results-header-left { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; }
    .results-source { font-size: var(--text-xs); color: var(--muted); padding: 2px var(--space-sm); border-radius: var(--radius-sm); background: var(--card); border: 1px solid var(--border); }
    .results-truncated-banner { padding: var(--space-xs) var(--space-md); font-size: var(--text-xs); color: var(--warn-text, var(--text-strong)); background: var(--warn-subtle); border-bottom: 1px solid var(--warn); flex-shrink: 0; }
    .results-scroll { overflow: auto; flex: 1; }
    .results table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
    .results th { position: sticky; top: 0; background: var(--panel-strong); padding: 0; font-weight: 600; border-bottom: 1px solid var(--border); z-index: 1; }
    .results th:hover { background: var(--accent-subtle); }
    .result-sort { width: 100%; padding: var(--space-xs) var(--space-md); font: inherit; user-select: none; }
    .result-sort:focus-visible { outline-offset: -2px; }
    .result-sort-direction { color: var(--accent-text); font-size: var(--text-xs); }
    .results td { padding: var(--space-xs) var(--space-md); border-bottom: 1px solid var(--border); max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .results td.null { color: var(--muted); font-style: italic; }
    .results-header-right { display: flex; align-items: center; gap: var(--space-sm); }
    .page-info { font-size: var(--text-sm); color: var(--muted); white-space: nowrap; }
    .page-size-select { padding: var(--space-xs) 30px var(--space-xs) var(--space-sm); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); background-color: var(--input-bg, var(--card)); color: var(--text); }
    .page-nav { display: flex; align-items: center; gap: var(--space-xs); }
    .page-num { font-size: var(--text-sm); color: var(--muted); min-width: 40px; text-align: center; }
    .error-box { margin: var(--space-sm) var(--space-md); padding: var(--space-md) var(--space-lg); background: var(--danger-subtle); border: 1px solid var(--danger); border-radius: var(--radius-md); color: var(--danger); font-size: var(--text-base); font-family: monospace; white-space: pre-wrap; }
    .approval-notice { margin: var(--space-sm) var(--space-md); padding: var(--space-md); background: var(--warn-subtle); border: 1px solid var(--warn); border-radius: var(--radius-md); font-size: var(--text-base); }
    .approval-sql { margin: var(--space-sm) 0 0; padding: var(--space-sm) var(--space-md); background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-sm); font-family: var(--mono, monospace); font-size: var(--text-xs); white-space: pre-wrap; word-break: break-all; max-height: 160px; overflow: auto; }
    .unknown-receipt-box { margin: var(--space-sm) var(--space-md); padding: var(--space-md) var(--space-lg); background: var(--warn-subtle); border: 1px solid var(--warn); border-radius: var(--radius-md); color: var(--text-strong); font-size: var(--text-sm); display: flex; flex-direction: column; gap: var(--space-xs); }
    .unknown-receipt-meta { font-family: var(--mono, monospace); font-size: var(--text-xs); color: var(--muted); }
    .empty-state { padding: var(--space-xl); text-align: center; color: var(--muted); }
    .loading { padding: var(--space-lg); text-align: center; color: var(--muted); }

    /* Browser tabs (Schema/History toggle) */
    .browser-tabs { display: flex; border-bottom: 1px solid var(--border); flex-shrink: 0; background: var(--panel-strong); }
    .browser-tab { flex: 1; padding: var(--space-sm) var(--space-md); font-size: var(--text-sm); font-weight: 600; cursor: pointer; border: none; background: none; color: var(--muted); border-bottom: 2px solid transparent; }
    .browser-tab.active { color: var(--accent-text); border-bottom-color: var(--accent); background: var(--card); }

    /* History panel */
    .history-panel { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
    .history-search { padding: var(--space-sm); flex-shrink: 0; }
    .history-search-input { width: 100%; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); background: var(--card); color: var(--text); outline: none; box-sizing: border-box; }
    .history-search-input:focus { border-color: var(--accent); }
    .history-instance-filter { width: 100%; padding: var(--space-sm) 30px var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); background-color: var(--input-bg, var(--card)); color: var(--text); outline: none; box-sizing: border-box; margin-top: var(--space-sm); }
    .history-list { flex: 1; overflow-y: auto; padding: var(--space-xs) 0; }
    .history-item { padding: var(--space-sm) var(--space-md); cursor: pointer; border-bottom: 1px solid var(--border); transition: background .15s; }
    .history-item:hover { background: var(--accent-subtle); }
    .history-sql { font-family: var(--mono); font-size: var(--text-xs); color: var(--text); white-space: pre; overflow: hidden; text-overflow: ellipsis; margin-bottom: var(--space-xs); }
    .history-meta { display: flex; gap: var(--space-sm); font-size: 10px; color: var(--muted); flex-wrap: wrap; }
    .history-time { margin-left: auto; }
    .history-empty { padding: 32px var(--space-lg); text-align: center; }
    .history-empty-icon { font-size: 18px; color: var(--muted); margin-bottom: var(--space-sm); }
    .history-empty-text { font-size: var(--text-base); color: var(--muted); margin-bottom: var(--space-xs); }
    .history-empty-hint { font-size: var(--text-xs); color: var(--muted); }
    .history-end { padding: var(--space-md); text-align: center; font-size: var(--text-xs); color: var(--muted); }

    /* Plan tree */
    .plan-tree { font-family: var(--mono); font-size: var(--text-sm); overflow: auto; flex: 1; padding: var(--space-xs) 0; }
    .plan-node-row { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-xs) var(--space-sm); cursor: pointer; border-radius: var(--radius-sm); margin: var(--space-xs); transition: background .1s; }
    .plan-node-row:hover { background: var(--accent-subtle); }
    .plan-chevron { width: 14px; flex-shrink: 0; color: var(--muted); font-size: 10px; }
    .plan-chevron-empty { width: 14px; }
    .plan-op { flex: 1; font-weight: 500; color: var(--text-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .plan-stat { font-size: var(--text-xs); color: var(--muted); white-space: nowrap; flex-shrink: 0; }
    .plan-detail-badge { font-size: 10px; padding: 0 var(--space-sm); border-radius: var(--radius-md); background: var(--panel-strong); color: var(--muted); flex-shrink: 0; }
    .plan-children { margin-left: var(--space-xl); border-left: 1px solid var(--border); }

    /* Explain container */
    .explain-container { border-top: 1px solid var(--border); overflow: hidden; background: var(--card); max-height: 400px; display: flex; flex-direction: column; }
    .explain-summary { display: flex; justify-content: space-between; align-items: center; padding: var(--space-sm) var(--space-md); background: var(--panel-strong); border-bottom: 1px solid var(--border); flex-shrink: 0; }
    .explain-summary-stats { display: flex; gap: var(--space-lg); font-size: var(--text-sm); color: var(--text); }
    .explain-summary-stats strong { font-weight: 600; color: var(--text-strong); }
    .explain-grade { font-size: var(--text-sm); font-weight: 600; }
    .explain-toolbar { display: flex; justify-content: space-between; align-items: center; padding: var(--space-xs) var(--space-md); border-bottom: 1px solid var(--border); flex-shrink: 0; }
    .explain-toggle { display: flex; gap: var(--space-xs); background: var(--panel-strong); border-radius: var(--radius-sm); padding: var(--space-xs); }
    .explain-toggle-btn { padding: var(--space-xs) var(--space-md); font-size: var(--text-sm); font-weight: 500; border: none; background: transparent; color: var(--muted); cursor: pointer; border-radius: var(--radius-sm); }
    .explain-toggle-btn.active { background: var(--card); color: var(--text-strong); box-shadow: var(--shadow-sm); }
    /* Plan table */
    .plan-table-scroll { overflow: auto; flex: 1; }
    .plan-table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
    .plan-table th { position: sticky; top: 0; background: var(--panel-strong); padding: var(--space-sm) var(--space-md); text-align: left; font-weight: 600; border-bottom: 1px solid var(--border); z-index: 1; font-size: var(--text-xs); }
    .plan-table td { padding: var(--space-xs) var(--space-md); border-bottom: 1px solid var(--border); font-family: var(--mono); font-size: var(--text-xs); }
    .plan-table-detail { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
    .plan-table tr:hover td { background: var(--accent-subtle); }

    @media (max-width: 960px) {
      .toolbar { padding: var(--space-sm) var(--space-md); }
      .toolbar-actions { margin-left: 0; }
      .toolbar-divider { display: none; }
      .browser { width: 200px; }
    }
  `];

  @state() private instances: InstanceOption[] = [];
  @state() private instanceListLoading = true;
  @state() private instanceListError = '';
  private _instanceListRead?: AbortController;
  private _instanceDetailRead?: AbortController;
  @state() private selectedId = 0;
  @state() private requestedInstanceId = 0;
  @state() private requestedInstanceInvalid = false;
  @state() private requestedInstanceError = '';
  @property({ attribute: false }) canQuery = true;
  @property({ attribute: false }) canViewInvestigations?: boolean;
  @property({ attribute: false }) canViewIndexes?: boolean;
  @state() private returnTo = '';
  @state() private activeInvestigations: Array<{ id: string; title: string; updatedAt: string; lifecycle: string }> = [];
  @state() private activeInvestigationsLoading = false;
  @state() private activeInvestigationsError = '';
  @state() private indexDialogOpen = false;
  @state() private indexModuleReady = false;
  @state() private indexModuleError = '';
  @state() private sessionInvalidated = false;
  @state() private sessionNotice = '';
  @state() private _receiptRuntimeStatus: Record<string, { operationId?: string; checkedState?: string; checkedDetail?: string; checkedAt?: string; checkError?: string }> = {};
  @state() private _receiptCheckingKeys: Record<string, boolean> = {};
  private _receiptCheckSeq: Record<string, number> = {};
  @state() private selectedDatabase: string = '';
  @state() private databases: string[] = [];
  @state() private databasesError = '';
  @state() private schemas: SchemaObject[] = [];
  @state() private objectsError = '';
  @state() private reconnecting = false;
  @state() private expandedSchemas = new Set<string>();
  @state() private expandedTables = new Set<string>();
  @state() private error: string | null = null;
  @state() private loading = false;
  @state() private approvalResult: any = null;
  @state() private objectsLoading = false;

  @state() private tabs: Tab[] = [];
  @state() private activeTabId: string = '';
  @state() private _editingTabId: string | null = null;
  @state() private _editingTabName: string = '';
  @state() private _showTabConfirm: string | null = null;
  @state() private sortColumn: string | null = null;
  @state() private sortDirection: 'asc' | 'desc' | null = null;
  @state() private pageSize: number | 'all' = 50;
  @state() private currentPage: number = 1;

  @state() private sidebarView: 'schema' | 'history' = 'schema';
  @state() private historyItems: HistoryItem[] = [];
  @state() private historyLoading = false;
  @state() private historyError = '';
  private _historyRequestId = 0;
  @state() private historySearch = '';
  @state() private historyInstanceFilter = 0;
  @state() private historyOffset = 0;
  @state() private historyTotal = 0;
  @state() private historyHasMore = true;

  @state() private explainData: PlanNode | null = null;
  @state() private explainViewMode: 'tree' | 'table' = 'tree';
  @state() private explainLoading = false;
  @state() private explainError: string | null = null;
  private _explainRead?: AbortController;
  private _executeRead?: AbortController;
  private _targetEpoch = 0;
  private _execSeq = 0;
  private _expandedNodes: Set<PlanNode> = new Set();

  private readonly _dialect = new Compartment();
  private _qualifiedColumnSource?: { schemas: SchemaObject[]; complete: CompletionSource };

  private _sqlLanguage() {
    const type = this.instances.find(i => i.id === this.selectedId)?.db_type;
    const dialect = type === "postgresql" ? PostgreSQL : type === "oracle" ? OracleDialect : type === "dameng" ? DamengDialect : MySQL;
    return sql({ dialect, upperCaseKeywords: dialect !== MySQL });
  }

  private _refreshDialect() {
    for (const tab of this.tabs) {
      tab.editorView?.dispatch({ effects: this._dialect.reconfigure(this._sqlLanguage()) });
    }
  }

  private readonly STORAGE_KEY = 'sql-console-tabs';

  private _tokenFingerprint(token: string | null): string | null {
    if (!token) return null;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < token.length; i++) {
      const c = token.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16)}:${h2.toString(16)}:${token.length}`;
  }

  private _pendingStorageKeyForUser(uid: number | null): string {
    return `slide-sql-pending-receipts:${uid ?? 'default'}`;
  }

  private _pendingStorageKey(): string {
    return this._pendingStorageKeyForUser(currentUserId());
  }

  private _captureCallerSession(): CallerSessionSnapshot {
    const userId = currentUserId();
    let token: string | null = null;
    let loginSessionId: string | null = null;
    try {
      token = localStorage.getItem('token');
      loginSessionId = localStorage.getItem('slide_login_session_id');
    } catch {
      // Storage unavailable
    }
    return {
      userId,
      storageKey: this._pendingStorageKeyForUser(userId),
      tokenFingerprint: this._tokenFingerprint(token),
      loginSessionId,
    };
  }

  private _isSameCallerSession(pinned: CallerSessionSnapshot): boolean {
    const live = this._captureCallerSession();
    if (live.userId !== pinned.userId || live.storageKey !== pinned.storageKey) return false;
    if (pinned.loginSessionId !== live.loginSessionId && (pinned.loginSessionId !== null || live.loginSessionId !== null)) {
      return false;
    }
    if (pinned.tokenFingerprint && !live.tokenFingerprint) return false;
    if (pinned.userId === null && pinned.tokenFingerprint !== live.tokenFingerprint) return false;
    return true;
  }

  private _readPersistedPendingState(storageKey = this._pendingStorageKey()): PersistedPendingWriteState {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return { receipts: [], bindings: {} };
      const parsed = JSON.parse(raw);
      const receipts = Array.isArray(parsed?.receipts)
        ? parsed.receipts.filter((r: any) => r && typeof r.operationId === 'string' && typeof r.sqlText === 'string')
        : [];
      const bindings: Record<string, string> = parsed?.bindings && typeof parsed.bindings === 'object' && !Array.isArray(parsed.bindings)
        ? Object.fromEntries(
          Object.entries(parsed.bindings).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'),
        )
        : {};
      return { receipts, bindings };
    } catch {
      return { receipts: [], bindings: {} };
    }
  }

  private _writePersistedPendingState(
    state: PersistedPendingWriteState,
    storageKey = this._pendingStorageKey(),
  ): boolean {
    try {
      if (!state.receipts.length && !Object.keys(state.bindings).length) {
        localStorage.removeItem(storageKey);
        return localStorage.getItem(storageKey) === null;
      }
      const serialized = JSON.stringify(state);
      localStorage.setItem(storageKey, serialized);
      return localStorage.getItem(storageKey) === serialized;
    } catch {
      return false;
    }
  }

  private _persistPendingPreDispatch(
    storageKey: string,
    receipt: UnknownExecutionReceipt,
    binding?: { fingerprint: string; key: string },
  ): boolean {
    const state = this._readPersistedPendingState(storageKey);
    const filtered = state.receipts.filter(r =>
      r.operationId !== receipt.operationId
      && !(receipt.idempotencyKey && r.idempotencyKey === receipt.idempotencyKey),
    );
    filtered.push(receipt);
    const nextBindings = binding
      ? { ...state.bindings, [binding.fingerprint]: binding.key }
      : state.bindings;
    return this._writePersistedPendingState({ receipts: filtered, bindings: nextBindings }, storageKey);
  }

  private _compactReceiptForStorage(receipt: UnknownExecutionReceipt): UnknownExecutionReceipt {
    return {
      operationId: receipt.operationId,
      ...(receipt.idempotencyKey ? { idempotencyKey: receipt.idempotencyKey } : {}),
      ...(receipt.approvalRequestId !== undefined ? { approvalRequestId: receipt.approvalRequestId } : {}),
      ...(receipt.instanceId !== undefined ? { instanceId: receipt.instanceId } : {}),
      ...(receipt.database ? { database: receipt.database } : {}),
      sourceLabel: receipt.sourceLabel,
      sqlText: receipt.sqlText,
      ...(receipt.tabId ? { tabId: receipt.tabId } : {}),
      ...(receipt.kind ? { kind: receipt.kind } : {}),
      ...(receipt.checkedState ? { checkedState: receipt.checkedState } : {}),
      ...(receipt.auditStatus ? { auditStatus: receipt.auditStatus } : {}),
      message: receipt.kind === 'completed_during_context_change'
        ? '已提交，切勿重复执行'
        : '回执未知，切勿重复执行',
    };
  }

  private _persistUnknownReceipt(
    receipt: UnknownExecutionReceipt,
    storageKey = this._pendingStorageKey(),
  ): boolean {
    const state = this._readPersistedPendingState(storageKey);
    const filtered = state.receipts.filter(r =>
      r.operationId !== receipt.operationId
      && !(receipt.idempotencyKey && r.idempotencyKey === receipt.idempotencyKey),
    );
    if (this._writePersistedPendingState({ receipts: [...filtered, receipt], bindings: state.bindings }, storageKey)) {
      return true;
    }
    const compact = this._compactReceiptForStorage(receipt);
    return this._writePersistedPendingState({ receipts: [...filtered, compact], bindings: state.bindings }, storageKey);
  }

  /**
   * Atomically replace a pre-dispatch pending receipt (and optionally drop its now-committed
   * idempotency binding) in a SINGLE storage write. Never deletes the existing pre-dispatch
   * guard before replacement succeeds; if storage quota is exhausted after dispatch, tries a
   * compact form and otherwise preserves the pre-dispatch guard intact so page reload still
   * blocks duplicate writes (§6.3, I5).
   */
  private _replacePersistedPendingReceipt(
    storageKey: string,
    removeMatcher: { operationId?: string; approvalRequestId?: number; idempotencyKey?: string },
    replacement: UnknownExecutionReceipt,
    clearBindingFingerprint?: string,
  ): { persisted: boolean; preservedPrevious: boolean; compact: boolean } {
    const state = this._readPersistedPendingState(storageKey);
    const keptReceipts = state.receipts.filter(r => {
      if (removeMatcher.operationId && r.operationId === removeMatcher.operationId) return false;
      if (removeMatcher.approvalRequestId !== undefined && r.approvalRequestId === removeMatcher.approvalRequestId) return false;
      if (removeMatcher.idempotencyKey && r.idempotencyKey === removeMatcher.idempotencyKey) return false;
      if (r.operationId === replacement.operationId) return false;
      if (replacement.idempotencyKey && r.idempotencyKey === replacement.idempotencyKey) return false;
      return true;
    });
    const nextBindings = { ...state.bindings };
    if (clearBindingFingerprint) delete nextBindings[clearBindingFingerprint];

    if (this._writePersistedPendingState({ receipts: [...keptReceipts, replacement], bindings: nextBindings }, storageKey)) {
      return { persisted: true, preservedPrevious: false, compact: false };
    }
    const compact = this._compactReceiptForStorage(replacement);
    if (this._writePersistedPendingState({ receipts: [...keptReceipts, compact], bindings: nextBindings }, storageKey)) {
      return { persisted: true, preservedPrevious: false, compact: true };
    }
    const afterFailure = this._readPersistedPendingState(storageKey);
    const preservedPrevious = afterFailure.receipts.some(r =>
      (removeMatcher.operationId && r.operationId === removeMatcher.operationId)
      || (removeMatcher.approvalRequestId !== undefined && r.approvalRequestId === removeMatcher.approvalRequestId)
      || (removeMatcher.idempotencyKey && r.idempotencyKey === removeMatcher.idempotencyKey),
    );
    return { persisted: false, preservedPrevious, compact: false };
  }

  private _removePersistedUnknownReceipt(
    matcher: { operationId?: string; approvalRequestId?: number; idempotencyKey?: string },
    storageKey = this._pendingStorageKey(),
  ): boolean {
    const state = this._readPersistedPendingState(storageKey);
    const nextReceipts = state.receipts.filter(r => {
      if (matcher.operationId && r.operationId === matcher.operationId) return false;
      if (matcher.approvalRequestId !== undefined && r.approvalRequestId === matcher.approvalRequestId) return false;
      if (matcher.idempotencyKey && r.idempotencyKey === matcher.idempotencyKey) return false;
      return true;
    });
    if (nextReceipts.length !== state.receipts.length) {
      return this._writePersistedPendingState({ receipts: nextReceipts, bindings: state.bindings }, storageKey);
    }
    return true;
  }

  private _persistBinding(fingerprint: string, key: string, storageKey = this._pendingStorageKey()): boolean {
    const state = this._readPersistedPendingState(storageKey);
    if (state.bindings[fingerprint] === key) return true;
    return this._writePersistedPendingState({
      receipts: state.receipts,
      bindings: { ...state.bindings, [fingerprint]: key },
    }, storageKey);
  }

  private _removePersistedBinding(fingerprint: string, storageKey = this._pendingStorageKey()): boolean {
    const state = this._readPersistedPendingState(storageKey);
    if (!(fingerprint in state.bindings)) return true;
    const nextBindings = { ...state.bindings };
    delete nextBindings[fingerprint];
    return this._writePersistedPendingState({ receipts: state.receipts, bindings: nextBindings }, storageKey);
  }

  private _targetsMayOverlap(
    receiptInstanceId: number | undefined,
    receiptDatabase: string | undefined,
    targetInstanceId: number,
    targetDatabase: string,
  ): boolean {
    if (receiptInstanceId !== undefined && receiptInstanceId !== targetInstanceId) return false;
    const rDb = (receiptDatabase ?? '').trim();
    const tDb = (targetDatabase ?? '').trim();
    // An empty database string targets the instance's default database, which may be the
    // exact same physical schema as an explicit database selection on the same instance.
    if (!rDb || !tDb) return true;
    return rDb === tDb;
  }

  private get activeTab(): Tab | undefined {
    return this.tabs.find(t => t.id === this.activeTabId);
  }

  private get _canReloadInstance(): boolean {
    return this.selectedId > 0 && hasListPermission('instance:manage');
  }

  private _isConnectionUnavailablePayload(payload: { code?: unknown; error?: unknown } | null): boolean {
    const code = typeof payload?.code === 'string' ? payload.code.trim() : '';
    const error = typeof payload?.error === 'string' ? payload.error.trim() : '';
    return code === 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE'
      || error === 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE'
      || error === 'SOURCE_UNAVAILABLE';
  }

  private _formatInstanceMetadataError(
    subject: '对象目录' | '数据库列表',
    status: number,
    payload: { code?: unknown; error?: unknown } | null,
  ): string {
    const error = typeof payload?.error === 'string' ? payload.error.trim() : '';
    if (status === 401 || status === 403) {
      return `无权读取${subject}`;
    }
    if (this._isConnectionUnavailablePayload(payload) || status === 503) {
      return `${subject}读取失败：实例当前无法直连，请核对目标连通性或驱动配置`;
    }
    if (error === 'SOURCE_PERMISSION_DENIED' || status === 424) {
      return `${subject}读取失败：目标数据库账号缺少访问权限`;
    }
    if (error === 'SOURCE_READ_FAILED' || status === 502) {
      return `${subject}读取失败：目标数据库查询异常，请稍后重试`;
    }
    if (status === 404 || status === 410 || error === 'INSTANCE_REMOVED' || error === 'INSTANCE_NOT_FOUND') {
      return `${subject}读取失败：实例不存在或已删除`;
    }
    return `${subject}读取失败（HTTP ${status}）`;
  }

  private _formatReconnectError(data: { code?: unknown; error?: unknown } | null, status: number): string {
    const error = typeof data?.error === 'string' ? data.error.trim() : '';
    if (status === 401 || status === 403) return '无权执行重建连接';
    if (this._isConnectionUnavailablePayload(data) || status === 503) {
      return '重建连接失败：实例当前无法直连，请核对目标连通性或驱动配置';
    }
    if (status === 404 || status === 410 || error === 'INSTANCE_REMOVED' || error === 'INSTANCE_NOT_FOUND') {
      return '重建连接失败：实例不存在或已删除';
    }
    if (error && error !== 'INTERNAL_ERROR') return error;
    return `重建连接失败（HTTP ${status}）`;
  }

  private _formatExecutionFailure(data: { code?: unknown; error?: unknown } | null, status: number, ok: boolean): string {
    if (this._isConnectionUnavailablePayload(data)) {
      return '实例当前无法直连，请核对目标连通性或驱动配置';
    }
    const error = typeof data?.error === 'string' ? data.error.trim() : '';
    if (error && error !== 'INTERNAL_ERROR') return error;
    return ok ? '执行失败' : `执行失败（HTTP ${status}）`;
  }

  private async _reconnectSelectedInstance() {
    if (!this._canReloadInstance || this.reconnecting) return;
    const id = this.selectedId;
    this.reconnecting = true;
    try {
      const res = await authFetch(`/api/database/instances/${id}/reload`, {
        method: 'POST',
        headers: this._headers(),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        this.objectsError = this._formatReconnectError(data, res.status);
        return;
      }
      if (this.activeTab?.error && (this.activeTab.error.includes('实例未连接') || this.activeTab.error.includes('无法直连'))) {
        this.activeTab.error = null;
        this.tabs = [...this.tabs];
      }
      await this._selectInstance(id);
    } catch {
      this.objectsError = '重建连接请求失败，请检查网络或实例配置后重试';
    } finally {
      this.reconnecting = false;
    }
  }

  private static readonly RETIRED_SQL_DB_TYPES = new Set(['mongodb', 'redis', 'elasticsearch']);

  private _isRetiredLegacyInstance(instance?: InstanceOption | null): boolean {
    return Boolean(instance && SqlConsolePage.RETIRED_SQL_DB_TYPES.has(String(instance.db_type ?? '').toLowerCase()));
  }

  private get _canQuery(): boolean {
    const selected = this.instances.find(instance => instance.id === this.selectedId);
    return this.canQuery && !this.sessionInvalidated && !this.instanceListLoading
      && Boolean(selected) && !this._isRetiredLegacyInstance(selected)
      && Boolean(this.activeTab?.editorView);
  }

  private get _canApproveSql(): boolean {
    try {
      const perms = JSON.parse(localStorage.getItem('permissions') || '[]');
      return Array.isArray(perms) && (perms.includes('approval:approve') || perms.includes('*'));
    } catch {
      return false;
    }
  }

  private _headers() {
    const t = localStorage.getItem("token");
    return t ? { "Content-Type": "application/json", Authorization: `Bearer ${t}` } : { "Content-Type": "application/json" };
  }

  private _readUrlContext() {
    const params = new URL(location.href).searchParams;
    const hasInstanceParam = params.has('instanceId');
    const rawId = params.get('instanceId');
    const validId = rawId && /^[1-9]\d*$/.test(rawId) && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : 0;
    this.requestedInstanceId = validId;
    this.requestedInstanceInvalid = hasInstanceParam && validId === 0;
    this.requestedInstanceError = this.requestedInstanceInvalid
      ? 'URL 指定的目标实例参数无效，未自动切换到其他实例，请手动选择目标实例。'
      : '';
    const rawReturn = params.get('returnTo');
    this.returnTo = '';
    if (rawReturn && rawReturn.startsWith('/') && !rawReturn.startsWith('//') && !/[\\\x00-\x20]/.test(rawReturn)) {
      const consolePath = location.pathname.replace(/[/]$/, '');
      const basePath = consolePath.endsWith('/sql-console') ? consolePath.slice(0, -'/sql-console'.length) : '';
      try {
        const u = new URL(rawReturn, location.origin);
        const destination = u.pathname.replace(/[/]$/, '');
        if (u.origin === location.origin && ['/instance-detail', '/instances-db', '/dashboard', '/workbench'].some(path => destination === basePath + path)) {
          this.returnTo = u.pathname + u.search;
        }
      } catch { /* ignore */ }
    }
  }

  private get _canViewInvestigations(): boolean {
    return this.canViewInvestigations ?? hasListPermission('chat:view');
  }

  private get _canViewIndexes(): boolean {
    return this.canViewIndexes ?? hasListPermission('index:view');
  }

  private get _canViewInstanceDetail(): boolean {
    return hasListPermission('instance:view');
  }

  private get _isWorkbenchReturnTo(): boolean {
    if (!this.returnTo) return false;
    try {
      const consolePath = location.pathname.replace(/[/]$/, '');
      const basePath = consolePath.endsWith('/sql-console') ? consolePath.slice(0, -'/sql-console'.length) : '';
      const u = new URL(this.returnTo, location.origin);
      return u.pathname.replace(/[/]$/, '') === basePath + '/workbench';
    } catch {
      return false;
    }
  }

  private _investigationHref(investigationId: string): string {
    const params = new URLSearchParams({
      investigation: investigationId,
      returnTo: this._consoleHref(),
    });
    return `/workbench?${params}`;
  }

  private async _openIndexDiagnostics() {
    const selected = this.instances.find(instance => instance.id === this.selectedId);
    if (!selected || this._isRetiredLegacyInstance(selected)) return;
    this.indexDialogOpen = true;
    this.indexModuleError = '';
    if (!this.indexModuleReady) {
      try {
        await import('./index-management.ts');
        this.indexModuleReady = true;
      } catch {
        this.indexModuleError = '索引诊断视图加载失败，请重试。';
      }
    }
  }

  private _activeCallerSession: CallerSessionSnapshot | null = null;

  private _clearInMemoryUserState(invalidateSession = true) {
    this._targetEpoch += 1;
    this._instanceListRead?.abort();
    this._instanceListRead = undefined;
    this._instanceDetailRead?.abort();
    this._instanceDetailRead = undefined;
    this._executeRead?.abort();
    this._executeRead = undefined;
    this.loading = false;
    this.objectsLoading = false;
    this.historyLoading = false;
    this._historyRequestId++;
    this.error = null;
    this.approvalResult = null;
    this.historyItems = [];
    this.historyError = '';
    this.historyInstanceFilter = 0;
    this._receiptRuntimeStatus = {};
    this._receiptCheckingKeys = {};
    this._receiptCheckSeq = {};
    this._clearExplain();
    // Invalidate target instance/database/schema context and wipe all previous-user SQL editors
    // so an unrefreshed tab can never view or execute the prior account's SQL under a new identity.
    for (const tab of this.tabs) {
      if (tab.editorView) {
        tab.editorView.destroy();
        tab.editorView = null;
      }
    }
    this.selectedId = 0;
    this.selectedDatabase = '';
    this.requestedInstanceId = 0;
    this.requestedInstanceInvalid = false;
    this.requestedInstanceError = '';
    this.instances = [];
    this.schemas = [];
    this.databases = [];
    this.expandedSchemas = new Set();
    this.expandedTables = new Set();
    this.objectsError = '';
    this.databasesError = '';
    this.activeInvestigations = [];
    this.activeInvestigationsLoading = false;
    this.activeInvestigationsError = '';
    this.indexDialogOpen = false;
    const blankTab: Tab = { id: 'tab_' + Date.now(), name: '标签 1', sql: '', editorView: null, result: null };
    this.tabs = [blankTab];
    this.activeTabId = blankTab.id;
    if (invalidateSession) {
      this.sessionInvalidated = true;
      this.sessionNotice = '登录账号或会话已变更，已清空原账号 SQL 编辑器与执行目标；请确认当前身份后重新加载工作台。';
    }
    // Mount an empty editor immediately (without saving to localStorage) so DOM & state stay clean.
    this._switchTab(blankTab.id, false);
  }

  private _reloadAfterSessionChange() {
    this.sessionInvalidated = false;
    this.sessionNotice = '';
    this._activeCallerSession = this._captureCallerSession();
    for (const tab of this.tabs) {
      if (tab.editorView) {
        tab.editorView.destroy();
        tab.editorView = null;
      }
    }
    this._restoreTabs();
    void this.loadInstances();
    void this.updateComplete.then(() => {
      if (this.isConnected) this._switchTab(this.activeTabId, false);
    });
  }

  private _sessionBoundaryHandler = () => {
    this._activeCallerSession = this._captureCallerSession();
    this._clearInMemoryUserState(true);
  };

  private _storageBoundaryHandler = (e: StorageEvent) => {
    if (e.key !== null && e.key !== 'token' && e.key !== 'user' && e.key !== 'slide_login_session_id') return;
    const live = this._captureCallerSession();
    if (this._activeCallerSession && this._isSameCallerSession(this._activeCallerSession)) return;
    this._activeCallerSession = live;
    this._clearInMemoryUserState(true);
  };

  override connectedCallback() {
    super.connectedCallback();
    this._activeCallerSession = this._captureCallerSession();
    window.addEventListener("slide-session-expired", this._sessionBoundaryHandler);
    window.addEventListener("storage", this._storageBoundaryHandler);
    this._readUrlContext();
    if (!this.canQuery) return;
    this._restoreTabs();
    if (this.requestedInstanceInvalid) this.selectedId = 0;
    else if (this.requestedInstanceId > 0) this.selectedId = this.requestedInstanceId;
    void this.loadInstances();
    void this.updateComplete.then(() => {
      if (this.isConnected) this._switchTab(this.activeTabId);
    });
  }
  override disconnectedCallback() {
    super.disconnectedCallback();
    this._instanceListRead?.abort();
    this._instanceListRead = undefined;
    this._instanceDetailRead?.abort();
    this._executeRead?.abort();
    this._executeRead = undefined;
    this._historyRequestId++;
    this.historyLoading = false;
    this._clearExplain();
    window.removeEventListener("slide-session-expired", this._sessionBoundaryHandler);
    window.removeEventListener("storage", this._storageBoundaryHandler);
    for (const tab of this.tabs) {
      if (!tab.editorView) continue;
      tab.sql = tab.editorView.state.doc.toString();
      tab.editorView.destroy();
      tab.editorView = null;
    }
  }

  private _switchTab(tabId: string, persist = true) {
    const tab = this.tabs.find(t => t.id === tabId);
    if (!tab) return;
    if (this.activeTabId !== tabId) {
      this._clearExplain();
      this.activeTabId = tabId;
      this.sortColumn = null;
      this.sortDirection = null;
      this.currentPage = 1;
      if (persist) this._saveTabs();
    }

    const container = this.renderRoot?.querySelector<HTMLElement>(".cm-wrap");
    if (!container) return;

    if (tab.editorView) {
      if (tab.editorView.dom.parentElement !== container) {
        container.replaceChildren(tab.editorView.dom);
      }
    } else {
      container.replaceChildren();
      if (tab.editorMountFailed) return;
      try {
        tab.editorView = new EditorView({
          state: EditorState.create({
            doc: tab.sql,
            extensions: [
              basicSetup,
              this._dialect.of(this._sqlLanguage()),
              oneDark,
              autocompletion({ override: [this._sqlCompletions.bind(this)] }),
              EditorView.updateListener.of(update => {
                if (update.docChanged) {
                  tab.sqlVersion = (tab.sqlVersion ?? 0) + 1;
                  if (tab.approvalResult) {
                    tab.approvalResult = null;
                    this.tabs = [...this.tabs];
                  }
                  if (this.approvalResult) this.approvalResult = null;
                  if (this.activeTab === tab) this._clearExplain();
                  this._saveTabs();
                  this.requestUpdate();
                }
              }),
            ],
          }),
          parent: container,
        });
      } catch (error) {
        container.replaceChildren();
        tab.editorMountFailed = true;
        console.error("SQL 编辑器初始化失败", error);
      }
      this.requestUpdate();
    }

    if (tab.editorView) {
      void this.updateComplete.then(() => {
        if (this.activeTab === tab) tab.editorView?.focus();
      });
    }
  }

  private _retryEditor() {
    const tab = this.activeTab;
    if (!tab?.editorMountFailed) return;
    tab.editorMountFailed = false;
    this._switchTab(tab.id);
  }

  private _createTab(sql?: string) {
    const id = 'tab_' + Date.now();
    let name: string;
    if (sql && sql.trim()) {
      const firstLine = sql.trim().split('\n')[0];
      name = firstLine.length > 40 ? firstLine.slice(0, 40) + '...' : firstLine;
    } else {
      name = `标签 ${this.tabs.length + 1}`;
    }
    const newTab: Tab = { id, name, sql: sql || '', editorView: null, result: null };
    this.tabs = [...this.tabs, newTab];
    this._switchTab(id);
  }

  private _closeTab(tabId: string, force = false) {
    const tab = this.tabs.find(t => t.id === tabId);
    if (!tab) return;

    const hasContent = (tab.editorView?.state.doc.toString() ?? tab.sql).trim().length > 0;

    if (hasContent && !force) {
      this._showTabConfirm = tabId;
      return;
    }

    if (tab.editorView) {
      tab.editorView.destroy();
      tab.editorView = null;
    }

    this.tabs = this.tabs.filter(t => t.id !== tabId);

    if (this.tabs.length === 0) {
      this._createTab('');
      return;
    }

    if (this.activeTabId === tabId) {
      this._switchTab(this.tabs[0].id);
    }

    this._saveTabs();
  }

  private _saveTabs() {
    const data = {
      tabs: this.tabs.map(t => ({
        id: t.id,
        name: t.name,
        sql: t.editorView ? t.editorView.state.doc.toString() : (t.sql || ''),
      })),
      activeId: this.activeTabId,
      instanceId: this.selectedId,
    };
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Storage quota/unavailable — do not crash editor input or tab switching.
    }
  }

  private _restoreTabs() {
    const raw = localStorage.getItem(this.STORAGE_KEY);
    if (!raw) {
      this._createTab('');
      return;
    }
    try {
      const data = JSON.parse(raw);
      this.selectedId = Number.isSafeInteger(data.instanceId) && data.instanceId > 0 ? data.instanceId : 0;
      const persisted = this._readPersistedPendingState();
      this.tabs = data.tabs.map((t: any) => {
        const tabReceipts = persisted.receipts.filter(r => !r.tabId || r.tabId === t.id);
        return {
          id: t.id,
          name: t.name,
          sql: t.sql ?? '',
          editorView: null,
          result: null,
          ...(tabReceipts.length ? { unknownReceipts: tabReceipts, unknownReceipt: tabReceipts[0] } : {}),
          ...(Object.keys(persisted.bindings).length ? { idempotencyBindings: { ...persisted.bindings } } : {}),
        };
      });
      this.activeTabId = this.tabs.find(tab => tab.id === data.activeId)?.id ?? this.tabs[0]?.id ?? '';
      if (this.tabs.length === 0) {
        this._createTab('');
      }
    } catch {
      this._createTab('');
    }
  }

  private _startRename(tabId: string, currentName: string) {
    this._editingTabId = tabId;
    this._editingTabName = currentName;
  }

  private _finishRename() {
    if (this._editingTabId) {
      const tab = this.tabs.find(t => t.id === this._editingTabId);
      if (tab) {
        tab.name = this._editingTabName || tab.name;
        this.tabs = [...this.tabs];
        this._saveTabs();
      }
      this._editingTabId = null;
    }
  }

  private _sqlCompletions(context: CompletionContext): CompletionResult | null {
    const qualified = context.matchBefore(/(?:[\w$一-鿿]+|"(?:[^"]|"")*"|`(?:[^`]|``)*`)\.[\w$一-鿿]*/);
    if (qualified) {
      const dot = qualified.text.lastIndexOf('.');
      const from = qualified.from + dot + 1;
      const scopedColumns = this._completeQualifiedColumns(context, from);
      if (scopedColumns) return scopedColumns;

      const qualifier = qualified.text.slice(0, dot);
      const columns = new Map<string, Completion>();
      for (const schema of this.schemas) {
        for (const table of schema.tables || []) {
          if (table.name !== qualifier && table.alias !== qualifier) continue;
          for (const col of table.columns || []) {
            if (!columns.has(col.name)) {
              columns.set(col.name, { label: col.name, type: 'property', detail: col.type || 'column' });
            }
          }
        }
      }
      return columns.size ? { from, options: [...columns.values()] } : null;
    }

    const word = context.matchBefore(/[\w$.一-鿿]+/);
    if (!word) return null;

    const completions: Completion[] = [];
    for (const schema of this.schemas || []) {
      for (const table of (schema as any).tables || []) {
        completions.push({
          label: table.name,
          type: 'keyword',
          detail: `${(schema as any).schema || table.schema || 'public'}.${table.name}`,
        });
      }
    }

    if (completions.length === 0) {
      completions.push(
        { label: 'SELECT', type: 'keyword' }, { label: 'FROM', type: 'keyword' },
        { label: 'WHERE', type: 'keyword' }, { label: 'JOIN', type: 'keyword' },
        { label: 'LEFT JOIN', type: 'keyword' }, { label: 'INNER JOIN', type: 'keyword' },
        { label: 'INSERT', type: 'keyword' }, { label: 'UPDATE', type: 'keyword' },
        { label: 'DELETE', type: 'keyword' }, { label: 'GROUP BY', type: 'keyword' },
        { label: 'ORDER BY', type: 'keyword' }, { label: 'HAVING', type: 'keyword' },
        { label: 'LIMIT', type: 'keyword' }, { label: 'OFFSET', type: 'keyword' },
        { label: 'AS', type: 'keyword' }, { label: 'ON', type: 'keyword' },
        { label: 'AND', type: 'keyword' }, { label: 'OR', type: 'keyword' },
        { label: 'IN', type: 'keyword' }, { label: 'BETWEEN', type: 'keyword' },
        { label: 'LIKE', type: 'keyword' }, { label: 'IS NULL', type: 'keyword' },
        { label: 'IS NOT NULL', type: 'keyword' }, { label: 'DISTINCT', type: 'keyword' },
        { label: 'UNION', type: 'keyword' }, { label: 'EXPLAIN', type: 'keyword' },
      );
    }

    return { from: word.from, options: completions };
  }

  private _completeQualifiedColumns(context: CompletionContext, from: number): CompletionResult | null {
    if (!this.schemas.length) return null;
    if (this._qualifiedColumnSource?.schemas !== this.schemas) {
      const namespace: Record<string, Completion[]> = Object.create(null);
      for (const schema of this.schemas) {
        const schemaKey = schema.schema.replaceAll('.', '\\.');
        for (const table of schema.tables || []) {
          const tableKey = table.name.replaceAll('.', '\\.');
          const columns = (table.columns || []).map(col => ({
            label: col.name, type: 'property', detail: col.type || 'column',
          }));
          namespace[`${schemaKey}.${tableKey}`] = columns;
          (namespace[tableKey] ??= []).push(...columns);
        }
      }
      this._qualifiedColumnSource = { schemas: this.schemas, complete: schemaCompletionSource({ schema: namespace }) };
    }
    // CodeMirror resolves statement aliases before catalog names. Resolve at the dot so the editor filters only the column prefix.
    const match = this._qualifiedColumnSource.complete(new CompletionContext(context.state, from, context.explicit));
    if (!match || !('options' in match) || match.from !== from) return null;
    const options = match.options.filter(option => option.type === 'property');
    return options.length ? { from, options } : null;
  }

  private getSQL(): string {
    return this.activeTab?.editorView?.state.doc.toString() || "";
  }

  private getExecutionSQL(): string {
    const state = this.activeTab?.editorView?.state;
    if (!state) return "";
    const main = state.selection?.main;
    if (main && !main.empty && typeof state.sliceDoc === 'function') {
      const selected = state.sliceDoc(main.from, main.to).trim();
      if (selected) return selected;
    }
    return state.doc.toString();
  }

  private setSQL(sql: string) {
    const editor = this.activeTab?.editorView;
    if (!editor) return;
    const tx = editor.state.update({
      changes: { from: 0, to: editor.state.doc.length, insert: sql },
      selection: { anchor: sql.length },
    });
    editor.dispatch(tx);
    editor.focus();
  }

  private async _loadHistory(reset: boolean = false) {
    if (!reset && (this.historyLoading || this.historyError || !this.historyHasMore)) return;
    const requestId = ++this._historyRequestId;
    if (reset) { this.historyOffset = 0; this.historyItems = []; this.historyTotal = 0; this.historyHasMore = true; }
    this.historyError = '';
    if (!this.historyInstanceFilter) {
      this.historyLoading = false;
      this.historyHasMore = false;
      return;
    }
    this.historyLoading = true;
    try {
      const instanceFilter = this.historyInstanceFilter;
      const params = new URLSearchParams({
        limit: '50',
        offset: String(this.historyOffset),
        search: this.historySearch,
      });
      const res = await authFetch(`/api/database/instances/${instanceFilter}/query-history?${params}`, {
        headers: this._headers(),
      });
      if (!res.ok) throw new Error('加载失败');
      const data = await res.json();
      if (requestId !== this._historyRequestId) return;
      if (!Array.isArray(data?.items) || !Number.isFinite(data.total)) throw new Error('历史响应无效');
      if (reset) {
        this.historyItems = data.items;
      } else {
        this.historyItems = [...this.historyItems, ...data.items];
      }
      this.historyTotal = data.total;
      this.historyOffset += data.items.length;
      this.historyHasMore = this.historyItems.length < data.total;
    } catch {
      if (requestId === this._historyRequestId) this.historyError = '查询历史加载失败，请重试';
    } finally {
      if (requestId === this._historyRequestId) this.historyLoading = false;
    }
  }

  private _onHistoryScroll(e: Event) {
    const el = e.target as HTMLElement;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 100) {
      this._loadHistory(false);
    }
  }

  private _loadHistorySQL(sql: string) {
    const activeTab = this.tabs.find(t => t.id === this.activeTabId);
    if (!activeTab || !activeTab.editorView) return;
    const editor = activeTab.editorView;
    const tx = editor.state.update({
      changes: { from: 0, to: editor.state.doc.length, insert: sql },
      selection: { anchor: sql.length },
    });
    editor.dispatch(tx);
    editor.focus();
    this.requestUpdate();
  }

  private async loadInstances(retryButton?: HTMLButtonElement) {
    if (this._instanceListRead) return;
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, AbortSignal.timeout(15_000)]);
    this._instanceListRead = read;
    this.instanceListLoading = true;
    this.instances = [];
    this.schemas = [];
    this.databases = [];
    let moveFocus = false;
    try {
      const res = await authFetch("/api/database/instances", { headers: this._headers(), signal });
      signal.throwIfAborted();
      if (!res.ok) {
        if (res.status === 401) this.instanceListError = '登录已失效，请重新登录后读取数据库实例（HTTP 401）。';
        else if (res.status === 403) this.instanceListError = '没有权限读取数据库实例（HTTP 403）。';
        else if (res.status === 504) this.instanceListError = '读取数据库实例超时，请重试。';
        else this.instanceListError = `数据库实例读取失败（HTTP ${res.status}）。`;
        return;
      }
      const instances: unknown = await res.json().catch(() => null);
      signal.throwIfAborted();
      if (!Array.isArray(instances) || !instances.every(instance =>
        Number.isSafeInteger(instance?.id) && instance.id > 0
        && typeof instance.name === 'string' && typeof instance.db_type === 'string'
      )) {
        this.instanceListError = '数据库实例列表响应无效，请重试。';
        return;
      }
      moveFocus = Boolean(retryButton && this.shadowRoot?.activeElement === retryButton);
      this.instances = instances;
      this.instanceListError = '';
      if (this.requestedInstanceInvalid) {
        this.requestedInstanceError = 'URL 指定的目标实例参数无效，未自动切换到其他实例，请手动选择目标实例。';
        void this._selectInstance(0);
      } else if (this.requestedInstanceId > 0) {
        if (instances.some(instance => instance.id === this.requestedInstanceId)) {
          this.requestedInstanceError = '';
          void this._selectInstance(this.requestedInstanceId);
        } else {
          this.requestedInstanceError = `目标实例 #${this.requestedInstanceId} 不存在、未配置凭据或当前无权访问，未自动切换到其他实例。`;
          void this._selectInstance(0);
        }
      } else {
        const restoredId = instances.some(instance => instance.id === this.selectedId) ? this.selectedId : 0;
        void this._selectInstance(restoredId);
      }
    } catch {
      if (this._instanceListRead !== read) return;
      this.instanceListError = signal.reason?.name === 'TimeoutError'
        ? '读取数据库实例超时，请重试。'
        : '数据库实例读取失败，请重试。';
    } finally {
      if (this._instanceListRead === read) {
        this._instanceListRead = undefined;
        this.instanceListLoading = false;
        if (moveFocus) void this.updateComplete.then(() => {
          if (!this.isConnected || this.shadowRoot?.activeElement) return;
          if (this.instances.length) this.renderRoot.querySelector<HTMLSelectElement>('#sql-instance')?.focus();
          else this.activeTab?.editorView?.focus();
        });
      }
    }
  }

  private _invalidateMismatchedTargetState() {
    this._targetEpoch += 1;
    this._executeRead?.abort();
    this._executeRead = undefined;
    this.loading = false;
    this._clearExplain();
    let dirty = false;
    for (const tab of this.tabs) {
      if (tab.approvalResult) {
        tab.approvalResult = null;
        dirty = true;
      }
      if (tab.idempotencyBinding) {
        tab.idempotencyBinding = undefined;
      }
      if (tab.result && (tab.result.sourceInstanceId !== this.selectedId || (tab.result.sourceDatabase ?? '') !== this.selectedDatabase)) {
        tab.result = null;
        dirty = true;
      }
    }
    if (this.approvalResult) this.approvalResult = null;
    if (dirty) this.tabs = [...this.tabs];
  }

  private _selectDatabase(database: string) {
    if (database === this.selectedDatabase) return;
    this.selectedDatabase = database;
    this._invalidateMismatchedTargetState();
  }

  private _idempotencyFingerprint(tab: Tab | undefined, instanceId: number, database: string, sql: string): string {
    // Key by statement text & target rather than whole-document sqlVersion so editing an
    // unrelated statement in the same tab never mints a new idempotency key for a pending write.
    return JSON.stringify([tab?.id ?? 'default', instanceId, database, sql]);
  }

  private _idempotencyKeyFor(
    tab: Tab | undefined,
    instanceId: number,
    database: string,
    sql: string,
    storageKey = this._pendingStorageKey(),
  ): string {
    const fingerprint = this._idempotencyFingerprint(tab, instanceId, database, sql);
    const persisted = this._readPersistedPendingState(storageKey);
    const matchOverlappingKey = (bindings: Record<string, string> | undefined): string | undefined => {
      if (!bindings) return undefined;
      if (bindings[fingerprint]) return bindings[fingerprint];
      const tabId = tab?.id ?? 'default';
      for (const [fp, k] of Object.entries(bindings)) {
        try {
          const parsed = JSON.parse(fp);
          if (
            Array.isArray(parsed)
            && parsed[0] === tabId
            && Number(parsed[1]) === instanceId
            && String(parsed[3] ?? '').trim() === sql.trim()
            && this._targetsMayOverlap(Number(parsed[1]), String(parsed[2] ?? ''), instanceId, database)
          ) {
            return k;
          }
        } catch {
          // Ignore malformed legacy fingerprints.
        }
      }
      return undefined;
    };
    const existing = matchOverlappingKey(tab?.idempotencyBindings)
      ?? matchOverlappingKey(persisted.bindings)
      ?? (tab?.idempotencyBinding?.fingerprint === fingerprint ? tab.idempotencyBinding.key : undefined);
    if (existing) {
      if (tab) {
        tab.idempotencyBindings = { ...(tab.idempotencyBindings ?? {}), [fingerprint]: existing };
        tab.idempotencyBinding = { key: existing, fingerprint };
      }
      return existing;
    }
    const key = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `sql-${crypto.randomUUID()}`
      : `sql-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    if (tab) {
      tab.idempotencyBindings = { ...(tab.idempotencyBindings ?? {}), [fingerprint]: key };
      tab.idempotencyBinding = { key, fingerprint };
    }
    return key;
  }

  private _clearIdempotencyBinding(
    tab: Tab | undefined,
    fingerprint?: string,
    storageKey = this._pendingStorageKey(),
    updateTabMemory = true,
  ) {
    if (!fingerprint) return;
    this._removePersistedBinding(fingerprint, storageKey);
    if (!updateTabMemory || !tab) return;
    if (tab.idempotencyBindings && fingerprint in tab.idempotencyBindings) {
      const next = { ...tab.idempotencyBindings };
      delete next[fingerprint];
      tab.idempotencyBindings = next;
    }
    if (tab.idempotencyBinding?.fingerprint === fingerprint) {
      tab.idempotencyBinding = undefined;
    }
  }

  private _isClearlyReadOnlySql(sql: string): boolean {
    let stripped = sql.trim();
    while (stripped) {
      if (stripped.startsWith('--') || stripped.startsWith('#')) {
        const nl = stripped.indexOf('\n');
        stripped = nl === -1 ? '' : stripped.slice(nl + 1).trim();
        continue;
      }
      if (stripped.startsWith('/*')) {
        const end = stripped.indexOf('*/');
        if (end === -1) return false;
        stripped = stripped.slice(end + 2).trim();
        continue;
      }
      break;
    }
    if (!stripped) return false;
    // Strip a single trailing semicolon; reject multi-statement payloads as non-read-only.
    const withoutTrailingSemi = stripped.replace(/;\s*$/, '');
    if (withoutTrailingSemi.includes(';')) return false;
    if (!/^(?:SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|PRAGMA)\b/i.test(withoutTrailingSemi)) return false;
    if (/\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(withoutTrailingSemi)) {
      return false;
    }
    return true;
  }

  private async _selectInstance(id: number) {
    if (id && !this.instances.some(instance => instance.id === id)) return;
    const changed = id !== this.selectedId;
    if (changed) {
      this.expandedTables = new Set();
    }
    this._instanceDetailRead?.abort();
    const read = id ? new AbortController() : undefined;
    this._instanceDetailRead = read;
    this.selectedId = id;
    this._refreshDialect();
    this.selectedDatabase = '';
    if (changed) {
      this._invalidateMismatchedTargetState();
    }
    this.schemas = [];
    this.objectsError = '';
    this.databases = [];
    this.databasesError = '';
    this.activeInvestigations = [];
    this.activeInvestigationsError = '';
    this.activeInvestigationsLoading = false;
    this.indexDialogOpen = false;
    this.objectsLoading = Boolean(read);
    if (changed) this._saveTabs();
    if (!read) return;
    const { signal } = read;
    void this._loadDatabases(id, signal);
    if (this._canViewInvestigations) {
      void this._loadActiveInvestigations(id, signal);
    }
    try {
      const res = await authFetch(`/api/database/instances/${id}/schema-objects`, { headers: this._headers(), signal });
      if (res.ok) {
        const schemas = await res.json() as SchemaObject[];
        if (!signal.aborted) {
          this.schemas = schemas;
          this.expandedSchemas = new Set(schemas.map(s => s.schema));
        }
      } else {
        const payload = await res.json().catch(() => null) as { code?: unknown; error?: unknown } | null;
        if (!signal.aborted) {
          this.objectsError = this._formatInstanceMetadataError('对象目录', res.status, payload);
        }
      }
    } catch {
      if (!signal.aborted) this.objectsError = '对象目录读取失败，请重试';
    }
    if (!signal.aborted) this.objectsLoading = false;
  }

  private async _loadDatabases(id: number, signal: AbortSignal) {
    try {
      const res = await authFetch(`/api/database/instances/${id}/databases`, { headers: this._headers(), signal });
      if (res.ok) {
        const databases = await res.json();
        if (!signal.aborted && Array.isArray(databases)) {
          this.databases = databases;
          this.databasesError = '';
        }
      } else {
        const payload = await res.json().catch(() => null) as { code?: unknown; error?: unknown } | null;
        if (!signal.aborted) {
          this.databasesError = this._formatInstanceMetadataError('数据库列表', res.status, payload);
        }
      }
    } catch {
      if (!signal.aborted) this.databasesError = '数据库列表读取失败，请重试';
    }
  }

  private async _loadActiveInvestigations(instanceId: number, signal: AbortSignal) {
    this.activeInvestigationsLoading = true;
    this.activeInvestigationsError = '';
    try {
      const res = await authFetch(`/api/investigations?resource=instance:${instanceId}&state=open&limit=5`, {
        headers: this._headers(),
        signal,
        cache: 'no-store',
      });
      if (signal.aborted) return;
      if (!res.ok) {
        this.activeInvestigations = [];
        this.activeInvestigationsError = res.status === 401 || res.status === 403 ? '' : '关联调查读取失败';
        return;
      }
      const data = await res.json().catch(() => null) as { items?: Array<{ id?: unknown; title?: unknown; updatedAt?: unknown; lifecycle?: unknown }> } | null;
      if (signal.aborted) return;
      this.activeInvestigations = Array.isArray(data?.items)
        ? data.items
          .filter(item => item && typeof item.id === 'string' && typeof item.title === 'string')
          .map(item => ({
            id: String(item.id),
            title: String(item.title),
            updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
            lifecycle: typeof item.lifecycle === 'string' ? item.lifecycle : 'open',
          }))
        : [];
    } catch {
      if (!signal.aborted) {
        this.activeInvestigations = [];
        this.activeInvestigationsError = '关联调查读取失败';
      }
    } finally {
      if (!signal.aborted) this.activeInvestigationsLoading = false;
    }
  }

  private _toggleSchema(schema: string) {
    const s = new Set(this.expandedSchemas);
    s.has(schema) ? s.delete(schema) : s.add(schema);
    this.expandedSchemas = s;
  }
  private _toggleTable(key: string) {
    const s = new Set(this.expandedTables);
    s.has(key) ? s.delete(key) : s.add(key);
    this.expandedTables = s;
  }

  private _quoteIdentifier(name: string): string {
    const instance = this.instances.find(i => i.id === this.selectedId);
    const dbType = instance?.db_type;
    if (dbType === 'mysql') return `\`${name}\``;
    if (dbType === 'postgresql' || dbType === 'oracle' || dbType === 'dameng') return `"${name}"`;
    return `"${name}"`;
  }
  private _insertTable(table: string) { this.setSQL(this.getSQL() + this._quoteIdentifier(table)); }
  private _insertColumn(col: string) { this.setSQL(this.getSQL() + this._quoteIdentifier(col)); }

  private isDangerous(sql: string) {
    return /\b(DROP|TRUNCATE|ALTER\s+(TABLE|DATABASE|SCHEMA)|CREATE\s+(TABLE|DATABASE|SCHEMA|INDEX)|GRANT|REVOKE|DELETE\b(?!\s+FROM\s*$)|UPDATE\b(?!\s+\w+\s+SET\s*$)|INSERT\b(?!\s+INTO\s*$))\b/i.test(sql);
  }

  private _formatSourceLabel(instanceName?: string, database?: string, instanceId?: number): string {
    const inst = instanceName || (instanceId ? `实例 #${instanceId}` : '');
    if (inst && database) return `${inst} / ${database}`;
    return inst || database || '';
  }

  private _setTabError(targetTabId: string, message: string, sourceLabel?: string) {
    const formatted = sourceLabel ? `[${sourceLabel}] ${message}` : message;
    const targetTab = this.tabs.find(tab => tab.id === targetTabId);
    if (targetTab) {
      targetTab.error = formatted;
      this.tabs = [...this.tabs];
    } else if (!this.tabs.length) {
      this.error = formatted;
    }
  }

  private _formatApprovalRejection(data: any, status: number): string {
    if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim();
    const reasonCode = typeof data?.reasonCode === 'string' ? data.reasonCode : '';
    const detail = typeof data?.detail === 'string' && data.detail.trim() ? data.detail.trim() : '';
    const reasonMap: Record<string, string> = {
      READ_DOES_NOT_REQUIRE_APPROVAL: '该语句属于只读查询，无需提交变更审批',
      SQL_STATEMENT_NOT_APPROVABLE: '该语句类型不支持通过 SQL 审批提交',
      OPERATION_ALREADY_EXISTS: '相同的审批请求已存在，请勿重复提交',
    };
    const mapped = reasonMap[reasonCode];
    if (mapped) return detail ? `${mapped}（${detail}）` : mapped;
    if (detail) return detail;
    if (status === 403) return '无权限提交该实例的写操作审批';
    if (status === 400) return '审批请求参数或语句不符合要求，未提交审批';
    return `审批提交未成功（HTTP ${status}）`;
  }

  private async _execute() {
    if (this._activeCallerSession && !this._isSameCallerSession(this._activeCallerSession)) {
      this._activeCallerSession = this._captureCallerSession();
      this._clearInMemoryUserState(true);
      return;
    }
    if (!this._canQuery || this.loading) return;
    const sql = this.getExecutionSQL().trim();
    if (!sql) return;
    // Pin execution target (tab, instance, database, SQL version, target epoch, caller session)
    // at initiation so edits, target switches, or cross-tab account switches never misroute
    // results, approvals, or persisted receipts (§6.3, I4, I5).
    const caller = this._captureCallerSession();
    this._activeCallerSession = caller;
    const activeTab = this.activeTab;
    const targetTabId = activeTab?.id ?? '';
    const targetInstanceId = this.selectedId;
    const targetInstanceName = this.instances.find(i => i.id === targetInstanceId)?.name || (targetInstanceId ? `实例 #${targetInstanceId}` : '');
    const targetDatabase = this.selectedDatabase;
    // Refuse to re-execute or create a second approval for the same statement & potentially
    // overlapping target while ANY unresolved/unacknowledged receipt is pending (§6.3, I4, I5).
    // Check both the active tab and user-scoped persisted receipts so reload/tab recreation or
    // switching between implicit default database ("") and explicit database name never bypasses it.
    const activeTabReceipts = this._getUnknownReceipts(activeTab, caller.storageKey);
    const candidateReceipts = [
      ...activeTabReceipts,
      ...this._readPersistedPendingState(caller.storageKey).receipts.filter(pr =>
        !activeTabReceipts.some(r => r.operationId === pr.operationId),
      ),
    ];
    const pendingUnknown = candidateReceipts.find(
      r => r.sqlText.trim() === sql
        && this._targetsMayOverlap(r.instanceId, r.database, targetInstanceId, targetDatabase),
    );
    if (pendingUnknown) {
      if (activeTab && !activeTabReceipts.some(r => r.operationId === pendingUnknown.operationId)) {
        this._recordUnknownReceipt(targetTabId, pendingUnknown, caller);
      }
      this._setTabError(
        targetTabId,
        pendingUnknown.kind === 'completed_during_context_change'
          ? `操作 ${pendingUnknown.operationId} 已在编辑或切换目标期间于服务端提交成功，已阻止误重复执行；如需再次执行请先点击“我已记录操作号”。`
          : `操作 ${pendingUnknown.operationId} 执行结果尚待核实，已阻止重复执行或重新立单；请先核查原操作或核实完成后点击“我已记录操作号”。`,
        pendingUnknown.sourceLabel,
      );
      return;
    }
    const pinnedEpoch = this._targetEpoch;
    const pinnedSqlVersion = activeTab?.sqlVersion ?? 0;
    const execSeq = ++this._execSeq;
    const idempotencyFingerprint = this._idempotencyFingerprint(activeTab, targetInstanceId, targetDatabase, sql);
    const idempotencyKey = this._idempotencyKeyFor(activeTab, targetInstanceId, targetDatabase, sql, caller.storageKey);
    this._executeRead?.abort();
    const controller = new AbortController();
    this._executeRead = controller;
    this.loading = true;
    this.sortColumn = null;
    this.sortDirection = null;
    this.currentPage = 1;
    this.error = null;
    this.approvalResult = null;
    if (activeTab) {
      activeTab.result = null;
      activeTab.error = null;
      activeTab.approvalResult = null;
      this.tabs = [...this.tabs];
    }

    // Always let the server classify dialect-aware SQL semantics (§6.2).
    // Safe reads execute directly; eligible low-risk writes execute under
    // policy_low_risk when authorized; high-risk/DDL statements return 409
    // NEEDS_APPROVAL with 0 executions and transition cleanly to approval/confirmation.
    try {
      await this._directExecute(
        sql,
        targetTabId,
        targetInstanceId,
        targetDatabase,
        targetInstanceName,
        { pinnedEpoch, pinnedSqlVersion, execSeq, idempotencyKey, idempotencyFingerprint, signal: controller.signal, caller },
      );
    } finally {
      if (this._executeRead === controller) {
        this._executeRead = undefined;
      }
      if (this._execSeq === execSeq) {
        this.loading = false;
      }
    }
  }

  private _isExecutionCurrent(targetTabId: string, pinnedEpoch?: number, pinnedSqlVersion?: number): boolean {
    if (pinnedEpoch !== undefined && this._targetEpoch !== pinnedEpoch) return false;
    if (pinnedSqlVersion !== undefined) {
      const targetTab = this.tabs.find(tab => tab.id === targetTabId);
      if (!targetTab || (targetTab.sqlVersion ?? 0) !== pinnedSqlVersion) return false;
    }
    return true;
  }

  private _getUnknownReceipts(tab: Tab | undefined, storageKey = this._pendingStorageKey()): UnknownExecutionReceipt[] {
    if (!tab) return [];
    const list = Array.isArray(tab.unknownReceipts) ? [...tab.unknownReceipts] : [];
    // Support direct single-receipt clearing in tests (tab.unknownReceipt = null).
    if (list.length === 1 && tab.unknownReceipt === null) {
      this._removePersistedUnknownReceipt({
        operationId: list[0].operationId,
        idempotencyKey: list[0].idempotencyKey,
      }, storageKey);
      tab.unknownReceipts = [];
      return [];
    }
    if (tab.unknownReceipt && !list.some(r => r.operationId === tab.unknownReceipt!.operationId)) {
      list.unshift(tab.unknownReceipt);
    }
    return list;
  }

  private _recordUnknownReceipt(
    targetTabId: string,
    receipt: UnknownExecutionReceipt,
    caller?: CallerSessionSnapshot,
    persist = true,
  ): boolean {
    const storageKey = caller?.storageKey ?? this._pendingStorageKey();
    const withTab: UnknownExecutionReceipt = {
      ...receipt,
      ...(targetTabId ? { tabId: receipt.tabId ?? targetTabId } : {}),
    };
    const persisted = persist ? this._persistUnknownReceipt(withTab, storageKey) : true;
    // Never render a previous user's receipt into a newly signed-in user's UI.
    if (caller && !this._isSameCallerSession(caller)) return persisted;
    const targetTab = this.tabs.find(tab => tab.id === targetTabId);
    if (targetTab) {
      const existing = this._getUnknownReceipts(targetTab, storageKey).filter(r =>
        r.operationId !== withTab.operationId
        && !(withTab.idempotencyKey && r.idempotencyKey === withTab.idempotencyKey),
      );
      const next = [...existing, withTab];
      targetTab.unknownReceipts = next;
      targetTab.unknownReceipt = next[0] ?? null;
      targetTab.approvalResult = null;
      targetTab.error = null;
      this.tabs = [...this.tabs];
    } else {
      this.error = `${withTab.message}（操作号：${withTab.operationId}）`;
    }
    return persisted;
  }

  /**
   * Returns pending/unacknowledged receipts that should be visible for read-only
   * verification: receipts belonging to the active tab PLUS any orphaned receipts
   * in the current user's storage bucket whose original query tab was closed or
   * cleared across logout/re-login. Never returns anything while sessionInvalidated,
   * and never copies old SQL back into the executable editor.
   */
  private _getVisibleUnknownReceipts(storageKey = this._pendingStorageKey()): UnknownExecutionReceipt[] {
    if (this.sessionInvalidated) return [];
    const visible = [...this._getUnknownReceipts(this.activeTab, storageKey)];
    const openTabIds = new Set(this.tabs.map(t => t.id));
    const seenOps = new Set(visible.map(r => r.operationId));
    const seenKeys = new Set(visible.map(r => r.idempotencyKey).filter((k): k is string => Boolean(k)));
    const persisted = this._readPersistedPendingState(storageKey).receipts;
    for (const receipt of persisted) {
      const isOrphaned = !receipt.tabId || !openTabIds.has(receipt.tabId);
      if (!isOrphaned) continue;
      if (seenOps.has(receipt.operationId)) continue;
      if (receipt.idempotencyKey && seenKeys.has(receipt.idempotencyKey)) continue;
      visible.push(receipt);
      seenOps.add(receipt.operationId);
      if (receipt.idempotencyKey) seenKeys.add(receipt.idempotencyKey);
    }
    return visible;
  }

  private _receiptRuntimeKey(receipt: Pick<UnknownExecutionReceipt, 'operationId' | 'idempotencyKey'>): string {
    return receipt.idempotencyKey || receipt.operationId;
  }

  private _formatReceiptStatusDisplay(receipt: UnknownExecutionReceipt): string {
    const rt = this._receiptRuntimeStatus[this._receiptRuntimeKey(receipt)];
    const effectiveOpId = rt?.operationId ?? receipt.operationId;
    const effectiveState = rt?.checkedState ?? receipt.checkedState;
    const effectiveDetail = rt?.checkedDetail ?? receipt.checkedDetail;
    const effectiveAt = rt?.checkedAt ?? receipt.checkedAt;
    let base = effectiveDetail || '';
    if (!base && effectiveState) {
      if (effectiveState === 'not_found') {
        base = `暂未在操作台账查到对应记录${effectiveAt ? `（核实时间 ${effectiveAt}）` : ''}，请核对目标库与审计日志后再决定是否继续。`;
      } else {
        base = `服务端状态：${effectiveState}（操作号 ${effectiveOpId}${receipt.auditStatus === 'failed' ? '，审计待补记' : ''}${effectiveAt ? `，核实时间 ${effectiveAt}` : ''}）`;
      }
    }
    if (rt?.checkError) {
      return base ? `${base} · 本次复查失败：${rt.checkError}（保留上次核实结果）` : `查询原操作状态失败：${rt.checkError}`;
    }
    return base;
  }

  private _dismissUnknownReceipt(
    targetTabId: string,
    matcher: { operationId?: string; approvalRequestId?: number; idempotencyKey?: string },
    caller?: CallerSessionSnapshot,
  ) {
    const storageKey = caller?.storageKey ?? this._pendingStorageKey();
    this._removePersistedUnknownReceipt(matcher, storageKey);
    if (caller && !this._isSameCallerSession(caller)) return;
    if (matcher.idempotencyKey || matcher.operationId) {
      const nextRuntime = { ...this._receiptRuntimeStatus };
      if (matcher.idempotencyKey) delete nextRuntime[matcher.idempotencyKey];
      if (matcher.operationId) delete nextRuntime[matcher.operationId];
      this._receiptRuntimeStatus = nextRuntime;
    }
    const targetTab = this.tabs.find(tab => tab.id === targetTabId);
    if (targetTab) {
      const next = this._getUnknownReceipts(targetTab, storageKey).filter(r => {
        if (matcher.operationId && r.operationId === matcher.operationId) return false;
        if (matcher.approvalRequestId !== undefined && r.approvalRequestId === matcher.approvalRequestId) return false;
        if (matcher.idempotencyKey && r.idempotencyKey === matcher.idempotencyKey) return false;
        return true;
      });
      targetTab.unknownReceipts = next;
      targetTab.unknownReceipt = next[0] ?? null;
    }
    this.requestUpdate();
  }

  private _isTerminalOperationState(state?: string): boolean {
    if (!state) return false;
    return state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'rejected' || state === 'completed';
  }

  private async _checkUnknownReceiptStatus(targetTabId: string, receipt: UnknownExecutionReceipt) {
    const caller = this._captureCallerSession();
    const runtimeKey = this._receiptRuntimeKey(receipt);
    const reqSeq = (this._receiptCheckSeq[runtimeKey] ?? 0) + 1;
    this._receiptCheckSeq[runtimeKey] = reqSeq;
    this._receiptCheckingKeys = { ...this._receiptCheckingKeys, [runtimeKey]: true };
    try {
      let op: any = null;
      const isPendingPlaceholder = receipt.operationId.startsWith('pending:') || receipt.operationId.startsWith('approval-');
      if (!isPendingPlaceholder) {
        const res = await authFetch(`/api/operations/${encodeURIComponent(receipt.operationId)}`, { headers: this._headers() });
        if (res.status === 404) {
          op = null;
        } else if (!res.ok) {
          throw new Error(`查询服务暂不可用（HTTP ${res.status}）`);
        } else {
          op = await res.json().catch(() => null);
          if (!op || typeof op !== 'object' || !op.id) {
            throw new Error('操作状态响应格式无效');
          }
        }
      } else if (receipt.idempotencyKey) {
        const res = await authFetch(
          `/api/operations?idempotencyKey=${encodeURIComponent(receipt.idempotencyKey)}&limit=10`,
          { headers: this._headers() },
        );
        if (!res.ok) {
          throw new Error(`查询服务暂不可用（HTTP ${res.status}）`);
        }
        const data = await res.json().catch(() => null);
        if (!data || !Array.isArray(data.operations)) {
          throw new Error('操作台账响应格式无效');
        }
        op = data.operations.find((item: any) => item?.idempotencyKey === receipt.idempotencyKey) ?? null;
      }
      // Guard BEFORE writing any persisted/runtime/tab state: drop responses
      // from superseded overlapping requests or switched caller sessions.
      if (!this._isSameCallerSession(caller) || this._receiptCheckSeq[runtimeKey] !== reqSeq) return;
      const checkedState = op?.state ? String(op.state) : 'not_found';
      const persistedCurrent = this._readPersistedPendingState(caller.storageKey).receipts.find(
        r => r.operationId === receipt.operationId || (receipt.idempotencyKey && r.idempotencyKey === receipt.idempotencyKey),
      );
      const runtimeState = this._receiptRuntimeStatus[runtimeKey]?.checkedState;
      const persistedState = persistedCurrent?.checkedState;
      const alreadyTerminal = this._isTerminalOperationState(runtimeState)
        || this._isTerminalOperationState(persistedState)
        || this._isTerminalOperationState(receipt.checkedState);
      // Never allow a delayed non-terminal snapshot (e.g. running/pending/not_found)
      // to overwrite an already confirmed terminal state from this tab OR another
      // browser tab persisted in localStorage.
      if (alreadyTerminal && !this._isTerminalOperationState(checkedState)) {
        if (persistedCurrent && this._isTerminalOperationState(persistedState) && !this._isTerminalOperationState(runtimeState)) {
          this._receiptRuntimeStatus = {
            ...this._receiptRuntimeStatus,
            [runtimeKey]: {
              operationId: persistedCurrent.operationId,
              checkedState: persistedCurrent.checkedState,
              checkedDetail: persistedCurrent.checkedDetail,
              checkedAt: persistedCurrent.checkedAt,
            },
          };
          const targetTab = this.tabs.find(tab => tab.id === targetTabId);
          if (targetTab) {
            const existing = this._getUnknownReceipts(targetTab, caller.storageKey);
            targetTab.unknownReceipts = existing;
            targetTab.unknownReceipt = existing[0] ?? null;
            this.tabs = [...this.tabs];
          }
          this.requestUpdate();
        }
        return;
      }
      const checkedAt = new Date().toISOString();
      const effectiveOpId = op?.id ? String(op.id) : (persistedCurrent?.operationId ?? receipt.operationId);
      const checkedDetail = op?.id
        ? `服务端状态：${checkedState}（操作号 ${op.id}${op.result?.auditStatus === 'failed' ? '，审计待补记' : ''}，核实时间 ${checkedAt}）`
        : `暂未在操作台账查到对应记录（核实时间 ${checkedAt}），请核对目标库与审计日志后再决定是否继续。`;
      const updated: UnknownExecutionReceipt = {
        ...(persistedCurrent ?? receipt),
        operationId: effectiveOpId,
        checkedState,
        checkedDetail,
        checkedAt,
      };
      this._replacePersistedPendingReceipt(
        caller.storageKey,
        { operationId: receipt.operationId, idempotencyKey: receipt.idempotencyKey },
        updated,
      );
      this._receiptRuntimeStatus = {
        ...this._receiptRuntimeStatus,
        [runtimeKey]: { operationId: effectiveOpId, checkedState, checkedDetail, checkedAt },
      };
      const targetTab = this.tabs.find(tab => tab.id === targetTabId);
      if (targetTab) {
        const existing = this._getUnknownReceipts(targetTab, caller.storageKey);
        if (existing.some(r => r.operationId === receipt.operationId || (receipt.idempotencyKey && r.idempotencyKey === receipt.idempotencyKey))) {
          targetTab.unknownReceipts = existing.map(r =>
            (r.operationId === receipt.operationId || (receipt.idempotencyKey && r.idempotencyKey === receipt.idempotencyKey)) ? updated : r,
          );
          targetTab.unknownReceipt = targetTab.unknownReceipts[0] ?? null;
        }
        this.tabs = [...this.tabs];
      }
      this.requestUpdate();
    } catch (err) {
      if (!this._isSameCallerSession(caller) || this._receiptCheckSeq[runtimeKey] !== reqSeq) return;
      // Service outage / network error must NEVER overwrite a previously confirmed state.
      const reason = err instanceof Error && err.message
        ? err.message
        : '查询原操作状态失败，请稍后重试或直接查看操作审计。';
      const prev = this._receiptRuntimeStatus[runtimeKey];
      this._receiptRuntimeStatus = {
        ...this._receiptRuntimeStatus,
        [runtimeKey]: {
          operationId: prev?.operationId ?? receipt.operationId,
          checkedState: prev?.checkedState ?? receipt.checkedState,
          checkedDetail: prev?.checkedDetail ?? receipt.checkedDetail,
          checkedAt: prev?.checkedAt ?? receipt.checkedAt,
          checkError: reason,
        },
      };
      const targetTab = this.tabs.find(tab => tab.id === targetTabId);
      if (targetTab) {
        this._setTabError(targetTabId, `查询原操作状态失败：${reason}`, receipt.sourceLabel);
      }
      this.requestUpdate();
    } finally {
      if (this._isSameCallerSession(caller) && this._receiptCheckSeq[runtimeKey] === reqSeq) {
        const nextChecking = { ...this._receiptCheckingKeys };
        delete nextChecking[runtimeKey];
        this._receiptCheckingKeys = nextChecking;
      }
    }
  }

  private async _directExecute(
    sql: string,
    targetTabId = this.activeTab?.id ?? '',
    targetInstanceId = this.selectedId,
    targetDatabase = this.selectedDatabase,
    targetInstanceName = this.instances.find(i => i.id === targetInstanceId)?.name || '',
    binding?: {
      pinnedEpoch?: number;
      pinnedSqlVersion?: number;
      execSeq?: number;
      idempotencyKey?: string;
      idempotencyFingerprint?: string;
      signal?: AbortSignal;
      caller?: CallerSessionSnapshot;
    },
  ) {
    const caller = binding?.caller ?? this._captureCallerSession();
    const sourceLabel = this._formatSourceLabel(targetInstanceName, targetDatabase, targetInstanceId);
    const headers: Record<string, string> = { ...this._headers() };
    if (binding?.idempotencyKey) headers['Idempotency-Key'] = binding.idempotencyKey;
    const mayMutate = !this._isClearlyReadOnlySql(sql);
    const preDispatchOpId = binding?.idempotencyKey ? `pending:${binding.idempotencyKey}` : `pending-${Date.now()}`;
    if (mayMutate && binding?.idempotencyKey && binding?.idempotencyFingerprint) {
      // Atomically persist BOTH the pending receipt and idempotency binding BEFORE network
      // dispatch so page refresh, component rebuild, or mid-flight abort can never lose track
      // of a potentially committed write (§6.3, I4, I5). If durable persistence fails (e.g.,
      // browser storage quota exhausted), fail closed before sending any write while leaving
      // read-only queries unaffected.
      const persisted = this._persistPendingPreDispatch(
        caller.storageKey,
        {
          operationId: preDispatchOpId,
          idempotencyKey: binding.idempotencyKey,
          instanceId: targetInstanceId,
          database: targetDatabase,
          sourceLabel,
          sqlText: sql,
          tabId: targetTabId,
          kind: 'unknown',
          message: '写入请求已派发但尚未收到最终回执，请先核查原操作状态，切勿重复执行。',
        },
        { fingerprint: binding.idempotencyFingerprint, key: binding.idempotencyKey },
      );
      if (!persisted) {
        this._clearIdempotencyBinding(
          this.tabs.find(tab => tab.id === targetTabId),
          binding.idempotencyFingerprint,
          caller.storageKey,
          this._isSameCallerSession(caller),
        );
        if (this._isSameCallerSession(caller)) {
          this._setTabError(
            targetTabId,
            '浏览器本地存储空间不足或不可用，无法在派发前持久化写入防重记录，已阻止本次写入（只读查询不受影响）。请清理浏览器站点存储后重试。',
            sourceLabel,
          );
        }
        return;
      }
    }
    try {
      const res = await authFetch(`/api/database/instances/${targetInstanceId}/execute`, {
        method: "POST",
        headers,
        signal: binding?.signal,
        body: JSON.stringify({ sql, database: targetDatabase || undefined, policy_write: true }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 409 && (data?.executionState === 'unknown' || data?.reasonCode === 'OPERATION_ALREADY_EXISTS') && data?.operationId) {
        this._recordUnknownReceipt(targetTabId, {
          operationId: String(data.operationId),
          idempotencyKey: binding?.idempotencyKey,
          approvalRequestId: typeof data.approvalRequestId === 'number' ? data.approvalRequestId : undefined,
          instanceId: targetInstanceId,
          database: targetDatabase,
          sourceLabel,
          sqlText: sql,
          kind: 'unknown',
          message: data?.reasonCode === 'OPERATION_ALREADY_EXISTS'
            ? `相同操作已登记（当前状态：${data.state ?? 'unknown'}），请按操作号核对结果，勿重复提交。`
            : (data?.error || '执行回执未知，请根据操作号核对目标库与审计记录，切勿盲目重复执行。'),
        }, caller);
        return;
      }
      if (mayMutate && (res.status >= 500 || !data)) {
        this._recordUnknownReceipt(targetTabId, {
          operationId: data?.operationId
            ? String(data.operationId)
            : preDispatchOpId,
          idempotencyKey: binding?.idempotencyKey,
          instanceId: targetInstanceId,
          database: targetDatabase,
          sourceLabel,
          sqlText: sql,
          kind: 'unknown',
          message: data?.error
            ? `写入请求返回异常状态（HTTP ${res.status}：${data.error}），服务端可能已提交，请按幂等键或审计记录核实，切勿重复执行。`
            : `写入请求返回异常或空响应（HTTP ${res.status}），服务端可能已提交，请按幂等键或审计记录核实，切勿重复执行。`,
        }, caller);
        return;
      }

      const sameCaller = this._isSameCallerSession(caller);
      if (!sameCaller) {
        // Account/session changed while this request was in flight: reconcile ONLY the
        // original caller's storage bucket and never touch the newly active user's UI/storage.
        if (mayMutate) {
          if (res.ok && data?.success) {
            const committedOpId = String(data.operationId ?? preDispatchOpId);
            this._replacePersistedPendingReceipt(
              caller.storageKey,
              { operationId: preDispatchOpId, idempotencyKey: binding?.idempotencyKey },
              {
                operationId: committedOpId,
                idempotencyKey: binding?.idempotencyKey,
                instanceId: targetInstanceId,
                database: targetDatabase,
                sourceLabel,
                sqlText: sql,
                tabId: targetTabId,
                kind: 'completed_during_context_change',
                rowCount: typeof data.rowCount === 'number' ? data.rowCount : undefined,
                auditStatus: typeof data.auditStatus === 'string' ? data.auditStatus : undefined,
                checkedState: 'succeeded',
                checkedDetail: `服务端已提交成功（操作号 ${committedOpId}，影响 ${data.rowCount ?? 0} 行）`,
                message: '会话切换期间原写入已在服务端提交成功，切勿重复执行。',
              },
              binding?.idempotencyFingerprint,
            );
          } else {
            this._removePersistedUnknownReceipt(
              { operationId: preDispatchOpId, idempotencyKey: binding?.idempotencyKey },
              caller.storageKey,
            );
            this._clearIdempotencyBinding(undefined, binding?.idempotencyFingerprint, caller.storageKey, false);
          }
        }
        return;
      }

      const isCurrent = this._isExecutionCurrent(targetTabId, binding?.pinnedEpoch, binding?.pinnedSqlVersion);
      const targetTab = this.tabs.find(tab => tab.id === targetTabId);

      if (!isCurrent) {
        if (res.ok && data?.success && mayMutate) {
          // Never delete the pre-dispatch guard before the completion receipt is durably
          // stored (§6.3, I5). Replace atomically in one write (with compact fallback), and
          // if quota was exhausted after dispatch, preserve the pre-dispatch guard intact.
          const auditFailed = data?.auditStatus === 'failed' || data?.execution_result?.auditStatus === 'failed';
          const auditError = data?.auditError || data?.execution_result?.auditError || 'audit_write_failed';
          const committedOpId = String(data.operationId ?? preDispatchOpId);
          const completionReceipt: UnknownExecutionReceipt = {
            operationId: committedOpId,
            idempotencyKey: binding?.idempotencyKey,
            instanceId: targetInstanceId,
            database: targetDatabase,
            sourceLabel,
            sqlText: sql,
            tabId: targetTabId,
            kind: 'completed_during_context_change',
            rowCount: typeof data.rowCount === 'number' ? data.rowCount : undefined,
            auditStatus: auditFailed ? 'failed' : (typeof data.auditStatus === 'string' ? data.auditStatus : undefined),
            checkedState: 'succeeded',
            checkedDetail: `服务端已提交成功（操作号 ${committedOpId}，影响 ${data.rowCount ?? 0} 行${auditFailed ? `，审计回写失败：${auditError}` : ''}）`,
            message: auditFailed
              ? `编辑或切换目标期间写入已在服务端提交成功（切勿重试），但审计记录回写失败（${auditError}），请核实后点击“我已记录操作号”。`
              : '编辑或切换目标期间写入已在服务端提交成功，已阻止误重复执行；核实后可点击“我已记录操作号”。',
          };
          const replace = this._replacePersistedPendingReceipt(
            caller.storageKey,
            { operationId: preDispatchOpId, idempotencyKey: binding?.idempotencyKey },
            completionReceipt,
            binding?.idempotencyFingerprint,
          );
          if (replace.persisted && targetTab && binding?.idempotencyFingerprint) {
            if (targetTab.idempotencyBindings && binding.idempotencyFingerprint in targetTab.idempotencyBindings) {
              const next = { ...targetTab.idempotencyBindings };
              delete next[binding.idempotencyFingerprint];
              targetTab.idempotencyBindings = next;
            }
            if (targetTab.idempotencyBinding?.fingerprint === binding.idempotencyFingerprint) {
              targetTab.idempotencyBinding = undefined;
            }
          }
          this._recordUnknownReceipt(targetTabId, completionReceipt, caller, false);
          if (targetTab && binding?.pinnedEpoch === this._targetEpoch) {
            targetTab.result = {
              ...data,
              sourceInstanceId: targetInstanceId,
              sourceInstanceName: targetInstanceName || undefined,
              sourceDatabase: targetDatabase || undefined,
            };
            if (auditFailed) {
              targetTab.error = `目标库变更已提交成功（切勿重试），但审批/审计记录回写失败（${auditError}），请核实审计记录。`;
            } else if (!replace.persisted) {
              targetTab.error = `目标库变更已提交成功（操作号 ${committedOpId}），但浏览器存储空间不足，已保留原派发防重记录以防刷新后重复执行；只读查询不受影响。`;
            }
            this.tabs = [...this.tabs];
          }
          this._loadHistory(true);
          return;
        }
        if (mayMutate) {
          this._removePersistedUnknownReceipt(
            { operationId: preDispatchOpId, idempotencyKey: binding?.idempotencyKey },
            caller.storageKey,
          );
          this._clearIdempotencyBinding(targetTab, binding?.idempotencyFingerprint, caller.storageKey, true);
          if (binding?.pinnedEpoch === this._targetEpoch) {
            if (res.status === 409 && data?.reasonCode === 'NEEDS_APPROVAL') {
              this._setTabError(targetTabId, '文档在执行期间发生变化，需审批写入未自动提交，请确认语句后重新执行。', sourceLabel);
            } else if (!res.ok || !data?.success) {
              this._setTabError(targetTabId, this._formatExecutionFailure(data, res.status, res.ok), sourceLabel);
            }
          }
        }
        return;
      }

      // Confirmed definite response arrived for the same caller & unchanged context.
      if (mayMutate) {
        this._removePersistedUnknownReceipt(
          { operationId: preDispatchOpId, idempotencyKey: binding?.idempotencyKey },
          caller.storageKey,
        );
      }

      if (res.status === 409 && data?.reasonCode === 'NEEDS_APPROVAL') {
        await this._submitApproval(sql, targetTabId, targetInstanceId, targetDatabase, targetInstanceName, { ...binding, caller });
        return;
      }
      if (res.ok && data?.success) {
        const auditFailed = data?.auditStatus === 'failed' || data?.execution_result?.auditStatus === 'failed';
        const auditError = data?.auditError || data?.execution_result?.auditError || 'audit_write_failed';
        if (targetTab) {
          targetTab.result = {
            ...data,
            sourceInstanceId: targetInstanceId,
            sourceInstanceName: targetInstanceName || undefined,
            sourceDatabase: targetDatabase || undefined,
          };
          targetTab.error = auditFailed
            ? `目标库变更已提交成功（切勿重试），但审批/审计记录回写失败（${auditError}），请核实审计记录。`
            : null;
          // Clear ONLY this statement's idempotency binding; never erase pending keys
          // or unresolved unknownReceipts belonging to other statements (§6.3, I5).
          this._clearIdempotencyBinding(targetTab, binding?.idempotencyFingerprint, caller.storageKey, true);
          this.tabs = [...this.tabs];
        }
        this._loadHistory(true);
      } else {
        if (res.status >= 400 && res.status < 500) {
          this._clearIdempotencyBinding(targetTab, binding?.idempotencyFingerprint, caller.storageKey, true);
        }
        this._setTabError(targetTabId, this._formatExecutionFailure(data, res.status, res.ok), sourceLabel);
      }
    } catch (e: any) {
      if (mayMutate) {
        // Transport loss OR client-side abort after dispatch cannot roll back a server commit (§6.3, I4, I5).
        // Always retain both the unresolved receipt AND original idempotency key in the ORIGINAL
        // caller's storage bucket across target switches, account switches, and reloads.
        const wasAborted = Boolean(binding?.signal?.aborted || e?.name === 'AbortError');
        this._recordUnknownReceipt(targetTabId, {
          operationId: preDispatchOpId,
          idempotencyKey: binding?.idempotencyKey,
          instanceId: targetInstanceId,
          database: targetDatabase,
          sourceLabel,
          sqlText: sql,
          kind: 'unknown',
          message: wasAborted
            ? '写入请求在响应返回前被中断或切换目标，服务端可能已提交，请先核查原操作状态，切勿重复执行。'
            : `写入请求响应丢失或连接中断（${e?.message || '网络请求异常'}），服务端可能已提交，请按幂等键或审计记录核实，切勿盲目重复执行。`,
        }, caller);
        return;
      }
      if (!this._isSameCallerSession(caller)) return;
      if (binding?.signal?.aborted || e?.name === 'AbortError') return;
      if (!this._isExecutionCurrent(targetTabId, binding?.pinnedEpoch, binding?.pinnedSqlVersion)) return;
      this._setTabError(targetTabId, e?.message || "执行请求异常", sourceLabel);
    }
  }

  private async _confirmAndExecuteApproval(requestId: number, targetTabId: string, sourceLabel: string) {
    if (this._activeCallerSession && !this._isSameCallerSession(this._activeCallerSession)) {
      this._activeCallerSession = this._captureCallerSession();
      this._clearInMemoryUserState(true);
      return;
    }
    if (!requestId || this.loading || this.sessionInvalidated) return;
    const caller = this._captureCallerSession();
    this._activeCallerSession = caller;
    const targetTab = this.tabs.find(tab => tab.id === targetTabId);
    const approval = targetTab?.approvalResult ?? this.approvalResult;
    // Refuse to confirm if the editor SQL, selected instance, or selected database
    // no longer matches the immutable snapshot bound when the approval was submitted.
    if (approval) {
      const currentSql = this.getExecutionSQL().trim();
      const expectedSelectedDb = approval.selectedDatabaseAtSubmit ?? approval.sourceDatabase ?? '';
      const targetDrifted = approval.sourceInstanceId !== this.selectedId
        || expectedSelectedDb !== this.selectedDatabase
        || (typeof approval.sqlText === 'string' && approval.sqlText !== currentSql)
        || (approval.targetEpoch !== undefined && approval.targetEpoch !== this._targetEpoch);
      if (targetDrifted) {
        if (targetTab) {
          targetTab.approvalResult = null;
          targetTab.error = '当前 SQL 或目标实例/数据库已变化，旧确认单已自动作废，请重新执行以生成新的确认单。';
          this.tabs = [...this.tabs];
        } else {
          this.approvalResult = null;
          this.error = '当前 SQL 或目标实例/数据库已变化，旧确认单已自动作废，请重新执行以生成新的确认单。';
        }
        return;
      }
    }
    const pinnedEpoch = this._targetEpoch;
    const pinnedSqlVersion = targetTab?.sqlVersion ?? 0;
    const preDispatchOpId = String(approval?.operationId ?? `approval-${requestId}`);
    const approvalInstanceId = approval?.sourceInstanceId ?? this.selectedId;
    const approvalDatabase = approval?.selectedDatabaseAtSubmit ?? this.selectedDatabase;
    const approvalSqlText = String(approval?.sqlText ?? '');
    const persisted = this._persistPendingPreDispatch(caller.storageKey, {
      operationId: preDispatchOpId,
      approvalRequestId: requestId,
      instanceId: approvalInstanceId,
      database: approvalDatabase,
      sourceLabel,
      sqlText: approvalSqlText,
      tabId: targetTabId,
      kind: 'unknown',
      message: '高危确认执行请求已派发但尚未收到最终回执，请先核查原操作与审批单状态，切勿重复执行。',
    });
    if (!persisted) {
      this._setTabError(
        targetTabId,
        '浏览器本地存储空间不足或不可用，无法在派发前持久化审批防重记录，已阻止本次高危执行。请清理浏览器站点存储后重试。',
        sourceLabel,
      );
      return;
    }
    this.loading = true;
    try {
      const res = await authFetch(`/api/approval/${requestId}/review`, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({ action: 'approve', notes: 'SQL 工作台单人高危确认执行', execute_after_approve: true }),
      });
      const data = await res.json().catch(() => null);
      if (data?.execution_result?.executionState === 'unknown' || res.status >= 500 || !data) {
        this._recordUnknownReceipt(targetTabId, {
          operationId: String(data?.operationId ?? preDispatchOpId),
          approvalRequestId: requestId,
          instanceId: approvalInstanceId,
          database: approvalDatabase,
          sourceLabel,
          sqlText: approvalSqlText,
          kind: 'unknown',
          message: data?.error || data?.execution_result?.error || `确认执行回执未知（HTTP ${res.status}），请根据审批号与操作号核对目标库及审计记录，切勿重复提交。`,
        }, caller);
        return;
      }
      const sameCaller = this._isSameCallerSession(caller);
      const completedOpId = typeof data?.operationId === 'string' && data.operationId
        ? data.operationId
        : preDispatchOpId;
      const completedFingerprint = this._idempotencyFingerprint(
        targetTab,
        approvalInstanceId,
        approvalDatabase,
        approvalSqlText,
      );
      if (!sameCaller) {
        if (res.ok && data?.success) {
          this._replacePersistedPendingReceipt(
            caller.storageKey,
            { operationId: preDispatchOpId, approvalRequestId: requestId },
            {
              operationId: completedOpId,
              approvalRequestId: requestId,
              instanceId: approvalInstanceId,
              database: approvalDatabase,
              sourceLabel,
              sqlText: approvalSqlText,
              tabId: targetTabId,
              kind: 'completed_during_context_change',
              checkedState: 'succeeded',
              checkedDetail: `审批单 #${requestId} 已在服务端提交成功（操作号 ${completedOpId}）`,
              message: '会话切换期间高危确认执行已在服务端提交成功，切勿重复提交。',
            },
            completedFingerprint,
          );
        } else {
          this._removePersistedUnknownReceipt({ operationId: preDispatchOpId, approvalRequestId: requestId }, caller.storageKey);
          this._clearIdempotencyBinding(undefined, completedFingerprint, caller.storageKey, false);
        }
        return;
      }
      const liveTab = this.tabs.find(tab => tab.id === targetTabId);
      const auditFailed = data?.auditStatus === 'failed' || data?.execution_result?.auditStatus === 'failed';
      const auditError = data?.auditError || data?.execution_result?.auditError || 'audit_write_failed';
      if (!this._isExecutionCurrent(targetTabId, pinnedEpoch, pinnedSqlVersion)) {
        if (liveTab && liveTab.approvalResult?.request_id === requestId) {
          liveTab.approvalResult = null;
          this.tabs = [...this.tabs];
        }
        if (res.ok && data?.success) {
          const completionReceipt: UnknownExecutionReceipt = {
            operationId: completedOpId,
            approvalRequestId: requestId,
            instanceId: approvalInstanceId,
            database: approvalDatabase,
            sourceLabel,
            sqlText: approvalSqlText,
            tabId: targetTabId,
            kind: 'completed_during_context_change',
            auditStatus: auditFailed ? 'failed' : undefined,
            checkedState: 'succeeded',
            checkedDetail: `审批单 #${requestId} 已在服务端提交成功（操作号 ${completedOpId}${auditFailed ? `，审计回写失败：${auditError}` : ''}）`,
            message: auditFailed
              ? `编辑或切换目标期间高危确认执行已在服务端提交成功（切勿重试），但审计记录回写失败（${auditError}），请核实后点击“我已记录操作号”。`
              : '编辑或切换目标期间高危确认执行已在服务端提交成功，已阻止误重复提交；核实后可点击“我已记录操作号”。',
          };
          const replace = this._replacePersistedPendingReceipt(
            caller.storageKey,
            { operationId: preDispatchOpId, approvalRequestId: requestId },
            completionReceipt,
            completedFingerprint,
          );
          if (replace.persisted && liveTab) {
            if (liveTab.idempotencyBindings && completedFingerprint in liveTab.idempotencyBindings) {
              const next = { ...liveTab.idempotencyBindings };
              delete next[completedFingerprint];
              liveTab.idempotencyBindings = next;
            }
            if (liveTab.idempotencyBinding?.fingerprint === completedFingerprint) {
              liveTab.idempotencyBinding = undefined;
            }
          }
          this._recordUnknownReceipt(targetTabId, completionReceipt, caller, false);
          if (liveTab && pinnedEpoch === this._targetEpoch) {
            liveTab.result = {
              ...(data.execution_result ?? { success: true, rowCount: 0, columns: [], rows: [] }),
              sourceInstanceId: approval?.sourceInstanceId ?? this.selectedId,
              sourceInstanceName: approval?.sourceInstanceName,
              sourceDatabase: approval?.sourceDatabase,
            };
            if (auditFailed) {
              liveTab.error = `目标库变更已提交成功（切勿重试），但审批/审计记录回写失败（${auditError}），请核实审计记录。`;
            } else if (!replace.persisted) {
              liveTab.error = `高危确认变更已提交成功（操作号 ${completedOpId}），但浏览器存储空间不足，已保留原派发防重记录以防刷新后重复提交；只读查询不受影响。`;
            }
            this.tabs = [...this.tabs];
          }
          this._loadHistory(true);
        } else {
          this._removePersistedUnknownReceipt({ operationId: preDispatchOpId, approvalRequestId: requestId }, caller.storageKey);
          this._setTabError(targetTabId, data?.error || `高危确认执行失败（HTTP ${res.status}）`, sourceLabel);
        }
        return;
      }
      this._removePersistedUnknownReceipt({ operationId: preDispatchOpId, approvalRequestId: requestId }, caller.storageKey);
      if (res.ok && data?.success) {
        if (liveTab) {
          liveTab.approvalResult = null;
          if (!auditFailed) {
            // Dismiss ONLY the receipt matching this completed operation/approval —
            // never wipe unrelated pending unknown receipts on the same tab (§6.3).
            this._dismissUnknownReceipt(targetTabId, { operationId: completedOpId, approvalRequestId: requestId }, caller);
          }
          this._clearIdempotencyBinding(liveTab, completedFingerprint, caller.storageKey, true);
          liveTab.result = {
            ...(data.execution_result ?? { success: true, rowCount: 0, columns: [], rows: [] }),
            sourceInstanceId: approval?.sourceInstanceId ?? this.selectedId,
            sourceInstanceName: approval?.sourceInstanceName,
            sourceDatabase: approval?.sourceDatabase,
          };
          liveTab.error = auditFailed
            ? `目标库变更已提交成功（切勿重试），但审批/审计记录回写失败（${auditError}），请核实审计记录。`
            : null;
          this.tabs = [...this.tabs];
        }
        this._loadHistory(true);
      } else {
        this._setTabError(targetTabId, data?.error || `高危确认执行失败（HTTP ${res.status}）`, sourceLabel);
      }
    } catch (e: any) {
      this._recordUnknownReceipt(targetTabId, {
        operationId: preDispatchOpId,
        approvalRequestId: requestId,
        instanceId: approvalInstanceId,
        database: approvalDatabase,
        sourceLabel,
        sqlText: approvalSqlText,
        kind: 'unknown',
        message: `高危确认执行响应丢失或连接中断（${e?.message || '网络请求异常'}），目标库可能已提交，请按审批号与操作号核对，切勿重复执行。`,
      }, caller);
    } finally {
      this.loading = false;
    }
  }

  private async _submitApproval(
    sql: string,
    targetTabId = this.activeTab?.id ?? '',
    targetInstanceId = this.selectedId,
    targetDatabase = this.selectedDatabase,
    targetInstanceName = this.instances.find(i => i.id === targetInstanceId)?.name || '',
    binding?: {
      pinnedEpoch?: number;
      pinnedSqlVersion?: number;
      execSeq?: number;
      idempotencyKey?: string;
      idempotencyFingerprint?: string;
      signal?: AbortSignal;
      caller?: CallerSessionSnapshot;
    },
  ) {
    const caller = binding?.caller ?? this._captureCallerSession();
    const sourceLabel = this._formatSourceLabel(targetInstanceName, targetDatabase, targetInstanceId);
    const approvalHeaders: Record<string, string> = { ...this._headers() };
    if (binding?.idempotencyKey) {
      approvalHeaders['Idempotency-Key'] = `approval-${binding.idempotencyKey}`;
    }
    try {
      const res = await authFetch("/api/approval/submit", {
        method: "POST",
        headers: approvalHeaders,
        signal: binding?.signal,
        body: JSON.stringify({ instance_id: targetInstanceId, sql_text: sql, database_name: targetDatabase || undefined }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 409 && data?.reasonCode === 'OPERATION_ALREADY_EXISTS' && data?.operationId) {
        this._recordUnknownReceipt(targetTabId, {
          operationId: String(data.operationId),
          instanceId: targetInstanceId,
          database: targetDatabase,
          sourceLabel,
          sqlText: sql,
          kind: 'unknown',
          message: `相同审批请求已登记（当前状态：${data.state ?? 'unknown'}），请按操作号核对审批列表，勿重复提交。`,
        }, caller);
        return;
      }
      if (!this._isSameCallerSession(caller)) return;
      if (!this._isExecutionCurrent(targetTabId, binding?.pinnedEpoch, binding?.pinnedSqlVersion)) {
        return;
      }
      if (!res.ok) {
        this._setTabError(targetTabId, `未提交审批：${this._formatApprovalRejection(data, res.status)}`, sourceLabel);
        return;
      }
      if (data?.requires_approval) {
        const targetTab = this.tabs.find(tab => tab.id === targetTabId);
        const resolvedDatabase = typeof data?.target_database === 'string' && data.target_database.trim()
          ? data.target_database.trim()
          : (targetDatabase || undefined);
        const approvalNotice = {
          ...data,
          sourceInstanceId: targetInstanceId,
          sourceInstanceName: targetInstanceName || undefined,
          sourceDatabase: resolvedDatabase,
          selectedDatabaseAtSubmit: targetDatabase,
          sqlText: sql,
          sqlVersion: binding?.pinnedSqlVersion ?? targetTab?.sqlVersion ?? 0,
          targetEpoch: binding?.pinnedEpoch ?? this._targetEpoch,
        };
        if (targetTab) {
          targetTab.approvalResult = approvalNotice;
          targetTab.error = null;
          this.tabs = [...this.tabs];
        } else if (!this.tabs.length) {
          this.approvalResult = approvalNotice;
        }
      } else if (data?.auto_approved) {
        await this._directExecute(sql, targetTabId, targetInstanceId, targetDatabase, targetInstanceName, { ...binding, caller });
      } else {
        this._setTabError(targetTabId, `未提交审批：${this._formatApprovalRejection(data, res.status)}`, sourceLabel);
      }
    } catch (e: any) {
      if (!this._isSameCallerSession(caller)) return;
      if (binding?.signal?.aborted || e?.name === 'AbortError') return;
      if (!this._isExecutionCurrent(targetTabId, binding?.pinnedEpoch, binding?.pinnedSqlVersion)) return;
      this._setTabError(
        targetTabId,
        `审批提交结果未知（${e?.message || '网络请求异常'}），请先核对审批列表；若重试将复用原幂等键，不会重复创建审批单`,
        sourceLabel,
      );
    }
  }

  private _formatSQL() {
    const sql = this.getSQL();
    if (!sql.trim()) return;
    this.setSQL(this._formatSqlText(sql));
  }

  /**
   * Lexer-aware SQL formatter: preserves quoted strings, quoted identifiers,
   * and comments untouched, keeps compound JOIN/ORDER BY/GROUP BY clauses
   * together, and indents CTEs/subqueries and AND/OR/ON continuations cleanly.
   */
  private _formatSqlText(sql: string): string {
    type Token = { kind: 'literal' | 'comment' | 'word' | 'punct' | 'space'; value: string };
    const tokens: Token[] = [];
    let i = 0;
    const len = sql.length;

    while (i < len) {
      const ch = sql[i];
      // Line comment
      if (ch === '-' && sql[i + 1] === '-') {
        const start = i;
        while (i < len && sql[i] !== '\n') i++;
        tokens.push({ kind: 'comment', value: sql.slice(start, i) });
        continue;
      }
      // Block comment
      if (ch === '/' && sql[i + 1] === '*') {
        const start = i;
        i += 2;
        while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
        if (i < len) i += 2;
        tokens.push({ kind: 'comment', value: sql.slice(start, i) });
        continue;
      }
      // Quoted string or identifier ('...', "...", `...`)
      if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch;
        const start = i++;
        while (i < len) {
          if (sql[i] === '\\' && quote !== '`' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (sql[i] === quote) {
            i++;
            if (sql[i] === quote) {
              i++;
              continue;
            }
            break;
          }
          i++;
        }
        tokens.push({ kind: 'literal', value: sql.slice(start, i) });
        continue;
      }
      // Whitespace
      if (/\s/.test(ch)) {
        while (i < len && /\s/.test(sql[i])) i++;
        tokens.push({ kind: 'space', value: ' ' });
        continue;
      }
      // Word / identifier / number
      if (/[A-Za-z0-9_$#]/.test(ch)) {
        const start = i++;
        while (i < len && /[A-Za-z0-9_$#]/.test(sql[i])) i++;
        tokens.push({ kind: 'word', value: sql.slice(start, i) });
        continue;
      }
      // Multi-char operators
      const two = sql.slice(i, i + 2);
      if (['>=', '<=', '<>', '!=', '||', '::', ':=', '->'].includes(two)) {
        tokens.push({ kind: 'punct', value: two });
        i += 2;
        continue;
      }
      tokens.push({ kind: 'punct', value: ch });
      i++;
    }

    // Filter out redundant spaces for clean assembly
    const items = tokens.filter(t => t.kind !== 'space');
    const MAJOR_THREE = new Set([
      'LEFT OUTER JOIN', 'RIGHT OUTER JOIN', 'FULL OUTER JOIN',
      'FETCH FIRST', 'FETCH NEXT',
    ]);
    const MAJOR_TWO = new Set([
      'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'INNER JOIN', 'CROSS JOIN', 'NATURAL JOIN',
      'GROUP BY', 'ORDER BY', 'UNION ALL',
    ]);
    const MAJOR_ONE = new Set([
      'WITH', 'SELECT', 'FROM', 'WHERE', 'HAVING', 'LIMIT', 'OFFSET',
      'JOIN', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'SET', 'VALUES',
    ]);
    const INDENTED_ONE = new Set(['AND', 'OR', 'ON']);

    const out: string[] = [];
    let parenDepth = 0;
    const indent = (depth: number) => '  '.repeat(Math.max(0, depth));
    const pushNewline = (depth: number) => {
      while (out.length && out[out.length - 1] === ' ') out.pop();
      if (out.length > 0 && !out[out.length - 1].endsWith('\n')) out.push('\n');
      out.push(indent(depth));
    };
    const needsSpaceBefore = (val: string) => {
      if (!out.length) return false;
      const prev = out[out.length - 1];
      if (!prev || prev.endsWith('\n') || prev.endsWith(' ') || prev.endsWith('(') || prev.endsWith('.')) return false;
      if (val === ',' || val === ')' || val === ';' || val === '.') return false;
      return true;
    };

    for (let idx = 0; idx < items.length; idx++) {
      const cur = items[idx];
      if (cur.kind === 'comment') {
        if (cur.value.startsWith('--')) {
          if (out.length && !out[out.length - 1].endsWith('\n')) out.push(' ');
          out.push(cur.value);
          pushNewline(parenDepth);
        } else {
          if (needsSpaceBefore(cur.value)) out.push(' ');
          out.push(cur.value);
        }
        continue;
      }

      if (cur.kind === 'word') {
        const w1 = cur.value.toUpperCase();
        const w2 = items[idx + 1]?.kind === 'word' ? `${w1} ${items[idx + 1].value.toUpperCase()}` : '';
        const w3 = w2 && items[idx + 2]?.kind === 'word' ? `${w2} ${items[idx + 2].value.toUpperCase()}` : '';

        if (w3 && MAJOR_THREE.has(w3)) {
          if (out.length) pushNewline(parenDepth);
          out.push(w3);
          idx += 2;
          continue;
        }
        if (w2 && MAJOR_TWO.has(w2)) {
          if (out.length) pushNewline(parenDepth);
          out.push(w2);
          idx += 1;
          continue;
        }
        if (MAJOR_ONE.has(w1)) {
          if (out.length) pushNewline(parenDepth);
          out.push(w1);
          continue;
        }
        if (INDENTED_ONE.has(w1)) {
          if (out.length) pushNewline(parenDepth + 1);
          out.push(w1);
          continue;
        }
        if (needsSpaceBefore(cur.value)) out.push(' ');
        out.push(cur.value);
        continue;
      }

      if (cur.kind === 'punct' && cur.value === '(') {
        const prevWord = idx > 0 && items[idx - 1].kind === 'word' ? items[idx - 1].value.toUpperCase() : '';
        const nextWord = items[idx + 1]?.kind === 'word' ? items[idx + 1].value.toUpperCase() : '';
        const isSubquery = nextWord === 'SELECT' || nextWord === 'WITH';
        const isKeywordBeforeParen = ['AS', 'IN', 'EXISTS', 'NOT', 'AND', 'OR', 'WHERE', 'ON', 'FROM', 'JOIN', 'HAVING', 'WHEN', 'THEN', 'ELSE'].includes(prevWord);
        if (isKeywordBeforeParen && needsSpaceBefore('(')) out.push(' ');
        out.push('(');
        parenDepth++;
        if (isSubquery) {
          pushNewline(parenDepth);
        }
        continue;
      }

      if (cur.kind === 'punct' && cur.value === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        while (out.length && out[out.length - 1] === ' ') out.pop();
        const prevText = out.join('');
        const lastNewline = prevText.lastIndexOf('\n');
        const hasMultilineBody = lastNewline >= 0 && prevText.slice(prevText.lastIndexOf('(')).includes('\n');
        if (hasMultilineBody) {
          pushNewline(parenDepth);
        }
        out.push(')');
        continue;
      }

      if (cur.kind === 'punct' && cur.value === ',') {
        out.push(',');
        // Break after closing CTE definition: `),`
        if (idx > 0 && items[idx - 1].value === ')' && parenDepth === 0) {
          pushNewline(0);
        } else {
          out.push(' ');
        }
        continue;
      }

      if (cur.kind === 'punct' && cur.value === '.') {
        while (out.length && out[out.length - 1] === ' ') out.pop();
        out.push('.');
        continue;
      }

      if (cur.kind === 'punct' && cur.value === ';') {
        while (out.length && out[out.length - 1] === ' ') out.pop();
        out.push(';');
        if (idx + 1 < items.length) pushNewline(0);
        continue;
      }

      if (needsSpaceBefore(cur.value)) out.push(' ');
      out.push(cur.value);
    }

    return out
      .join('')
      .split('\n')
      .map(line => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private _toggleSort(column: string) {
    if (this.sortColumn !== column) {
      this.sortColumn = column;
      this.sortDirection = 'asc';
    } else if (this.sortDirection === 'asc') {
      this.sortDirection = 'desc';
    } else if (this.sortDirection === 'desc') {
      this.sortColumn = null;
      this.sortDirection = null;
    }
    this.requestUpdate();
  }

  private _sortRows(rows: any[]): any[] {
    if (!this.sortColumn || !this.sortDirection) return rows;
    const col = this.sortColumn;
    const dir = this.sortDirection;
    const sorted = [...rows];
    sorted.sort((a, b) => {
      const va = a[col], vb = b[col];
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      const na = Number(va), nb = Number(vb);
      const cmp = !isNaN(na) && !isNaN(nb) ? na - nb : String(va).localeCompare(String(vb));
      return dir === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }

  private _changePageSize(size: number | 'all') {
    this.pageSize = size;
    this.currentPage = 1;
    this.requestUpdate();
  }

  private _goToPage(page: number) {
    this.currentPage = page;
    this.requestUpdate();
  }

  private _exportCSV() {
    const r = this.activeTab?.result;
    if (!r?.columns || !r?.rows) return;
    try {
      const cols = r.columns;
      const rows = this._sortRows(r.rows);
      const escape = (v: any): string => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        if (/[",\n\r]/.test(s)) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      };
      const header = cols.map(c => escape(c)).join(',');
      const data = rows.map(row =>
        cols.map(c => escape(row[c])).join(',')
      );
      const csv = [header, ...data].join('\r\n');

      const BOM = '﻿';
      const blob = new Blob([BOM + csv], { type: 'text/csv;charset=utf-8;' });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const sourceInstanceName = r.sourceInstanceName
        || (r.sourceInstanceId ? this.instances.find(i => i.id === r.sourceInstanceId)?.name : undefined)
        || this.instances.find(i => i.id === this.selectedId)?.name
        || 'unknown';
      const sourceSegment = r.sourceDatabase ? `${sourceInstanceName}-${r.sourceDatabase}` : sourceInstanceName;
      const timestamp = new Date().toISOString().slice(0, 19).replace(/[:-]/g, '');
      a.download = `query-result-${sourceSegment}-${timestamp}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // CSV export failure — silently handled
    }
  }

  /* ---- EXPLAIN normalizer ---- */

  private _explainNormalizer(plan: any, dbType: string): PlanNode {
    if (dbType === 'mysql' || dbType === 'mariadb') {
      const result = this._normalizeMySQLPlan(plan);
      if (result.operation !== 'No plan data available') return result;
      const fallback = this._tryGenericPlan(plan, dbType);
      if (fallback) return fallback;
      return result;
    }
    if (dbType === 'postgresql') {
      const result = this._normalizePGPlan(plan);
      if (result.operation !== 'unknown') return result;
      const fallback = this._tryGenericPlan(plan, dbType);
      if (fallback) return fallback;
      return result;
    }
    if (dbType === 'oracle' && typeof plan?.query_plan?.text === 'string') {
      const parsed = this._normalizeOracleTextPlan(plan.query_plan.text);
      if (parsed) return parsed;
    }
    if (dbType === 'dameng' && typeof plan?.query_plan?.text === 'string') {
      const parsed = this._normalizeDamengTextPlan(plan.query_plan.text);
      if (parsed) return parsed;
    }
    const fallback = this._tryGenericPlan(plan, dbType);
    if (fallback) return fallback;
    return { operation: 'unknown', rows: 0, cost: 0, children: [], details: {} };
  }

  private _normalizeMySQLPlan(plan: any): PlanNode {
    const qb = plan?.query_block;
    if (!qb) {
      const qp = plan?.query_plan;
      if (qp && typeof qp === 'object' && Object.keys(qp).length > 0) {
        return this._normalizeMySQLV2Node(qp);
      }
      return { operation: 'No plan data available', rows: 0, cost: 0, children: [], details: {} };
    }
    return this._normalizeMySQLNode(qb);
  }

  private _normalizeMySQLV2Node(qp: any): PlanNode {
    const rawRows = qp.estimated_rows ?? qp.rows ?? qp.rows_examined_per_scan ?? 0;
    const rawCost = qp.estimated_total_cost ?? qp.estimated_cost ?? qp.cost ?? qp.query_cost ?? 0;
    const rows = Number.isFinite(Number(rawRows)) ? Math.round(Number(rawRows)) : 0;
    const cost = Number.isFinite(Number(rawCost)) ? Number(Number(rawCost).toFixed(2)) : 0;
    const details: Record<string, any> = {};
    if (qp.table_name) details['Table'] = qp.table_name;
    if (qp.index_name || qp.index_used) details['Index'] = qp.index_name || qp.index_used;
    if (qp.access_type) details['Access Type'] = qp.access_type;
    if (qp.join_type) details['Join Type'] = qp.join_type;
    if (qp.condition) details['Condition'] = qp.condition;
    if (qp.lookup_condition) details['Lookup'] = qp.lookup_condition;
    if (qp.key_len) details['Key Length'] = qp.key_len;
    if (typeof qp.covering === 'boolean') details['Covering Index'] = qp.covering;
    if (Array.isArray(qp.sort_fields) && qp.sort_fields.length) details['Sort'] = qp.sort_fields.join(', ');
    if (qp.group_by) details['Group By'] = true;

    const children: PlanNode[] = Array.isArray(qp.inputs)
      ? qp.inputs.map((child: any) => this._normalizeMySQLV2Node(child))
      : [];

    return {
      operation: qp.operation || qp.type || qp.access_type || 'Table Scan',
      rows,
      cost,
      children,
      details,
    };
  }

  private _normalizeMySQLNode(node: any): PlanNode {
    const operation = node.materialized ? 'Materialize' :
                      node.union_result ? 'UNION RESULT' :
                      node.table?.table_name || (node.select_id ? 'Query #' + node.select_id : 'Table Scan');
    const accessType = node.table?.access_type || '';
    const fullOp = accessType ? `${accessType}${node.table?.table_name ? ' on ' + node.table.table_name : ''}` : operation;
    const rows = node.table?.rows_examined_per_scan || node.rows || 0;
    const cost = node.cost_info?.query_cost ? parseFloat(node.cost_info.query_cost) : (node.query_cost ? parseFloat(node.query_cost) : 0);
    const details: Record<string, any> = {};
    if (node.table?.key) details['Index'] = node.table.key;
    else if (node.key) details['Index'] = node.key;
    if (node.table?.key_len) details['Key Length'] = node.table.key_len;
    else if (node.key_len) details['Key Length'] = node.key_len;
    if (node.table?.ref) details['Ref'] = node.table.ref;
    else if (node.ref) details['Ref'] = node.ref;
    if (node.table?.filtered) details['Filtered %'] = node.table.filtered;
    if (node.table?.using_index) details['Using Index'] = true;
    if (node.table?.using_where) details['Using Where'] = true;
    if (node.table?.using_temporary || node.using_temporary_table) details['Using Temporary'] = true;
    if (node.using_filesort || node.table?.using_filesort) details['Using Filesort'] = true;
    if (node.possible_keys) details['Possible Keys'] = node.possible_keys;

    const children: PlanNode[] = [];
    if (node.union_result?.table_list) {
      for (const tbl of node.union_result.table_list) {
        children.push(this._normalizeMySQLNode(tbl));
      }
    }
    if (node.ordering_operation) {
      children.push(this._normalizeMySQLNode(node.ordering_operation));
    }
    if (node.grouping_operation) {
      children.push(this._normalizeMySQLNode(node.grouping_operation));
    }
    if (node.duplicates_removal) {
      children.push(this._normalizeMySQLNode(node.duplicates_removal));
    }
    if (node.nested_loop) {
      for (const nl of node.nested_loop) {
        children.push(this._normalizeMySQLNode(nl));
      }
    }
    if (node.table?.materialized_from_subquery?.query_block) {
      children.push(this._normalizeMySQLNode(node.table.materialized_from_subquery.query_block));
    }
    if (Array.isArray(node.attached_subqueries)) {
      for (const sub of node.attached_subqueries) {
        if (sub?.query_block) children.push(this._normalizeMySQLNode(sub.query_block));
      }
    }

    return {
      operation: accessType ? `${accessType.toUpperCase()}${node.table?.table_name ? ' ' + node.table.table_name : ''}` : fullOp,
      rows: Number(rows),
      cost: cost,
      children,
      details,
    };
  }

  private _parseCompactMetric(raw: string): number {
    const text = raw.trim().replace(/,/g, '');
    if (!text) return 0;
    const match = text.match(/^([\d.]+)\s*([KMG])?/i);
    if (!match) return 0;
    const value = Number(match[1]);
    if (!Number.isFinite(value)) return 0;
    const unit = (match[2] || '').toUpperCase();
    if (unit === 'K') return Math.round(value * 1_000);
    if (unit === 'M') return Math.round(value * 1_000_000);
    if (unit === 'G') return Math.round(value * 1_000_000_000);
    return value;
  }

  /** Parse Oracle DBMS_XPLAN text table + Predicate Information into a nested PlanNode tree. */
  private _normalizeOracleTextPlan(text: string): PlanNode | null {
    const lines = text.split(/\r?\n/);
    const predicates = new Map<number, string>();
    let inPredicates = false;
    let currentPredId: number | null = null;

    for (const line of lines) {
      if (/^Predicate Information/i.test(line.trim())) {
        inPredicates = true;
        currentPredId = null;
        continue;
      }
      if (inPredicates) {
        if (/^(?:Column Projection|Note|Outline Data|Query Block Name)/i.test(line.trim())) {
          inPredicates = false;
          currentPredId = null;
          continue;
        }
        if (/^-{3,}$/.test(line.trim())) continue;
        const predMatch = line.match(/^\s*(\d+)\s*-\s*(.+)$/);
        if (predMatch) {
          currentPredId = Number(predMatch[1]);
          predicates.set(currentPredId, predMatch[2].trim());
        } else if (currentPredId !== null && line.trim()) {
          predicates.set(currentPredId, `${predicates.get(currentPredId)} ${line.trim()}`);
        }
      }
    }

    const parsedRows: Array<{ id: number; indent: number; node: PlanNode }> = [];
    for (const line of lines) {
      if (!line.startsWith('|')) continue;
      const cells = line.split('|').slice(1, -1);
      if (cells.length < 5) continue;
      const idMatch = cells[0].trim().match(/^\*?\s*(\d+)$/);
      if (!idMatch) continue;
      const id = Number(idMatch[1]);
      const rawOp = cells[1];
      const indent = rawOp.length - rawOp.trimStart().length;
      const op = rawOp.trim();
      const name = (cells[2] || '').trim();
      const rows = this._parseCompactMetric(cells[3] || '');
      const bytes = (cells[4] || '').trim();
      const costRaw = (cells[5] || '').trim();
      const costMatch = costRaw.match(/^([\d.,]+[KMG]?)/i);
      const cost = costMatch ? this._parseCompactMetric(costMatch[1]) : 0;
      const time = (cells[6] || '').trim();

      const details: Record<string, any> = {};
      if (name) details['Object'] = name;
      if (bytes) details['Bytes'] = bytes;
      if (time) details['Time'] = time;
      if (predicates.has(id)) details['Predicate'] = predicates.get(id);

      parsedRows.push({
        id,
        indent,
        node: {
          operation: name ? `${op} (${name})` : op,
          rows,
          cost,
          children: [],
          details,
        },
      });
    }

    if (parsedRows.length === 0) return null;

    const stack: Array<{ indent: number; node: PlanNode }> = [];
    let root: PlanNode | null = null;
    for (const item of parsedRows) {
      while (stack.length > 0 && stack[stack.length - 1].indent >= item.indent) {
        stack.pop();
      }
      if (stack.length === 0) {
        root = item.node;
      } else {
        stack[stack.length - 1].node.children.push(item.node);
      }
      stack.push({ indent: item.indent, node: item.node });
    }
    return root;
  }

  /** Parse Dameng DM8 numbered indented EXPLAIN text into a nested PlanNode tree. */
  private _normalizeDamengTextPlan(text: string): PlanNode | null {
    const lines = text.split(/\r?\n/);
    const parsedRows: Array<{ indent: number; node: PlanNode }> = [];

    for (const line of lines) {
      const match = line.match(/^\s*\d+(\s+)#([^:]+):\s*\[(\d+),\s*(\d+),\s*(\d+)\](.*)$/);
      if (!match) continue;
      const indent = match[1].length;
      const op = match[2].trim();
      const cost = Number(match[3]) || 0;
      const rows = Number(match[4]) || 0;
      const bytes = Number(match[5]) || 0;
      const tail = match[6].replace(/^\s*;?\s*/, '').trim();

      const details: Record<string, any> = {};
      if (bytes > 0) details['Bytes'] = bytes;
      if (tail) details['Detail'] = tail;

      // Extract concise target object (e.g. `VERIFY_ORDERS as o` or `IDX_VO_CUST(VERIFY_ORDERS as o)`)
      const objMatch = tail.match(/([A-Z0-9_]+\([^)]+\))/i);
      const label = objMatch ? `#${op} · ${objMatch[1]}` : `#${op}`;

      parsedRows.push({
        indent,
        node: {
          operation: label,
          rows,
          cost,
          children: [],
          details,
        },
      });
    }

    if (parsedRows.length === 0) return null;

    const stack: Array<{ indent: number; node: PlanNode }> = [];
    let root: PlanNode | null = null;
    for (const item of parsedRows) {
      while (stack.length > 0 && stack[stack.length - 1].indent >= item.indent) {
        stack.pop();
      }
      if (stack.length === 0) {
        root = item.node;
      } else {
        stack[stack.length - 1].node.children.push(item.node);
      }
      stack.push({ indent: item.indent, node: item.node });
    }
    return root;
  }

  private _normalizePGPlan(plan: any): PlanNode {
    const pgRoot = Array.isArray(plan) ? plan[0] : plan;
    const planRoot = pgRoot?.Plan || pgRoot;
    if (!planRoot) return { operation: 'unknown', rows: 0, cost: 0, children: [], details: {} };
    return this._normalizePGNode(planRoot);
  }

  private _normalizePGNode(node: any): PlanNode {
    const operation = node['Node Type'] || 'unknown';
    const rows = node['Plan Rows'] || 0;
    const cost = node['Total Cost'] || node['Startup Cost'] || 0;
    const details: Record<string, any> = {};
    if (node['Relation Name']) details['Relation'] = node['Relation Name'];
    if (node['Alias']) details['Alias'] = node['Alias'];
    if (node['Index Name']) details['Index'] = node['Index Name'];
    if (node['Join Type']) details['Join Type'] = node['Join Type'];
    if (node['Filter']) details['Filter'] = node['Filter'];
    if (node['Index Cond']) details['Index Cond'] = node['Index Cond'];
    if (node['Subplan Name']) details['Subplan'] = node['Subplan Name'];
    if (node['Operation']) details['Operation'] = node['Operation'];

    const children: PlanNode[] = (node['Plans'] || []).map((child: any) => this._normalizePGNode(child));
    return { operation, rows: Number(rows), cost: Number(cost), children, details };
  }

  /* ---- Generic fallback normalizer (2d) ---- */

  private _tryGenericPlan(plan: any, dbType: string): PlanNode | null {
    if (!plan || typeof plan !== 'object') return null;

    if (plan.query && typeof plan.query === 'object') {
      return this._explainNormalizer(plan.query, 'mysql');
    }
    if (plan.execution_plan) {
      return this._explainNormalizer(plan.execution_plan, 'postgresql');
    }
    if (plan.executionPlan) {
      return this._explainNormalizer(plan.executionPlan, 'postgresql');
    }
    if (Array.isArray(plan)) {
      if (plan.length > 0) {
        const root = this._explainNormalizer(plan[0], dbType);
        for (let i = 1; i < plan.length; i++) {
          const child = this._explainNormalizer(plan[i], dbType);
          if (child.operation !== 'unknown') {
            root.children.push(child);
          }
        }
        return root;
      }
    }

    return null;
  }

  /* ---- Efficiency grade ---- */

  private _efficiencyGrade(node: PlanNode): { grade: string; color: string; label: string } {
    const op = node.operation.toLowerCase();
    // Evaluate children first so leaf full-table scans surface clearly even beneath root Limit/Sort/Select nodes
    if (node.children.length > 0) {
      const childGrades = node.children.map(c => this._efficiencyGrade(c));
      const fullScanChild = childGrades.find(g => g.grade === 'warn' && g.label.includes('全表扫描'));
      if (fullScanChild) return fullScanChild;
      const warnChild = childGrades.find(g => g.grade === 'warn');
      if (warnChild) return warnChild;
    }
    if (
      op.includes('full table scan')
      || op.includes('table access full')
      || op.includes('table scan')
      || op.includes('seq scan')
      || op.includes('#cscn')
      || /^all\b/.test(op)
    ) {
      return { grade: 'warn', color: 'var(--warn)', label: '含全表扫描 — 建议检查索引' };
    }
    if (op.includes('temporary') || op.includes('temp')) {
      return { grade: 'warn', color: 'var(--warn)', label: '含临时表 — 可进一步优化' };
    }
    if (op.includes('filesort')) {
      return { grade: 'warn', color: 'var(--warn)', label: '含文件排序 — 可优化' };
    }
    if (
      (op.includes('index') && !op.includes('full scan'))
      || op.includes('#ssek')
      || op.includes('#blkup')
    ) {
      return { grade: 'good', color: 'var(--ok)', label: '索引扫描 — 效率高' };
    }
    if (op.includes('const') || op.includes('eq_ref')) {
      return { grade: 'good', color: 'var(--ok)', label: '等值匹配 — 高效' };
    }
    if (node.children.length > 0) {
      const childGrades = node.children.map(c => this._efficiencyGrade(c));
      const indexChild = childGrades.find(g => g.label.includes('索引扫描'));
      if (indexChild) return indexChild;
    }
    return { grade: 'good', color: 'var(--ok)', label: '常规扫描 — 效率良好' };
  }

  private _collectPlanMetrics(node: PlanNode): { maxCost: number; leafRows: number } {
    if (node.children.length === 0) {
      return { maxCost: node.cost, leafRows: node.rows };
    }
    let maxCost = node.cost;
    let leafRows = 0;
    for (const child of node.children) {
      const m = this._collectPlanMetrics(child);
      if (m.maxCost > maxCost) maxCost = m.maxCost;
      leafRows += m.leafRows;
    }
    return { maxCost, leafRows: leafRows || node.rows };
  }

  private _calculateSummary(node: PlanNode): { totalCost: number; totalRows: number; grade: string } {
    const { maxCost, leafRows } = this._collectPlanMetrics(node);
    return {
      totalCost: Number(maxCost.toFixed(2)),
      totalRows: Math.round(leafRows),
      grade: this._efficiencyGrade(node).label,
    };
  }

  private _collectExpandableNodes(node: PlanNode, out: Set<PlanNode>, limit = 60) {
    if (out.size >= limit) return;
    out.add(node);
    for (const child of node.children) {
      this._collectExpandableNodes(child, out, limit);
    }
  }

  /* ---- Tree view renderer ---- */

  private _togglePlanNode(node: PlanNode) {
    const s = new Set(this._expandedNodes);
    s.has(node) ? s.delete(node) : s.add(node);
    this._expandedNodes = s;
    this.requestUpdate();
  }

  private _renderPlanTree(node: PlanNode, depth: number = 0) {
    const isExpanded = this._expandedNodes.has(node);
    return html`
      <div class="plan-node" style="--depth: ${depth}">
        <div class="plan-node-row" @click=${() => this._togglePlanNode(node)}>
          ${node.children.length > 0 ? html`
            <span class="plan-chevron">${isExpanded ? '▾' : '▸'}</span>
          ` : html`<span class="plan-chevron plan-chevron-empty"></span>`}
          <span class="plan-op">${node.operation}</span>
          <span class="plan-stat">${Number(node.rows).toLocaleString()} 行</span>
          <span class="plan-stat">成本 ${Number(node.cost).toLocaleString()}</span>
          ${node.details && Object.keys(node.details).length > 0 ? html`
            <span class="plan-detail-badge" title=${Object.entries(node.details).map(([k, v]) => `${k}: ${v}`).join(' | ')}>
              ${Object.keys(node.details).length} 详情
            </span>
          ` : ''}
        </div>
        ${isExpanded && node.children.length > 0 ? html`
          <div class="plan-children">
            ${node.children.map(child => this._renderPlanTree(child, depth + 1))}
          </div>
        ` : ''}
      </div>
    `;
  }

  /* ---- EXPLAIN fetch ---- */

  private _clearExplain() {
    this._explainRead?.abort();
    this._explainRead = undefined;
    this.explainLoading = false;
    this.explainData = null;
    this.explainError = null;
    this._expandedNodes.clear();
  }

  private async _fetchExplain() {
    if (!this._canQuery || this.explainLoading) return;
    const sql = this.getExecutionSQL().trim();
    if (!sql) return;
    const instance = this.instances.find(i => i.id === this.selectedId);
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, AbortSignal.timeout(15_000)]);
    this._explainRead = read;
    this.explainLoading = true;
    this.explainError = null;
    this.explainData = null;
    try {
      const explainParams = new URLSearchParams({ sql });
      if (this.selectedDatabase) explainParams.set('database', this.selectedDatabase);
      const res = await authFetch(`/api/database/instances/${this.selectedId}/explain?${explainParams}`, {
        headers: this._headers(),
        signal,
      });
      const resp = await res.json().catch(() => null);
      signal.throwIfAborted();
      if (this._explainRead !== read) return;
      if (!res.ok) {
        if (res.status === 504) throw new Error('读取执行计划超时，请重试');
        if (this._isConnectionUnavailablePayload(resp)) {
          throw new Error('实例当前无法直连，请核对目标连通性或驱动配置');
        }
        throw new Error(resp?.error && resp.error !== 'INTERNAL_ERROR' ? resp.error : `请求失败（HTTP ${res.status}）`);
      }
      const plan = resp && typeof resp === 'object' && 'plan' in resp ? resp.plan : resp;
      if (!plan || typeof plan !== 'object') throw new Error('执行计划响应无效，请重试');
      if (plan.error) throw new Error(plan.error);
      const dbType = resp.db_type || instance?.db_type || 'mysql';
      this.explainData = this._explainNormalizer(plan, dbType);
      const expanded = new Set<PlanNode>();
      this._collectExpandableNodes(this.explainData, expanded);
      this._expandedNodes = expanded;
    } catch (error) {
      if (this._explainRead !== read) return;
      this.explainError = signal.reason?.name === 'TimeoutError'
        ? '读取执行计划超时，请重试'
        : error instanceof Error ? error.message : '读取执行计划失败，请重试';
    } finally {
      if (this._explainRead === read) {
        this._explainRead = undefined;
        this.explainLoading = false;
      }
    }
  }

  /* ---- Table view ---- */

  private _flattenPlan(node: PlanNode, depth: number = 0): Array<{ operation: string; rows: number; cost: number; details: string; depth: number }> {
    const items: Array<{ operation: string; rows: number; cost: number; details: string; depth: number }> = [];
    const detailStr = Object.entries(node.details).map(([k, v]) => `${k}: ${v}`).join('; ');
    items.push({ operation: node.operation, rows: node.rows, cost: node.cost, details: detailStr, depth });
    for (const child of node.children) {
      items.push(...this._flattenPlan(child, depth + 1));
    }
    return items;
  }

  private _renderPlanTable(node: PlanNode) {
    const flatItems = this._flattenPlan(node);
    return html`
      <div class="plan-table-scroll">
        <table class="plan-table">
          <thead>
            <tr>
              <th>操作</th>
              <th style="text-align:center">行数</th>
              <th style="text-align:center">成本</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            ${flatItems.map(item => html`
              <tr>
                <td style="padding-left: ${item.depth * 20 + 8}px">${item.operation}</td>
                <td style="text-align:center">${Number(item.rows).toLocaleString()}</td>
                <td style="text-align:center">${Number(item.cost).toLocaleString()}</td>
                <td class="plan-table-detail" title=${item.details}>${item.details || '-'}</td>
              </tr>
            `)}
          </tbody>
        </table>
      </div>
    `;
  }

  private _consoleHref() {
    const params = new URLSearchParams();
    if (this.selectedId) params.set('instanceId', String(this.selectedId));
    if (this.returnTo) params.set('returnTo', this.returnTo);
    return location.pathname + (params.size ? `?${params}` : '');
  }

  private _instanceSelect(instance?: InstanceOption) {
    const visibleInstances = this.instances.filter(i => !this._isRetiredLegacyInstance(i) || i.id === this.selectedId);
    return html`
      <select id="sql-instance" aria-label="数据库实例"
              ?disabled=${this.instanceListLoading || !visibleInstances.length}
              @change=${(e: Event) => {
                const id = Number((e.target as HTMLSelectElement).value);
                void this._selectInstance(id);
              }}>
        <option value="0" ?selected=${!instance}>选择数据库实例...</option>
        ${visibleInstances.map(i => html`
          <option value=${i.id} ?selected=${i.id === this.selectedId}>${i.name} (${i.db_type?.toUpperCase()} @ ${i.host}:${i.port}${this._isRetiredLegacyInstance(i) ? ' · 历史只读归档，不支持 SQL 执行' : ''})</option>
        `)}
      </select>`;
  }

  private _renderWorkbenchReturnBanner() {
    if (!this._isWorkbenchReturnTo) return nothing;
    return html`
      <div class="workbench-return-banner" role="region" aria-label="调查处置上下文">
        <div class="workbench-return-copy">
          <strong>来自 AI 调查处置</strong>
          <span>完成受控查询或授权写入后，可返回原调查绑定操作号并复测验证。</span>
        </div>
        <a class="btn-primary btn-sm" href=${this.returnTo}>← 返回调查继续复测与关单</a>
      </div>
    `;
  }

  private _renderActiveInvestigations(instance?: InstanceOption) {
    if (!instance || !this._canViewInvestigations) return nothing;
    if (!this.activeInvestigationsLoading && !this.activeInvestigationsError && this.activeInvestigations.length === 0) {
      return nothing;
    }
    return html`
      <div class="active-investigations-bar" role="region" aria-label="当前实例进行中调查">
        <strong>关联调查（${instance.name}）</strong>
        ${this.activeInvestigationsLoading
          ? html`<span role="status">正在查询进行中调查…</span>`
          : this.activeInvestigationsError
            ? html`<span role="status">${this.activeInvestigationsError}</span>`
            : this.activeInvestigations.map(item => html`
                <a class="active-investigation-link" href=${this._investigationHref(item.id)} title=${item.title}>
                  ${item.title.length > 36 ? item.title.slice(0, 36) + '…' : item.title}
                </a>
              `)}
      </div>
    `;
  }

  override render() {
    const instance = this.instances.find(i => i.id === this.selectedId);
    if (!this.canQuery) {
      return html`
        <header class="resource-page-header"><h1>SQL 工作台</h1></header>
        ${this._renderWorkbenchReturnBanner()}
        <app-notice severity="error">没有权限访问 SQL 工作台。</app-notice>
      `;
    }
    return this._renderQuerySurface(instance);
  }

  private _renderQuerySurface(instance?: InstanceOption) {
    const r = this.activeTab?.result;
    return html`
      <header class="resource-page-header"><h1>SQL 工作台</h1></header>

      ${this._showTabConfirm ? html`
        <app-dialog .open=${true} size="sm" title="确认关闭" @app-dialog-close=${() => this._showTabConfirm = null}>
          <p>关闭标签页后将丢失未保存的 SQL 内容，确认关闭？</p>
          <div slot="footer">
            <button class="btn" @click=${() => this._showTabConfirm = null}>取消</button>
            <button class="btn-primary" @click=${() => { const id = this._showTabConfirm; this._showTabConfirm = null; this._closeTab(id!, true); }}>确认关闭</button>
          </div>
        </app-dialog>
      ` : ''}

      ${this._renderWorkbenchReturnBanner()}
      ${this._renderActiveInvestigations(instance)}

      ${this.sessionNotice ? html`
        <app-notice severity="warning">
          <div role="alert">${this.sessionNotice}</div>
          <button class="btn btn-sm" type="button" @click=${this._reloadAfterSessionChange}>重新加载当前账号工作台</button>
        </app-notice>
      ` : nothing}
      ${this.requestedInstanceError ? html`
        <app-notice severity="error">${this.requestedInstanceError}</app-notice>
      ` : nothing}
      ${this.instanceListError ? html`
        <app-notice severity=${this.instanceListLoading ? 'info' : 'error'}>
          ${this.instanceListLoading
            ? html`<div role="status">正在读取数据库实例…</div>`
            : html`<div role="alert">${this.instanceListError}</div>`}
          <button class="btn btn-refresh" type="button" aria-busy=${this.instanceListLoading}
                  aria-disabled=${this.instanceListLoading}
                  @click=${(event: Event) => this.loadInstances(event.currentTarget as HTMLButtonElement)}>
            重试读取数据库实例
          </button>
        </app-notice>
      ` : this.instanceListLoading ? html`
        <app-notice severity="info" role="status">正在读取数据库实例…</app-notice>
      ` : !this.instances.length ? html`
        <app-notice severity="info" role="status">当前没有可访问的数据库实例。</app-notice>
      ` : nothing}

      <section class="console-shell" aria-label="SQL 工作台">
        <div class="toolbar">
          <div class="toolbar-context">
            ${this.returnTo && !this._isWorkbenchReturnTo ? html`<a class="btn" href=${this.returnTo}>返回实例详情</a>` : nothing}
            ${this._instanceSelect(instance)}
            <select class="database-select" aria-label="目标数据库"
                    @change=${(e: Event) => { this._selectDatabase((e.target as HTMLSelectElement).value); }}
                    ?disabled=${!instance}>
              <option value="">选择数据库...</option>
              ${this.databases.map(db => html`
                <option value=${db} ?selected=${this.selectedDatabase === db}>${db}</option>
              `)}
            </select>
            ${instance?.db_type ? html`<span class="dialect-badge">${instance.db_type.toUpperCase()}</span>` : nothing}
          </div>
          <div class="toolbar-actions">
            <button class="btn-primary btn-execute" aria-busy=${this.loading} ?disabled=${this.loading || !this._canQuery} @click=${this._execute}>
              ${this.loading ? "执行中..." : "执行"}
            </button>
            <span class="toolbar-divider" aria-hidden="true"></span>
            <button class="btn btn-explain" aria-busy=${this.explainLoading} ?disabled=${this.explainLoading || !this._canQuery || !this.getSQL().trim()} @click=${this._fetchExplain}>
              ${this.explainLoading ? "分析中..." : "分析计划"}
            </button>
            <button class="btn btn-format" ?disabled=${!this.activeTab?.editorView} @click=${this._formatSQL}>格式化</button>
            ${instance && this._canViewIndexes ? html`
              <button type="button" class="btn" ?disabled=${this._isRetiredLegacyInstance(instance)} @click=${() => void this._openIndexDiagnostics()}>索引诊断</button>
            ` : instance && !this._isRetiredLegacyInstance(instance) && this._canViewInstanceDetail ? html`
              <a class="btn" href=${`/instance-detail?id=${instance.id}&detailTab=diagnosis`}>索引诊断</a>
            ` : nothing}
          </div>
        </div>

        <app-dialog .open=${this.indexDialogOpen && Boolean(instance)} size="xl"
          title=${instance ? `索引按需诊断 · ${instance.name}` : '索引按需诊断'}
          @app-dialog-close=${() => { this.indexDialogOpen = false; }}>
          ${this.indexDialogOpen && instance
            ? this.indexModuleError
              ? html`<app-notice severity="error">${this.indexModuleError}</app-notice>`
              : this.indexModuleReady
                ? html`<index-management-page .instanceId=${instance.id}></index-management-page>`
                : html`<p role="status">正在加载索引诊断面板…</p>`
            : nothing}
          <div slot="footer" style="display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%;">
            ${instance && this._canViewInstanceDetail
              ? html`<a class="btn-ghost btn-sm" href=${`/instance-detail?id=${instance.id}&detailTab=diagnosis`}>前往实例详情</a>`
              : html`<span></span>`}
            <button type="button" class="btn" @click=${() => { this.indexDialogOpen = false; }}>关闭</button>
          </div>
        </app-dialog>

        <div class="main-area">
        <div class="browser">
          <div class="browser-tabs">
            <button class="browser-tab ${this.sidebarView === 'schema' ? 'active' : ''}"
              @click=${() => { this.sidebarView = 'schema'; }}>
              结构
            </button>
            <button class="browser-tab ${this.sidebarView === 'history' ? 'active' : ''}"
              @click=${() => { this.sidebarView = 'history'; this._loadHistory(true); }}>
              历史
            </button>
          </div>
          ${this.sidebarView === 'schema' ? html`
            <div class="browser-header">${instance?.name || ''}</div>
            ${this.objectsError ? html`<div class="error-box" role="alert" style="margin:8px;font-size:12px;">${this.objectsError} <button class="btn btn-sm" @click=${() => void this._selectInstance(this.selectedId)}>重试</button>${this._canReloadInstance ? html` <button class="btn btn-sm" ?disabled=${this.reconnecting} @click=${() => void this._reconnectSelectedInstance()}>${this.reconnecting ? '连接中...' : '重建连接'}</button>` : nothing}</div>` : nothing}
            ${this.databasesError ? html`<div class="error-box" role="alert" style="margin:8px;font-size:12px;">${this.databasesError} <button class="btn btn-sm" @click=${() => void this._selectInstance(this.selectedId)}>重试</button></div>` : nothing}
            ${this.objectsLoading && instance ? html`<div class="loading">加载中...</div>` :
              this.schemas.map(schema => html`
              <div class="tree-node">
                <div class="schema-name" @click=${() => this._toggleSchema(schema.schema)}>
                  ${this.expandedSchemas.has(schema.schema) ? '▾' : '▸'} ${schema.schema}
                </div>
                ${this.expandedSchemas.has(schema.schema) ? schema.tables.map(table => {
                  const key = JSON.stringify([schema.schema, table.name]);
                  return html`
                  <div class="tree-node">
                    <div class="table-name" @click=${() => this._toggleTable(key)} @dblclick=${() => this._insertTable(table.name)}>
                      ${this.expandedTables.has(key) ? '▾' : '▸'} ${table.name}
                    </div>
                    ${this.expandedTables.has(key) ? table.columns.map(col => html`
                      <div class="col-name" @dblclick=${() => { this._insertColumn(col.name); this._toggleTable(key); }}>
                        <span>${col.name}</span>
                        <span class="col-type">${col.type}${col.nullable ? '?' : ''}</span>
                      </div>
                    `) : ""}
                  </div>`;
                }) : ""}
              </div>
            `)}
          ` : html`
            <div class="history-panel">
              <div class="history-search">
                <input class="history-search-input" type="text" placeholder="搜索 SQL..." aria-label="搜索查询历史"
                  .value=${this.historySearch}
                  @input=${(e: InputEvent) => {
                    this.historySearch = (e.target as HTMLInputElement).value;
                    this._loadHistory(true);
                  }} />
                <select class="history-instance-filter" aria-label="查询历史实例"
                  @change=${(e: Event) => {
                    this.historyInstanceFilter = parseInt((e.target as HTMLSelectElement).value);
                    this._loadHistory(true);
                  }}>
                  <option value="0" ?selected=${this.historyInstanceFilter === 0}>实例</option>
                  ${this.instances.map(inst => html`
                    <option value=${inst.id} ?selected=${inst.id === this.historyInstanceFilter}>${inst.name}</option>
                  `)}
                </select>
              </div>
              <div class="history-list" @scroll=${this._onHistoryScroll}>
                ${!this.historyInstanceFilter ? html`
                  <div class="history-empty" role="status">当前不支持跨实例查看查询历史，请选择具体实例</div>
                ` : this.historyError ? html`
                  <div role="alert">${this.historyError}</div>
                  <button class="btn btn-refresh" @click=${() => {
                    this.historyError = '';
                    this._loadHistory(false);
                  }}>重试</button>
                ` : nothing}
                ${this.historyInstanceFilter && !this.historyError && this.historyItems.length === 0 && !this.historyLoading ? html`
                  <div class="history-empty">
                    ${this.historySearch ? '' : html`<div class="history-empty-icon">${icons['clock']}</div>`}
                    <div class="history-empty-text">${this.historySearch ? '无匹配结果' : '暂无查询记录'}</div>
                    <div class="history-empty-hint">${this.historySearch ? '试试其他搜索词' : '执行查询后，历史记录将自动保存于此'}</div>
                  </div>
                ` : html`
                  ${this.historyItems.map(item => html`
                    <div class="history-item" @click=${() => this._loadHistorySQL(item.sql)}>
                      <div class="history-sql" title=${item.sql}>${item.sql.slice(0, 80)}${item.sql.length > 80 ? '...' : ''}</div>
                      <div class="history-meta">
                        <span>${item.instanceName}</span>
                        <span>${item.durationMs}ms</span>
                        <span>${item.rowCount} 行</span>
                        <span class="history-time">${new Date(item.timestamp).toLocaleString()}</span>
                      </div>
                    </div>
                  `)}
                  ${this.historyLoading ? html`<div class="loading">加载中...</div>` : ''}
                  ${!this.historyHasMore && this.historyItems.length > 0 ? html`<div class="history-end">已加载全部历史记录</div>` : ''}
                `}
              </div>
            </div>
          `}
        </div>

        <div class="editor-area">
          <div class="tab-bar">
            ${this.tabs.map(tab => html`
              <div class="tab ${tab.id === this.activeTabId ? 'active' : ''}" @click=${() => this._switchTab(tab.id)}>
                ${this._editingTabId === tab.id
                  ? html`<input class="tab-rename-input" .value=${this._editingTabName}
                      @input=${(e: InputEvent) => { this._editingTabName = (e.target as HTMLInputElement).value; }}
                      @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') this._finishRename(); if (e.key === 'Escape') this._editingTabId = null; }}
                      @blur=${this._finishRename} @click=${(e: Event) => e.stopPropagation()} />`
                  : html`<span class="tab-label" @dblclick=${() => this._startRename(tab.id, tab.name)}>${tab.name}</span>`
                }
                <button class="tab-close" aria-label=${`关闭 ${tab.name}`} @click=${(e: Event) => { e.stopPropagation(); this._closeTab(tab.id); }}>${icons['x']}</button>
              </div>
            `)}
            <button class="tab-add" aria-label="新建查询页签" @click=${() => this._createTab('')}>+</button>
            ${this.tabs.length >= 10 ? html`<span class="tab-warning">已打开 ${this.tabs.length} 个标签页，建议关闭不再使用的标签</span>` : ''}
          </div>
          <div class="cm-wrap" ?hidden=${this.activeTab?.editorMountFailed}></div>
          ${this.activeTab?.editorMountFailed ? html`
            <app-notice severity="error">
              <div role="alert">SQL 编辑器初始化失败，现有草稿已保留。</div>
              <button class="btn" type="button" @click=${this._retryEditor}>重试初始化</button>
            </app-notice>
          ` : nothing}
          ${(() => {
            const receipts = this._getVisibleUnknownReceipts();
            if (!receipts.length) return nothing;
            return receipts.map(unknownReceipt => {
              const statusDisplay = this._formatReceiptStatusDisplay(unknownReceipt);
              const receiptKey = this._receiptRuntimeKey(unknownReceipt);
              const runtimeOpId = this._receiptRuntimeStatus[receiptKey]?.operationId ?? unknownReceipt.operationId;
              const isCheckingReceipt = Boolean(this._receiptCheckingKeys[receiptKey]);
              return html`
              <div class="unknown-receipt-box" role="alert">
                <div><strong>${unknownReceipt.kind === 'completed_during_context_change' ? '✓ 写入已在服务端提交成功（切勿重复执行）' : '⚠ 执行结果未知（切勿重复执行）'}</strong> · ${unknownReceipt.message}</div>
                <div class="unknown-receipt-meta">
                  操作号: ${runtimeOpId}${unknownReceipt.idempotencyKey ? ` · 幂等键: ${unknownReceipt.idempotencyKey}` : ''}${unknownReceipt.approvalRequestId ? ` · 审批单: #${unknownReceipt.approvalRequestId}` : ''}${unknownReceipt.sourceLabel ? ` · 目标: ${unknownReceipt.sourceLabel}` : ''}
                </div>
                ${statusDisplay ? html`<div class="unknown-receipt-meta" role="status">${statusDisplay}</div>` : nothing}
                ${unknownReceipt.sqlText ? html`<pre class="approval-sql">${unknownReceipt.sqlText}</pre>` : nothing}
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn btn-sm" type="button" ?disabled=${isCheckingReceipt} @click=${() => {
                    void this._checkUnknownReceiptStatus(this.activeTab?.id ?? '', unknownReceipt);
                  }}>查询原操作状态</button>
                  <button class="btn btn-sm" type="button" @click=${() => {
                    this._dismissUnknownReceipt(this.activeTab?.id ?? '', { operationId: runtimeOpId, idempotencyKey: unknownReceipt.idempotencyKey });
                    this.tabs = [...this.tabs];
                  }}>我已记录操作号</button>
                </div>
              </div>`;
            });
          })()}
          ${(() => {
            const tabApproval = this.activeTab?.approvalResult ?? this.approvalResult;
            if (!tabApproval) return "";
            const approvalSource = this._formatSourceLabel(tabApproval.sourceInstanceName, tabApproval.sourceDatabase, tabApproval.sourceInstanceId);
            return html`
              <div class="approval-notice">
                <div>⚠ 已提交高危 SQL 确认/审批 (ID: ${tabApproval.request_id}, 风险: ${tabApproval.risk_level})${approvalSource ? ` · 目标: ${approvalSource}` : ''}</div>
                ${tabApproval.operationId ? html`<div>Operation: ${tabApproval.operationId}</div>` : nothing}
                ${tabApproval.ai_recommendation ? html`<div>AI建议: ${tabApproval.ai_recommendation.recommendation}${tabApproval.ai_recommendation.impact ? ` · 影响: ${tabApproval.ai_recommendation.impact}` : ''}</div>` : nothing}
                ${tabApproval.sqlText ? html`<pre class="approval-sql">${tabApproval.sqlText}</pre>` : nothing}
                ${this._canApproveSql && tabApproval.request_id ? html`
                  <div style="margin-top:8px">
                    <button class="btn btn-sm btn-primary" ?disabled=${this.loading}
                      @click=${() => void this._confirmAndExecuteApproval(Number(tabApproval.request_id), this.activeTab?.id ?? '', approvalSource)}>
                      确认并执行一次
                    </button>
                  </div>
                ` : nothing}
              </div>`;
          })()}
          ${(() => {
            const tabError = this.activeTab?.error ?? this.error;
            const needsReconnect = Boolean(tabError && (tabError.includes('实例未连接') || tabError.includes('无法直连')));
            return tabError ? html`<div class="error-box" role="alert">❌ ${tabError}${needsReconnect && this._canReloadInstance ? html` <button class="btn btn-sm" ?disabled=${this.reconnecting} @click=${() => void this._reconnectSelectedInstance()}>${this.reconnecting ? '连接中...' : '重建连接'}</button>` : nothing}</div>` : "";
          })()}
          ${this.explainData ? html`
            <div class="explain-container">
              ${(() => {
                const summary = this._calculateSummary(this.explainData!);
                const grade = this._efficiencyGrade(this.explainData!);
                return html`
                  <div class="explain-summary">
                    <div class="explain-summary-stats">
                      <span>总成本: <strong>${Number(summary.totalCost).toLocaleString()}</strong></span>
                      <span>扫描行数: <strong>${Number(summary.totalRows).toLocaleString()}</strong></span>
                    </div>
                    <span class="explain-grade" style="color: ${grade.color}">${grade.label}</span>
                  </div>
                `;
              })()}

              <div class="explain-toolbar">
                <div class="explain-toggle">
                  <button class="explain-toggle-btn ${this.explainViewMode === 'tree' ? 'active' : ''}"
                    @click=${() => { this.explainViewMode = 'tree'; this.requestUpdate(); }}>树形</button>
                  <button class="explain-toggle-btn ${this.explainViewMode === 'table' ? 'active' : ''}"
                    @click=${() => { this.explainViewMode = 'table'; this.requestUpdate(); }}>表格</button>
                </div>
                <button class="btn btn-back" @click=${() => { this.explainData = null; this.explainError = null; }}>返回结果</button>
              </div>

              ${this.explainViewMode === 'tree' ? html`
                <div class="plan-tree">${this._renderPlanTree(this.explainData, 0)}</div>
              ` : html`
                ${this._renderPlanTable(this.explainData)}
              `}
            </div>
          ` : this.explainLoading ? html`
            <div class="explain-container">
              <div class="loading">正在分析执行计划...</div>
            </div>
          ` : this.explainError ? html`
            <div class="error-box" role="alert">获取执行计划失败: ${this.explainError}</div>
          ` : r ? (() => {
            const allRows = this._sortRows(r.rows || []);
            const total = allRows.length;
            const ps = this.pageSize === 'all' ? total : this.pageSize;
            const start = total > 0 ? (this.currentPage - 1) * ps + 1 : 0;
            const end = Math.min(this.currentPage * ps, total);
            const pageRows = allRows.slice(start - 1, end);
            const totalPages = this.pageSize === 'all' ? 1 : Math.max(1, Math.ceil(total / ps));
            const resultSource = this._formatSourceLabel(r.sourceInstanceName, r.sourceDatabase, r.sourceInstanceId);
            const isTruncated = r.truncated === true;
            return html`
              <div class="results">
                <div class="results-header">
                  <div class="results-header-left">
                    <span>✅ ${r.rowCount ?? 0} 行 · ${r.duration_ms ?? 0}ms · ${r.columns?.length ?? 0} 列</span>
                    ${resultSource ? html`<span class="results-source">来源：${resultSource}</span>` : nothing}
                  </div>
                  <div class="results-header-right">
                    <button
                      class="btn btn-sm btn-export"
                      @click=${this._exportCSV}
                      ?disabled=${total === 0}
                      title=${isTruncated ? `结果已按 1000 行上限截断，CSV 仅包含已返回的 ${total} 行` : '导出当前查询结果 CSV'}>
                      ${icons['download']} ${isTruncated ? `导出 CSV（仅前 ${total} 行）` : '导出 CSV'}
                    </button>
                    <span class="page-info">${start}–${end} / ${total} 行</span>
                    <select class="page-size-select" .value=${String(this.pageSize)} @change=${(e: Event) => {
                      const value = (e.target as HTMLSelectElement).value;
                      this._changePageSize(value === 'all' ? value : Number(value));
                    }}>
                      <option value="25">25</option>
                      <option value="50">50</option>
                      <option value="100">100</option>
                      <option value="all">全部</option>
                    </select>
                    ${this.pageSize !== 'all' ? html`
                      <div class="page-nav">
                        <button class="btn-sm page-btn" aria-label="上一页" ?disabled=${this.currentPage <= 1} @click=${() => this._goToPage(this.currentPage - 1)}>‹</button>
                        <span class="page-num">${this.currentPage} / ${totalPages}</span>
                        <button class="btn-sm page-btn" aria-label="下一页" ?disabled=${this.currentPage >= totalPages} @click=${() => this._goToPage(this.currentPage + 1)}>›</button>
                      </div>
                    ` : ''}
                  </div>
                </div>
                ${isTruncated ? html`
                  <div class="results-truncated-banner" role="status">
                    结果已达 1000 行返回上限，当前表格与 CSV 导出仅包含前 ${total} 行（非全集），请缩小查询条件后重试。
                  </div>
                ` : nothing}
                <div class="results-scroll">
                  <table>
                    <thead><tr>${(r.columns || []).map(column => {
                      const direction = this.sortColumn === column ? this.sortDirection : null;
                      return html`
                        <th scope="col" aria-sort=${direction ? (direction === 'asc' ? 'ascending' : 'descending') : nothing}>
                          <button class="btn-ghost result-sort" type="button" @click=${() => this._toggleSort(column)}>
                            ${column}
                            ${direction ? html`<span class="result-sort-direction" aria-hidden="true">${direction === 'asc' ? '▲' : '▼'}</span>` : nothing}
                          </button>
                        </th>`;
                    })}</tr></thead>
                    <tbody>
                      ${pageRows.map(row => html`
                        <tr>${(r.columns || []).map(c => {
                          const v = row[c];
                          return html`<td class=${v === null ? "null" : ""} title=${v === null ? "NULL" : String(v)} style="text-align:center">${v === null ? "NULL" : String(v)}</td>`;
                        })}</tr>
                      `)}
                    </tbody>
                  </table>
                </div>
              </div>`;
          })() : ""}
        </div>
      </div>
      </section>
    `;
  }
}
